import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { browserUpload } from "../browser-upload.mjs";
import { realInsideHome } from "../server.mjs";

test("the browser only receives checked file bytes and the original filename", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gond-upload-"));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const source = path.join(home, "report.txt");
  fs.writeFileSync(source, "checked");
  const step = { path: "inbox/report.txt", source, mimeType: "text/plain", sha256: createHash("sha256").update("checked").digest("hex") };
  const file = await browserUpload(step);
  fs.writeFileSync(source, "changed");
  assert.deepEqual(file, { name: "report.txt", mimeType: "text/plain", buffer: Buffer.from("checked") });
  await assert.rejects(browserUpload(step), /changed after it was checked/);
  if (process.platform !== "win32") {
    const profile = path.join(home, ".config/gond-browser-bots");
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, "private"), "fixture");
    fs.symlinkSync(path.join(profile, "private"), path.join(home, "link"));
    assert.throws(() => realInsideHome("link", home, [profile]), /private folder/);
  }
});
