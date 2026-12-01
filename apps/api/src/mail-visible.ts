import { parse, type DefaultTreeAdapterTypes } from "parse5";

import {
  GLOBAL,
  Unverifiable,
  and,
  attr,
  declarations,
  familyName,
  fraction,
  isElement,
  legacyColor,
  length,
  matchedRules,
  number,
  parseColor,
  readStyles,
  split,
  tokens,
  type Decl,
  type Ink,
  type Sheet,
  type View,
} from "./mail-css.ts";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type Verdict = "show" | "doubt" | "hidden";
type Effect = "ok" | "hide" | "unknown" | "cover";
type Cand<T> = { v: T | null; doubt: boolean };
type Applied = Decl & { rank: number; spec: number; order: number };
type Entry = { set?: Applied; doubts: Applied[] };

type State = {
  inks: Cand<Ink>[];
  fill: Cand<Ink>[] | null;
  papers: Cand<number>[];
  sizes: Cand<number>[];
  links: Cand<Ink>[];
  opacity: number;
  clipX: boolean;
  nowrap: boolean;
  lineZero: boolean;
  customFont: boolean;
};

const MAX_MARKUP = 256_000;
const MAX_VISIBLE_TEXT = 24_000;
const MAX_DEPTH = 96;
const MAX_CANDIDATES = 8;
const MIN_TEXT_PX = 6;
const HTML_MARKUP = /<[!/?a-zA-Z][^>]*>/;

const VIEWS: View[] = [{ width: 375, dpr: 3, portrait: true }, { width: 1024, dpr: 1, portrait: false }];
const LINK = "-gond-link";
const BLACK: Ink = { lum: 0, alpha: 1 };
const LINK_INKS: Ink[] = [{ lum: 0.0617, alpha: 1 }, { lum: 0.0419, alpha: 1 }];
const ZERO = /^[+-]?(?:0+\.?0*|\.0+)(?:[a-z]+|%)?$/;
const UNRENDERED = new Set(["area", "audio", "base", "canvas", "datalist", "embed", "frame", "frameset", "head", "iframe", "img", "input", "link", "math", "meta", "noembed", "noframes", "noscript", "object", "optgroup", "option", "param", "picture", "rp", "script", "select", "source", "style", "svg", "template", "textarea", "title", "track", "video"]);
const BLOCK = new Set(["address", "article", "aside", "blockquote", "body", "br", "caption", "center", "dd", "details", "dialog", "dir", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "html", "legend", "li", "main", "menu", "nav", "ol", "p", "pre", "section", "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul"]);
const BG_TAGS = new Set(["body", "table", "tbody", "thead", "tfoot", "tr", "td", "th"]);
const FONT_SIZES: Partial<Record<string, number>> = { "xx-small": 9, "x-small": 10, small: 13, medium: 16, large: 18, "x-large": 24, "xx-large": 32, "xxx-large": 48 };
const STATEFUL = new Set(["color", "text-fill-color", "background-color", "background-image", "font-size", "line-height", "white-space", "text-wrap", "text-wrap-mode", "overflow-x", "overflow-y", "font-family", "opacity", "top", "right", "bottom", "left", "inset", "inset-block", "inset-inline", "inset-block-start", "inset-block-end", "inset-inline-start", "inset-inline-end", "z-index"]);
const OFFSETS = ["top", "right", "bottom", "left", "inset", "inset-block", "inset-inline", "inset-block-start", "inset-block-end", "inset-inline-start", "inset-inline-end", "z-index"];

