import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { spawn } from "node:child_process";
import { describeStep, DRAG_PRESS_MS, DRAG_STEP_MS, dragPath, humanPath, LOOK_STEPS, NAVIGATE_TIMEOUT_MS, onSite, parseRegion, POINTER_STEP_MS, pngSize, SETTLE_MS } from "./computer.mjs";
import { takeLines } from "./gond-mcp.mjs";
import { isHomePage } from "./home.mjs";
import { browserUpload } from "./browser-upload.mjs";
import { teachPage } from "./teach-script.mjs";
import { compactControls, listChanges, snapshotControls } from "./snapshot.mjs";

export const VIEWPORT = { width: 1280, height: 800 };
export const SCROLL_PIXELS = 100;
const SHOT_TIMEOUT_MS = 15_000;
const LOAD_WAIT_MS = 5_000;

const SCROLL_DELTA = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

/** Playwright's errors carry a call log after the first line; the model needs the first line. */
export function errorLine(error) {
  const text = error instanceof Error ? error.message : String(error);
  return text.split("\n")[0].replace(/^[a-zA-Z.]+: /, "").slice(0, 300);
}

const ACTION_TIMEOUT_MS = 5_000;
// A label may name something on a page that is still loading.
const FIND_TIMEOUT_MS = 8_000;
const LABEL_ROLES = ["button", "link", "menuitem", "tab", "option", "checkbox", "radio", "switch", "textbox", "searchbox", "combobox"];
const QUIET_MS = 150;
const SETTLE_MAX_MS = 1_500;
const DOWNLOAD_WAIT_MS = 15_000;
const MAX_READ_CHARS = 20_000;
const JPEG_QUALITY = 75;
// Lists kept for a later batch to compare with: a few per bot working in this browser.
const MAX_LISTS = 24;

/** The X clipboard of the person's display, which their Chrome and desktop share. */
const xclipClipboard = { read: () => readXclip(), write: (text) => writeXclip(text) };

export function readXclip(spawnAs = spawn, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnAs("xclip", ["-selection", "clipboard", "-o"], { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", (error) => reject(new Error(`The clipboard isn't available: ${error.message}`)));
    child.on("close", (code) => {
      // An empty clipboard is an error to xclip; to the bot it is just empty.
      if (code !== 0 && !/not available/i.test(err)) reject(new Error(`The clipboard failed: ${err.trim().slice(0, 200) || `xclip exited ${code}`}`));
      else resolve(out);
    });
  });
}

/**
 * xclip -i forks to keep serving the selection and holds whatever stdout it
 * was given, so a caller waiting for the pipe to close would wait forever:
 * its output goes nowhere and the first process's exit is the answer.
 */
export function writeXclip(text, spawnAs = spawn, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnAs("xclip", ["-selection", "clipboard", "-i"], { ...options, stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", (error) => reject(new Error(`The clipboard isn't available: ${error.message}`)));
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`The clipboard failed: xclip exited ${code}`))));
    child.stdin.on("error", () => undefined);
    child.stdin.end(text);
  });
}

export const clipText = (text, max = MAX_READ_CHARS) => (text.length > max ? `${text.slice(0, max)}\n[… ${text.length - max} more characters]` : text);

const centerOf = (box) => (box ? [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)] : null);

async function glide(current, from, to) {
  const start = from ?? [Math.max(0, to[0] - 48), Math.max(0, to[1] - 32)];
  for (const [x, y] of humanPath(start, to)) {
    await current.mouse.move(x, y);
    await current.waitForTimeout(POINTER_STEP_MS);
  }
}

// Keeping a press alive reads better with a millimetre of drift than with a frozen pointer.
async function holdAt(current, at, ms) {
  const offsets = [[1, 0], [0, 1], [-1, 0], [0, -1], [0, 0]];
  let left = ms;
  for (let i = 0; left > 0; i++) {
    const step = Math.min(left, 250);
    const [dx, dy] = offsets[i % offsets.length];
    await current.mouse.move(Math.max(0, at[0] + dx), Math.max(0, at[1] + dy));
    await current.waitForTimeout(step);
    left -= step;
  }
  if (ms > 0) await current.mouse.move(at[0], at[1]);
}

/** A sign-in detail held to a site goes only into a page of that site, checked again just before it is typed. */
function heldTo(current, step) {
  if (!step.site || onSite(current.url(), step.site)) return;
  let host = "another site";
  try {
    host = new URL(current.url()).host || host;
  } catch {}
  throw new Error(`not typed: the person gave that sign-in detail for ${step.site}, and this page is on ${host}. If this really is that site's sign-in, call request_login here so the person sees where it goes`);
}

async function checkFocusedSite(current, step) {
  let frame = current.mainFrame();
  while (frame) {
    heldTo(frame, step);
    const focused = await frame.evaluateHandle(() => {
      let el = document.activeElement;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
      return el;
    });
    try {
      frame = await focused.asElement()?.contentFrame();
    } finally {
      await focused.dispose();
    }
  }
}

function refError(error, ref) {
  const line = errorLine(error);
  if (/aria-ref|no element|not attached|detached/i.test(line)) return new Error(`${ref} isn't on the page any more; use a ref from the latest list, or a label`);
  if (/Timeout \d+ms exceeded/.test(line)) return new Error(`${ref} didn't become ready to use (hidden, covered or disabled): ${line}`);
  return error;
}

/**
 * The refs whose box is in the viewport but can't be hit at its middle: an
 * element scrolled out of a panel keeps its box, and a click there lands on
 * whatever the panel shows instead. Runs in the page.
 */
