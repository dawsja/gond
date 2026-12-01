import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { spawn } from "node:child_process";
import { createBrowserProxy } from "./browser-proxy.mjs";
import { describeStep, DRAG_PRESS_MS, DRAG_STEP_MS, dragPath, humanPath, LOOK_STEPS, NAVIGATE_TIMEOUT_MS, onSite, POINTER_STEP_MS, pngSize, SETTLE_MS } from "./computer.mjs";
import { takeLines } from "./gond-mcp.mjs";
import { isHomePage } from "./home.mjs";
import { teachPage } from "./teach-script.mjs";
import { compactSnapshot, listChanges, snapshotControls } from "./snapshot.mjs";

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

const BLOCKED_NAV_PROTOCOLS = new Set(["file:", "chrome:", "chrome-extension:", "javascript:", "data:", "vbscript:"]);

export function assertNavigableUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) throw new Error("A valid HTTP or HTTPS URL is required");
  const trimmed = rawUrl.trim();
  if (trimmed === "about:blank") return trimmed;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Not a valid address: ${JSON.stringify(trimmed)}`);
  }
  if (BLOCKED_NAV_PROTOCOLS.has(parsed.protocol) || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new Error(`Navigation to ${parsed.protocol} addresses is blocked`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Addresses with embedded credentials are blocked");
  }
  return parsed.href;
}

export function inspectElementFormInfo(rawNode) {
  const empty = { controlName: null, controlRole: null, formMethod: null, formAction: null };
  if (!rawNode || rawNode.nodeType !== 1) return empty;
  const control =
    rawNode.closest?.('button, input, a, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="option"]') ??
    rawNode.closest?.("label")?.control ??
    rawNode;
  if (!control || control.nodeType !== 1) return empty;
  const tag = String(control.tagName ?? "").toLowerCase();
  if (tag === "html" || tag === "body") return empty;
  const trimName = (value) => {
    if (typeof value !== "string") return null;
    const text = value.replace(/\s+/g, " ").trim().slice(0, 200);
    return text || null;
  };
  let labelledByText = null;
  const labelledBy = control.getAttribute?.("aria-labelledby");
  if (labelledBy && control.ownerDocument) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => control.ownerDocument.getElementById(id)?.textContent ?? "")
      .join(" ");
    labelledByText = trimName(parts);
  }
  const inputType = tag === "input" ? String(control.getAttribute?.("type") ?? control.type ?? "text").toLowerCase() : "";
  const isPassword = tag === "input" && inputType === "password";
  const valueLabel =
    !isPassword && tag === "input" && ["submit", "button", "reset"].includes(inputType) ? trimName(control.value) : null;
  const controlName =
    trimName(control.getAttribute?.("aria-label")) ??
    labelledByText ??
    trimName(control.getAttribute?.("title")) ??
    valueLabel ??
    trimName(control.getAttribute?.("alt")) ??
    trimName(control.innerText ?? control.textContent) ??
    null;
  const explicitRole = trimName(control.getAttribute?.("role"));
  const implicitRole =
    tag === "button" || (tag === "input" && ["button", "submit", "reset", "image"].includes(inputType))
      ? "button"
      : tag === "a" && control.hasAttribute?.("href")
        ? "link"
        : tag === "textarea" || (tag === "input" && !["checkbox", "radio", "hidden"].includes(inputType))
          ? "textbox"
          : tag === "input" && (inputType === "checkbox" || inputType === "radio")
            ? inputType
            : tag === "select"
              ? "combobox"
              : tag || null;
  const controlRole = explicitRole ?? implicitRole;
  const form = control.form ?? control.closest?.("form") ?? null;
  if (!form) return { controlName, controlRole, formMethod: null, formAction: null };
  const ownFormProp = (prop) => {
    const desc = typeof HTMLFormElement !== "undefined" ? Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, prop) : null;
    return desc?.get ? desc.get.call(form) : form[prop];
  };
  const isSubmitControl =
    (tag === "button" && (!control.type || control.type === "submit")) ||
    (tag === "input" && (inputType === "submit" || inputType === "image"));
  const formElements = ownFormProp("elements");
  const submitter = isSubmitControl
    ? control
    : formElements
      ? [...formElements].find((el) => {
          const t = String(el.tagName ?? "").toLowerCase();
          const it = String(el.type ?? "").toLowerCase();
          return (t === "button" && (!it || it === "submit")) || (t === "input" && (it === "submit" || it === "image"));
        })
      : null;
  const rawMethod = (submitter?.hasAttribute?.("formmethod") ? submitter.formMethod : ownFormProp("method")) || "get";
  const formMethod = String(rawMethod).trim().toUpperCase() || null;
  const rawAction = (submitter?.hasAttribute?.("formaction") ? submitter.formAction : ownFormProp("action")) || form.ownerDocument?.location?.href || null;
  const formAction = typeof rawAction === "string" && rawAction.trim() ? rawAction.trim() : null;
  return { controlName, controlRole, formMethod, formAction };
}

export async function formInfo(current, target = {}) {
  const empty = { controlName: null, controlRole: null, formMethod: null, formAction: null };
  if (!current) return empty;
  if (target.el && typeof target.el.evaluate === "function") {
    return (await target.el.evaluate(inspectElementFormInfo).catch(() => null)) ?? empty;
  }
  if (target.ref && typeof current.locator === "function") {
    const el = current.locator(`aria-ref=${target.ref}`);
    if ((await el.count().catch(() => 0)) > 0) {
      return (await el.first().evaluate(inspectElementFormInfo).catch(() => null)) ?? empty;
    }
    return empty;
  }
  if (typeof current.evaluate !== "function") return empty;
  const at = Array.isArray(target.at) && target.at.length >= 2 ? [Number(target.at[0]), Number(target.at[1])] : null;
  return (
    (await current
      .evaluate((point) => {
        const emptyResult = { controlName: null, controlRole: null, formMethod: null, formAction: null };
        const deepFromPoint = (root, x, y) => {
          let node = root.elementFromPoint?.(x, y) ?? null;
          while (node?.shadowRoot) {
            const inner = node.shadowRoot.elementFromPoint?.(x, y);
            if (!inner || inner === node) break;
            node = inner;
          }
          return node;
        };
        const deepActive = () => {
          let node = document.activeElement;
          while (node) {
            if (node.shadowRoot?.activeElement) {
              node = node.shadowRoot.activeElement;
              continue;
            }
            if (node.tagName === "IFRAME" || node.tagName === "FRAME") {
              try {
                if (node.contentDocument?.activeElement) {
                  node = node.contentDocument.activeElement;
                  continue;
                }
              } catch {
                break;
              }
            }
            break;
          }
          return node;
        };
        const rawNode = point ? deepFromPoint(document, point[0], point[1]) : deepActive();
        if (!rawNode || rawNode.nodeType !== 1) return emptyResult;
        const control =
          rawNode.closest?.('button, input, a, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="option"]') ??
          rawNode.closest?.("label")?.control ??
          rawNode;
        if (!control || control.nodeType !== 1) return emptyResult;
        const tag = String(control.tagName ?? "").toLowerCase();
        if (tag === "html" || tag === "body") return emptyResult;
        const trimName = (value) => {
          if (typeof value !== "string") return null;
          const text = value.replace(/\s+/g, " ").trim().slice(0, 200);
          return text || null;
        };
        let labelledByText = null;
        const labelledBy = control.getAttribute?.("aria-labelledby");
        if (labelledBy && control.ownerDocument) {
          const parts = labelledBy
            .split(/\s+/)
            .map((id) => control.ownerDocument.getElementById(id)?.textContent ?? "")
            .join(" ");
          labelledByText = trimName(parts);
        }
        const inputType = tag === "input" ? String(control.getAttribute?.("type") ?? control.type ?? "text").toLowerCase() : "";
        const isPassword = tag === "input" && inputType === "password";
        const valueLabel =
          !isPassword && tag === "input" && ["submit", "button", "reset"].includes(inputType) ? trimName(control.value) : null;
        const controlName =
          trimName(control.getAttribute?.("aria-label")) ??
          labelledByText ??
          trimName(control.getAttribute?.("title")) ??
          valueLabel ??
          trimName(control.getAttribute?.("alt")) ??
          trimName(control.innerText ?? control.textContent) ??
          null;
        const explicitRole = trimName(control.getAttribute?.("role"));
        const implicitRole =
          tag === "button" || (tag === "input" && ["button", "submit", "reset", "image"].includes(inputType))
            ? "button"
            : tag === "a" && control.hasAttribute?.("href")
              ? "link"
              : tag === "textarea" || (tag === "input" && !["checkbox", "radio", "hidden"].includes(inputType))
                ? "textbox"
                : tag === "input" && (inputType === "checkbox" || inputType === "radio")
                  ? inputType
                  : tag === "select"
                    ? "combobox"
                    : tag || null;
        const controlRole = explicitRole ?? implicitRole;
        const form = control.form ?? control.closest?.("form") ?? null;
        if (!form) return { controlName, controlRole, formMethod: null, formAction: null };
        const ownFormProp = (prop) => {
          const desc = typeof HTMLFormElement !== "undefined" ? Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, prop) : null;
          return desc?.get ? desc.get.call(form) : form[prop];
        };
        const isSubmitControl =
          (tag === "button" && (!control.type || control.type === "submit")) ||
          (tag === "input" && (inputType === "submit" || inputType === "image"));
        const formElements = ownFormProp("elements");
        const submitter = isSubmitControl
          ? control
          : formElements
            ? [...formElements].find((el) => {
                const t = String(el.tagName ?? "").toLowerCase();
                const it = String(el.type ?? "").toLowerCase();
                return (t === "button" && (!it || it === "submit")) || (t === "input" && (it === "submit" || it === "image"));
              })
            : null;
        const rawMethod = (submitter?.hasAttribute?.("formmethod") ? submitter.formMethod : ownFormProp("method")) || "get";
        const formMethod = String(rawMethod).trim().toUpperCase() || null;
        const rawAction = (submitter?.hasAttribute?.("formaction") ? submitter.formAction : ownFormProp("action")) || form.ownerDocument?.location?.href || null;
        const formAction = typeof rawAction === "string" && rawAction.trim() ? rawAction.trim() : null;
        return { controlName, controlRole, formMethod, formAction };
      }, at)
      .catch(() => null)) ?? empty
  );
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

async function verifyFrameOrigin(current, step, el = null) {
  heldTo(current, step);
  if (!step.site) return;
  let origin;
  if (el && typeof el.evaluate === "function") {
    origin = await el.evaluate((node) => node?.ownerDocument?.location?.origin ?? "");
  } else if (typeof current.evaluate === "function") {
    origin = await current.evaluate(() => {
      let node = document.activeElement;
      while (node) {
        if (node.shadowRoot?.activeElement) {
          node = node.shadowRoot.activeElement;
          continue;
        }
        if (node.tagName === "IFRAME" || node.tagName === "FRAME") {
          try {
            if (node.contentDocument?.activeElement) {
              node = node.contentDocument.activeElement;
              continue;
            }
          } catch {
            return "null";
          }
        }
        break;
      }
      return (node ?? document).ownerDocument?.location?.origin ?? document.location?.origin ?? "";
    });
  } else {
    return;
  }
  if (typeof origin !== "string") return;
  if (!origin || origin === "null" || !onSite(origin, step.site)) {
    throw new Error(`not typed: the target input's frame origin (${origin || "unknown"}) does not match ${step.site}`);
  }
}