const HARMLESS_PROPERTIES = new Set([
  "align-content", "align-items", "align-self", "appearance", "aspect-ratio", "background-attachment", "background-blend-mode", "background-clip", "background-origin", "background-position", "background-position-x", "background-position-y", "background-repeat", "background-size",
  "box-align", "box-decoration-break", "box-direction", "box-flex", "box-orient", "box-pack", "box-shadow", "box-sizing", "break-after", "break-before", "break-inside", "caption-side", "caret-color", "clear", "color-adjust", "color-scheme",
  "column-count", "column-fill", "column-gap", "column-rule", "column-rule-color", "column-rule-style", "column-rule-width", "column-span", "column-width", "columns", "contain", "content", "counter-increment", "counter-reset", "cursor", "direction", "empty-cells",
  "flex", "flex-basis", "flex-direction", "flex-flow", "flex-grow", "flex-shrink", "flex-wrap", "float", "font-display", "font-feature-settings", "font-kerning", "font-optical-sizing", "font-smoothing", "font-stretch", "font-style", "font-synthesis", "font-variant", "font-variant-caps", "font-variant-east-asian", "font-variant-ligatures", "font-variant-numeric", "font-variation-settings", "font-weight", "forced-color-adjust",
  "gap", "grid-auto-columns", "grid-auto-flow", "grid-auto-rows", "grid-gap", "grid-template", "grid-template-columns", "grid-template-rows", "hyphenate-character", "hyphens", "image-rendering", "interpolation-mode", "isolation", "justify-content", "justify-items", "justify-self", "line-break",
  "list-style", "list-style-image", "list-style-position", "list-style-type", "min-block-size", "min-height", "min-inline-size", "min-width", "object-fit", "object-position", "order", "orphans", "osx-font-smoothing", "outline-color", "outline-style", "overflow-scrolling", "overflow-wrap",
  "page-break-after", "page-break-before", "page-break-inside", "place-content", "place-items", "place-self", "pointer-events", "print-color-adjust", "quotes", "resize", "row-gap", "ruby-position", "scroll-behavior", "scrollbar-color", "scrollbar-width", "speak", "src", "supported-color-schemes",
  "tab-size", "table-layout", "tap-highlight-color", "text-align", "text-align-last", "text-combine-upright", "text-decoration-color", "text-decoration-line", "text-decoration-skip", "text-decoration-skip-ink", "text-decoration-style", "text-emphasis", "text-emphasis-color", "text-emphasis-style", "text-justify", "text-orientation", "text-overflow", "text-rendering", "text-shadow", "text-size-adjust", "text-stroke-color", "text-transform", "text-underline-offset", "text-underline-position", "text-wrap-style",
  "touch-action", "touch-callout", "transition", "transition-delay", "transition-duration", "transition-property", "transition-timing-function", "unicode-range", "user-drag", "user-select", "widows", "will-change", "word-break", "word-wrap", "writing-mode",
]);

export function stripInvisibleMailText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f­؜᠎​‎‏‪-‮⁠-⁯﻿\u{e0000}-\u{e007f}]/gu, "");
}

const cap = <T>(list: Cand<T>[]): Cand<T>[] => (list.length > MAX_CANDIDATES ? [...list.slice(0, MAX_CANDIDATES), { v: null, doubt: true }] : list);

function ratio(value: string): number | null {
  return GLOBAL.test(value) ? 1 : fraction(value);
}