function clippedOf(boxes) {
  const near = (a, b) => Math.abs(a - b) < 1.5;
  const hits = (root, x, y) => root.elementsFromPoint(x, y).flatMap((el) => (el.shadowRoot && el.shadowRoot !== root ? [el, ...hits(el.shadowRoot, x, y)] : [el]));
  return boxes
    .filter(({ x, y, width, height }) => {
      const left = Math.max(x, 0);
      const top = Math.max(y, 0);
      const right = Math.min(x + width, innerWidth);
      const bottom = Math.min(y + height, innerHeight);
      if (right <= left || bottom <= top) return true;
      const [cx, cy] = [(left + right) / 2, (top + bottom) / 2];
      return !hits(document, cx, cy).some((el) => {
        const r = el.getBoundingClientRect();
        return near(r.x, x) && near(r.y, y) && near(r.width, width) && near(r.height, height);
      });
    })
    .map(({ ref }) => ref);
}

// The tag a listed element wears in the screenshot: one colour that reads on light pages and dark ones.
const MARK_COLOR = "#d6007a";

/**
 * Runs in the page: each listed element outlined, its ref in a small tag at its corner, over everything
 * and taking no clicks, for the screenshot alone (`clearMarks` takes it away). Its own closed shadow root
 * keeps the page's styles out, and styles set one property at a time pass a strict content policy.
 */
