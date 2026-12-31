import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { Accounts, USER_ID, handOver, openedPath } from "./accounts.mjs";
import { CodexSession } from "./codex.mjs";
import { CODEX_CLI, CodexSignIn, codexStatus, probeCodex } from "./codex-client.mjs";
import { CLAUDE_BIN, checkClaude } from "./claude.mjs";
import { AgentSession, PERMISSION_MODES, authStatus, backendOf, forgetClaudeVersion, parseAccess } from "./agents.mjs";
import { EXIT_GRACE_MS, MAX_AGENT_TURN_MS, createProtocolLogger, killTree, toolResultContent } from "./bridge.mjs";
import { BrowserError, createBrowsers } from "./browser.mjs";
import { homeUrl, lookOf } from "./home.mjs";
import { createInputTracker, createRfbReader } from "./recorder.mjs";
import { createRecordings, RECORDING_ID } from "./recordings.mjs";
import { clipText, readXclip, writeXclip } from "./browser-host.mjs";
import { PERSON_HAS_CONTROL, ComputerActionError, buttonLeftDown, controlTransition, describeStep, desktopShot, parseRegion, parseSteps, pngSize, settleMs, STEP_TIMEOUT_MS, stepTimeoutMs, usesInput, xdotoolArgv, xdotoolStdin } from "./computer.mjs";
import { fixedFolder, runFileJob } from "./file-job.mjs";
import { MAX_UPLOAD_BYTES, previewArgv } from "./preview.mjs";
import { agentOfBot, createSessionStore, sessionToStart, turnPrompt, validSessionId } from "./sessions.mjs";
import { createHomeSizes, diskOf, memoryByUid, memoryNow } from "./stats.mjs";
import { createModelLists } from "./models.mjs";
import { SIGN_IN_COLS, SIGN_IN_KEEP_MS, SIGN_IN_ROWS, SignInJob, needsCode, signInArgv } from "./sign-in.mjs";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const STATE_DIR = process.env.STATE_DIR || "/state";

const AGENT_UID = Number(process.env.AGENT_UID || 1001);
const AGENT_GID = Number(process.env.AGENT_GID || 1001);
const AGENT_HOME = process.env.AGENT_HOME || "/home/agent";

const HOMES_DIR = process.env.HOMES_DIR || "/home";

const SKILLS_ROOT = process.env.SKILLS_DIR || "/srv/gond/skills";

const AGENT_SOCKET_DIR = process.env.AGENT_SOCKET_DIR || "/tmp/gond-agents";

const GOND_MCP_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "gond-mcp.mjs");
const FILE_JOB = path.join(path.dirname(fileURLToPath(import.meta.url)), "file-job.mjs");

const MAX_STEER_CHARS = 40_000;

const ID = /^[A-Za-z0-9_-]{1,64}$/;

const TOKEN_READER_GID = Number(process.env.TOKEN_READER_GID || 1000);

export const MAX_OUTPUT = 64 * 1024;
export const MAX_FILE_BYTES = 1024 * 1024;

export const MAX_SHARE_BYTES = 100 * 1024 * 1024;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const MAX_TURN_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_EXEC_TIMEOUT_MS = 30 * 60 * 1000;

const SSE_KEEPALIVE_MS = 15_000;

const DESKTOP_DISPLAY = Number(process.env.DESKTOP_DISPLAY || 1);
const DESKTOP_SCRIPT = process.env.DESKTOP_SCRIPT || path.join(path.dirname(fileURLToPath(import.meta.url)), "desktop.sh");
const BROWSER_HOST = path.join(path.dirname(fileURLToPath(import.meta.url)), "browser-host.mjs");
const MAX_DESKTOP_CONNECTIONS = 6;

const DESKTOP_START_MS = 30_000;
const BROWSER_SHOWN_MS = 20_000;
const MAX_FRAME_BYTES = 5 * 1024 * 1024;

const DESKTOP_IDLE_MS = 30 * 60 * 1000;
const screenLimit = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
const SCREENS_PER_PERSON = screenLimit(process.env.GOND_SCREENS_PER_PERSON, 3);
const SCREENS_TOTAL = screenLimit(process.env.GOND_SCREENS_TOTAL, 4);
// The bots' hold lapses when no batch has come for this long, so a turn the API lost can't keep the person out.
const BOTS_HOLD_MS = 10 * 60 * 1000;
const VNCCONFIG_MS = 5_000;
// Xtigervnc lets vncconfig change these at run time (desktop.sh's -AllowOverride). xdotool goes through XTEST, not VNC, so the bots' own input never passes them.
const VIEWER_INPUT = ["AcceptPointerEvents", "AcceptKeyEvents", "AcceptCutText"];

const CONNECTION_CLAIM_MS = 30_000;

const SCREENSHOT_MS = 10_000;

const SCREENSHOT_GAP_MS = 300;
const BROWSER_AREA = { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER };

const SCREEN_TIMING = ["1", "true", "yes", "on"].includes((process.env.GOND_SCREEN_TIMING ?? "").trim().toLowerCase());

function screenTimer(target, bot) {
  const started = Date.now();
  let last = started;
  const parts = [];
  return {
    mark(name) {
      const at = Date.now();
      parts.push(`${name} ${at - last} ms`);
      last = at;
    },
    log(steps) {
      if (!SCREEN_TIMING) return;
      const kinds = Array.isArray(steps) ? steps.map((step) => (step?.type === "wait" ? `wait ${step.ms ?? step.seconds ?? ""}`.trim() : String(step?.type ?? "?"))).join(" ") : "";
      console.log(`[box] ${target} batch for ${bot} took ${Date.now() - started} ms (${kinds || "no steps"}): ${parts.join(", ") || "nothing timed"}`);
    },
  };
}

const UPDATE_SCRIPT = process.env.UPDATE_SCRIPT || path.join(path.dirname(fileURLToPath(import.meta.url)), "update.sh");

const UPDATE_TIMEOUT_MS = 30 * 60 * 1000;

const UPDATE_LOG_BYTES = 64 * 1024;

const isRoot = process.getuid?.() === 0;

export const accounts = new Accounts({
  stateDir: STATE_DIR,
  homesDir: HOMES_DIR,
  root: isRoot,
  skillsRoot: SKILLS_ROOT,
  agent: {
    name: "agent",
    uid: AGENT_UID,
    gid: AGENT_GID,
    home: AGENT_HOME,
    dirs: {
      bots: process.env.BOTS_DIR || undefined,
      cache: process.env.CACHE_DIR || undefined,
      claude: process.env.CLAUDE_CONFIG_DIR || undefined,
      run: process.env.XDG_RUNTIME_DIR_AGENT || undefined,
    },
  },
  log: (text) => console.info(`[box] ${text}`),
});

function agentAccount() {
  return accounts.admin() ?? accounts.agentAccount();
}

function asUser(account) {
  return account.uid !== undefined ? { uid: account.uid, gid: account.gid } : {};
}