function effect(prop: string, value: string, em: number): Effect {
  if (GLOBAL.test(value)) return "ok";
  switch (prop) {
    case "display":
      return value === "none" ? "hide" : /^[a-z-]+(?: [a-z-]+)*$/.test(value) ? "ok" : "unknown";
    case "visibility":
      return value === "visible" ? "ok" : /^(?:hidden|collapse)$/.test(value) ? "hide" : "unknown";
    case "content-visibility":
      return /^(?:visible|auto)$/.test(value) ? "ok" : value === "hidden" ? "hide" : "unknown";
    case "filter": case "clip": case "clip-path": case "mask": case "mask-image": case "mask-border": case "box-reflect": case "line-clamp": case "max-lines": case "font-size-adjust": case "text-security":
      return /^(?:none|auto)$/.test(value) ? "ok" : "hide";
    case "animation": case "animation-name":
      return /^none(?:\s*,\s*none)*$/.test(value) ? "ok" : "hide";
    case "width": case "height": case "max-width": case "max-height":
      return ZERO.test(value) ? "hide" : "ok";
    case "letter-spacing": case "word-spacing": {
      if (value === "normal") return "ok";
      const px = length(value, em);
      if (px === null) return "unknown";
      return px < -em / (prop === "letter-spacing" ? 4 : 2) ? "hide" : "ok";
    }
    case "text-indent": {
      const first = tokens(value)[0] ?? "";
      const pct = /^([+-]?[\d.]+)%$/.exec(first);
      const px = pct ? Number(pct[1]) * 10 : length(first, em);
      if (px === null || Number.isNaN(px)) return "unknown";
      return px < -50 || px > 1000 ? "hide" : "ok";
    }
    case "vertical-align": {
      if (/^(?:baseline|top|middle|bottom|sub|super|text-top|text-bottom)$/.test(value)) return "ok";
      const px = /^[+-]?[\d.]+%$/.test(value) ? 0 : length(value, em);
      return px === null ? "unknown" : Math.abs(px) > 200 ? "hide" : "ok";
    }
    case "unicode-bidi":
      return /^(?:normal|embed|isolate|plaintext)$/.test(value) ? "ok" : "hide";
    case "zoom": {
      if (/^(?:normal|reset)$/.test(value)) return "ok";
      const n = ratio(value);
      return n === null ? "unknown" : n < 0.5 ? "hide" : "ok";
    }
    case "text-stroke": case "text-stroke-width":
      return tokens(value).some((token) => (length(token, em) ?? 0) > 1) ? "hide" : "ok";
    case "text-decoration": case "text-decoration-thickness":
      return tokens(value).some((token) => (length(token, em) ?? 0) > 3) ? "hide" : "ok";
    case "position":
      return /^(?:static|relative)$/.test(value) ? "ok" : "cover";
    case "transform": case "translate": case "rotate": case "scale": case "perspective": case "offset-path":
      return value === "none" ? "ok" : "cover";
    case "mix-blend-mode":
      return value === "normal" ? "ok" : "cover";
    case "backdrop-filter":
      return value === "none" ? "ok" : "cover";
    case "outline-offset": case "border-image-outset":
      return ZERO.test(value) ? "ok" : "cover";
    case "outline": case "outline-width":
      return tokens(value).some((token) => (length(token, em) ?? 0) > 10) ? "cover" : "ok";
    case "border-image":
      return value.split("/").length > 2 ? "cover" : "ok";
    case "grid-area": case "grid-row": case "grid-row-start": case "grid-row-end": case "grid-column": case "grid-column-start": case "grid-column-end":
      return value === "auto" ? "ok" : "cover";
  }
  if (/^border-.*(?:color|style|radius|collapse|spacing|image-(?:source|slice|repeat|width))$/.test(prop)) return "ok";
  if (/^(?:margin|padding)(?:-|$)/.test(prop) || /^border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-width)?$/.test(prop)) {
    const margin = prop.startsWith("margin");
    for (const token of tokens(value)) {
      if (/^(?:auto|thin|medium|thick|none|hidden|solid|dashed|dotted|double|groove|ridge|inset|outset)$/.test(token) || parseColor(token) !== null) continue;
      const pct = /^([+-]?[\d.]+)%$/.exec(token);
      const px = pct ? Number(pct[1]) * 10 : length(token, em);
      if (px === null || Number.isNaN(px)) return "unknown";
      if (margin && px < -10) return "cover";
      if (Math.abs(px) > 1000) return "hide";
    }
    return "ok";
  }
  if (STATEFUL.has(prop) || HARMLESS_PROPERTIES.has(prop) || prop.startsWith("mso-") || prop.startsWith("-premailer-")) return "ok";
  return "unknown";
}