async function isPasswordElement(el) {
  if (!el || typeof el.evaluate !== "function") return false;
  return Boolean(
    await el
      .evaluate((node) => {
        if (!node || node.nodeType !== 1) return false;
        const input = node.closest?.("input") ?? node;
        return String(input.tagName ?? "").toLowerCase() === "input" && String(input.type ?? input.getAttribute?.("type") ?? "").toLowerCase() === "password";
      })
      .catch(() => false),
  );
}

async function isFocusedPassword(current) {
  if (!current || typeof current.evaluate !== "function") return false;
  return Boolean(
    await current
      .evaluate(() => {
        let node = document.activeElement;
        while (node?.shadowRoot?.activeElement) node = node.shadowRoot.activeElement;
        if (!node || node.nodeType !== 1) return false;
        return String(node.tagName ?? "").toLowerCase() === "input" && String(node.type ?? node.getAttribute?.("type") ?? "").toLowerCase() === "password";
      })
      .catch(() => false),
  );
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
      if (right <= left || bottom <= top) return false;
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

/** The listed elements a screenshot labels: the page's own, as a frame's boxes are in that frame's page. */
export function marksOf(entries, view) {
  return entries
    .filter(({ ref }) => !/^f\d/.test(ref))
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
    // A change to an element's inline style alone is an animation (a carousel, a ticker, a spinner), never
    // the page settling into what was asked; counting it held every batch on such a page for maxMs.
    const observer = new MutationObserver((records) => {
      if (records.every((record) => record.type === "attributes" && record.attributeName === "style")) return;
      clearTimeout(timer);
      timer = setTimeout(done, quietMs);
    });
    function done() {
      observer.disconnect();
      resolve();
    }
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    timer = setTimeout(done, quietMs);
    setTimeout(done, maxMs);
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
  const mutatingScriptRan = new WeakSet();
  const scriptPausedUntilNavigation = new WeakSet();
  const clearPageSecurityState = (targetPage) => {
    mutatingScriptRan.delete(targetPage);
    scriptPausedUntilNavigation.delete(targetPage);
  };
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
      if (!page.mainFrame || frame === page.mainFrame()) clearPageSecurityState(page);
      if (!teaching || frame !== page.mainFrame?.()) return;
      const url = frame.url();
      if (!/^https?:/.test(url)) return;
      // The title comes a moment after the address does.
      setTimeout(() => void Promise.resolve(page.title?.()).catch(() => "").then((title) => taught({ kind: "navigate", url, title: title ?? "" })), 500);
    });
    page.on?.("close", () => {
      clearPageSecurityState(page);
      taught({ kind: "tab_close" });
    });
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

  const open = async () => {
    if (context) return context;
    context = await launch();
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

  const dialogHere = () => {
    for (const [shown, open] of dialogs) {
      if (shown.isClosed()) dialogs.delete(shown);
      else if (owners.get(shown) === bot) return open;
    }
    return null;
  };

  const element = (current, ref) => current.locator(`aria-ref=${ref}`);

  // What a person would call it, best guess first: a control with that name, then a field with that label or hint, then any text.
  // Each kind is tried as an exact match, then text that starts with the label, then text that has it anywhere: "Total" is the total, not the subtotal.
  const candidates = (current, { label, role, exact }) => {
    const starts = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
    const tiers = exact ? [{ exact: true }] : [{ exact: true }, { starts: true }, { exact: false }];
    const by = (find) => tiers.map((tier) => find(tier.starts ? starts : label, tier.starts ? {} : { exact: tier.exact }));
    if (role) return by((name, options) => current.getByRole(role, { name, ...options }));
    return [
      ...LABEL_ROLES.flatMap((name) => by((text, options) => current.getByRole(name, { name: text, ...options })).slice(0, 1)),
      ...by((text, options) => current.getByLabel(text, options)).slice(0, 1),
      ...by((text, options) => current.getByPlaceholder(text, options)).slice(0, 1),
      ...LABEL_ROLES.flatMap((name) => by((text, options) => current.getByRole(name, { name: text, ...options })).slice(1)),
      ...by((text, options) => current.getByText(text, options)),
    ];
  };

  // A site that draws its own checkbox hides the input itself; its label is what a person clicks, and Playwright reads the state through it.
  const labelOf = async (current, candidate) => {
    const input = candidate.first();
    const kind = await input.evaluate((el) => (el instanceof HTMLInputElement && /^(checkbox|radio)$/.test(el.type) ? el.id || "-" : null)).catch(() => null);
    if (!kind) return null;
    const around = input.locator("xpath=ancestor::label[1]");
    const label = kind === "-" ? around : around.or(current.locator(`label[for="${kind.replace(/["\\]/g, "\\$&")}"]`));
    const shown = label.filter({ visible: true });
    return (await shown.count().catch(() => 0)) > 0 ? shown.first() : null;
  };

  const findByLabel = async (current, find) => {
    const deadline = Date.now() + FIND_TIMEOUT_MS;
    for (;;) {
      for (const candidate of candidates(current, find)) {
        const shown = candidate.filter({ visible: true });
        if ((await shown.count().catch(() => 0)) > 0) return shown.first();
        if ((await candidate.count().catch(() => 0)) > 0) {
          const label = await labelOf(current, candidate);
          if (label) return label;
        }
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
    if (step.find) {
      const el = await findByLabel(current, step.find);
      return untilDialog(act(el));
    }
    const el = element(current, step.ref);
    try {
      if ((await el.count()) === 0) throw new Error(`no element ${step.ref}`);
      return await untilDialog(act(el));
    } catch (error) {
      throw refError(error, step.ref);
    }
  };

  const isFormSubmitPage = async (current) => {
    if (typeof current.navigationTransitionType === "function") {
      return (await current.navigationTransitionType().catch(() => null)) === "form_submit";
    }
    if (typeof context?.newCDPSession !== "function") return false;
    const cdp = await context.newCDPSession(current).catch(() => null);
    if (!cdp) return false;
    try {
      const history = await cdp.send("Page.getNavigationHistory");
      const entry = history?.entries?.[history.currentIndex];
      return entry?.transitionType === "form_submit";
    } catch {
      return false;
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  };

  const safeReload = async (current) => {
    if (await isFormSubmitPage(current)) {
      const targetUrl = assertNavigableUrl(current.url());
      await current.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
    } else {
      await current.reload({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
    }
    clearPageSecurityState(current);
  };

  const prepareCredentialFill = async (current, step) => {
    if (step.secret && mutatingScriptRan.has(current)) {
      await safeReload(current);
    }
    heldTo(current, step);
  };

  const runStep = async (step) => {
    const current = await page();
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
        await prepareCredentialFill(current, step);
        if (step.ref || step.find) {
          await onElement(current, step, async (el) => {
            await verifyFrameOrigin(current, step, el);
            await el.click(options);
          });
        }
        await verifyFrameOrigin(current, step);
        await current.keyboard.type(step.text, { delay: 12 });
        if (step.secret) scriptPausedUntilNavigation.add(current);
        return null;
      case "fill":
        await prepareCredentialFill(current, step);
        await onElement(current, step, async (el) => {
          await verifyFrameOrigin(current, step, el);
          await el.fill(step.text, options);
        });
        if (step.secret) scriptPausedUntilNavigation.add(current);
        return null;
      case "select":
        await prepareCredentialFill(current, step);
        await onElement(current, step, async (el) => {
          await verifyFrameOrigin(current, step, el);
          await el.selectOption(step.options, options);
        });
        if (step.secret) scriptPausedUntilNavigation.add(current);
        return null;
      case "check":
        await onElement(current, step, (el) => el.setChecked(step.checked, options));
        return null;
      case "upload":
        await onElement(current, step, (el) => el.setInputFiles(step.path, options));
        return null;
      case "read": {
        const text = step.ref || step.find
          ? await onElement(current, step, async (el) => {
              if (await isPasswordElement(el)) throw new Error("Cannot read the value of a password field");
              return el.innerText(options);
            })
          : await current.locator("body").innerText(options);
        return clipText(text.replace(/\n{3,}/g, "\n\n").trim());
      }
      case "copy": {
        if (step.ref || step.find) {
          const text = await onElement(current, step, async (el) => {
            if (await isPasswordElement(el)) throw new Error("Cannot copy from a password field");
            return el.innerText(options);
          });
          await clipboard.write(text);
        } else {
          if (await isFocusedPassword(current)) throw new Error("Cannot copy from a password field");
          if (scriptPausedUntilNavigation.has(current)) throw new Error("Copying from the page is blocked after filling credentials until navigation");
          await current.keyboard.press("ControlOrMeta+c");
        }
        return clipText(await clipboard.read());
      }
      case "paste":
        if (step.text !== null) await clipboard.write(step.text);
        await current.keyboard.press("ControlOrMeta+v");
        return null;
      case "clipboard":
        if (scriptPausedUntilNavigation.has(current)) throw new Error("Reading the clipboard is blocked after filling credentials until navigation");
        return clipText(await clipboard.read());
      case "evaluate": {
        if (scriptPausedUntilNavigation.has(current)) {
          throw new Error("JavaScript evaluation is paused on this page after filling credentials until navigation or reload");
        }
        mutatingScriptRan.add(current);
        const value = await current.evaluate(step.script);
        return clipText(JSON.stringify(value ?? null) ?? "null");
      }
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
      case "navigate": {
        const targetUrl = assertNavigableUrl(step.url);
        await current.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
        clearPageSecurityState(current);
        return null;
      }
      case "back":
        await current.goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
        clearPageSecurityState(current);
        return null;
      case "forward":
        await current.goForward({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
        clearPageSecurityState(current);
        return null;
      case "reload":
        await safeReload(current);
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
        const targetUrl = step.url ? assertNavigableUrl(step.url) : null;
        const opened = await context.newPage();
        claim(opened, bot);
        front = null;
        await toFront(opened);
        if (targetUrl) await opened.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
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
  // Unique to each document a page loads, without leaving anything on the page.
  const documentOf = async (current) => (current.evaluate ? await current.evaluate(() => performance.timeOrigin).catch(() => null) : null);

  const elementsOf = async (current, view) => {
    if (!current.ariaSnapshot || !view) return null;
    try {
      const snapshot = await current.ariaSnapshot({ mode: "ai", boxes: true, timeout: SHOT_TIMEOUT_MS });
      // A ref inside a frame has its box in the frame's own page, which this document can't hit-test.
      const boxes = snapshotControls(snapshot)
        .filter(({ ref }) => !/^f\d/.test(ref))
        .map(({ ref, box }) => ({ ref, ...box }));
      const clipped = await current.evaluate(clippedOf, boxes).catch(() => []);
      return compactSnapshot(snapshot, view, new Set(clipped));
    } catch {
      return null;
    }
  };

  const run = async (steps, { view = "both", format = "jpeg", owner = "", zoom = null, since = null, marks = true } = {}) => {
    const done = [];
    const outputs = [];
    let error = null;
    await open();
    await Promise.all(adopting.splice(0));
    bot = owner;
    active = tabsOf.get(bot) ?? null;
    mouse = mice.get(bot) ?? { x: 0, y: 0 };
    downloads.delete(bot);
    const current = await page();
    // A bot works in the whole window: one a person shrank, moved or minimized is maximized again before any step.
    if (fill && (await fill(context, current).catch(() => false))) await settleSize(current);
    await toFront(current).catch(() => undefined);
    for (const [index, step] of steps.entries()) {
      try {
        const text = await runStep(step);
        if (text !== null && text !== undefined) outputs.push({ index, text });
        done.push(describeStep(step));
      } catch (caught) {
        error = { index, message: errorLine(caught) };
        break;
      }
    }
    if (error && pressed) await release(current, pressed).catch(() => undefined);
    // An open dialog pauses the page's scripts, and a screenshot or snapshot with it would wait forever.
    const blocked = () => dialogHere() !== null;
    if (steps.some((step) => !LOOK_STEPS.has(step.type)) && !blocked()) await settle(await page());
    if (saving.length) await Promise.race([Promise.all(saving.splice(0)), new Promise((resolve) => setTimeout(resolve, DOWNLOAD_WAIT_MS))]);
    const shown = await page();
    const size = (blocked() ? null : await viewOf(shown)) ?? VIEWPORT;
    // The element list and the picture read the same settled page. A picture that labels the list waits
    // for it; a zoomed one is for small details the labels would cover.
    const listing = view === "image" || blocked() ? null : elementsOf(shown, size);
    const labelled = marks && view === "both" && !zoom;
    const picturing =
      view !== "text" && !blocked()
        ? (async () => {
            const listed = labelled ? await listing : null;
            const labels = listed ? marksOf(listed.entries, size) : [];
            const drawn = labels.length > 0 && (await shown.evaluate(drawMarks, { marks: labels, color: MARK_COLOR }).then(() => true, () => false));
            try {
              const shotOptions = format === "png" ? { type: "png", timeout: SHOT_TIMEOUT_MS } : { type: "jpeg", quality: JPEG_QUALITY, timeout: SHOT_TIMEOUT_MS };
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
    const fetched = downloads.get(bot) ?? [];
    downloads.delete(bot);
    return {
      ...shot,
      ...(shot ? {} : { width: size.width, height: size.height }),
      ...(zoom ? { zoom } : {}),
      url: shown.url(),
      title: await shown.title().catch(() => ""),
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

  const inspectTarget = async (target = {}, { owner = "" } = {}) => {
    await open();
    await Promise.all(adopting.splice(0));
    bot = owner;
    active = tabsOf.get(bot) ?? null;
    const current = await page();
    if (target.find) {
      const el = await findByLabel(current, target.find).catch(() => null);
      if (!el) return { controlName: null, controlRole: null, formMethod: null, formAction: null };
      return formInfo(current, { el });
    }
    return formInfo(current, target);
  };

  const evaluateScript = async (script, { owner = "" } = {}) => {
    await open();
    await Promise.all(adopting.splice(0));
    bot = owner;
    active = tabsOf.get(bot) ?? null;
    const current = await page();
    if (scriptPausedUntilNavigation.has(current)) {
      throw new Error("JavaScript evaluation is paused on this page after filling credentials until navigation or reload");
    }
    mutatingScriptRan.add(current);
    return current.evaluate(script);
  };

  return { run, show, record, close, formInfo: inspectTarget, evaluate: evaluateScript, opened: () => context !== null };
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

/** A fresh screen's browser: 70% of the screen, centred above the dock, until a bot uses it and it is maximized. */
export function windowArgs(width, height) {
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

async function launchChrome() {
  const { chromium } = await import("playwright-core");
  const profile = process.env.GOND_BROWSER_PROFILE;
  if (!profile) throw new Error("GOND_BROWSER_PROFILE is not set");
  await clearForeignLock(profile);
  await freeProfile(profile);
  const headless = process.env.GOND_BROWSER_HEADLESS === "1";
  const proxy = process.env.GOND_DISABLE_BROWSER_PROXY === "1" ? null : createBrowserProxy();
  let proxyServer = null;
  if (proxy) {
    try {
      proxyServer = await proxy.url();
    } catch (error) {
      await proxy.dispose().catch(() => undefined);
      throw error;
    }
  }
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROME_BIN || "/usr/local/bin/google-chrome",
      headless,
      // Headed, the page is the window's; headless has no window to take it from.
      viewport: headless ? VIEWPORT : null,
      ignoreDefaultArgs: ["--enable-automation"],
      acceptDownloads: true,
      ...(proxyServer ? { proxy: { server: proxyServer } } : {}),
      args: [...CHROME_ARGS, ...(headless ? [`--window-size=${VIEWPORT.width},${VIEWPORT.height}`] : windowArgs(Number(process.env.GOND_SCREEN_WIDTH) || VIEWPORT.width, Number(process.env.GOND_SCREEN_HEIGHT) || VIEWPORT.height))],
    });
  } catch (error) {
    await proxy?.dispose().catch(() => undefined);
    throw error;
  }
  // The person closed the window: this host ends, and the next batch opens a new one.
  context.on("close", () => {
    void proxy?.dispose().catch(() => undefined).finally(() => process.exit(0));
  });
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
          else if (message.op === "form_info")
            send({
              id: message.id,
              result: await browser.formInfo(message.target ?? {}, { owner: typeof message.bot === "string" ? message.bot : "" }),
            });
          else if (message.op === "evaluate")
            send({
              id: message.id,
              result: await browser.evaluate(message.script, { owner: typeof message.bot === "string" ? message.bot : "" }),
            });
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
