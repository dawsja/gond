import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function parseProcStatus(text) {
  const uid = /^Uid:\s+(\d+)/m.exec(text ?? "");
  const rss = /^VmRSS:\s+(\d+)\s*kB/im.exec(text ?? "");
  if (!uid) return null;
  return { uid: Number(uid[1]), rss: rss ? Number(rss[1]) * 1024 : 0 };
}

export function cgroupMemory(max, current, machineTotal) {
  if (typeof current !== "string" || typeof max !== "string") return null;
  const used = Number(current.trim());
  if (!Number.isFinite(used) || current.trim() === "") return null;
  const limit = max.trim() === "max" ? machineTotal : Number(max.trim());
  if (!Number.isFinite(limit) || limit <= 0) return null;
  return { total: Math.min(limit, machineTotal), used: Math.min(used, limit) };
}

export function parseDu(output) {
  const sizes = Array.from((output ?? "").matchAll(/^(\d+)\s/gm), (match) => Number(match[1]));
  return sizes.length ? sizes.reduce((sum, size) => sum + size, 0) : null;
}

const readText = (file) => fs.promises.readFile(file, "utf8").catch(() => null);

export async function memoryNow(cgroup = "/sys/fs/cgroup") {
  const total = os.totalmem();
  const [max, current] = await Promise.all([readText(`${cgroup}/memory.max`), readText(`${cgroup}/memory.current`)]);
  return cgroupMemory(max, current, total) ?? { total, used: total - os.freemem() };
}

export async function diskOf(dir) {
  try {
    const stat = await fs.promises.statfs(dir);
    return { total: stat.blocks * stat.bsize, free: stat.bavail * stat.bsize };
  } catch {
    return { total: 0, free: 0 };
  }
}

// A few reads at a time, so thousands of processes never queue thousands of reads ahead of the box's other file work.
const PROC_READS = 8;

export async function memoryByUid(proc = "/proc") {
  let pids = [];
  try {
    pids = (await fs.promises.readdir(proc)).filter((name) => /^\d+$/.test(name));
  } catch {
    return new Map();
  }
  const totals = new Map();
  let next = 0;
  const reader = async () => {
    while (next < pids.length) {
      const dir = `${proc}/${pids[next++]}`;
      const status = parseProcStatus(await readText(`${dir}/status`));
      if (!status) continue;
      const rollup = status.rss ? await readText(`${dir}/smaps_rollup`) : null;
      const pss = /^Pss:\s+(\d+)\s*kB/m.exec(rollup ?? "");
      const bytes = pss ? Number(pss[1]) * 1024 : status.rss;
      totals.set(status.uid, (totals.get(status.uid) ?? 0) + bytes);
    }
  };
  await Promise.all(Array.from({ length: PROC_READS }, reader));
  return totals;
}

const DU_TIMEOUT_MS = 2 * 60 * 1000;
const DU_KEEP_MS = 60 * 60 * 1000;

/**
 * How much each home holds, measured by `du` in the background, one home at a time, and kept for an
 * hour: a big home takes long to walk, so a request only ever reads what was last measured.
 */
export function createHomeSizes({ keepMs = DU_KEEP_MS, timeoutMs = DU_TIMEOUT_MS, measure = duBytes } = {}) {
  const sizes = new Map();
  const queue = [];
  let busy = false;

  const next = async () => {
    if (busy) return;
    const job = queue.shift();
    if (!job) return;
    busy = true;
    try {
      const bytes = await measure(job.home, timeoutMs).catch(() => null);
      if (bytes !== null) sizes.set(job.home, { bytes, at: new Date().toISOString(), checked: Date.now() });
      else sizes.set(job.home, { ...(sizes.get(job.home) ?? { bytes: null, at: null }), checked: Date.now() });
    } finally {
      busy = false;
      void next();
    }
  };

  return {
    of(home) {
      const known = sizes.get(home);
      if ((!known || Date.now() - known.checked > keepMs) && !queue.some((job) => job.home === home)) {
        if (known) known.checked = Date.now();
        else sizes.set(home, { bytes: null, at: null, checked: Date.now() });
        queue.push({ home });
        void next();
      }
      const now = sizes.get(home);
      return { bytes: now?.bytes ?? null, at: now?.at ?? null };
    },
  };
}

export async function homeRoots(home, lstat = fs.promises.lstat) {
  const roots = [home];
  const { dev } = await lstat(home);
  for (const name of [".bots", ".cache", ".claude"]) {
    const dir = path.join(home, name);
    const stat = await lstat(dir).catch(() => null);
    if (stat?.isDirectory() && stat.dev !== dev) roots.push(dir);
  }
  return roots;
}

async function duBytes(home, timeoutMs) {
  const roots = await homeRoots(home);
  return new Promise((resolve) => {
    const child = spawn("du", ["-sxb", "--", ...roots], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    // du exits 1 when a few files can't be read but still prints the total.
    child.on("close", (_code, signal) => {
      clearTimeout(timer);
      resolve(signal ? null : parseDu(out));
    });
  });
}