function browserDefaults(el: Element): Decl[] {
  const decl = (prop: string, value: string): Decl => ({ prop, value, important: false });
  switch (el.tagName) {
    case "a": return attr(el, "href") === undefined ? [] : [decl("color", LINK)];
    case "mark": return [decl("background-color", "yellow"), decl("color", "black")];
    case "small": case "sub": case "sup": return [decl("font-size", "smaller")];
    case "pre": case "nobr": case "xmp": case "listing": return [decl("white-space", "pre")];
    default: return [];
  }
}

function presentationalHints(el: Element): Decl[] {
  const found: Decl[] = [];
  const add = (prop: string, value: string) => found.push({ prop, value, important: false });
  const get = (name: string) => attr(el, name)?.trim().toLowerCase();
  if ((el.tagName === "td" || el.tagName === "th") && attr(el, "nowrap") !== undefined) add("white-space", "nowrap");
  if (BG_TAGS.has(el.tagName)) {
    const bgcolor = get("bgcolor");
    if (bgcolor) add("background-color", legacyColor(bgcolor));
    if (get("background")) add("background-image", "url()");
  }
  const text = el.tagName === "body" ? get("text") : undefined;
  if (text) add("color", legacyColor(text));
  if (el.tagName === "font") {
    const color = get("color");
    if (color) add("color", legacyColor(color));
    const face = get("face");
    if (face) add("font-family", face);
    const size = get("size");
    const step = /^([+-]?)(\d+)$/.exec(size ?? "");
    if (step) {
      const index = Math.min(7, Math.max(1, step[1] ? 3 + Number(`${step[1]}${step[2]}`) : Number(step[2])));
      add("font-size", `${[10, 13, 16, 18, 24, 32, 48][index - 1]}px`);
    } else if (size) add("font-size", "?");
  }
  return found;
}

function cascade(el: Element, view: View, sheet: Sheet): Map<string, Entry> {
  const applied: Applied[] = [];
  const add = (decls: Decl[], rank: number, spec: number, order: number, doubt: boolean) => {
    for (const decl of decls) applied.push({ ...decl, rank, spec, order, doubt: doubt || Boolean(decl.doubt) });
  };
  add(browserDefaults(el), 0, 0, 0, false);
  add(presentationalHints(el), 1, 0, 0, false);
  for (const { rule, match: selected } of matchedRules(sheet, el)) {
    const match = and(rule.media(view), selected);
    if (match === "no") continue;
    const element = rule.selector?.element;
    if (element === "first-line" || element === "first-letter") add(rule.decls, 2, rule.selector!.spec, rule.order, true);
    else if (element) {
      if (rule.decls.some((decl) => effect(decl.prop, decl.value, 16) === "cover")) throw new Unverifiable();
    } else add(rule.decls, 2, rule.selector?.spec ?? 0, rule.order, match === "maybe");
  }
  const style = attr(el, "style");
  if (style) add(declarations(style), 3, 0, 0, false);
  const entries = new Map<string, Entry>();
  for (const decl of applied) {
    const entry = entries.get(decl.prop) ?? { doubts: [] };
    entries.set(decl.prop, entry);
    if (decl.doubt) entry.doubts.push(decl);
    else if (!entry.set || (Number(decl.important) - Number(entry.set.important) || decl.rank - entry.set.rank || decl.spec - entry.set.spec || decl.order - entry.set.order) > 0) entry.set = decl;
  }
  return entries;
}

function inksFor(value: string, parent: Cand<Ink>[], links: Cand<Ink>[]): Cand<Ink>[] {
  if (value === LINK) return links;
  if (/^(?:inherit|unset|revert|revert-layer|currentcolor)$/.test(value)) return parent;
  if (value === "initial") return [{ v: BLACK, doubt: false }];
  const color = parseColor(value);
  return [{ v: color === "transparent" ? { lum: 0, alpha: 0 } : color === "current" ? null : color, doubt: false }];
}

