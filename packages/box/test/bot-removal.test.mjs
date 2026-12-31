import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as next } from "node:timers/promises";
import { AgentSession } from "../agents.mjs";
import { IDLE_MS } from "../bridge.mjs";
import { createSessionStore } from "../sessions.mjs";

test("idle sessions resume after eviction, and removing a bot forgets its saved threads and only its own files", async (t) => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gond-life-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "admin");
  const desktop = path.join(tmp, "desktop.sh");
  Object.assign(process.env, {
    DESKTOP_SCRIPT: desktop,
    BOX_TOKEN: randomUUID(), STATE_DIR: tmp, AGENT_HOME: home, HOMES_DIR: path.join(tmp, "homes"), AGENT_SOCKET_DIR: path.join(tmp, "sockets"),
    SKILLS_DIR: path.join(tmp, "skills"), BOTS_DIR: path.join(home, ".bots"), CACHE_DIR: path.join(home, ".cache"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"), XDG_RUNTIME_DIR_AGENT: path.join(home, ".run"),
    AGENT_UID: String(process.getuid?.() ?? 1001), AGENT_GID: String(process.getgid?.() ?? 1001), GOND_PROTOCOL_LOG: "0",
  });
  const file = path.join(tmp, "sessions.json");
  const initial = createSessionStore(file);
  initial.remember("b--old", { user: "one", engine: "claude", sessionId: "prior" });
  initial.remember("temp-job", { user: "one", bot: "b", engine: "claude", sessionId: "utility" });
  initial.remember("b--other", { user: "two", engine: "claude", sessionId: "other" });
  const { accounts, ENGINES, startServer } = await import("../server.mjs");
  accounts.root = false;
  const account = accounts.ensure({ id: "one", name: "one" });
  const launched = [];
  const waiting = Promise.withResolvers();
  const pending = Promise.withResolvers();
  ENGINES.claude = class extends AgentSession {
    constructor(options) {
      super(options);
      launched.push(this);
      this.query = ({ prompt }) => {
        this.child = { exitCode: null, killed: false };
        return (async function* () {
          for await (const input of prompt) {
            if (input.message.content === "wait") pending.resolve();
            else yield { type: "result", result: "reply" };
          }
        })();
      };
    }
    async ensure(settings) {
      if (this.closing) waiting.resolve();
      return super.ensure(settings);
    }
    async stopChild() {}
  };
  const server = startServer({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  await once(server, "listening");
  const call = async (route, method = "GET", body) => {
    const binary = Buffer.isBuffer(body);
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method, headers: { "X-Gond-User": "one", Authorization: `Bearer ${process.env.BOX_TOKEN}`, "Content-Type": binary ? "application/octet-stream" : "application/json" },
      body: binary ? body : JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text.split("data: ").at(-1));
  };
  const turn = (id, prompt = "hello") => call(`/agents/b--${id}/turn`, "POST", { bot: "b", engine: "claude", model: "fixture", prompt });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = await turn("a");
  assert.equal(first.ok, true);
  assert.equal((await call("/health")).agents, 1);
  assert.ok(!fs.existsSync(path.join(account.bots, ".protocol")));
  assert.ok(!fs.existsSync(path.join(tmp, "protocol.ndjson")));
  t.mock.timers.tick(IDLE_MS);
  await launched[0].closing;
  await next();
  assert.deepEqual((await call("/agents")).agents, []);
  assert.equal((await call("/health")).agents, 0);
  const resumed = await turn("a");
  assert.equal(launched.length, 2);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.sessionId, first.sessionId);

  const closing = Promise.withResolvers();
  const close = launched[1].closeBridge.bind(launched[1]);
  launched[1].closeBridge = async () => { await closing.promise; await close(); };
  t.mock.timers.tick(IDLE_MS);
  const waking = turn("a");
  await waiting.promise;
  closing.resolve();
  assert.equal((await waking).sessionId, first.sessionId);
  assert.equal((await call("/agents")).agents[0].running, true);
  t.mock.timers.reset();

  const keep = path.join(account.bots, "b", "report.txt");
  fs.writeFileSync(keep, "work");
  const parents = [account.browsers, path.join(account.run, "screens"), path.join(account.cache, "gond-browser-bots")];
  for (const dir of parents) {
    fs.mkdirSync(path.join(dir, "b"), { recursive: true });
    fs.mkdirSync(path.join(dir, "bb"));
    fs.writeFileSync(path.join(dir, "b", "file"), "fixture");
  }
  const logs = path.join(account.bots, ".protocol");
  fs.mkdirSync(logs);
  for (const name of ["b.ndjson", "b--old.ndjson.1", "bb--a.ndjson"]) fs.writeFileSync(path.join(logs, name), "");
  const active = turn("a", "wait");
  await pending.promise;
  await call("/bots/b/runtime", "DELETE");
  assert.equal((await active).stopReason, "interrupted");
  assert.equal((await call("/health")).agents, 0);
  assert.equal(fs.readFileSync(keep, "utf8"), "work");
  assert.deepEqual(fs.readdirSync(logs), ["bb--a.ndjson"]);
  for (const dir of parents) assert.deepEqual(fs.readdirSync(dir), ["bb"]);
  const after = createSessionStore(file);
  assert.equal(after.size(), 1);
  assert.equal(after.get("b--other", "two", "claude"), "other");

  await t.test("deletion waits for a live or recently stopped screen to finish writing its profile", {
    skip: process.platform !== "linux" || process.getuid() === 0,
  }, async (screenTest) => {
    fs.symlinkSync(process.execPath, desktop + ".node");
    fs.writeFileSync(desktop, 'exec "$0.node" "$0.mjs"\n');
    fs.writeFileSync(desktop + ".mjs", `
      import fs from "node:fs";
      import net from "node:net";
      import path from "node:path";
      const profile = process.env.GOND_BROWSER_PROFILE;
      process.once("SIGTERM", () => setTimeout(() => {
        fs.mkdirSync(profile, { recursive: true });
        fs.writeFileSync(path.join(profile, "last-write"), "");
        fs.writeFileSync(path.basename(profile) + ".exited", "");
        process.exit(0);
      }, 100));
      net.createServer((socket) => socket.on("data", (chunk) => fs.appendFileSync(path.basename(profile) + ".rfb", chunk))).listen(path.join(process.env.XDG_RUNTIME_DIR, "vnc.sock"));
      setTimeout(() => process.exit(1), 10_000);
    `);
    for (const bot of ["live", "stopping"]) {
      const { id } = await call(`/desktop/${bot}/connections`, "POST", { preview: true });
      assert.equal((await call("/health")).screens, 1);
      const input = `/desktop/${bot}/connections/${id}/input`;
      const packet = Buffer.from([5, 1, 0, 255, 0, 254]);
      await call(input, "POST", packet);
      await call(input, "POST", { data: packet.toString("base64") });
      if (bot === "stopping") await call(`/desktop/${bot}`, "DELETE");
      await call(`/bots/${bot}`, "DELETE");
      assert.equal((await call("/health")).screens, 0);
      assert.ok(fs.existsSync(path.join(account.home, bot + ".exited")));
      assert.deepEqual(fs.readFileSync(path.join(account.home, bot + ".rfb")), Buffer.concat([packet, packet]));
      assert.ok(!fs.existsSync(path.join(account.browsers, bot)));
      assert.ok(!fs.existsSync(path.join(account.run, "screens", bot)));
    }

    await screenTest.test("a desktop-only batch starts no browser and receives exactly the requested resolution", async () => {
      const bin = path.join(account.home, ".local", "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "xdotool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const png = (width, height) => {
        const bytes = Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000", "hex");
        bytes.writeUInt32BE(width, 16);
        bytes.writeUInt32BE(height, 20);
        return bytes;
      };
      const small = png(1024, 640);
      const full = png(1280, 800);
      fs.writeFileSync(path.join(bin, "import"), `#!/bin/sh
        echo 'capture diagnostic' >&2
        case "$*" in
          *1024x640!*) echo '${small.toString("base64")}' ;;
          *) echo '${full.toString("base64")}' ;;
        esac | base64 -d
      `, { mode: 0o755 });
      const batch = { bot: "shots", target: "desktop", steps: [{ type: "screenshot" }] };
      const first = await call("/computer", "POST", batch);
      assert.equal(first.image, small.toString("base64"));
      assert.equal((await call("/stats")).people.find((person) => person.id === "one").browsers, 0);
      const second = await call("/computer", "POST", { ...batch, saveTo: "saved.png" });
      assert.equal(second.image, undefined);
      assert.deepEqual(fs.readFileSync(path.join(account.home, "saved.png")), full);
      await call("/bots/shots", "DELETE");
    });
  });

  const elsewhere = path.join(tmp, "elsewhere");
  fs.mkdirSync(path.join(elsewhere, "b"), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, "b--test.ndjson"), "untouched");
  for (const dir of [logs, account.browsers]) {
    fs.renameSync(dir, dir + ".original");
    fs.symlinkSync(elsewhere, dir, "dir");
  }
  await call("/bots/b", "DELETE");
  assert.equal(fs.existsSync(keep), false);
  assert.deepEqual(fs.readdirSync(elsewhere).sort(), ["b", "b--test.ndjson"]);
});