const browsers = createBrowsers({
  stopChild: (child, user, bot) => stopScreenProcess(screenKey({ id: user }, bot), child),
  start: (account, bot) => {
    const screen = screenOf(account, bot);
    if (!screen) throw new HttpError(502, "The screen isn't running");
    return spawn(process.execPath, [BROWSER_HOST], {
      cwd: account.home,
      env: agentEnv(account, {
        ...displayEnv(screen),
        XDG_RUNTIME_DIR: screen.run,
        GOND_BROWSER_PROFILE: screen.profile,
        GOND_SCREEN_WIDTH: String(screen.width),
        GOND_SCREEN_HEIGHT: String(screen.height),
        CHROME_BIN: process.env.CHROME_BIN || "/usr/local/bin/google-chrome",
      }),
      ...asUser(account),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  },
  watched: (user, bot) => [...connections.values()].some((connection) => connection.user === user && connection.bot === bot),
  onEvent: (user, bot, message) => {
    const key = screenKey({ id: user }, bot);
    if (message.event === "teach") recordings.pageEvent(key, message.step);
    else if (message.event === "exit") recordings.lostBrowser(key);
  },
  log: (text) => console.warn(`[box] ${text}`),
});

async function windowAt(account, screen, point) {
  const env = displayEnv(screen);
  const run = (argv) => runAsUser(account, ["xdotool", ...argv], { cwd: account.home, timeoutMs: 2_000, env });
  let id = null;
  if (point) {
    const at = await run(["getmouselocation", "--shell"]);
    id = /WINDOW=(\d+)/.exec(at.output)?.[1] ?? null;
  } else {
    const active = await run(["getactivewindow"]);
    id = /^(\d+)/.exec(active.output.trim())?.[1] ?? null;
  }
  if (!id) return null;
  // The image's xdotool has no getwindowclassname: a window is the browser's when a search by class finds it.
  const [name, browser] = await Promise.all([run(["getwindowname", id]), run(["search", "--class", "google-chrome|chromium"])]);
  const title = name.exitCode === 0 ? name.output.trim().slice(0, 80) : "";
  const isBrowser = browser.output.split(/\s+/).includes(id) || / - (Google Chrome|Chromium)$/.test(title);
  return { name: title, cls: isBrowser ? "google-chrome" : "" };
}

const recordings = createRecordings({
  root: path.join(STATE_DIR, "teach"),
  // Shot as the person into their screen's own folder, read back without following a link, and kept under /state.
  takeFrame: async (rec, file) => {
    const account = accounts.get(rec.user);
    const screen = screens.get(rec.key);
    if (!account || !screen) return null;
    const shot = await runAsUser(account, ["scrot", "-o", "-q", "55", path.join(screen.run, "teach.jpg")], { cwd: account.home, timeoutMs: SCREENSHOT_MS, env: displayEnv(screen) });
    if (shot.exitCode !== 0) return null;
    const jpeg = readFrame(screen.run, "teach.jpg");
    if (!jpeg) return null;
    fs.writeFileSync(file, jpeg, { mode: 0o600 });
    return { width: screen.width, height: screen.height, bytes: jpeg.length };
  },
  windowAt: (rec, point) => {
    const account = accounts.get(rec.user);
    const screen = screens.get(rec.key);
    return account && screen ? windowAt(account, screen, point) : null;
  },
  browserRecord: (rec, on) => {
    const account = accounts.get(rec.user);
    if (!account) throw new Error("No such account");
    // Turning it off never starts a browser that has since closed.
    if (!on && !browsers.running(account.id, rec.bot)) return;
    return browsers.record(account, rec.bot, on);
  },
  viewers: (rec) => viewersOf({ id: rec.user }, rec.bot),
  log: (text) => console.warn(`[box] ${text}`),
});

function own(target, account) {
  if (account.uid === undefined) return;
  try {
    handOver(target, account);
  } catch (error) {
    console.warn(`[box] could not own ${target}: ${error.message}`);
  }
}

/** The folders the files API never opens in a home: the CLIs' sign-ins, the bots' browser profiles (their cookies) and the skills link (root's, written by the API). */
function forbiddenIn(account) {
  return [...account.logins, account.browser, account.browsers, account.skills];
}

export class HttpError extends Error {
  constructor(status, message, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function inside(root, relative) {
  if (typeof relative !== "string" || !relative.trim()) throw new HttpError(400, "Missing path");
  const full = path.resolve(root, relative);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new HttpError(400, "Path is outside the agent's home");
  }
  const parts = path.relative(root, full).split(path.sep);
  if (parts.some((part) => part.toLowerCase() === ".git")) {
    throw new HttpError(400, "Path is inside .git");
  }
  return full;
}

const AGENT_LOGIN_DIRS = [process.env.CLAUDE_CONFIG_DIR || path.join(AGENT_HOME, ".claude"), path.join(AGENT_HOME, ".codex")];

export function insideHome(relative, home = AGENT_HOME, forbidden = AGENT_LOGIN_DIRS) {
  const full = inside(home, relative);
  for (const dir of Array.isArray(forbidden) ? forbidden : [forbidden]) {
    if (full === dir || full.startsWith(dir + path.sep)) throw new HttpError(400, "Path is inside a private folder (a CLI's sign-in or the skills link)");
  }
  return full;
}

/**
 * insideHome for a file that is read: the path with its symlinks followed
 * must still be inside, so a link can't point a read at a sign-in or at
 * the rest of the machine.
 */
export function realInsideHome(relative, home = AGENT_HOME, forbidden = AGENT_LOGIN_DIRS) {
  const full = insideHome(relative, home, forbidden);
  let real;
  try {
    real = fs.realpathSync(full);
  } catch {
    throw new HttpError(404, "No such file");
  }
  const realHome = fs.realpathSync(home);
  return insideHome(path.relative(realHome, real) || ".", realHome, (Array.isArray(forbidden) ? forbidden : [forbidden]).map((dir) => (fs.existsSync(dir) ? fs.realpathSync(dir) : dir)));
}

function realForbidden(forbidden) {
  return (Array.isArray(forbidden) ? forbidden : [forbidden]).map((dir) => (fs.existsSync(dir) ? fs.realpathSync(dir) : dir));
}

/**
 * insideHome for a file that is written or deleted: the deepest part of the
 * path that exists, with its links followed, must still be inside, so a
 * link can't aim a write at a sign-in. The change itself is then made as
 * the person (fileJob), which is what keeps it off the rest of the machine.
 */
export function writableInsideHome(relative, home = AGENT_HOME, forbidden = AGENT_LOGIN_DIRS) {
  const full = insideHome(relative, home, forbidden);

  let existing = path.dirname(full);
  const rest = [path.basename(full)];
  while (!fs.existsSync(existing)) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  const realHome = fs.realpathSync(home);
  const real = path.join(fs.realpathSync(existing), ...rest);
  insideHome(path.relative(realHome, real) || ".", realHome, realForbidden(forbidden));
  return full;
}

export function openInsideHome(relative, home = AGENT_HOME, forbidden = AGENT_LOGIN_DIRS) {
  const full = realInsideHome(relative, home, forbidden);
  let fd;
  try {
    fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    throw new HttpError(404, "No such file");
  }
  try {
    const realHome = fs.realpathSync(home);
    const real = openedPath(fd, full);
    insideHome(path.relative(realHome, real) || ".", realHome, realForbidden(forbidden));
    return { fd, real };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function fileJob(account, job) {
  const fail = (code, message) => {
    if (code === "ENOENT") return new HttpError(404, "No such file");
    if (code === "EACCES" || code === "EPERM") return new HttpError(403, "Not allowed there");
    if (code === "EISDIR" || code === "ENOTDIR") return new HttpError(400, message);
    return new HttpError(500, message);
  };
  if (account.uid === undefined) {
    try {
      runFileJob(job);
      return Promise.resolve({ ok: true });
    } catch (error) {
      return Promise.reject(fail(error.code, error.message));
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FILE_JOB], { cwd: account.home, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, ...asUser(account), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new HttpError(500, error.message));
    });
    child.on("close", () => {
      clearTimeout(timer);
      if (out === "ok") return resolve({ ok: true });
      let parsed = null;
      try {
        parsed = JSON.parse(out);
      } catch {
      }
      reject(fail(parsed?.code ?? null, parsed?.message ?? (err.trim().slice(0, 200) || "The file change failed")));
    });
    child.stdin.end(JSON.stringify(job));
  });
}

export function boxCwd(given, home = AGENT_HOME, forbidden = AGENT_LOGIN_DIRS) {
  if (given === undefined || given === null || given === "") return home;
  if (typeof given !== "string") throw new HttpError(400, "cwd must be a string");
  const relative = path.isAbsolute(given) ? path.relative(home, given) || "." : given;
  if (relative.startsWith("..")) throw new HttpError(400, "cwd is outside the person's home");
  return insideHome(relative, home, forbidden);
}

export function botDir(account, id) {
  if (!ID.test(id)) throw new HttpError(400, "Bad bot id");
  if (deletingBots.has(screenKey(account, id))) throw new HttpError(409, "That bot is being removed");
  const dir = path.join(account.bots, id);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    own(dir, account);
  }
  return dir;
}

/** Secrets for one command (the API's run_with_secrets): checked, and only ever in the child's environment. */
function execEnv(raw, base) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "env must be an object");
  const entries = Object.entries(raw);
  if (entries.length > 20) throw new HttpError(400, "Too many variables");
  for (const [name, value] of entries) {
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(name) || typeof value !== "string" || value.length > 16_384) throw new HttpError(400, `Bad variable ${name}`);
    if (name in base || /^(?:LD_|BASH_|DYLD_)|^(?:ENV|IFS|PS4|SHELLOPTS|BASHOPTS|PROMPT_COMMAND|SHELL)$/.test(name)) throw new HttpError(400, `${name} can't be set for a command`);
  }
  return Object.fromEntries(entries);
}

function agentEnv(account, extra = {}) {
  const cache = account.cache;
  return {
    PATH: `${path.join(account.home, ".local", "bin")}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    HOME: account.home,
    USER: account.name,
    LOGNAME: account.name,
    LANG: "C.UTF-8",
    TERM: "dumb",
    CI: "1",
    GIT_TERMINAL_PROMPT: "0",
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    XDG_CACHE_HOME: cache,
    BUN_INSTALL_CACHE_DIR: path.join(cache, "bun"),
    npm_config_cache: path.join(cache, "npm"),
    npm_config_store_dir: path.join(cache, "pnpm"),
    YARN_CACHE_FOLDER: path.join(cache, "yarn"),
    PIP_CACHE_DIR: path.join(cache, "pip"),
    UV_CACHE_DIR: path.join(cache, "uv"),
    NEXT_TELEMETRY_DISABLED: "1",
    DO_NOT_TRACK: "1",

    CLAUDE_CONFIG_DIR: account.claude,
    CODEX_HOME: account.codex,
    // The person's own clock, so a site, `date` or a file's time reads as it does on their phone. A browser,
    // screen or command keeps the zone it started with.
    ...(account.timezone ? { TZ: account.timezone } : {}),
    ...extra,
  };
}

export function capOutput(text, limit = MAX_OUTPUT) {
  if (text.length <= limit) return { text, truncated: false };
  const head = Math.floor(limit / 4);
  const tail = limit - head;
  const dropped = text.length - head - tail;
  return {
    text: `${text.slice(0, head)}\n\n[… ${dropped} characters omitted …]\n\n${text.slice(-tail)}`,
    truncated: true,
  };
}

export function runAsUser(account, argv, { cwd, timeoutMs, env, onChunk, onStdout, input, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: agentEnv(account, env),
      ...asUser(account),
      detached: true,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (input !== undefined) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    }
    const chunks = [];
    let size = 0;
    const collect = (chunk) => {
      if (size < MAX_OUTPUT * 4) chunks.push(chunk);
      size += chunk.length;
      onChunk?.(chunk);
    };
    child.stdout.on("data", onStdout ?? collect);
    child.stderr.on("data", collect);

    let timedOut = false;
    const killGroup = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    const onAbort = () => killGroup();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const { text, truncated } = capOutput(Buffer.concat(chunks).toString("utf8"));
      resolve({
        exitCode: code ?? (exitSignal ? 128 : 1),
        signal: exitSignal ?? null,
        output: text,
        truncated,
        timedOut,
      });
    });
  });
}

function readFile(account, relative) {
  const { fd, real } = openInsideHome(relative, account.home, forbiddenIn(account));
  try {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) {
      const dir = fs.existsSync(`/proc/self/fd/${fd}`) ? `/proc/self/fd/${fd}` : real;
      const names = fs.readdirSync(dir).sort();
      return { directory: names, entries: names.map((name) => dirEntry(dir, name)) };
    }
    if (!stat.isFile()) throw new HttpError(400, "That isn't a file");
    if (stat.size > MAX_FILE_BYTES) throw new HttpError(413, "File is larger than 1 MB");
    const buffer = fs.readFileSync(fd);
    if (buffer.includes(0)) return { binary: true, size: stat.size };
    return { content: buffer.toString("utf8"), size: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

/** A link is described as itself, never followed, so a listing can't reach outside the home. */
function dirEntry(dir, name) {
  try {
    const stat = fs.lstatSync(path.join(dir, name));
    return { name, dir: stat.isDirectory(), size: stat.isFile() ? stat.size : 0, modified: stat.mtime.toISOString() };
  } catch {
    return { name, dir: false, size: 0, modified: null };
  }
}

export function sendRawFile(response, account, relative) {
  const { fd } = openInsideHome(relative, account.home, forbiddenIn(account));
  let size;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new HttpError(400, "That's a folder, not a file");
    if (stat.size > MAX_SHARE_BYTES) throw new HttpError(413, `File is larger than ${MAX_SHARE_BYTES / 1024 / 1024} MB`);
    size = stat.size;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": size });
  if (size === 0) {
    fs.closeSync(fd);
    response.end();
    return STREAMED;
  }
  // Only the bytes fstat counted, so a file growing meanwhile can't overrun Content-Length; one that
  // shrinks drops the connection, or the reader would wait for bytes that never come.
  const file = fs.createReadStream(null, { fd, start: 0, end: size - 1 });
  file.on("end", () => {
    if (file.bytesRead !== size) response.destroy();
  });
  pipeline(file, response, (error) => {
    if (error) response.destroy();
  });
  return STREAMED;
}

async function uploadFile(request, account, relative) {
  const full = writableInsideHome(relative, account.home, forbiddenIn(account));
  const data = await readBytes(request, MAX_UPLOAD_BYTES);
  await fileJob(account, { op: "write", path: full, content: data.toString("base64"), encoding: "base64" });
  return { ok: true, size: data.length };
}

const PREVIEW_MS = 30_000;

async function imagePreview(account, relative, mediaType) {
  const { fd, real } = openInsideHome(relative, account.home, forbiddenIn(account));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new HttpError(400, "That's a folder, not a file");
    if (stat.size > MAX_UPLOAD_BYTES) throw new HttpError(413, "That picture is too large to preview");
  } finally {
    fs.closeSync(fd);
  }
  const dir = path.join(account.run, "preview");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  own(dir, account);
  const out = path.join(dir, `${randomBytes(6).toString("hex")}.jpg`);
  const argv = previewArgv(real, mediaType, out);
  if (!argv) throw new HttpError(400, "Only JPEG, PNG, WebP, GIF and BMP pictures have a preview");
  try {
    const result = await runAsUser(account, argv, { cwd: account.home, timeoutMs: PREVIEW_MS });
    if (result.exitCode !== 0 || !fs.existsSync(out)) throw new HttpError(422, `The picture couldn't be read: ${result.output.trim().slice(-200) || `convert exited ${result.exitCode}`}`);
    const data = fs.readFileSync(out);
    return { ok: true, mediaType: "image/jpeg", data: data.toString("base64"), size: data.length };
  } finally {
    fs.rmSync(out, { force: true });
  }
}