function papersFor(value: string, parent: Cand<number>[]): Cand<number>[] {
  if (GLOBAL.test(value)) return parent;
  const color = parseColor(value);
  if (color === "transparent") return parent;
  if (!color || color === "current") return [{ v: null, doubt: false }];
  return parent.map((paper) => ({ v: paper.v === null ? (color.alpha === 1 ? color.lum : null) : color.alpha * color.lum + (1 - color.alpha) * paper.v, doubt: paper.doubt }));
}

function sizesFor(value: string, parent: Cand<number>[]): Cand<number>[] {
  if (/^(?:inherit|unset|revert|revert-layer)$/.test(value)) return parent;
  if (value === "initial") return [{ v: 16, doubt: false }];
  const absolute = FONT_SIZES[value];
  if (absolute) return [{ v: absolute, doubt: false }];
  return parent.map((size) => {
    if (size.v === null) return size;
    const pct = /^([\d.]+)%$/.exec(value);
    const v = value === "smaller" ? size.v / 1.2 : value === "larger" ? size.v * 1.2 : pct ? (size.v * Number(pct[1])) / 100 : length(value, size.v);
    return { v: v === null || Number.isNaN(v) ? null : v, doubt: size.doubt };
  });
}

function tinyLine(value: string, em: number): boolean {
  if (value === "normal" || GLOBAL.test(value)) return false;
  const n = number(value);
  if (n !== null) return n < 0.15;
  const pct = /^([\d.]+)%$/.exec(value);
  if (pct) return Number(pct[1]) < 15;
  const px = length(value, em);
  return px !== null && px < 2;
}

