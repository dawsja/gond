import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { createBrowser, VIEWPORT } from "../browser-host.mjs";
import { parseSteps } from "../computer.mjs";

test("real browser reads, labels and frame coordinates", async (t) => {
  let chrome;
  try {
    chrome = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  } catch (error) {
    if (!process.env.CHROME_BIN && /Executable doesn't exist|error while loading shared libraries/.test(error.message)) return t.skip("Chromium or its shared libraries aren't installed");
    throw error;
  }
  t.after(() => chrome.close());
  const context = await chrome.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  const browser = createBrowser({ launch: async () => context });
  const run = (steps, view = "text") => browser.run(parseSteps(steps, "browser", VIEWPORT), { view });

  await t.test("a click settles before a read and a prefix beats a substring regardless of case", async () => {
    await page.setContent(`<button>Do not confirm</button>
      <button onclick="setTimeout(() => document.querySelector('h1').textContent = 'Complete', 70)">Confirm order</button>
      <h1>Waiting</h1><input placeholder="Your home address"><label><input type="checkbox" hidden>Gift</label>`);
    const result = await run([
      { type: "fill", label: "home address", text: "Flat 9" },
      { type: "click", label: "Gift" },
      { type: "click", label: "confirm" },
      { type: "read" },
    ]);
    assert.equal(result.error, null);
    assert.match(result.outputs[0].text, /Complete/);
    assert.equal(await page.getByRole("textbox").inputValue(), "Flat 9");
    assert.equal(await page.getByLabel("Gift").isChecked(), true);
  });

  await t.test("the visible part of an iframe uses page coordinates and receives marks", async () => {
    await page.setContent(`<iframe style="position:absolute;top:200px;left:300px;border:2px solid" srcdoc="
      <button style='position:absolute;left:10px;top:20px;width:90px;height:30px'>Frame</button>
      <button style='position:absolute;top:350px'>Outside</button>"></iframe>`);
    const screenshot = page.screenshot.bind(page);
    let marked = false;
    page.screenshot = async (options) => {
      marked = (await page.locator("gond-marks").count()) === 1;
      return screenshot(options);
    };
    const result = await run([{ type: "read", label: "Frame" }], "both");
    assert.equal(result.error, null);
    assert.equal(result.outputs[0].text, "Frame");
    assert.match(result.elements.text, /^f\d+e\d+ button "Frame" @357,237$/);
    assert.equal(marked, true);
    assert.equal(await page.locator("gond-marks").count(), 0);
    const passive = await browser.run([{ type: "screenshot" }], { passive: true });
    page.screenshot = screenshot;
    assert.equal(passive.elements.text, result.elements.text);
    assert.equal(marked, false);
  });

  await t.test("a stale subframe never hides the rest of the page", async () => {
    await page.setContent(`<button>Keep</button><iframe style="position:absolute" srcdoc="<button>Remove</button>"></iframe>`);
    const snapshot = page.ariaSnapshot.bind(page);
    page.ariaSnapshot = async (options) => {
      const text = await snapshot(options);
      await page.locator("iframe").evaluate((el) => el.remove());
      return text;
    };
    const result = await run([{ type: "screenshot" }]);
    page.ariaSnapshot = snapshot;
    assert.match(result.elements.text, /Keep/);
    assert.doesNotMatch(result.elements.text, /Remove/);
  });

  await t.test("an upload gives Chrome the checked contents and the requested filename", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gond-chrome-upload-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const source = path.join(dir, "source.txt");
    const data = "contents of the report";
    await fs.writeFile(source, data);
    await page.setContent('<input type="file" aria-label="Report">');
    const [step] = parseSteps([{ type: "upload", label: "Report", path: "inbox/report.txt", mimeType: "text/plain", sha256: createHash("sha256").update(data).digest("hex") }], "browser", VIEWPORT);
    const upload = () => browser.run([{ ...step, source }], { view: "text" });
    assert.equal((await upload()).error, null);
    const input = page.getByLabel("Report");
    assert.deepEqual(await input.evaluate(async (el) => [el.files[0].name, el.files[0].type, await el.files[0].text()]), ["report.txt", "text/plain", data]);
    await input.setInputFiles([]);
    await fs.writeFile(source, "changed");
    assert.match((await upload()).error.message, /changed after it was checked/);
    assert.equal(await input.evaluate((el) => el.files.length), 0);
  });

  await t.test("site-bound fields check the target frame for both labels and refs", async () => {
    await context.route("**/*", (route) => {
      const host = new URL(route.request().url()).hostname;
      const body = host === "app.example.test"
        ? '<iframe src="https://auth.example.test"></iframe><iframe src="https://other.test"></iframe>'
        : `<input aria-label="${host === "other.test" ? "Other" : "Login"}">`;
      return route.fulfill({ contentType: "text/html", body });
    });
    await run([{ type: "navigate", url: "https://app.example.test" }]);
    const fill = { type: "fill", secret: true, site: "example.test", text: "fixture" };
    const allowed = await run([{ ...fill, label: "Login" }]);
    assert.equal(allowed.error, null);
    assert.equal(await page.frames().find((frame) => frame.url().startsWith("https://auth.")).getByLabel("Login").inputValue(), "fixture");
    const otherRef = allowed.elements.text.match(/(f\d+e\d+) textbox "Other"/)[1];
    for (const target of [{ label: "Other" }, { ref: otherRef }]) {
      const blocked = await run([{ ...fill, ...target }]);
      assert.match(blocked.error.message, /not typed: .*other.test/);
    }
    const field = page.frames().find((frame) => frame.url().startsWith("https://other.")).getByLabel("Other");
    await field.focus();
    const typed = await run([{ ...fill, type: "type" }]);
    assert.match(typed.error.message, /not typed: .*other.test/);
    assert.equal(await field.inputValue(), "");
  });
});