function writeFile(account, relative, content) {
  if (typeof content !== "string") throw new HttpError(400, "Content must be a string");
  if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
    throw new HttpError(413, "Content is larger than 1 MB");
  }

  return fileJob(account, { op: "write", path: writableInsideHome(relative, account.home, forbiddenIn(account)), content });
}

function deleteFile(account, relative) {
  const full = writableInsideHome(relative, account.home, forbiddenIn(account));
  if (full === account.home || full === account.bots) throw new HttpError(400, "Refusing to delete that folder");
  return fileJob(account, { op: "delete", path: full });
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

const MAX_SKILL_BODY_BYTES = 40 * 1024 * 1024;
const MAX_SKILL_BYTES = 25 * 1024 * 1024;
const MAX_SKILL_FILES = 250;

export function skillPath(given) {
  if (typeof given !== "string") return null;
  const parts = given.split("/").filter((part) => part && part !== ".");
  if (!parts.length || parts.some((part) => part === ".." || part.startsWith(".") || part.includes("\\") || /[\u0000-\u001f]/.test(part))) return null;
  const clean = parts.join("/");
  return clean.length <= 255 ? clean : null;
}

function libraryOf(account) {
  if (!account.library) throw new HttpError(503, "No skills folder on this box");
  return accounts.makeLibrary(account);
}

function listSkillFiles(account) {
  try {
    return { skills: fs.readdirSync(libraryOf(account)).filter((name) => SLUG.test(name)).sort() };
  } catch {
    return { skills: [] };
  }
}

/** Writes a whole skill folder next to the old one, then swaps it in, so a bot never reads half of it. */
async function writeSkillFolder(account, slug, files) {
  if (!SLUG.test(slug)) throw new HttpError(400, "Bad skill slug");
  if (!Array.isArray(files) || !files.length || files.length > MAX_SKILL_FILES) throw new HttpError(400, "Bad skill files");
  const decoded = [];
  let total = 0;
  const seen = new Set();
  for (const file of files) {
    const clean = skillPath(file?.path);
    if (!clean || seen.has(clean) || typeof file.data !== "string") throw new HttpError(400, `Bad skill file ${String(file?.path ?? "")}`);
    seen.add(clean);
    const data = Buffer.from(file.data, "base64");
    total += data.byteLength;
    if (total > MAX_SKILL_BYTES) throw new HttpError(413, "Skill is too large");
    decoded.push({ path: clean, data, executable: Boolean(file.executable) });
  }
  if (!seen.has("SKILL.md")) throw new HttpError(400, "A skill needs SKILL.md");
  const library = libraryOf(account);
  const target = path.join(library, slug);
  const tmp = path.join(library, `.${slug}.${randomBytes(4).toString("hex")}.tmp`);
  return oneSkillChange(target, async () => {
    try {
      await fs.promises.mkdir(tmp, { mode: 0o755 });
      for (const file of decoded) {
        const full = path.join(tmp, file.path);
        if (!full.startsWith(tmp + path.sep)) throw new HttpError(400, "Bad skill file path");
        await fs.promises.mkdir(path.dirname(full), { recursive: true, mode: 0o755 });
        await fs.promises.writeFile(full, file.data, { mode: file.executable ? 0o755 : 0o644 });
      }
      const old = fs.existsSync(target) ? `${tmp}.old` : null;
      if (old) await fs.promises.rename(target, old);
      await fs.promises.rename(tmp, target);
      if (old) await fs.promises.rm(old, { recursive: true, force: true });
    } catch (error) {
      await fs.promises.rm(tmp, { recursive: true, force: true });
      throw error;
    }
    return { ok: true };
  });
}

function deleteSkillFolder(account, slug) {
  if (!SLUG.test(slug)) throw new HttpError(400, "Bad skill slug");
  const target = path.join(libraryOf(account), slug);
  return oneSkillChange(target, async () => {
    await fs.promises.rm(target, { recursive: true, force: true });
    return { ok: true };
  });
}

const skillChanges = new Map();

/** Other requests run between a swap's steps, so changes to one skill folder go one at a time, in order. */
function oneSkillChange(target, change) {
  const run = (skillChanges.get(target) ?? Promise.resolve()).then(change);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  skillChanges.set(target, settled);
  void settled.then(() => {
    if (skillChanges.get(target) === settled) skillChanges.delete(target);
  });
  return run;
}

function claudeAuth(account, { fresh = false } = {}) {
  return authStatus({ env: agentEnv(account), ...asUser(account), key: account.id, fresh });
}

const signIns = new Map();

function signInKey(account, engine) {
  return `${account.id}:${engine}`;
}

const SIGN_IN_CODE = /^[\x21-\x7e]{4,512}$/;

function cancelSignIns(account = null) {
  for (const [key, job] of [...signIns]) {
    if (account && !key.startsWith(`${account.id}:`)) continue;
    job.cancel();
    signIns.delete(key);
  }
}

async function signedIn(account, engine) {
  const yes = engine === "claude" && (await claudeAuth(account, { fresh: true })).loggedIn === true;
  if (yes) modelLists.forget(`${account.id}:`);
  return yes;
}

async function claudeSignIn(account, engine) {
  const argv = signInArgv(engine, ENGINE_BINS);

  const { default: pty } = await import("node-pty");
  const env = agentEnv(account, { TERM: "xterm-256color", COLORTERM: "truecolor", BROWSER: "/bin/true" });

  delete env.CI;
  return new SignInJob({
    engine,
    spawn: () =>
      pty.spawn(argv[0], argv.slice(1), {
        name: "xterm-256color",
        cols: SIGN_IN_COLS,
        rows: SIGN_IN_ROWS,
        cwd: account.home,
        ...asUser(account),
        env,
      }),
    confirm: () => signedIn(account, engine),
  });
}

function codexOptions(account) {
  return { cwd: account.home, env: agentEnv(account), ...asUser(account) };
}

async function startSignIn(account, engine) {
  dropSignIn(account, engine);
  const key = signInKey(account, engine);
  const job = engine === "codex"
    ? new CodexSignIn(codexOptions(account), () => modelLists.forget(`${account.id}:`))
    : await claudeSignIn(account, engine);
  signIns.set(key, job);
  job.start();

  const sweep = setTimeout(() => {
    if (signIns.get(key) === job) signIns.delete(key);
  }, SIGN_IN_KEEP_MS + job.timeoutMs);
  if (typeof sweep.unref === "function") sweep.unref();
  return job;
}

async function signInRoute(request, parts, account) {
  const engine = parts[1];
  if (!Object.hasOwn(ENGINES, engine)) throw new HttpError(404, "No such engine");
  const action = parts[3];
  const job = signIns.get(signInKey(account, engine));
  if (request.method === "GET" && !action) return { signIn: job ? job.view() : null };
  if (request.method === "POST" && !action) return { signIn: (await startSignIn(account, engine)).view() };
  if (request.method === "POST" && action === "code") {
    const body = await readJson(request);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!SIGN_IN_CODE.test(code)) throw new HttpError(400, "That doesn't look like the code from the sign-in page");
    if (!needsCode(engine)) throw new HttpError(400, "This sign-in doesn't take a code");
    if (!job || job.state !== "waiting") throw new HttpError(409, "No sign-in is waiting for a code");
    job.write(code);
    return { signIn: job.view() };
  }
  if (request.method === "DELETE" && !action) {
    dropSignIn(account, engine);
    return { ok: true };
  }
  throw new HttpError(404, "Not found");
}

function dropSignIn(account, engine) {
  const key = signInKey(account, engine);
  const job = signIns.get(key);
  if (!job) return;
  job.cancel();
  signIns.delete(key);
}

// One screen per bot of each person: its own display, its own runtime dir (the X cookie and the VNC
// socket, the person's alone) and its own Chrome, so bots work side by side instead of taking turns.
const screens = new Map();
const connections = new Map();

const screenKey = (account, bot) => `${account.id ?? ""}\n${bot}`;
const deletingBots = new Set();
const botJobs = new Set();

function screenBusy(screen) {
  return [...botJobs].some((job) => job.key === screen.key && job.screen);
}

function trackJob(job) {
  botJobs.add(job);
  return job.done.finally(() => botJobs.delete(job));
}

function botWork(account, bot, run, { stop = new AbortController(), screen = true } = {}) {
  const key = screenKey(account, bot);
  if (deletingBots.has(key)) throw new HttpError(409, "That bot is being removed");
  return trackJob({ key, stop, screen, done: run(stop) });
}

function stopScreenProcess(key, child, display) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  const done = new Promise((resolve) => {
    const force = setTimeout(() => killTree(child, "SIGKILL"), EXIT_GRACE_MS);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    killTree(child, "SIGTERM");
  });
  void trackJob({ key, done, stopping: true, display });
}

export function desktopSize(body) {
  const width = Math.min(Math.max(Math.floor(Number(body.width)) || 1280, 640), 4096);
  const height = Math.min(Math.max(Math.floor(Number(body.height)) || 800, 480), 4096);
  return { width, height };
}

export function freeDisplay(used, first = DESKTOP_DISPLAY) {
  let display = first;
  while (used.has(display)) display += 1;
  return display;
}

export function screenToStop(running, cap, viewers, busy = () => false) {
  if (running.length < cap) return undefined;
  return running.filter((screen) => screen.ready !== false && screen.control.holder === "free" && !busy(screen) && viewers(screen) === 0).sort((a, b) => a.used - b.used)[0] ?? null;
}

export function screenForSpace(running, user, perPerson, total, viewers, busy) {
  const own = running.filter((screen) => screen.user === user);
  if (own.length >= perPerson) return screenToStop(own, perPerson, viewers, busy);
  return screenToStop(running, total, viewers, busy);
}

function usingScreen(screen) {
  const recording = recordings.get(screen.key);
  return screenBusy(screen) || Boolean(recording && !recording.ended);
}

function screensOf(account) {
  return [...screens.values()].filter((screen) => screen.user === account.id);
}

function screenOf(account, bot) {
  return screens.get(screenKey(account, bot)) ?? null;
}

function vncSocketPath(screen) {
  return path.join(screen.run, "vnc.sock");
}

function displayEnv(screen) {
  return { DISPLAY: `:${screen.display}`, XAUTHORITY: path.join(screen.run, "Xauthority") };
}

// Run as the person, never as root: these are paths in their home, theirs to point anywhere.
const PREPARE_SCREEN = 'mkdir -p -m 700 "$1" && if [ -n "$4" ] && [ ! -e "$3" ] && [ -d "$2" ]; then mkdir -p "$(dirname "$3")" && mv "$2" "$3"; fi';

/**
 * Makes a bot's screen's runtime dir, and answers its Chrome profile; the profile from before each
 * bot had its own becomes the primary bot's, sign-ins and all.
 */
async function prepareScreen(account, bot, run, primary) {
  const key = screenKey(account, bot);
  const stopping = [...botJobs].filter((job) => job.key === key && job.stopping);
  if (stopping.length) await Promise.all(stopping.map((job) => job.done));
  const profile = path.join(account.browsers, bot);
  const done = await runAsUser(account, ["sh", "-c", PREPARE_SCREEN, "sh", run, account.browser, profile, primary ? "1" : ""], { cwd: account.home, timeoutMs: 10_000 });
  if (done.exitCode !== 0) throw new HttpError(500, `The screen couldn't be set up: ${done.output.trim().slice(-300)}`);
  return profile;
}