function evaluate(el: Element, parent: State, view: View, sheet: Sheet): { verdict: Verdict; state: State } {
  if (UNRENDERED.has(el.tagName) || attr(el, "hidden") !== undefined || attr(el, "aria-hidden")?.trim().toLowerCase() === "true" || (el.tagName === "dialog" && attr(el, "open") === undefined)) {
    return { verdict: "hidden", state: parent };
  }
  let verdict: Verdict = el.tagName === "bdo" ? "doubt" : "show";
  const flag = (doubt: boolean) => {
    verdict = !doubt || verdict === "hidden" ? "hidden" : "doubt";
  };
  const entries = cascade(el, view, sheet);
  const em = parent.sizes.find((size) => size.v !== null)?.v ?? 16;
  const values = (prop: string) => {
    const entry = entries.get(prop);
    return entry ? [...(entry.set ? [entry.set.value] : []), ...entry.doubts.map((d) => d.value)] : [];
  };
  for (const [prop, { set, doubts }] of entries) {
    if (set) {
      const result = effect(prop, set.value, em);
      if (result === "cover") throw new Unverifiable();
      if (result === "hide") flag(false);
      if (result === "unknown") flag(true);
    }
    for (const doubt of doubts) {
      const result = effect(prop, doubt.value, em);
      if (result === "cover") throw new Unverifiable();
      if (result !== "ok") flag(true);
    }
  }
  if (values("position").includes("relative") && OFFSETS.some((prop) => values(prop).some((value) => !/^(?:auto|0|0px|0%)$/.test(value) && !GLOBAL.test(value)))) {
    throw new Unverifiable();
  }

  const state: State = { ...parent };
  const each = <T>(prop: string, current: Cand<T>[], resolve: (value: string) => Cand<T>[]): Cand<T>[] => {
    const entry = entries.get(prop);
    if (!entry) return current;
    const base = entry.set ? resolve(entry.set.value) : current;
    return cap([...base, ...entry.doubts.flatMap((d) => resolve(d.value).map((c) => ({ ...c, doubt: true })))]);
  };
  if (el.tagName === "body") {
    state.links = ["link", "vlink"].map((name, i) => {
      const value = attr(el, name)?.trim().toLowerCase();
      if (!value) return { v: LINK_INKS[i]!, doubt: false };
      const color = parseColor(legacyColor(value));
      return { v: color && color !== "current" && color !== "transparent" ? color : null, doubt: false };
    });
  }
  state.inks = each("color", parent.inks, (value) => inksFor(value, parent.inks, state.links));
  const fill = entries.get("text-fill-color");
  if (fill?.set) state.fill = /^(?:currentcolor|initial|unset)$/.test(fill.set.value) ? null : fill.set.value === "inherit" ? parent.fill : inksFor(fill.set.value, state.inks, state.links);
  if (fill?.doubts.length) state.fill = cap([...(state.fill ?? state.inks), ...fill.doubts.flatMap((d) => inksFor(d.value, state.inks, state.links).map((c) => ({ ...c, doubt: true })))]);
  state.papers = each("background-color", parent.papers, (value) => papersFor(value, parent.papers));
  const image = entries.get("background-image");
  const painted = (value: string) => !/^(?:none|initial|unset|revert|revert-layer|inherit)$/.test(value);
  if (image?.set && painted(image.set.value)) state.papers = [{ v: null, doubt: false }];
  if (image?.doubts.some((d) => painted(d.value))) state.papers = cap([...state.papers, { v: null, doubt: true }]);
  state.sizes = each("font-size", parent.sizes, (value) => sizesFor(value, parent.sizes));

  const opacity = entries.get("opacity");
  if (opacity?.set) {
    const n = ratio(opacity.set.value);
    if (n === null) flag(true);
    else state.opacity = parent.opacity * n;
  }
  if (opacity?.doubts.some((d) => (ratio(d.value) ?? 0) * parent.opacity < 0.5)) flag(true);
  if (state.opacity < 0.05) flag(false);

  const lineHeight = entries.get("line-height");
  if (lineHeight?.set) state.lineZero = tinyLine(lineHeight.set.value, em);
  if (lineHeight?.doubts.some((d) => tinyLine(d.value, em))) state.lineZero = true;
  for (const prop of ["white-space", "text-wrap", "text-wrap-mode"]) {
    const entry = entries.get(prop);
    if (entry?.set && !GLOBAL.test(entry.set.value)) state.nowrap = /\b(?:nowrap|pre)\b/.test(entry.set.value);
    if (entry?.doubts.some((d) => /\b(?:nowrap|pre)\b/.test(d.value))) state.nowrap = true;
  }
  const family = entries.get("font-family");
  const custom = (value: string) => split(value, ",").some((name) => sheet.customFonts.has(familyName(name)));
  if (family?.set && !GLOBAL.test(family.set.value)) state.customFont = custom(family.set.value);
  if (family?.doubts.some((d) => custom(d.value))) state.customFont = true;

  const clips = (prop: string) => values(prop).some((value) => !/^visible$/.test(value) && !GLOBAL.test(value));
  const fixed = (props: string[]) => props.flatMap((prop) => values(prop)).map((value) => length(value, em)).filter((px): px is number => px !== null);
  if (clips("overflow-y") && (fixed(["height", "max-height"]).length > 0 || state.lineZero)) flag(true);
  if (clips("overflow-x")) {
    const widths = fixed(["width", "max-width"]);
    if (widths.some((px) => px < 20)) flag(true);
    else if (widths.length) state.clipX = true;
  }
  return { verdict, state };
}

function textVerdict(state: State): Verdict {
  let verdict: Verdict = state.customFont || (state.nowrap && state.clipX) ? "doubt" : "show";
  const fail = (doubt: boolean) => {
    verdict = !doubt || verdict === "hidden" ? "hidden" : "doubt";
  };
  for (const size of state.sizes) {
    if (size.v === null) fail(true);
    else if (size.v < MIN_TEXT_PX) fail(size.doubt);
  }
  for (const ink of state.fill ?? state.inks) {
    for (const paper of state.papers) {
      if (ink.v === null || paper.v === null) {
        fail(true);
        continue;
      }
      const alpha = ink.v.alpha * state.opacity;
      const seen = alpha * ink.v.lum + (1 - alpha) * paper.v;
      if ((Math.max(seen, paper.v) + 0.05) / (Math.min(seen, paper.v) + 0.05) < 2) fail(ink.doubt || paper.doubt);
    }
  }
  return verdict;
}