function drawMarks({ marks, color }) {
  const style = (element, properties) => {
    for (const [name, value] of Object.entries(properties)) element.style.setProperty(name, value, "important");
  };
  const host = document.createElement("gond-marks");
  style(host, { position: "fixed", inset: "0", "z-index": "2147483647", "pointer-events": "none", display: "block", margin: "0", padding: "0", border: "0", background: "transparent" });
  const root = host.attachShadow({ mode: "closed" });
  for (const { ref, x, y, width, height } of marks) {
    const outline = document.createElement("div");
    style(outline, { position: "absolute", left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`, "box-sizing": "border-box", border: `1.5px solid ${color}`, "border-radius": "3px", opacity: "0.8" });
    const tag = document.createElement("div");
    tag.textContent = ref;
    style(tag, {
      position: "absolute",
      left: `${Math.max(0, x)}px`,
      top: `${y >= 15 ? y - 15 : Math.max(0, y)}px`,
      font: "600 11px/14px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      "letter-spacing": "0",
      color: "#ffffff",
      background: color,
      padding: "0 3px",
      "border-radius": "3px",
      "white-space": "nowrap",
    });
    root.append(outline, tag);
  }
  document.documentElement.append(host);
}

function clearMarks() {
  for (const host of document.querySelectorAll("gond-marks")) host.remove();
}

export function marksOf(entries, view) {
  return entries
    .map(({ ref, box }) => ({ ref, x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }))
    .filter(({ x, y, width, height }) => x < view.width && y < view.height && x + width > 0 && y + height > 0);
}

/**
 * Runs in the page: its photos, for a bot that has to cite real ones (a product card's). The page's
 * own og:image first, as a store picks it to stand for the product, then every image big enough to be
 * a photo, largest on screen first. Only https addresses, never a data: or blob: one.
 */
export function photosOf() {
  const seen = new Set();
  const out = [];
  const add = (src, alt, width, height) => {
    try {
      const url = new URL(src, location.href);
      if (url.protocol !== "https:" || seen.has(url.href)) return;
      seen.add(url.href);
      out.push({ src: url.href, alt: String(alt ?? "").trim().slice(0, 80), width, height });
    } catch {
    }
  };
  for (const meta of document.querySelectorAll('meta[property="og:image"], meta[property="og:image:secure_url"], meta[name="twitter:image"]')) add(meta.content, "", 0, 0);
  const shown = [...document.images]
    .map((img) => ({ img, rect: img.getBoundingClientRect() }))
    .filter(({ img, rect }) => img.naturalWidth >= 150 && img.naturalHeight >= 150 && rect.width >= 80 && rect.height >= 80)
    .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
  for (const { img } of shown) add(img.currentSrc || img.src, img.alt, img.naturalWidth, img.naturalHeight);
  return out.slice(0, 12);
}

export function photoLines(photos) {
  if (!photos.length) return "No photos on this page.";
  return photos.map((p, i) => `${i + 1}. ${p.src}${p.width ? ` (${p.width}×${p.height})` : ""}${p.alt ? ` ${JSON.stringify(p.alt)}` : ""}`).join("\n");
}

function quiet({ quietMs, maxMs }) {
  return new Promise((resolve) => {
    let timer = null;
    const changed = new WeakSet();
    const observer = new MutationObserver((records) => {
      const meaningful = records.some((record) => {
        if (record.type !== "attributes") return true;
        if (record.attributeName === "style") return false;
        if (record.attributeName !== "class") return true;
        if (changed.has(record.target)) return false;
        changed.add(record.target);
        return true;
      });
      if (!meaningful) return;
      clearTimeout(timer);
      timer = setTimeout(done, quietMs);
    });
    function done() {
      clearTimeout(timer);
      clearTimeout(deadline);
      observer.disconnect();
      resolve();
    }
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    timer = setTimeout(done, quietMs);
    const deadline = setTimeout(done, maxMs);
  });
}

function uniqueName(dir, wanted, exists) {
  const safe = path.basename(wanted || "download").replace(/[\u0000-\u001f/\\]/g, "_").slice(0, 200) || "download";
  const dot = safe.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
  for (let n = 1; ; n++) {
    const name = n === 1 ? safe : `${stem} (${n})${ext}`;
    if (!exists(path.join(dir, name))) return name;
  }
}

/*
 * A host is one bot's Chrome now (one per screen), but the tabs are still kept
 * per bot: a batch runs on its bot's tab, lists only its bot's tabs, and a tab a
 * page opens belongs to whoever owns the page that opened it. Batches run one
 * at a time (the host's queue).
 */
export function createBrowser({ launch, fill = null, onTeach = () => undefined, clipboard = xclipClipboard, downloadsDir = path.join(os.homedir(), "Downloads") }) {
  let context = null;
  let bot = "";
  let active = null;
  let front = null;
  let mouse = { x: 0, y: 0 };
  // The button a step pressed and hasn't let go of yet, so a batch that fails partway lets it go.
  let pressed = null;
  const press = async (page, button) => {
    await page.mouse.down({ button });
    pressed = button;
  };
  const release = async (page, button) => {
    await page.mouse.up({ button });
    pressed = null;
  };
  const owners = new Map();
  const tabsOf = new Map();
  const mice = new Map();
  const dialogs = new Map();
  const dialogWaiters = [];
  const downloads = new Map();
  const saving = [];
  const adopting = [];
  const lists = new Map();
  let listCount = 0;
  const remember = (list) => {
    const id = `l${++listCount}`;
    lists.set(id, list);
    for (const old of lists.keys()) {
      if (lists.size <= MAX_LISTS) break;
      lists.delete(old);
    }
    return id;
  };

  let teaching = false;
  let teachReady = false;
  const taught = (event) => {
    if (teaching) onTeach(event);
  };

  const ownerOf = (page) => owners.get(page) ?? bot;
  const downloaded = (owner, line) => downloads.set(owner, [...(downloads.get(owner) ?? []), line]);

  const watch = (page) => {
    page.on?.("framenavigated", (frame) => {
      if (!teaching || frame !== page.mainFrame?.()) return;
      const url = frame.url();
      if (!/^https?:/.test(url)) return;
      // The title comes a moment after the address does.
      setTimeout(() => void Promise.resolve(page.title?.()).catch(() => "").then((title) => taught({ kind: "navigate", url, title: title ?? "" })), 500);
    });
    page.on?.("close", () => taught({ kind: "tab_close" }));
    page.on?.("dialog", (opened) => {
      // Leaving a page with unsaved changes is the step's own intent.
      if (opened.type() === "beforeunload") return void opened.accept().catch(() => undefined);
      dialogs.set(page, { page, opened, type: opened.type(), message: opened.message() });
      if (ownerOf(page) === bot) for (const waiter of dialogWaiters.splice(0)) waiter();
    });
    page.on?.("download", (download) => {
      const owner = ownerOf(page);
      saving.push(
        (async () => {
          await fs.mkdir(downloadsDir, { recursive: true });
          const taken = new Set((await fs.readdir(downloadsDir).catch(() => [])).map((name) => path.join(downloadsDir, name)));
          const name = uniqueName(downloadsDir, download.suggestedFilename(), (file) => taken.has(file));
          await download.saveAs(path.join(downloadsDir, name));
          downloaded(owner, `~/Downloads/${name}`);
          taught({ kind: "download", name });
        })().catch((error) => downloaded(owner, `a download failed: ${errorLine(error)}`)),
      );
    });
  };

  const claim = (page, owner) => {
    owners.set(page, owner);
    tabsOf.set(owner, page);
    if (owner === bot) active = page;
  };

  const open = async (maximized = false) => {
    if (context) return context;
    context = await launch({ maximized });
    // A browser a person opened exposes these too; leaving the automation flag on a page is the
    // single clearest "bot" signal, and a challenge starts before the bot can explain itself.
    await context.addInitScript?.(
      () => {
        try {
          Object.defineProperty(navigator, "webdriver", { get: () => undefined, configurable: true });
          if (!window.chrome) window.chrome = { runtime: {} };
        } catch {
          /* a page that froze navigator already has its own answer */
        }
      },
    ).catch?.(() => undefined);
    context.on("page", (page) => {
      watch(page);
      taught({ kind: "tab_open" });
      front = page;
      // A tab a page opens is its owner's; one with no opener (the person's Ctrl+T) goes to the bot that ran last.
      adopting.push(
        Promise.resolve(page.opener?.())
          .catch(() => null)
          .then((opener) => claim(page, opener && owners.has(opener) ? owners.get(opener) : bot)),
      );
    });
    for (const page of context.pages()) watch(page);
    front = context.pages().at(-1) ?? null;
    return context;
  };

  const livePages = () => context.pages().filter((p) => !p.isClosed());
  const ownPages = () => livePages().filter((p) => owners.get(p) === bot);
  const blank = (p) => !owners.has(p) && (/^(about:blank|chrome:\/\/new-?tab(-page)?\/?)$/.test(p.url()) || isHomePage(p.url()));

  const page = async () => {
    await open();
    await Promise.all(adopting.splice(0));
    if (!active || active.isClosed()) {
      active = ownPages().at(-1) ?? livePages().find(blank) ?? null;
      if (!active) {
        // A new tab opens in front.
        active = await context.newPage();
        front = active;
      }
      claim(active, bot);
    }
    return active;
  };

  const toFront = async (current) => {
    if (current === front) return;
    await current.bringToFront();
    front = current;
  };

  const passivePage = async () => {
    const pages = livePages().filter((p) => !owners.has(p) || owners.get(p) === bot);
    if (!pages.length) throw new Error("No browser page is open. Wait for the person to give control back.");
    if (pages.length > 1 && !dialogHere()) {
      const visible = await Promise.all(pages.map((p) => p.evaluate?.(() => document.visibilityState === "visible").catch(() => false)));
      if (visible.includes(true)) return pages[visible.indexOf(true)];
    }
    return pages.includes(active) ? active : pages.at(-1);
  };

  const dialogHere = () => {
    for (const [shown, open] of dialogs) {
      if (shown.isClosed()) dialogs.delete(shown);
      else if (owners.get(shown) === bot) return open;
    }
    return null;
  };

  const element = (current, ref) => current.locator(`aria-ref=${ref}`);

  const candidates = (frame, { label, role, exact }) => {
    const starts = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i");
    const tiers = exact ? [[label, { exact: true }]] : [[label, { exact: true }], [starts, {}], [label, { exact: false }]];
    const controls = tiers.map(([name, options]) => {
      if (role) return [frame.getByRole(role, { name, ...options })];
      return [
        ...LABEL_ROLES.map((kind) => frame.getByRole(kind, { name, ...options })),
        frame.getByLabel(name, options),
        frame.getByPlaceholder(name, options),
      ];
    });
    return role ? controls : [...controls, ...tiers.map(([text, options]) => [frame.getByText(text, options)])];
  };

  // A site that draws its own checkbox hides the input itself; its label is what a person clicks, and Playwright reads the state through it.
  const labelOf = async (current, candidate) => {
    const input = candidate.first();
    const kind = await input.evaluate((el) => (el instanceof HTMLInputElement && /^(checkbox|radio)$/.test(el.type) ? el.id || "-" : null), undefined, { timeout: 500 }).catch(() => null);
    if (!kind) return null;
    const around = input.locator("xpath=ancestor::label[1]");
    const label = kind === "-" ? around : around.or(current.locator(`label[for="${kind.replace(/["\\]/g, "\\$&")}"]`));
    const shown = label.filter({ visible: true });
    return (await shown.count().catch(() => 0)) > 0 ? shown.first() : null;
  };

  const matchIn = async (frame, choices) => {
    const candidate = choices.reduce((all, next) => all.or(next));
    const count = await candidate.count().catch(() => 0);
    if (!count) return null;
    const visible = (locator) => locator.filter({ visible: true });
    if (count > 1 && choices.length > 1) {
      const counts = await Promise.all(choices.map((locator) => visible(locator).count().catch(() => 0)));
      const first = counts.findIndex((n) => n > 0);
      if (first !== -1) return visible(choices[first]).first();
    } else if (await visible(candidate).count().catch(() => 0)) {
      return visible(candidate).first();
    }
    return labelOf(frame, candidate);
  };

  const findByLabel = async (current, step) => {
    const { find } = step;
    const deadline = Date.now() + FIND_TIMEOUT_MS;
    for (;;) {
      const frames = step.secret && !step.site ? [current] : current.frames?.() ?? [current];
      if (!frames.length) throw new Error("The page closed while looking for the field.");
      const searches = frames.map((frame) => ({ frame, tiers: candidates(frame, find) }));
      for (let i = 0; i < searches[0].tiers.length; i++) {
        const matches = await Promise.all(searches.map(({ frame, tiers }) => matchIn(frame, tiers[i])));
        const first = matches.find(Boolean);
        if (first) return first;
      }
      if (Date.now() > deadline) throw new Error(`Nothing ${find.role ? `with role ${find.role} ` : ""}labelled ${JSON.stringify(find.label)} appeared on the page`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };

  // A click that opens a dialog never finishes on its own: the page is paused until the dialog is answered.
  const untilDialog = (action) => {
    let stop;
    const opened = new Promise((resolve) => (stop = resolve));
    dialogWaiters.push(stop);
    action.catch(() => undefined);
    return Promise.race([action, opened]).finally(() => dialogWaiters.splice(dialogWaiters.indexOf(stop) >>> 0, 1));
  };

  const onElement = async (current, step, act) => {
    const el = step.find ? await findByLabel(current, step) : element(current, step.ref);
    try {
      if (step.ref && (await el.count()) === 0) throw new Error(`no element ${step.ref}`);
      if (!step.site) return await untilDialog(act(el));
      const field = await el.elementHandle({ timeout: ACTION_TIMEOUT_MS });
      try {
        const frame = await field.ownerFrame();
        if (!frame) throw new Error("The sign-in field is no longer on the page.");
        heldTo(frame, step);
        heldTo(current, step);
        return await untilDialog(act(field));
      } finally {
        await field.dispose();
      }
    } catch (error) {
      throw step.ref ? refError(error, step.ref) : error;
    }
  };

  const runStep = async (current, step) => {
    const dialog = dialogHere();
    if (dialog && step.type !== "dialog") {
      throw new Error(`A ${dialog.type} dialog is open ("${dialog.message.slice(0, 200)}"); answer it with dialog {accept: true or false} first`);
    }
    const options = { timeout: ACTION_TIMEOUT_MS };
    switch (step.type) {
      case "screenshot":
        return null;
      case "click": {
        const atOf = async (step) => {
          if (!step.ref && !step.find) return step.at;
          return onElement(current, step, async (el) => {
            await el.scrollIntoViewIfNeeded(options);
            return centerOf(await el.boundingBox());
          });
        };
        if (step.points) {
          for (const [index, point] of step.points.entries()) {
            await glide(current, mouse.x || mouse.y ? [mouse.x, mouse.y] : null, point);
            mouse = { x: point[0], y: point[1] };
            if (step.hold > 0) {
              await untilDialog(
                (async () => {
                  await press(current, step.button);
                  await holdAt(current, point, step.hold);
                  await release(current, step.button);
                })(),
              );
            } else {
              await untilDialog(current.mouse.click(point[0], point[1], { button: step.button, clickCount: step.count, delay: 30 }));
            }
            if (index < step.points.length - 1) await current.waitForTimeout(step.delay);
          }
          return null;
        }
        if ((step.ref || step.find) && !step.hold) {
          await onElement(current, step, (el) => el.click({ ...options, button: step.button, clickCount: step.count }));
          return null;
        }
        const at = (await atOf(step)) ?? [mouse.x, mouse.y];
        await glide(current, mouse.x || mouse.y ? [mouse.x, mouse.y] : null, at);
        mouse = { x: at[0], y: at[1] };
        if (step.hold > 0) {
          await untilDialog(
            (async () => {
              await press(current, step.button);
              await holdAt(current, at, step.hold);
              await release(current, step.button);
            })(),
          );
        } else {
          await untilDialog(current.mouse.click(at[0], at[1], { button: step.button, clickCount: step.count, delay: 30 }));
        }
        return null;
      }
      case "hold": {
        const at = step.ref || step.find
          ? await onElement(current, step, async (el) => {
              await el.scrollIntoViewIfNeeded(options);
              return centerOf(await el.boundingBox());
            })
          : step.at;
        await glide(current, mouse.x || mouse.y ? [mouse.x, mouse.y] : null, at);
        mouse = { x: at[0], y: at[1] };
        await untilDialog(
          (async () => {
            await press(current, step.button);
            await holdAt(current, at, step.ms);
            await release(current, step.button);
          })(),
        );
        return null;
      }
      case "mouse_down":
      case "mouse_up": {
        const at = step.ref || step.find
          ? await onElement(current, step, async (el) => {
              await el.scrollIntoViewIfNeeded(options);
              return centerOf(await el.boundingBox());
            })
          : step.at;
        if (at) {
          await glide(current, mouse.x || mouse.y ? [mouse.x, mouse.y] : null, at);
          mouse = { x: at[0], y: at[1] };
        }
        await untilDialog(step.type === "mouse_down" ? press(current, step.button) : release(current, step.button));
        return null;
      }
      case "move": {
        if (step.ref || step.find) {
          const at = await onElement(current, step, async (el) => {
            await el.scrollIntoViewIfNeeded(options);
            return centerOf(await el.boundingBox());
          });
          await glide(current, mouse.x || mouse.y ? [mouse.x, mouse.y] : null, at);
          mouse = { x: at[0], y: at[1] };
          return null;
        }
        await glide(current, mouse.x || mouse.y ? [mouse.x, mouse.y] : null, step.at);
        mouse = { x: step.at[0], y: step.at[1] };
        return null;
      }
      case "drag": {
        let from = step.from;
        let to = step.to;
        if (step.ref) {
          for (const ref of [step.ref, step.toRef]) if ((await element(current, ref).count()) === 0) throw refError(new Error(`no element ${ref}`), ref);
          const source = element(current, step.ref);
          await source.scrollIntoViewIfNeeded(options).catch((error) => {
            throw refError(error, step.ref);
          });
          from = centerOf(await source.boundingBox());
          to = centerOf(await element(current, step.toRef).boundingBox());
          if (!from || !to) throw new Error(`${from ? step.toRef : step.ref} isn't showing, so it can't be dragged`);
        }
        await glide(current, mouse.x || mouse.y ? [mouse.x, mouse.y] : null, from);
        await current.mouse.move(from[0], from[1]);
        await current.mouse.down();
        await current.waitForTimeout(DRAG_PRESS_MS);
        for (const [x, y] of dragPath(from, to)) {
          await current.mouse.move(x, y);
          await current.waitForTimeout(DRAG_STEP_MS);
        }
        await holdAt(current, to, step.hold);
        await current.mouse.up();
        mouse = { x: to[0], y: to[1] };
        return null;
      }
      case "type":
        heldTo(current, step);
        if (step.ref || step.find) await onElement(current, step, (el) => el.click(options));
        if (step.site) await checkFocusedSite(current, step);
        heldTo(current, step);
        await current.keyboard.type(step.text, { delay: 12 });
        return null;
      case "fill":
        heldTo(current, step);
        await onElement(current, step, (el) => el.fill(step.text, options));
        return null;
      case "select":
        heldTo(current, step);
        await onElement(current, step, (el) => el.selectOption(step.options, options));
        return null;
      case "check":
        await onElement(current, step, (el) => el.setChecked(step.checked, options));
        return null;
      case "upload":
        await onElement(current, step, async (el) => el.setInputFiles(await browserUpload(step), options));
        return null;
      case "read": {
        const text = step.ref || step.find ? await onElement(current, step, (el) => el.innerText(options)) : await current.locator("body").innerText(options);
        return clipText(text.replace(/\n{3,}/g, "\n\n").trim());
      }
      case "copy": {
        if (step.ref || step.find) {
          const text = await onElement(current, step, (el) => el.innerText(options));
          await clipboard.write(text);
        } else {
          await current.keyboard.press("ControlOrMeta+c");
        }
        return clipText(await clipboard.read());
      }
      case "paste":
        if (step.text !== null) await clipboard.write(step.text);
        await current.keyboard.press("ControlOrMeta+v");
        return null;
      case "clipboard":
        return clipText(await clipboard.read());
      case "images":
        return clipText(photoLines(await current.evaluate(photosOf)));
      case "wait_for":
        if (step.url) {
          await current.waitForURL((url) => url.href.includes(step.url), { timeout: step.ms, waitUntil: "commit" });
          return null;
        }
        await current.getByText(step.text).first().waitFor({ state: step.gone ? "hidden" : "visible", timeout: step.ms });
        return null;
      case "dialog": {
        if (!dialog) throw new Error("No dialog is open");
        const { opened } = dialog;
        dialogs.delete(dialog.page);
        if (step.accept) await opened.accept(step.text ?? undefined);
        else await opened.dismiss();
        return null;
      }
      case "key":
        for (const chord of step.keys) {
          await untilDialog(current.keyboard.press(chord));
          if (dialogHere()) break;
        }
        return null;
      case "scroll": {
        if ((step.ref || step.find) && !step.direction) {
          await onElement(current, step, (el) => el.scrollIntoViewIfNeeded(options));
          return null;
        }
        if (step.ref || step.find) await onElement(current, step, (el) => el.hover(options));
        else if (step.at) {
          mouse = { x: step.at[0], y: step.at[1] };
          await current.mouse.move(mouse.x, mouse.y);
        }
        const [dx, dy] = SCROLL_DELTA[step.direction];
        await current.mouse.wheel(dx * step.amount * SCROLL_PIXELS, dy * step.amount * SCROLL_PIXELS);
        return null;
      }
      case "wait":
        await current.waitForTimeout(step.ms);
        return null;
      case "navigate":
        await current.goto(step.url, { waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
        return null;
      case "back":
        await current.goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
        return null;
      case "forward":
        await current.goForward({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
        return null;
      case "reload":
        await current.reload({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
        return null;
      case "tab": {
        const pages = ownPages();
        if (step.index >= pages.length) throw new Error(`There is no tab ${step.index}; you have ${pages.length}`);
        claim(pages[step.index], bot);
        front = null;
        await toFront(active);
        return null;
      }
      case "new_tab": {
        const opened = await context.newPage();
        claim(opened, bot);
        front = null;
        await toFront(opened);
        if (step.url) await opened.goto(step.url, { waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
        return null;
      }
      case "close_tab": {
        const pages = ownPages();
        const target = step.index === null ? current : pages[step.index];
        if (!target) throw new Error(`There is no tab ${step.index}; you have ${pages.length}`);
        // Closing the last tab would close the window, and the person's browser with it.
        if (livePages().length === 1) throw new Error("That is the only tab; navigate it somewhere else instead");
        await target.close();
        active = ownPages().at(-1) ?? null;
        if (active) await toFront(active);
        else tabsOf.delete(bot);
        return null;
      }
      default:
        throw new Error(`Unknown step ${step.type}`);
    }
  };

  const settle = async (current) => {
    await current.waitForLoadState("domcontentloaded", { timeout: LOAD_WAIT_MS }).catch(() => undefined);
    if (current.evaluate) await current.evaluate(quiet, { quietMs: QUIET_MS, maxMs: SETTLE_MAX_MS }).catch(() => undefined);
    else await current.waitForTimeout(SETTLE_MS);
  };

  const viewOf = async (current) => (current.evaluate ? await current.evaluate(() => ({ width: innerWidth, height: innerHeight })).catch(() => null) : null);

  const inView = async (current, step) => {
    if (!step.at && !step.points && !step.from) return step;
    const view = (await viewOf(current)) ?? VIEWPORT;
    const point = ([x, y]) => [Math.min(x, view.width - 1), Math.min(y, view.height - 1)];
    if (step.points) return { ...step, points: step.points.map(point) };
    if (step.from) return { ...step, from: point(step.from), to: point(step.to) };
    return { ...step, at: point(step.at) };
  };

  // Unique to each document a page loads, without leaving anything on the page.
  const documentOf = async (current) => (current.evaluate ? await current.evaluate(() => performance.timeOrigin).catch(() => null) : null);

  const frameControls = async (current, controls) => {
    const [first] = await element(current, controls[0].ref).elementHandles();
    if (!first) return [];
    const frame = await first.ownerFrame().finally(() => first.dispose());
    if (!frame) return [];
    const host = await frame.frameElement();
    try {
      const [box, border, clipped] = await Promise.all([
        host.boundingBox(),
        host.evaluate((el) => ({ x: el.clientLeft, y: el.clientTop, width: el.offsetWidth, height: el.offsetHeight })),
        frame.evaluate(clippedOf, controls.map(({ ref, box }) => ({ ref, ...box }))),
      ]);
      if (!box || !border.width || !border.height) return [];
      const sx = box.width / border.width;
      const sy = box.height / border.height;
      const hidden = new Set(clipped);
      return controls.filter(({ ref }) => !hidden.has(ref)).map((control) => {
        const { x, y, width, height } = control.box;
        return { ...control, box: { x: box.x + (border.x + x) * sx, y: box.y + (border.y + y) * sy, width: width * sx, height: height * sy } };
      });
    } finally {
      await host.dispose();
    }
  };

  const elementsOf = async (current, view) => {
    if (!current.ariaSnapshot || !view) return null;
    try {
      const snapshot = await current.ariaSnapshot({ mode: "ai", boxes: true, timeout: SHOT_TIMEOUT_MS });
      const controls = snapshotControls(snapshot);
      const groups = Map.groupBy(controls, ({ ref }) => /^f\d+/.exec(ref)?.[0]);
      const boxes = (groups.get(undefined) ?? [])
        .filter(({ box }) => box.y + box.height > 0 && box.y < view.height && box.x + box.width > 0 && box.x < view.width)
        .map(({ ref, box }) => ({ ref, ...box }));
      groups.delete(undefined);
      const [clipped, ...frames] = await Promise.all([
        boxes.length ? current.evaluate(clippedOf, boxes).catch(() => []) : [],
        ...[...groups.values()].map((group) => frameControls(current, group).catch(() => [])),
      ]);
      const translated = new Map(frames.flat().map((control) => [control.ref, control]));
      const listed = groups.size ? controls.map((c) => (/^f\d/.test(c.ref) ? translated.get(c.ref) : c)).filter(Boolean) : controls;
      return compactControls(listed, view, new Set(clipped));
    } catch {
      return null;
    }
  };

  const run = async (steps, { view = "both", format = "jpeg", owner = "", zoom = null, since = null, marks = true, passive = false } = {}) => {
    const done = [];
    const outputs = [];
    let error = null;
    if (passive && (!context || steps.some((step) => !LOOK_STEPS.has(step.type)))) throw new Error("The person has control. Wait for them to give it back.");
    if (!passive) await open(true);
    await Promise.all(adopting.splice(0));
    bot = owner;
    active = tabsOf.get(bot) ?? null;
    mouse = mice.get(bot) ?? { x: 0, y: 0 };
    const current = passive ? await passivePage() : await page();
    if (!passive) {
      downloads.delete(bot);
      if (fill && (await fill(context, current).catch(() => false))) await settleSize(current);
      await toFront(current).catch(() => undefined);
    }
    const blocked = () => dialogHere() !== null;
    let dirty = false;
    for (const [index, raw] of steps.entries()) {
      try {
        if (dirty && (raw.type === "read" || raw.type === "images") && !blocked()) {
          await settle(await page());
          dirty = false;
        }
        const target = passive ? current : await page();
        const step = blocked() ? raw : await inView(target, raw);
        if (!LOOK_STEPS.has(step.type)) dirty = true;
        const text = await runStep(target, step);
        if (text !== null && text !== undefined) outputs.push({ index, text });
        done.push(describeStep(step));
      } catch (caught) {
        error = { index, message: errorLine(caught) };
        break;
      }
    }
    if (!passive && error && pressed) await release(current, pressed).catch(() => undefined);
    // An open dialog pauses the page's scripts, and a screenshot or snapshot with it would wait forever.
    if (dirty && !blocked()) await settle(await page());
    if (!passive && saving.length) await Promise.race([Promise.all(saving.splice(0)), new Promise((resolve) => setTimeout(resolve, DOWNLOAD_WAIT_MS))]);
    const shown = passive ? current : await page();
    const size = (blocked() ? null : await viewOf(shown)) ?? VIEWPORT;
    if (zoom) zoom = parseRegion(zoom, size);
    // The element list and the picture read the same settled page. A picture that labels the list waits
    // for it; a zoomed one is for small details the labels would cover.
    const listing = view === "image" || blocked() ? null : elementsOf(shown, size);
    const labelled = !passive && marks && view === "both" && !zoom;
    const picturing =
      view !== "text" && !blocked()
        ? (async () => {
            const listed = labelled ? await listing : null;
            const labels = listed ? marksOf(listed.entries, size) : [];
            const drawn = labels.length > 0 && (await shown.evaluate(drawMarks, { marks: labels, color: MARK_COLOR }).then(() => true, () => false));
            try {
              const shotOptions = format === "png" ? { type: "png", timeout: SHOT_TIMEOUT_MS } : { type: "jpeg", quality: JPEG_QUALITY, timeout: SHOT_TIMEOUT_MS };
              if (passive) shotOptions.caret = "initial";
              if (zoom) shotOptions.clip = zoom;
              const image = await shown.screenshot(shotOptions);
              const measured = pngSize(image) ?? (zoom ? { width: zoom.width, height: zoom.height } : size);
              return { image: image.toString("base64"), mime: format === "png" ? "image/png" : "image/jpeg", width: measured.width, height: measured.height };
            } finally {
              if (drawn) await shown.evaluate(clearMarks).catch(() => undefined);
            }
          })()
        : null;
    const [elements, shot] = await Promise.all([listing, picturing]);
    // A page that loaded again numbers its refs from the start, so only the same document can be compared.
    const doc = elements ? await documentOf(shown) : null;
    const before = since ? lists.get(since) : null;
    const changes = elements && before && before.owner === bot && before.page === shown && doc !== null && before.doc === doc ? listChanges(before.entries, elements.entries) : null;
    const listId = elements ? remember({ owner: bot, page: shown, doc, entries: elements.entries }) : null;
    const tabs = await Promise.all(ownPages().map(async (p, index) => ({ index, title: await p.title().catch(() => ""), url: p.url(), active: p === shown })));
    mice.set(bot, mouse);
    const dialog = dialogHere();
    const fetched = passive ? [] : downloads.get(bot) ?? [];
    if (!passive) downloads.delete(bot);
    return {
      ...shot,
      ...(shot ? {} : { width: size.width, height: size.height }),
      ...(zoom ? { zoom } : {}),
      url: shown.url(),
      title: tabs.find((tab) => tab.active)?.title ?? await shown.title().catch(() => ""),
      tabs,
      done,
      error,
      outputs,
      elements: elements ? { id: listId, text: changes ? changes.text : elements.text, note: elements.note, ...(changes ? { changes: { gone: changes.gone, same: changes.same } } : {}) } : null,
      dialog: dialog ? { type: dialog.type, message: dialog.message.slice(0, 500) } : null,
      downloads: fetched,
    };
  };

  const close = async () => {
    const current = context;
    context = null;
    active = null;
    front = null;
    for (const map of [owners, tabsOf, mice, dialogs, downloads, lists]) map.clear();
    await current?.close().catch(() => undefined);
  };

  const show = async (home) => {
    await open();
    await Promise.all(adopting.splice(0));
    const pages = livePages();
    const first = pages.length === 0 ? await context.newPage() : pages.length === 1 && blank(pages[0]) ? pages[0] : null;
    if (first && isHomePage(home) && first.url() !== home) await first.goto(home);
    return { ok: true };
  };

  const record = async (on) => {
    await open();
    teaching = Boolean(on);
    if (!teaching) return { ok: true };
    if (!teachReady) {
      teachReady = true;
      await context.exposeBinding("__gondTeach", ({ page }, event) => taught({ ...event, url: page?.url?.() ?? "" }));
      await context.addInitScript(teachPage);
    }
    for (const page of livePages()) for (const frame of page.frames?.() ?? []) await frame.evaluate(teachPage).catch(() => undefined);
    return { ok: true };
  };

  return { run, show, record, close, opened: () => context !== null };
}

async function settleSize(page) {
  let last = "";
  for (let waited = 0; waited < 1_500; waited += 100) {
    const now = await page.evaluate(() => `${innerWidth}x${innerHeight}`).catch(() => "");
    if (!now || now === last) return;
    last = now;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function maximizeWindow(context, page) {
  if (typeof context?.newCDPSession !== "function") return false;
  const cdp = await context.newCDPSession(page);
  try {
    const { windowId, bounds } = await cdp.send("Browser.getWindowForTarget");
    if (bounds.windowState === "maximized" || bounds.windowState === "fullscreen") return false;
    // Chrome won't go from minimized straight to maximized.
    if (bounds.windowState === "minimized") await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "maximized" } });
    return true;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

const DOCK_PX = 60;

export function windowArgs(width, height, maximized = false) {
  if (maximized) return ["--start-maximized"];
  const w = Math.round(width * 0.7);
  const h = Math.round(height * 0.7);
  return [`--window-size=${w},${h}`, `--window-position=${Math.round((width - w) / 2)},${Math.max(0, Math.round((height - DOCK_PX - h) / 2))}`];
}

// Like a Chrome the person opens, its page as big as the window, without
// the "controlled by automated test software" bar.
// No debugging port: Playwright drives it over a pipe only this host holds.
export const CHROME_ARGS = [
  "--password-store=basic",
  "--hide-crash-restore-bubble",
  "--disable-dev-shm-usage",
  "--disable-blink-features=AutomationControlled",
  "--no-first-run",
  "--no-default-browser-check",
];

function lockOf(target) {
  const at = target?.lastIndexOf("-") ?? -1;
  return at > 0 ? { host: target.slice(0, at), pid: Number(target.slice(at + 1)) } : null;
}

export async function profileHolder(profile, { readlink = fs.readlink, alive = isAlive, hostname = os.hostname() } = {}) {
  const lock = lockOf(await readlink(path.join(profile, "SingletonLock")).catch(() => null));
  if (!lock || lock.host !== hostname) return null;
  return Number.isInteger(lock.pid) && lock.pid > 0 && lock.pid !== process.pid && alive(lock.pid) ? lock.pid : null;
}

/**
 * A lock left by a Chrome on another host is stale: the box's container was
 * made again (an update) with a new hostname, and the profile kept its lock.
 * Chrome won't clear one it can't check and refuses to open the profile.
 */
export async function clearForeignLock(profile, { readlink = fs.readlink, rm = fs.rm, hostname = os.hostname() } = {}) {
  const lock = lockOf(await readlink(path.join(profile, "SingletonLock")).catch(() => null));
  if (!lock || lock.host === hostname) return false;
  await Promise.all(["SingletonLock", "SingletonSocket", "SingletonCookie"].map((name) => rm(path.join(profile, name), { force: true })));
  return true;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A Chrome the person opened from the dock shares this profile, so their
// sign-ins are the bots'. If it is still running when the bots need the
// browser it is closed (Chrome saves its session on SIGTERM) and this one
// opens the profile instead; two can't hold it at once.
async function freeProfile(profile) {
  const pid = await profileHolder(profile);
  if (!pid) return;
  process.kill(pid, "SIGTERM");
  for (let waited = 0; waited < 5_000 && isAlive(pid); waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
}

async function launchChrome({ maximized }) {
  const { chromium } = await import("playwright-core");
  const profile = process.env.GOND_BROWSER_PROFILE;
  if (!profile) throw new Error("GOND_BROWSER_PROFILE is not set");
  await clearForeignLock(profile);
  await freeProfile(profile);
  const headless = process.env.GOND_BROWSER_HEADLESS === "1";
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_BIN || "/usr/local/bin/google-chrome",
    headless,
    // Headed, the page is the window's; headless has no window to take it from.
    viewport: headless ? VIEWPORT : null,
    ignoreDefaultArgs: ["--enable-automation"],
    acceptDownloads: true,
    args: [...CHROME_ARGS, ...(headless ? [`--window-size=${VIEWPORT.width},${VIEWPORT.height}`] : windowArgs(Number(process.env.GOND_SCREEN_WIDTH) || VIEWPORT.width, Number(process.env.GOND_SCREEN_HEIGHT) || VIEWPORT.height, maximized))],
  });
  // The person closed the window: this host ends, and the next batch opens a new one.
  context.on("close", () => process.exit(0));
  return context;
}

function main() {
  const browser = createBrowser({ launch: launchChrome, onTeach: (step) => send({ event: "teach", step }), fill: process.env.GOND_BROWSER_HEADLESS === "1" ? null : maximizeWindow });
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  let queue = Promise.resolve();
  const input = { pending: "" };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    for (const line of takeLines(input, chunk)) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      queue = queue.then(async () => {
        try {
          if (message.op === "record") send({ id: message.id, result: await browser.record(message.on === true) });
          else if (message.op === "open") send({ id: message.id, result: await browser.show(String(message.home ?? "")) });
          else if (message.op === "run")
            send({
              id: message.id,
              result: await browser.run(message.steps, {
                view: message.view,
                format: message.format,
                owner: typeof message.bot === "string" ? message.bot : "",
                zoom: message.zoom ?? null,
                since: typeof message.since === "string" ? message.since : null,
                marks: message.marks !== false,
                passive: message.passive === true,
              }),
            });
          else if (message.op === "close") {
            await browser.close();
            send({ id: message.id, result: { ok: true } });
          } else send({ id: message.id, error: `Unknown op ${message.op}` });
        } catch (error) {
          send({ id: message.id, error: errorLine(error) });
        }
      });
    }
  });
  const quit = () => {
    void browser.close().finally(() => process.exit(0));
  };
  process.stdin.on("end", quit);
  process.on("SIGTERM", quit);
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) main();