function connectVnc(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: socketPath });
    socket.once("connect", () => {
      socket.removeAllListeners("error");
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

function viewersOf(account, bot) {
  let n = 0;
  for (const connection of connections.values()) if (connection.user === account.id && (bot === undefined || connection.bot === bot)) n += 1;
  return n;
}

function screenStatus(account, bot) {
  const screen = screenOf(account, bot);
  return {
    bot,
    running: Boolean(screen),
    ready: Boolean(screen?.ready),
    width: screen?.width ?? null,
    height: screen?.height ?? null,
    viewers: viewersOf(account, bot),
    control: screen?.control.holder ?? "free",
  };
}

function listScreens(account) {
  return { screens: screensOf(account).map((screen) => screenStatus(account, screen.bot)) };
}

/** While the bots hold the screen, the person's viewers are shown it and nothing they do reaches it, whatever their page sends. */
async function applyViewerInput(account, screen) {
  const accept = screen.control.holder === "bots" ? 0 : 1;
  if (screen.viewerInput === accept) return;
  screen.viewerInput = accept;
  const results = await Promise.all(
    VIEWER_INPUT.map((name) => runAsUser(account, ["vncconfig", "-set", `${name}=${accept}`], { cwd: account.home, timeoutMs: VNCCONFIG_MS, env: displayEnv(screen) }).catch((error) => ({ exitCode: 1, output: error.message }))),
  );
  const failed = results.find((result) => result.exitCode !== 0);
  if (failed) {
    screen.viewerInput = null;
    console.warn(`[box] couldn't ${accept ? "give back" : "hold"} the viewers' input: ${failed.output.trim().slice(0, 200)}`);
  }
}

/** A button a bot pressed and never let go of would stay down on the person's screen: let it go. */
async function releaseButton(account, screen) {
  if (!screen.buttonDown) return;
  screen.buttonDown = false;
  await runAsUser(account, ["xdotool", "mouseup", "1"], { cwd: account.home, timeoutMs: STEP_TIMEOUT_MS, env: displayEnv(screen) }).catch(() => undefined);
}

async function changeControl(account, screen, holder, by = null) {
  if (screen.control.holder !== holder && holder !== "bots") await releaseButton(account, screen);
  if (screen.botsHold) clearTimeout(screen.botsHold);
  screen.botsHold = null;
  if (holder === "bots") {
    screen.botsHold = setTimeout(() => {
      if (screens.get(screen.key) === screen && screen.control.holder === "bots") void changeControl(account, screen, "free");
    }, BOTS_HOLD_MS);
    screen.botsHold.unref?.();
  }
  if (screen.control.holder !== holder) screen.control = { holder, by, since: new Date().toISOString() };
  await applyViewerInput(account, screen);
}

async function setDesktopControl(account, bot, body) {
  let next;
  try {
    next = controlTransition(screenOf(account, bot)?.control.holder ?? "free", body);
  } catch (error) {
    throw new HttpError(error.status ?? 400, error.message);
  }
  const screen = screenOf(account, bot);
  if (!screen) throw new HttpError(404, "That screen isn't running");
  await screen.readyPromise;
  if (next) await changeControl(account, screen, next);
  return screenStatus(account, bot);
}

let systemBus = null;

function ensureSystemBus() {
  if (systemBus && systemBus.exitCode === null) return;
  if (process.getuid?.() !== 0) return;
  const runDir = "/run/dbus";
  try {
    fs.mkdirSync(runDir, { recursive: true });
    fs.rmSync(path.join(runDir, "pid"), { force: true });
  } catch (error) {
    console.warn(`[box] could not prepare ${runDir}: ${error.message}`);
    return;
  }
  const child = spawn("dbus-daemon", ["--system", "--nofork", "--nopidfile"], { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  child.stderr.on("data", (chunk) => {
    log = (log + chunk.toString("utf8")).slice(-1000);
  });
  child.on("error", (error) => console.warn(`[box] system bus didn't start: ${error.message}`));
  child.on("exit", (code, signal) => {
    if (systemBus === child) systemBus = null;
    console.warn(`[box] system bus exited (${signal ?? code}): ${log.trim().slice(-300)}`);
  });
  systemBus = child;
}

async function ensureDesktop(account, bot, body = {}, openHome = true) {
  const running = screenOf(account, bot);
  if (running) {
    await running.readyPromise;
    return screenStatus(account, bot);
  }
  const run = path.join(account.run, "screens", bot);
  fs.mkdirSync(account.run, { recursive: true, mode: 0o700 });
  own(account.run, account);
  const profile = await botWork(account, bot, () => prepareScreen(account, bot, run, body.primary === true));
  if (deletingBots.has(screenKey(account, bot))) throw new HttpError(409, "That bot is being removed");
  // Another request may have started it while that ran; from here to `screens.set` nothing waits.
  const started = screenOf(account, bot);
  if (started) {
    await started.readyPromise;
    return screenStatus(account, bot);
  }
  const stop = screenForSpace([...screens.values()], account.id, SCREENS_PER_PERSON, SCREENS_TOTAL, (screen) => viewersOf({ id: screen.user }, screen.bot), usingScreen);
  if (stop === null) throw new HttpError(429, "All available screens are in use. Try again when a bot finishes.", "screens_full");
  if (stop) stopDesktop({ id: stop.user }, stop.bot);
  const { width, height } = desktopSize(body);
  const used = new Set([...screens.values()].map((screen) => screen.display));
  for (const job of botJobs) if (job.display !== undefined) used.add(job.display);
  const display = freeDisplay(used);
  ensureSystemBus();
  const child = spawn("bash", [DESKTOP_SCRIPT], {
    cwd: account.home,
    env: agentEnv(account, {
      DISPLAY: `:${display}`,
      DESKTOP_WIDTH: String(width),
      DESKTOP_HEIGHT: String(height),
      XDG_RUNTIME_DIR: run,
      XDG_CONFIG_HOME: path.join(account.home, ".config"),
      XDG_DATA_HOME: path.join(account.home, ".local", "share"),
      // A Chrome the person opens on this screen is the bot's, so it has the bot's sign-ins.
      GOND_BROWSER_PROFILE: profile,
    }),
    ...asUser(account),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const screen = {
    key: screenKey(account, bot),
    user: account.id,
    bot,
    display,
    run,
    profile,
    child,
    width,
    height,
    ready: false,
    idle: null,
    used: Date.now(),
    readyPromise: null,
    control: { holder: "free", by: null, since: new Date().toISOString() },
    botsHold: null,
    viewerInput: 1,
    lastShot: 0,
    browserReady: null,
  };
  screens.set(screen.key, screen);
  let log = "";
  const collect = (chunk) => {
    log = (log + chunk.toString("utf8")).slice(-4000);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.on("exit", (code, signal) => {
    const unexpected = screens.get(screen.key) === screen;
    if (unexpected) {
      recordings.forget(screen.key);
      screens.delete(screen.key);
      browsers.close(account.id, bot);
      for (const connection of connections.values()) if (connection.user === account.id && connection.bot === bot) closeConnection(connection.id);
      console.warn(`[box] ${account.name}'s screen for ${bot} exited (${signal ?? code}): ${log.trim().slice(-500)}`);
    }
    if (screen.idle) clearTimeout(screen.idle);
    if (screen.botsHold) clearTimeout(screen.botsHold);
  });
  child.on("error", (error) => console.error(`[box] ${account.name}'s screen for ${bot} failed to start`, error));

  screen.readyPromise = (async () => {
    const deadline = Date.now() + DESKTOP_START_MS;
    while (Date.now() < deadline) {
      if (screens.get(screen.key) !== screen) throw new HttpError(502, `The screen didn't start: ${log.trim().slice(-300) || "no output"}`);
      try {
        const probe = await connectVnc(vncSocketPath(screen));
        probe.destroy();
        if (screens.get(screen.key) !== screen) continue;
        screen.ready = true;
        touchDesktop(account, bot);
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (screens.get(screen.key) === screen) stopDesktop(account, bot);
    throw new HttpError(504, "The screen didn't start in time");
  })();
  await screen.readyPromise;
  if (openHome) screen.browserReady = browsers.open(account, bot, homeUrl(lookOf(body))).catch((error) => console.warn(`[box] ${account.name}'s browser for ${bot} didn't open: ${error.message}`));
  return screenStatus(account, bot);
}

/** Waits for a fresh screen's browser to be up and drawn, so a desktop screenshot never comes before the window does. */
async function browserShown(account, screen) {
  if (!screen.browserReady) return;
  const deadline = Date.now() + BROWSER_SHOWN_MS;
  let timer;
  await Promise.race([screen.browserReady, new Promise((resolve) => (timer = setTimeout(resolve, BROWSER_SHOWN_MS)))]);
  clearTimeout(timer);
  // Chrome answers before its window is mapped, and the window manager then maximizes it: wait for one size twice running.
  let last = null;
  while (Date.now() < deadline) {
    if (screens.get(screen.key) !== screen) throw new HttpError(409, "The screen was turned off");
    const found = await runAsUser(account, ["xdotool", "search", "--onlyvisible", "--class", "google-chrome|chromium", "getwindowgeometry", "%@"], { cwd: account.home, timeoutMs: 2_000, env: displayEnv(screen) }).catch(() => ({ exitCode: 1, output: "" }));
    const now = found.exitCode === 0 ? found.output.trim() : null;
    if (now && now === last) break;
    last = now;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  screen.browserReady = null;
}

function touchDesktop(account, bot) {
  const screen = screenOf(account, bot);
  if (!screen) return;
  screen.used = Date.now();
  if (screen.idle) clearTimeout(screen.idle);
  screen.idle = null;
  if (viewersOf(account, bot) === 0) screen.idle = setTimeout(() => {
    if (usingScreen(screen)) touchDesktop(account, bot);
    else stopDesktop(account, bot);
  }, DESKTOP_IDLE_MS);
}

/**
 * Stops a bot's screen and its browser, or every screen of the person's without a bot. `suspend`
 * is the box going down: a recording on the screen is kept to finish once it is back.
 */
function stopDesktop(account, bot, { suspend = false } = {}) {
  if (bot === undefined) {
    for (const screen of screensOf(account)) stopDesktop(account, screen.bot, { suspend });
    browsers.close(account.id);
    return { ok: true };
  }
  const current = screenOf(account, bot);
  if (suspend) recordings.suspend(screenKey(account, bot));
  else recordings.forget(screenKey(account, bot));
  screens.delete(screenKey(account, bot));
  browsers.close(account.id, bot);
  for (const connection of connections.values()) if (connection.user === account.id && connection.bot === bot) closeConnection(connection.id);
  if (!current) return { ok: true };
  if (current.idle) clearTimeout(current.idle);
  if (current.botsHold) clearTimeout(current.botsHold);
  stopScreenProcess(current.key, current.child, current.display);
  return { ok: true };
}

async function createConnection(account, bot, body) {
  if (viewersOf(account) >= MAX_DESKTOP_CONNECTIONS) {
    throw new HttpError(429, `At most ${MAX_DESKTOP_CONNECTIONS} screen viewers at once`);
  }
  await ensureDesktop(account, bot, body, body.preview !== true);
  const screen = screenOf(account, bot);
  if (!screen) throw new HttpError(409, "The screen was turned off");
  let socket;
  try {
    socket = await connectVnc(vncSocketPath(screen));
  } catch (error) {
    throw new HttpError(502, `Could not reach the screen's VNC server: ${error.message}`);
  }
  const id = randomBytes(8).toString("hex");
  if (screenOf(account, bot) !== screen) {
    socket.destroy();
    throw new HttpError(409, "The screen was turned off");
  }
  // Every viewer's input is read from its first byte, so a recording started later still knows where each message begins.
  const connection = { id, user: account.id, bot, socket, response: null, claim: null, rfb: createRfbReader(), tracker: createInputTracker() };
  socket.pause();
  socket.on("error", () => closeConnection(id));
  socket.on("close", () => closeConnection(id));
  connection.claim = setTimeout(() => closeConnection(id), CONNECTION_CLAIM_MS);
  connections.set(id, connection);
  touchDesktop(account, bot);
  recordings.viewersChanged(screenKey(account, bot));
  return { id, width: screen?.width ?? null, height: screen?.height ?? null };
}

function existingConnection(account, bot, id) {
  const connection = connections.get(id);
  if (!connection || connection.user !== account.id || connection.bot !== bot) throw new HttpError(404, "No such screen connection");
  return connection;
}

function closeConnection(id) {
  const connection = connections.get(id);
  if (!connection) return { ok: true };
  connections.delete(id);
  if (connection.claim) clearTimeout(connection.claim);
  connection.socket.destroy();
  connection.response?.end();
  connection.response = null;
  const account = accounts.get(connection.user);
  if (account) touchDesktop(account, connection.bot);
  recordings.viewersChanged(screenKey({ id: connection.user }, connection.bot));
  return { ok: true };
}

function stopAllDesktops({ suspend = false } = {}) {
  for (const screen of [...screens.values()]) {
    const account = accounts.get(screen.user);
    if (account) stopDesktop(account, screen.bot, { suspend });
    else screens.delete(screen.key);
  }
  for (const connection of [...connections.values()]) closeConnection(connection.id);
  browsers.closeAll();
}

/**
 * Streams VNC bytes to one viewer as base64 server-sent events. Nothing is
 * replayed: a VNC connection is one stateful conversation, so when the
 * stream ends the connection ends with it.
 */
function streamConnection(request, response, connection) {
  if (connection.response) throw new HttpError(409, "That connection already has a viewer");
  if (connection.claim) clearTimeout(connection.claim);
  connection.claim = null;
  connection.response = response;
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.write(": connected\n\n");
  const { socket } = connection;
  socket.on("data", (chunk) => {
    if (!response.write(`data: ${chunk.toString("base64")}\n\n`)) socket.pause();
  });
  response.on("drain", () => socket.resume());
  const keepalive = setInterval(() => response.write(": ping\n\n"), SSE_KEEPALIVE_MS);
  request.on("close", () => {
    clearInterval(keepalive);
    closeConnection(connection.id);
  });
  socket.resume();
}

function teachInput(account, bot, connection, bytes) {
  const wasLost = connection.rfb.lost;
  const events = connection.rfb.feed(bytes);
  if (connection.rfb.lost && !wasLost) console.warn(`[box] lost track of a viewer's input on ${account.name}'s screen for ${bot}`);
  const key = screenKey(account, bot);
  if (!events.length || !recordings.active(key)) return;
  if (screenOf(account, bot)?.control.holder === "bots") return;
  for (const event of events) {
    for (const out of connection.tracker.feed(event)) void recordings.desktopInput(key, out).catch((error) => console.warn(`[box] a recorded step failed: ${error.message}`));
  }
}

/** What the viewers had typed and not yet finished, so Done keeps the last words. */
async function flushTyping(account, bot) {
  const key = screenKey(account, bot);
  for (const connection of connections.values()) {
    if (connection.user !== account.id || connection.bot !== bot) continue;
    for (const out of connection.tracker.flush()) await recordings.desktopInput(key, out).catch(() => null);
  }
}

/**
 * "Show me how" on one bot's screen: start (POST), read (GET, by id, from
 * disk after a restart), its live steps (stream), pause, resume, finish,
 * its screenshots (frames/:n) and discard (DELETE). The API holds the
 * screen for the person while it records; this only records.
 */
async function recordingRoute(request, response, account, bot, rest) {
  const key = screenKey(account, bot);
  const url = new URL(request.url, "http://box");
  const id = url.searchParams.get("id") ?? "";
  const live = () => {
    const status = recordings.get(key);
    return status && (!id || status.id === id) ? status : null;
  };
  if (rest.length === 0 && request.method === "POST") {
    const body = await readJson(request);
    if (typeof body.id !== "string" || !RECORDING_ID.test(body.id)) throw new HttpError(400, "Bad recording id");
    await ensureDesktop(account, bot, body);
    const screen = screenOf(account, bot);
    if (!screen) throw new HttpError(502, "The screen isn't running");
    await browserShown(account, screen);
    if (screens.get(key) !== screen) throw new HttpError(409, "The screen was turned off");
    try {
      return await recordings.start({ key, user: account.id, bot, id: body.id, replace: body.replace === true });
    } catch (error) {
      if (error.status === 409) throw new HttpError(409, error.message, "recording_busy");
      throw error;
    }
  }
  if (rest.length === 0 && request.method === "GET") {
    const status = live() ?? (id ? recordings.fromDisk(account.id, id) : null);
    if (!status) throw new HttpError(404, "No such recording");
    return status;
  }
  if (rest.length === 0 && request.method === "DELETE") {
    if (live()) recordings.discard(key);
    if (id) recordings.removeFromDisk(account.id, id);
    return { ok: true };
  }
  if (rest[0] === "stream" && request.method === "GET") {
    const status = live();
    if (!status) throw new HttpError(404, "No such recording");
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    const send = (event) => response.write(`data: ${JSON.stringify(event)}\n\n`);
    send({ type: "snapshot", recording: status });
    const stop = recordings.listen(key, send);
    const keepalive = setInterval(() => response.write(": ping\n\n"), SSE_KEEPALIVE_MS);
    request.on("close", () => {
      clearInterval(keepalive);
      stop?.();
    });
    return STREAMED;
  }
  if ((rest[0] === "pause" || rest[0] === "resume" || rest[0] === "finish") && request.method === "POST") {
    if (!live()) {
      const saved = rest[0] === "finish" && id ? recordings.fromDisk(account.id, id) : null;
      if (saved) return saved;
      throw new HttpError(404, "No such recording");
    }
    if (rest[0] === "pause") return recordings.pause(key);
    if (rest[0] === "resume") return recordings.resume(key);
    await flushTyping(account, bot);
    return recordings.finish(key);
  }
  if (rest[0] === "frames" && rest.length === 2 && request.method === "GET") {
    const file = recordings.framePath(account.id, id, Number(rest[1]));
    if (!file || !fs.existsSync(file)) throw new HttpError(404, "No such picture");
    const jpeg = fs.readFileSync(file);
    response.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": jpeg.length });
    response.end(jpeg);
    return STREAMED;
  }
  throw new HttpError(404, "Not found");
}

async function desktopRoute(request, response, parts, account) {
  if (parts.length === 1) {
    if (request.method === "GET") return listScreens(account);
    if (request.method === "DELETE") return stopDesktop(account);
    throw new HttpError(404, "Not found");
  }
  const bot = parts[1];
  if (!ID.test(bot)) throw new HttpError(404, "Not found");
  if (parts.length === 2) {
    if (request.method === "GET") return screenStatus(account, bot);
    if (request.method === "POST") return ensureDesktop(account, bot, await readJson(request));
    if (request.method === "DELETE") return stopDesktop(account, bot);
    throw new HttpError(404, "Not found");
  }
  if (parts[2] === "recording") return recordingRoute(request, response, account, bot, parts.slice(3));
  if (parts.length === 3 && parts[2] === "control") {
    if (request.method === "POST") return setDesktopControl(account, bot, await readJson(request));
    throw new HttpError(404, "Not found");
  }
  if (parts[2] !== "connections") throw new HttpError(404, "Not found");
  const id = parts[3];
  const action = parts[4];
  if (request.method === "POST" && !id) {
    const body = await readJson(request);
    return botWork(account, bot, () => createConnection(account, bot, body));
  }
  if (!id) throw new HttpError(404, "Not found");
  const connection = existingConnection(account, bot, id);
  if (request.method === "DELETE" && !action) return closeConnection(id);
  if (request.method === "GET" && action === "stream") {
    streamConnection(request, response, connection);
    return STREAMED;
  }
  if (request.method === "POST" && action === "input") {
    let bytes;
    if (request.headers["content-type"]?.split(";")[0].trim() === "application/octet-stream") {
      bytes = await readBytes(request, MAX_BODY_BYTES);
    } else {
      const body = await readJson(request);
      if (typeof body.data !== "string") throw new HttpError(400, "Missing data");
      bytes = Buffer.from(body.data, "base64");
    }
    connection.socket.write(bytes);
    teachInput(account, bot, connection, bytes);
    return { ok: true };
  }
  throw new HttpError(404, "Not found");
}

/**
 * Reads a file the person's process just wrote in their runtime dir, as root: never through a link
 * (theirs to plant), never a FIFO, nothing over `maxBytes`. `misplaced` when the folder itself has
 * moved under a link; otherwise `data` is null when there is nothing fit to read.
 */
export function readPlacedFile(dir, name, maxBytes = Infinity) {
  if (fs.realpathSync(dir) !== path.resolve(dir)) return { misplaced: true, data: null };
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(path.join(dir, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return { misplaced: false, data: null };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return { misplaced: false, data: null };
    return { misplaced: false, data: fs.readFileSync(fd) };
  } finally {
    fs.closeSync(fd);
  }
}

/** A teaching frame's JPEG, or nothing, a misplaced folder included: a frame is skipped, never an error. */
function readFrame(dir, name) {
  const { data } = readPlacedFile(dir, name, MAX_FRAME_BYTES);
  return data?.[0] === 0xff && data[1] === 0xd8 ? data : null;
}

async function takeScreenshot(account, desktop, signal, full) {
  const gap = desktop.lastShot + SCREENSHOT_GAP_MS - Date.now();
  if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
  if (signal.aborted) throw new HttpError(499, "The request was closed");
  desktop.lastShot = Date.now();
  const { width, height, argv } = desktopShot(desktop, full);
  const limit = width * height * 4 + 65536;
  const chunks = [];
  let bytes = 0;
  const result = await runAsUser(account, argv, {
    cwd: account.home, timeoutMs: SCREENSHOT_MS, env: displayEnv(desktop), signal,
    onStdout(chunk) {
      bytes += chunk.length;
      if (bytes <= limit) chunks.push(chunk);
    },
  });
  if (signal.aborted) throw new HttpError(499, "The request was closed");
  const image = bytes <= limit ? Buffer.concat(chunks) : null;
  const measured = pngSize(image);
  if (result.exitCode !== 0 || measured?.width !== width || measured.height !== height) {
    throw new HttpError(502, `The screenshot failed: ${result.output.trim().slice(-300) || "invalid desktop image"}`);
  }
  return { image, width, height };
}

/**
 * Runs one batch of a bot's steps on the person's desktop (xdotool) or in
 * their browser (the persistent host), then answers with one screenshot.
 * A step that fails stops the batch; the answer says which, with the screen
 * as it is, so the model can see why.
 */
async function computerRoute(request, response, account) {
  const body = await readJson(request);
  if (typeof body.bot !== "string" || !ID.test(body.bot)) throw new HttpError(400, "Bad bot id");
  const timer = screenTimer(body.target ?? "desktop", body.bot);
  try {
    return await botWork(account, body.bot, (stop) => runBatch(body, response, account, timer, stop));
  } finally {
    timer.log(body.steps);
  }
}

async function runBatch(body, response, account, timer, abort) {
  response.on("close", () => {
    if (!response.writableFinished) abort.abort();
  });
  if (body.saveTo !== undefined && typeof body.saveTo !== "string") throw new HttpError(400, "saveTo must be a path");
  const target = body.target ?? "desktop";
  const saveTo = body.saveTo ? writableInsideHome(body.saveTo, account.home, forbiddenIn(account)) : null;
  await ensureDesktop(account, body.bot, { primary: body.primary === true }, false);
  const desktop = screenOf(account, body.bot);
  if (!desktop) throw new HttpError(502, "The screen isn't running");
  if (target === "desktop" && !desktop.lastShot && !browsers.running(account.id, body.bot)) {
    await runAsUser(account, ["xdotool", "search", "--sync", "--onlyvisible", "--class", "^xfdesktop$"], { cwd: account.home, timeoutMs: 2_000, env: displayEnv(desktop), signal: abort.signal }).catch(() => undefined);
  }
  if (abort.signal.aborted) throw new HttpError(499, "The request was closed");
  if (screenOf(account, body.bot) !== desktop) throw new HttpError(409, "The screen was turned off");
  timer.mark("screen ready");
  touchDesktop(account, body.bot);
  let steps;
  try {
    steps = parseSteps(body.steps, target, target === "browser" ? BROWSER_AREA : desktop);
  } catch (error) {
    if (error instanceof ComputerActionError) throw new HttpError(400, error.message);
    throw error;
  }
  const view = body.view === undefined ? "both" : body.view;
  if (!["both", "image", "text"].includes(view)) throw new HttpError(400, "view must be both, image or text");
  let zoom = null;
  if (body.zoom !== undefined && body.zoom !== null) {
    if (target !== "browser") throw new HttpError(400, "zoom is for the browser tool: the page's pixels, and one picture back");
    if (view === "text") throw new HttpError(400, "zoom needs a picture: use view both or image");
    try {
      zoom = parseRegion(body.zoom, BROWSER_AREA);
    } catch (error) {
      if (error instanceof ComputerActionError) throw new HttpError(400, error.message);
      throw error;
    }
  }
  if (body.since !== undefined && body.since !== null && (typeof body.since !== "string" || body.since.length > 40)) throw new HttpError(400, "since must be the id of an element list");
  if (body.marks !== undefined && typeof body.marks !== "boolean") throw new HttpError(400, "marks must be true or false");
  for (const step of steps) if (step.type === "upload") step.source = realInsideHome(step.path, account.home, forbiddenIn(account));

  if (usesInput(steps)) {
    if (desktop.control.holder === "person") throw new HttpError(409, PERSON_HAS_CONTROL, "person_has_control");
    await changeControl(account, desktop, "bots", desktop.control.holder === "bots" ? desktop.control.by : body.bot);
  }
  const answer = (extra) => ({ ok: true, target, control: desktop.control.holder, screen: { width: desktop.width, height: desktop.height }, ...extra });
  const saved = async (png, extra) => {
    await fileJob(account, { op: "write", path: saveTo, content: png.toString("base64"), encoding: "base64" });
    const size = pngSize(png);
    return answer({ ...extra, width: size.width, height: size.height });
  };

  if (target === "browser") {
    let result;
    try {
      const passive = desktop.control.holder === "person";
      if (passive && !browsers.running(account.id, body.bot)) throw new HttpError(409, PERSON_HAS_CONTROL, "person_has_control");
      result = await browsers.run(account, steps, abort.signal, { view, format: saveTo || zoom ? "png" : "jpeg", bot: body.bot, zoom, since: body.since ?? null, marks: body.marks !== false, passive });
      timer.mark("browser");
    } catch (error) {
      if (error instanceof BrowserError) throw new HttpError(error.status, error.message);
      throw error;
    }
    const { image, ...page } = result;
    if (saveTo && image) return saved(Buffer.from(image, "base64"), page);
    return answer(image ? { ...page, image } : page);
  }

  const done = [];
  const outputs = [];
  let failed = null;
  let pointer = null;
  const xclip = { ...asUser(account), env: agentEnv(account, displayEnv(desktop)), cwd: account.home, detached: true };
  for (const [index, step] of steps.entries()) {
    if (abort.signal.aborted) throw new HttpError(499, "The request was closed");
    if (step.type === "wait") await new Promise((resolve) => setTimeout(resolve, step.ms));
    if (step.type === "copy" || step.type === "paste" || step.type === "clipboard") {
      try {
        if (step.type === "paste" && step.text !== null) await writeXclip(step.text, spawn, xclip);
        const keys = step.type === "copy" ? ["ctrl+c"] : step.type === "paste" ? ["ctrl+v"] : [];
        if (keys.length) {
          const pressed = await runAsUser(account, ["xdotool", "key", "--clearmodifiers", ...keys], { cwd: account.home, timeoutMs: STEP_TIMEOUT_MS, env: displayEnv(desktop), signal: abort.signal });
          if (pressed.exitCode !== 0) throw new Error(pressed.output.trim().slice(-300) || `xdotool exited ${pressed.exitCode}`);
        }
        if (step.type !== "paste") {
          // The copy lands a moment after the keys.
          if (step.type === "copy") await new Promise((resolve) => setTimeout(resolve, 150));
          outputs.push({ index, text: clipText(await readXclip(spawn, xclip)) });
        }
      } catch (error) {
        failed = { index, message: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
        break;
      }
      done.push(describeStep(step));
      continue;
    }
    const argv = xdotoolArgv(step, pointer);
    if (argv) {
      const result = await runAsUser(account, argv, { cwd: account.home, timeoutMs: stepTimeoutMs(step), env: displayEnv(desktop), input: xdotoolStdin(step), signal: abort.signal });
      desktop.buttonDown = buttonLeftDown(argv, result.exitCode === 0, desktop.buttonDown);
      if (result.exitCode !== 0) {
        if (abort.signal.aborted) throw new HttpError(499, "The request was closed");
        failed = { index, message: result.output.trim().slice(-300) || `xdotool exited ${result.exitCode}` };
        break;
      }
      pointer = step.to ?? step.points?.at(-1) ?? step.at ?? pointer;
    }
    done.push(describeStep(step));
  }
  if (failed) await releaseButton(account, desktop);
  timer.mark("steps");
  const delay = settleMs(steps);
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  timer.mark("settle");
  const shot = await takeScreenshot(account, desktop, abort.signal, Boolean(saveTo));
  timer.mark("screenshot");
  if (saveTo) return saved(shot.image, { done, error: failed, outputs });
  return answer({ image: shot.image.toString("base64"), mime: "image/png", width: shot.width, height: shot.height, done, error: failed, outputs });
}

function loadToken() {
  if (process.env.BOX_TOKEN) return process.env.BOX_TOKEN;
  const file = path.join(STATE_DIR, "token");
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {
  }
  const token = randomBytes(32).toString("hex");
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o640 });
  try {
    fs.chownSync(file, 0, TOKEN_READER_GID);
    fs.chmodSync(STATE_DIR, 0o750);
    fs.chownSync(STATE_DIR, 0, TOKEN_READER_GID);
  } catch (error) {
    console.warn(`[box] could not set token file ownership: ${error.message}`);
  }
  return token;
}

function authorized(request, token) {
  const header = request.headers.authorization ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

let update = null;

export function updateStatus() {
  if (!update) return { running: false };
  return {
    running: update.finishedAt === null,
    startedAt: update.startedAt,
    finishedAt: update.finishedAt,
    ok: update.ok,
    exitCode: update.exitCode,
    log: update.log,
  };
}

function refuseWhileUpdating() {
  if (update && update.finishedAt === null) throw new HttpError(503, "The computer is updating; try again in a few minutes.");
}

async function closeAgent(id, agent, { keepSession }) {
  if (agents.get(id) === agent) agents.delete(id);
  await agent.close({ keepSession });
}

async function closeAgentsOf(account, options) {
  for (const [id, agent] of [...agents]) if (agent.user === account.id) await closeAgent(id, agent, options);
}

async function removeOldProtocolLogs(account, bot) {
  const folder = fixedFolder(path.join(account.bots, ".protocol"));
  if (!folder) return;
  try {
    for await (const entry of await fs.promises.opendir(folder.path)) {
      const id = /^([A-Za-z0-9_-]+)\.ndjson(?:\.1)?$/.exec(entry.name)?.[1];
      if (!id || !agentOfBot(id, bot) || entry.isDirectory()) continue;
      await fs.promises.unlink(path.join(folder.path, entry.name)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  } finally {
    folder.close();
  }
}

async function removeBot(account, bot, keepFiles) {
  const key = screenKey(account, bot);
  if (deletingBots.has(key)) throw new HttpError(409, "That bot is being removed");
  deletingBots.add(key);
  try {
    stopDesktop(account, bot);
    const jobs = [...botJobs].filter((job) => job.key === key);
    const mine = (agent) => agent.user === account.id && agent.bot === bot;
    const close = (agent) => closeAgent(agent.id, agent, { keepSession: false });
    const closing = [...agents.values()].filter((agent) => mine(agent) && agent.turn).map(close);
    for (const job of jobs) job.stop?.abort();
    await Promise.all([...closing, Promise.allSettled(jobs.map((job) => job.done))]);
    await Promise.all([...agents.values()].filter(mine).map(close));
    sessions.forgetBot(account.id, bot);
    memoryFolded.delete(key);
    await removeOldProtocolLogs(account, bot);
    const folders = [account.browsers, path.join(account.cache, "gond-browser-bots"), path.join(account.run, "screens")];
    if (!keepFiles) folders.push(account.bots);
    return await fileJob(account, { op: "delete-bot", bot, folders });
  } finally {
    deletingBots.delete(key);
  }
}

async function pauseEverything() {
  stopAllDesktops({ suspend: true });
  cancelSignIns();
  await Promise.allSettled([...agents].map(([id, agent]) => closeAgent(id, agent, { keepSession: true })));
}

async function closeAccountWork(account) {
  stopDesktop(account);
  cancelSignIns(account);
  await closeAgentsOf(account, { keepSession: false });
  sessions.forgetUser(account.id);
}

async function resetAccountHome(account) {
  stopDesktop(account);
  cancelSignIns(account);
  await closeAgentsOf(account, { keepSession: true });
  const removed = accounts.refreshHome(account);
  return { ok: true, removed: removed.length };
}

async function startUpdate() {
  if (update && update.finishedAt === null) throw new HttpError(409, "An update is already running");
  update = { startedAt: new Date().toISOString(), finishedAt: null, ok: null, exitCode: null, log: "" };
  const append = (text) => {
    update.log = (update.log + text).slice(-UPDATE_LOG_BYTES);
  };
  append("== Pausing the computer\n");
  await pauseEverything();
  append("Bots and the desktop are paused.\n");
  const child = spawn("bash", [UPDATE_SCRIPT], { env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" }, stdio: ["ignore", "pipe", "pipe"] });
  const current = update;
  const timer = setTimeout(() => {
    append("\n== Timed out; stopping the update\n");
    child.kill("SIGKILL");
  }, UPDATE_TIMEOUT_MS);
  child.stdout.on("data", (chunk) => append(chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => append(chunk.toString("utf8")));
  child.on("error", (error) => {
    clearTimeout(timer);
    append(`\nCould not run the update script: ${error.message}\n`);
    current.ok = false;
    current.exitCode = 1;
    current.finishedAt = new Date().toISOString();
  });
  child.on("close", (code, signal) => {
    clearTimeout(timer);
    current.exitCode = code ?? (signal ? 128 : 1);
    current.ok = current.exitCode === 0;
    current.finishedAt = new Date().toISOString();
    versionsCache = null;
    forgetClaudeVersion();
    modelLists.forget();
  });
  return { ok: true, startedAt: update.startedAt };
}

async function resetHome() {
  if (update && update.finishedAt === null) throw new HttpError(409, "An update is running");

  await pauseEverything();
  sessions.clear();
  const { removed, accounts: people } = accounts.reset({ keepLogins: true });
  fs.rmSync(path.join(STATE_DIR, "teach"), { recursive: true, force: true });
  versionsCache = null;
  modelLists.forget();
  return { ok: true, removed, accounts: people };
}

// What a CLI lists depends on the account's sign-in and the CLI's version, so a sign-in, an update or a reset forgets it.
const modelLists = createModelLists();

function enginesModels(account, engine) {
  return modelLists.get(`${account.id}:${engine}`, engine, { bins: ENGINE_BINS, cwd: account.home, env: agentEnv(account), ...asUser(account) });
}

let versionsCache = null;
const VERSIONS_CACHE_MS = 5 * 60 * 1000;

function commandVersion(command, args) {
  return new Promise((resolve) => {
    const account = agentAccount();
    const child = spawn(command, args, { env: agentEnv(account), ...asUser(account), stdio: ["ignore", "pipe", "ignore"] });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", () => resolve(null));
    child.on("close", () => resolve(Buffer.concat(chunks).toString("utf8").trim().split("\n")[0] || null));
  });
}

const homeSizes = createHomeSizes();

export async function stats() {
  const [byUid, disk, memory] = await Promise.all([isRoot ? memoryByUid() : null, diskOf(HOMES_DIR), memoryNow()]);
  const people = accounts.list().map((account) => {
    // An agent is a bot in one conversation: a bot counts once however many it has open.
    const bots = new Set([...agents].filter(([, agent]) => agent.user === account.id && agent.running).map(([id]) => id.split("--")[0]));
    const screensRunning = [...screens.values()].filter((screen) => screen.user === account.id).length;
    const size = homeSizes.of(account.home);
    return {
      id: account.id,
      bots: bots.size,
      screens: screensRunning,
      browsers: browsers.count(account.id),
      memory: byUid && account.uid !== undefined ? (byUid.get(account.uid) ?? 0) : null,
      disk: size.bytes,
      at: size.at,
    };
  });
  const measured = people.map((person) => person.at).filter(Boolean).sort();
  return {
    disk,
    memory,
    load: os.loadavg(),
    cpus: os.availableParallelism?.() ?? os.cpus().length,
    people: people.map(({ at: _, ...person }) => person),
    diskAt: measured[0] ?? null,
  };
}

async function versions() {
  if (versionsCache && Date.now() - versionsCache.at < VERSIONS_CACHE_MS) return versionsCache.value;
  const [bun, claude, codex] = await Promise.all([commandVersion("bun", ["--version"]), commandVersion(CLAUDE_BIN, ["--version"]), commandVersion(process.execPath, [CODEX_CLI, "--version"])]);
  const value = { node: process.versions.node, bun, claude, codex };
  versionsCache = { at: Date.now(), value };
  return value;
}

function readBytes(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, "Request body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function readJson(request, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, "Request body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, "Body must be JSON"));
      }
    });
    request.on("error", reject);
  });
}

function send(response, status, body) {
  const json = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
  });
  response.end(json);
}

const STREAMED = Symbol("streamed");

export const ENGINES = { claude: AgentSession, codex: CodexSession };
const ENGINE_BINS = { claude: CLAUDE_BIN, codex: CODEX_CLI };

export const MODEL_ID = /^(?:[A-Za-z0-9._:/-]{1,120}(?:\[1m\])?)?$/;

const agents = new Map();
const activeTurns = new Map();
const sessions = createSessionStore(path.join(STATE_DIR, "sessions.json"));
const protocolLog = process.env.GOND_PROTOCOL_LOG === "1" ? createProtocolLogger(path.join(STATE_DIR, "protocol.ndjson")) : null;

function evictIdle(agent) {
  if (agents.get(agent.id) === agent && !activeTurns.has(agent.id) && !agent.running && !agent.turn) agents.delete(agent.id);
}

function rememberSession(agent) {
  if (agents.get(agent.id) !== agent) return;
  sessions.remember(agent.id, agent.sessionId ? { user: agent.user, bot: agent.bot, engine: agent.engine, sessionId: agent.sessionId, backend: agent.backend } : null);
}

async function agentFor(account, id, bot, engine = "claude", start = {}) {
  if (!ID.test(id)) throw new HttpError(400, "Bad agent id");
  let agent = agents.get(id);
  if (agent && (agent.user !== account.id || agent.bot !== bot)) throw new HttpError(404, "No such agent");
  if (agent && agent.engine !== engine) {
    await closeAgent(id, agent, { keepSession: false });
    sessions.forget(id);
    agent = undefined;
  }
  if (!agent) {
    const Session = ENGINES[engine];
    agent = new Session({
      id,
      cwd: botDir(account, bot),
      env: agentEnv(account),
      ...asUser(account),
      socketDir: AGENT_SOCKET_DIR,
      mcpScript: GOND_MCP_SCRIPT,
      log: protocolLog,
      onIdle: evictIdle,
      onWarning: (text) => console.warn(`[box] ${id}: ${text}`),
    });
    agent.user = account.id;
    agent.bot = bot;
    const resume = sessionToStart(start.session, sessions, { id, user: account.id, engine, backend: backendOf(start.access) });
    agent.sessionId = resume.sessionId;
    agent.backend = resume.backend;
    agents.set(id, agent);
  }
  return agent;
}

const memoryFolded = new Set();

/**
 * Claude Code's own memory is off in bot sessions (SESSION_ENV), so notes a bot kept there before are
 * moved into its MEMORY.md once, where every engine reads them. Checked once per bot while the box runs;
 * a stat as root, and a job as the person only when there is something to move.
 */
async function foldClaudeMemory(account, bot) {
  const key = `${account.id}\n${bot}`;
  if (memoryFolded.has(key)) return;
  const home = botDir(account, bot);
  const from = path.join(account.home, ".claude", "projects", home.replace(/[^A-Za-z0-9]/g, "-"), "memory");
  try {
    if (fs.existsSync(from)) await fileJob(account, { op: "fold-memory", from, to: home });
    memoryFolded.add(key);
  } catch (error) {
    console.warn(`[box] couldn't move ${bot}'s Claude Code notes into its memory: ${error instanceof Error ? error.message : error}`);
  }
}

function ownAgent(account, id) {
  const agent = agents.get(id);
  return agent && agent.user === account.id ? agent : undefined;
}

async function agentTurnRoute(body, response, id, account, stop) {
  const engine = body.engine ?? "claude";
  if (!Object.hasOwn(ENGINES, engine)) throw new HttpError(400, "Unknown engine");

  if (typeof body.model !== "string" || !MODEL_ID.test(body.model) || (engine === "claude" && !body.model)) throw new HttpError(400, "Bad model id");
  if (typeof body.prompt !== "string" || !body.prompt.trim()) throw new HttpError(400, "Missing prompt");
  if (body.followUp !== undefined && typeof body.followUp !== "string") throw new HttpError(400, "Bad follow-up");
  if (!validSessionId(body.session)) throw new HttpError(400, "Bad session");
  const systemPrompt = typeof body.systemPrompt === "string" ? body.systemPrompt : "";
  const tools = Array.isArray(body.tools) ? body.tools.filter((tool) => tool && typeof tool.name === "string") : [];
  const maxTurns = Number.isInteger(body.maxTurns) && body.maxTurns > 0 ? Math.min(body.maxTurns, 500) : null;
  const permission = PERMISSION_MODES.includes(body.permission) ? body.permission : "ask";
  const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || MAX_AGENT_TURN_MS, 1000), MAX_AGENT_TURN_MS);
  const images = Array.isArray(body.attachments) ? body.attachments : [];
  const access = parseAccess(body.access);
  if (engine === "codex" && access.kind !== "plan") throw new HttpError(400, "Codex needs a ChatGPT sign-in");
  const agent = await agentFor(account, id, body.bot, engine, { session: body.session, access });
  if (engine === "claude") await foldClaudeMemory(account, body.bot);

  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.write(": connected\n\n");
  const sendEvent = (event) => response.write(`data: ${JSON.stringify(event)}\n\n`);
  const keepalive = setInterval(() => response.write(": ping\n\n"), SSE_KEEPALIVE_MS);
  try {
    const settings = { model: body.model, maxTurns, systemPrompt, tools, permission, mcpServers: Array.isArray(body.mcpServers) ? body.mcpServers : [], access, timezone: account.timezone };
    let launch = await agent.ensure(settings);
    const turn = (prompt) => agent.turnWith({ prompt, images, timeoutMs, systemPrompt, onEvent: sendEvent, signal: stop.signal });
    let result = await turn(turnPrompt(body, launch));
    let recovered = Boolean(launch.recovered);
    if (result.resumeFailed && !stop.signal.aborted) {
      await agent.close({ keepSession: false });
      launch = await agent.ensure(settings);
      recovered = true;
      result = await turn(body.prompt);
    }
    rememberSession(agent);
    sendEvent({ type: "result", ...result, sessionId: agent.sessionId, launched: launch.launched, resumed: launch.resumed ?? false, recovered });
  } catch (error) {
    const missing = error.code === "ENOENT" || error.code === "EACCES";
    if (error.signedOut) sendEvent({ type: "result", ok: false, text: "", signedOut: true, error: error.message, stopReason: "signed_out", recovered: false });
    else sendEvent({ type: "error", missing, message: missing ? `The ${engine} CLI isn't installed in the box` : error.message });
  } finally {
    clearInterval(keepalive);
    response.end();
  }
  return STREAMED;
}

async function agentRoute(request, response, parts, account) {
  const id = parts[1];
  const action = parts[2];
  if (request.method === "GET" && !id) {
    return { agents: [...agents.values()].map((agent) => ({ id: agent.id, user: agent.user ?? null, running: agent.running, busy: activeTurns.has(agent.id) })) };
  }
  if (!id) throw new HttpError(404, "Not found");
  if (request.method === "POST" && action === "turn") {
    if (activeTurns.has(id)) throw new HttpError(409, "This bot is already answering");
    const stop = new AbortController();
    activeTurns.set(id, stop);
    response.on("close", () => stop.abort());
    try {
      const body = await readJson(request, MAX_TURN_BODY_BYTES);
      if (typeof body.bot !== "string" || !ID.test(body.bot)) throw new HttpError(400, "Bad bot id");
      return await botWork(account, body.bot, () => agentTurnRoute(body, response, id, account, stop), { stop, screen: false });
    } finally {
      activeTurns.delete(id);
      const agent = ownAgent(account, id);
      if (agent && !agent.running) await agent.close().then(() => evictIdle(agent)).catch((error) => agent.onWarning(error.message));
    }
  }
  if (request.method === "POST" && action === "tool-result") {
    const body = await readJson(request, MAX_TURN_BODY_BYTES);
    const agent = ownAgent(account, id);
    if (!agent || typeof body.callId !== "string") throw new HttpError(404, "No such call");
    let content;
    try {
      content = toolResultContent(body.content);
    } catch (error) {
      throw new HttpError(error.status ?? 400, error.message);
    }
    if (!agent.answerTool(body.callId, { content, isError: Boolean(body.isError), needsAction: body.needsAction === true })) throw new HttpError(404, "No such call");
    return { ok: true };
  }

  if (request.method === "POST" && action === "steer") {
    const body = await readJson(request);
    if (typeof body.text !== "string" || !body.text.trim() || body.text.length > MAX_STEER_CHARS) throw new HttpError(400, "Bad steer");
    const agent = ownAgent(account, id);
    return { steered: agent?.turn && typeof agent.steer === "function" ? await agent.steer(body.text) : false };
  }
  if (request.method === "POST" && action === "interrupt") {
    const stop = ownAgent(account, id) && activeTurns.get(id);
    stop?.abort();
    return { ok: true, interrupted: Boolean(stop) };
  }
  if (request.method === "DELETE" && !action) {
    const agent = ownAgent(account, id);
    if (agent) await closeAgent(id, agent, { keepSession: false });
    sessions.forget(id, account.id);
    return { ok: true };
  }
  throw new HttpError(404, "Not found");
}

function accountFor(request) {
  const id = String(request.headers["x-gond-user"] ?? "").trim();
  if (!id) throw new HttpError(400, "Missing X-Gond-User");
  if (!USER_ID.test(id)) throw new HttpError(400, "Bad user id");
  accounts.noteTimeZone(id, request.headers["x-gond-timezone"]);
  const account = accounts.get(id);
  if (!account) throw new HttpError(404, "No such account on the box", "no_account");
  return account;
}

async function accountsRoute(request, parts) {
  if (request.method === "POST" && parts.length === 1) {
    const body = await readJson(request);
    if (typeof body.id !== "string" || !USER_ID.test(body.id)) throw new HttpError(400, "Bad user id");
    let account;
    try {
      account = accounts.ensure({ id: body.id, name: typeof body.name === "string" ? body.name : "", email: typeof body.email === "string" ? body.email : "", admin: Boolean(body.admin) });
    } catch (error) {
      throw new HttpError(400, error.message);
    }
    return { ok: true, account: { id: account.id, name: account.name, uid: account.uid ?? null, home: account.home } };
  }
  if (request.method === "GET" && parts.length === 1) {
    return { accounts: accounts.list().map((account) => ({ id: account.id, name: account.name, uid: account.uid ?? null, home: account.home, admin: account.admin })) };
  }
  if (request.method === "DELETE" && parts.length === 2) {
    if (!USER_ID.test(parts[1])) throw new HttpError(400, "Bad user id");
    const account = accounts.get(parts[1]);

    if (!account) return { ok: true, removed: accounts.remove(parts[1]) };
    if (account.admin) throw new HttpError(400, "The admin's account can't be removed");
    await closeAccountWork(account);
    recordings.removeUser(account.id);
    modelLists.forget(`${account.id}:`);
    return { ok: true, removed: accounts.remove(parts[1]) };
  }
  throw new HttpError(404, "Not found");
}

async function route(request, response, url) {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "update") {
    if (request.method === "GET" && parts.length === 1) return updateStatus();
    if (request.method === "POST" && parts.length === 1) return startUpdate();
    throw new HttpError(404, "Not found");
  }
  if (request.method === "POST" && parts.length === 1 && parts[0] === "reset") return resetHome();
  if (request.method === "GET" && parts.length === 1 && parts[0] === "versions") return versions();
  if (request.method === "GET" && parts.length === 1 && parts[0] === "stats") return stats();
  if (parts[0] === "accounts") return accountsRoute(request, parts);

  if (parts[0] === "skills") {
    const owner = accountFor(request);
    if (request.method === "GET" && parts.length === 1) return listSkillFiles(owner);
    if (request.method === "PUT" && parts.length === 2) return writeSkillFolder(owner, parts[1], (await readJson(request, MAX_SKILL_BODY_BYTES)).files);
    if (request.method === "DELETE" && parts.length === 2) return deleteSkillFolder(owner, parts[1]);
    throw new HttpError(404, "Not found");
  }

  if (!(request.method === "GET" && (parts[0] === "files" || (parts[0] === "agents" && parts.length === 1)))) refuseWhileUpdating();
  const account = accountFor(request);
  if (request.method === "POST" && parts.length === 2 && parts[0] === "home" && parts[1] === "reset") return resetAccountHome(account);
  if (parts[0] === "desktop") return desktopRoute(request, response, parts, account);
  if (request.method === "POST" && parts.length === 1 && parts[0] === "computer") return computerRoute(request, response, account);
  if (parts[0] === "agents") return agentRoute(request, response, parts, account);
  if (request.method === "GET" && parts.length === 2 && parts[0] === "claude" && parts[1] === "auth") {
    return claudeAuth(account);
  }
  if (request.method === "POST" && parts.length === 2 && parts[0] === "claude" && parts[1] === "check") {
    return checkClaude({ cwd: account.home, env: agentEnv(account), ...asUser(account) });
  }
  if (parts.length === 2 && parts[0] === "codex" && parts[1] === "auth") {
    if (request.method === "GET") return codexStatus(codexOptions(account));
    if (request.method === "DELETE") {
      const mine = [...agents].filter(([, agent]) => agent.user === account.id && agent.engine === "codex");
      if (mine.some(([id]) => activeTurns.has(id))) throw new HttpError(409, "Wait for your bots to finish before signing out of Codex.");
      dropSignIn(account, "codex");
      await Promise.all(mine.map(([id, agent]) => closeAgent(id, agent, { keepSession: true })));
      await probeCodex(codexOptions(account), (client) => client.call("account/logout", null));
      modelLists.forget(`${account.id}:`);
      return { ok: true };
    }
  }
  if (parts[0] === "engines" && parts.length >= 3 && parts[2] === "sign-in") return signInRoute(request, parts, account);
  if (request.method === "GET" && parts.length === 3 && parts[0] === "engines" && parts[2] === "models") {
    if (!Object.hasOwn(ENGINES, parts[1])) throw new HttpError(404, "No such engine");
    return { models: await enginesModels(account, parts[1]) };
  }

  if (parts[0] === "bots" && (parts.length === 2 || (parts.length === 3 && parts[2] === "runtime"))) {
    if (!ID.test(parts[1])) throw new HttpError(400, "Bad bot id");
    if (request.method === "POST" && parts.length === 2) return { ok: true, dir: botDir(account, parts[1]) };
    if (request.method === "DELETE") return removeBot(account, parts[1], parts[2] === "runtime");
  }

  if (request.method === "POST" && parts.length === 1 && parts[0] === "exec") {
    // An API that hangs up (a stop) kills the command and everything it started, so a server
    // or a watch a bot ran in the foreground doesn't outlive the turn.
    const hungUp = new AbortController();
    response.on("close", () => {
      if (!response.writableFinished) hungUp.abort();
    });
    const body = await readJson(request);
    if (typeof body.command !== "string" || !body.command.trim()) {
      throw new HttpError(400, "Missing command");
    }
    const timeoutMs = Math.min(
      Math.max(Number(body.timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS, 1000),
      MAX_EXEC_TIMEOUT_MS,
    );
    const cwd = boxCwd(body.cwd, account.home, forbiddenIn(account));
    if (!fs.existsSync(cwd)) throw new HttpError(404, "No such directory");
    return runAsUser(account, ["bash", "-lc", body.command], { cwd, timeoutMs, env: execEnv(body.env, agentEnv(account)), signal: hungUp.signal });
  }
  if (request.method === "GET" && parts.length === 2 && parts[0] === "files" && parts[1] === "raw") return sendRawFile(response, account, url.searchParams.get("path"));
  if (request.method === "PUT" && parts.length === 2 && parts[0] === "files" && parts[1] === "raw") return uploadFile(request, account, url.searchParams.get("path"));
  if (request.method === "GET" && parts.length === 2 && parts[0] === "files" && parts[1] === "preview") return imagePreview(account, url.searchParams.get("path"), url.searchParams.get("type"));
  if (parts.length === 1 && parts[0] === "files") {
    if (request.method === "GET") return readFile(account, url.searchParams.get("path"));
    if (request.method === "PUT") {
      const body = await readJson(request);
      return writeFile(account, body.path, body.content);
    }
    if (request.method === "DELETE") return deleteFile(account, url.searchParams.get("path"));
  }
  throw new HttpError(404, "Not found");
}

function adoptVisibleDirs() {
  const agent = agentAccount();

  for (const [old, dir] of [["bots", agent.bots], ["team", agent.team]]) {
    const from = path.join(agent.home, old);
    if (from === dir || !fs.existsSync(from)) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const entry of fs.readdirSync(from)) {
        const source = path.join(from, entry);
        const target = path.join(dir, entry);
        if (fs.existsSync(target)) continue;
        try {
          fs.renameSync(source, target);
        } catch {
          fs.cpSync(source, target, { recursive: true });
          fs.rmSync(source, { recursive: true, force: true });
        }
      }
      if (fs.readdirSync(from).length === 0) fs.rmdirSync(from);
      console.info(`[box] moved ${old} to ${path.basename(dir)}`);
    } catch (error) {
      console.warn(`[box] could not move ${old} to ${path.basename(dir)}: ${error.message}`);
    }
  }
}

export function startServer({ port = PORT, host = HOST } = {}) {
  const token = loadToken();
  adoptVisibleDirs();
  fs.mkdirSync(SKILLS_ROOT, { recursive: true, mode: 0o755 });
  accounts.clearLegacySkills();

  accounts.materialize(agentAccount());
  accounts.restore();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://box");
    if (url.pathname === "/health") return send(response, 200, { ok: true, agents: agents.size, screens: screens.size, updating: Boolean(update && update.finishedAt === null) });
    if (!authorized(request, token)) return send(response, 401, { error: "Unauthorized" });
    try {
      const result = await route(request, response, url);
      if (result !== STREAMED) send(response, 200, result);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error("[box]", error);
      if (!response.headersSent) send(response, status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
      else response.end();
    }
  });
  server.listen(port, host, () => console.info(`[box] listening on ${host}:${port}`));
  try {
    recordings.sweep();
  } catch (error) {
    console.warn(`[box] couldn't clear old recordings: ${error.message}`);
  }
  const shutdown = async () => {
    server.close();
    stopAllDesktops({ suspend: true });
    cancelSignIns();
    systemBus?.kill("SIGTERM");
    await Promise.allSettled([...agents.values()].map((agent) => agent.close({ keepSession: true })));
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer();
}