function verdictsIn(root: Node, sheet: Sheet, view: View): Map<Node, Verdict> {
  const verdicts = new Map<Node, Verdict>();
  const mark = (node: Node, verdict: Verdict) => {
    verdicts.set(node, verdict);
    if ("childNodes" in node) for (const child of node.childNodes) mark(child, verdict);
  };
  const root_: State = {
    inks: [{ v: BLACK, doubt: false }], fill: null, papers: [{ v: 1, doubt: false }], sizes: [{ v: 16, doubt: false }],
    links: LINK_INKS.map((v) => ({ v, doubt: false })), opacity: 1, clipX: false, nowrap: false, lineZero: false, customFont: false,
  };
  const visit = (node: Node, state: State, depth: number) => {
    if (depth > MAX_DEPTH) throw new Unverifiable();
    if ("value" in node && node.nodeName === "#text") {
      verdicts.set(node, node.value.trim() ? textVerdict(state) : "show");
      return;
    }
    if (!("childNodes" in node)) return;
    let inner = state;
    if (isElement(node)) {
      const result = evaluate(node, state, view, sheet);
      verdicts.set(node, result.verdict);
      if (result.verdict !== "show") {
        for (const child of node.childNodes) mark(child, result.verdict);
        return;
      }
      inner = result.state;
    }
    const closed = isElement(node) && node.tagName === "details" && attr(node, "open") === undefined;
    const summary = closed ? node.childNodes.find((child) => isElement(child) && child.tagName === "summary") : undefined;
    for (const child of node.childNodes) {
      if (closed && child !== summary) mark(child, "hidden");
      else visit(child, inner, depth + 1);
    }
  };
  visit(root, root_, 0);
  return verdicts;
}

export function visibleMailText(raw: string, html = HTML_MARKUP.test(raw)): string | null {
  if (raw.length > MAX_MARKUP) return null;
  if (!html) return stripInvisibleMailText(raw).slice(0, MAX_VISIBLE_TEXT).trim();
  try {
    const document = parse(raw, { scriptingEnabled: false });
    const sheet = readStyles(document);
    const views = VIEWS.map((view) => verdictsIn(document, sheet, view));
    const best = (node: Node): Verdict => {
      let verdict: Verdict = "hidden";
      for (const verdicts of views) {
        const seen = verdicts.get(node) ?? "show";
        if (seen === "show") return "show";
        if (seen === "doubt") verdict = "doubt";
      }
      return verdict;
    };
    let doubted = 0;
    for (const node of views[0]!.keys()) if ("value" in node && node.nodeName === "#text" && best(node) === "doubt") doubted += node.value.trim().length;
    const parts: string[] = [];
    let shown = 0;
    const emit = (node: Node) => {
      if ("value" in node && node.nodeName === "#text") {
        if (best(node) !== "show") return;
        parts.push(node.value);
        shown += node.value.trim().length;
        return;
      }
      if (!("childNodes" in node) || best(node) !== "show") return;
      const block = isElement(node) && BLOCK.has(node.tagName);
      if (block) parts.push("\n");
      for (const child of node.childNodes) emit(child);
      if (block) parts.push("\n");
    };
    emit(document);
    if (doubted > shown) return null;
    const text = stripInvisibleMailText(parts.join("")).replace(/[^\S\r\n]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return text.length > MAX_VISIBLE_TEXT ? `${text.slice(0, MAX_VISIBLE_TEXT - 6_000)}\n...\n${text.slice(-6_000)}` : text;
  } catch (error) {
    if (error instanceof Unverifiable) return null;
    throw error;
  }
}
