import type { DefaultTreeAdapterTypes } from "parse5";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type Tri = "yes" | "maybe" | "no";
export type View = { width: number; dpr: number; portrait: boolean };
type Media = (view: View) => Tri;
export type Ink = { lum: number; alpha: number };
export type Decl = { prop: string; value: string; important: boolean; doubt?: boolean };
type Attr = { name: string; op?: string; value?: string; flag?: string };
type Pseudo = { name: string; arg?: string; list?: Complex[] | null };
type Compound = { tag?: string; ids: string[]; classes: string[]; attrs: Attr[]; pseudos: Pseudo[] };
type Complex = { parts: Compound[]; combinators: string[]; element?: string; spec: number };
type Rule = { selector: Complex | null; decls: Decl[]; media: Media; order: number; ancestorKeys: string[] };
export type Sheet = { rules: Map<string, Rule[]>; count: number; customFonts: Set<string>; matched: WeakMap<Element, Array<{ rule: Rule; match: Tri }>>; ancestry: WeakMap<Element, Set<string>> };
export class Unverifiable extends Error {}

const MAX_RULES = 4_000;
export const GLOBAL = /^(?:inherit|initial|unset|revert|revert-layer)$/;
const GOOGLE_FONTS = /^(?:https?:)?\/\/fonts\.googleapis\.com\//i;

const NAMED_COLORS: Partial<Record<string, string>> = {
  black: "000000", white: "ffffff", gray: "808080", grey: "808080", silver: "c0c0c0", lightgray: "d3d3d3", lightgrey: "d3d3d3", darkgray: "a9a9a9", darkgrey: "a9a9a9", dimgray: "696969", dimgrey: "696969", gainsboro: "dcdcdc", whitesmoke: "f5f5f5",
  red: "ff0000", darkred: "8b0000", green: "008000", darkgreen: "006400", lime: "00ff00", blue: "0000ff", navy: "000080", darkblue: "00008b", purple: "800080", yellow: "ffff00", orange: "ffa500", maroon: "800000", teal: "008080", olive: "808000", aqua: "00ffff", cyan: "00ffff", fuchsia: "ff00ff", magenta: "ff00ff",
};

const ABSOLUTE_UNITS: Partial<Record<string, number>> = { px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6 };

const STATES_AFTER_OPENING = new Set(["hover", "active", "focus", "focus-within", "focus-visible", "visited", "target", "target-within", "indeterminate", "autofill", "-webkit-autofill", "user-invalid", "user-valid", "popover-open", "playing", "paused"]);
const LISTS = new Set(["not", "is", "where", "matches", "-webkit-any", "-moz-any"]);
const LEGACY_ELEMENTS = new Set(["before", "after", "first-line", "first-letter"]);
const SKIPPED_AT_RULES = new Set(["keyframes", "-webkit-keyframes", "-moz-keyframes", "-o-keyframes", "page", "viewport", "-ms-viewport", "counter-style", "property", "font-feature-values", "font-palette-values", "starting-style", "view-transition", "position-try"]);
const IDENT = /-?[_a-zA-Z\u0080-￿][-\w\u0080-￿]*/y;
const ATTRIBUTE = /\[\s*(-?[_a-zA-Z][-\w:]*)\s*(?:([~|^$*]?=)\s*(?:(-?[_a-zA-Z][-\w]*)|"([^"]*)"|'([^']*)')\s*(?:([iIsS])\s*)?)?\]/y;
export const and = (a: Tri, b: Tri): Tri => (a === "no" || b === "no" ? "no" : a === "maybe" || b === "maybe" ? "maybe" : "yes");
export const or = (a: Tri, b: Tri): Tri => (a === "yes" || b === "yes" ? "yes" : a === "maybe" || b === "maybe" ? "maybe" : "no");
const invert = (a: Tri): Tri => (a === "yes" ? "no" : a === "no" ? "yes" : "maybe");
export const attr = (el: Element, name: string) => el.attrs.find((entry) => entry.name === name)?.value;
export const isElement = (node: Node): node is Element => "tagName" in node;

function closeQuote(text: string, at: number): number {
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === text[at] || text[i] === "\n") return i;
  }
  return text.length;
}

function scan(text: string, from: number, stops: string): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") i++;
    else if (ch === '"' || ch === "'") i = closeQuote(text, i);
    else if (ch === "(" || ch === "[") depth++;
    else if ((ch === ")" || ch === "]") && depth > 0) depth--;
    else if (depth === 0 && stops.includes(ch)) return i;
  }
  return text.length;
}

function blockEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") i++;
    else if (ch === '"' || ch === "'") i = closeQuote(text, i);
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i + 1;
  }
  return text.length;
}

export function split(text: string, separator: string): string[] {
  const parts: string[] = [];
  for (let at = 0; at <= text.length; ) {
    const end = scan(text, at, separator);
    parts.push(text.slice(at, end));
    at = end + 1;
  }
  return parts;
}

export const tokens = (value: string) => split(value.trim().replace(/\s+/g, " "), " ").filter(Boolean);

function luminance(r: number, g: number, b: number): number {
  const linear = [r, g, b].map((channel) => { const srgb = channel / 255; return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4; });
  return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722;
}

export function number(text: string): number | null {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/.test(text) ? Number(text) : null;
}

export function fraction(text: string): number | null {
  const n = text.endsWith("%") ? number(text.slice(0, -1)) : number(text);
  return n === null ? null : Math.min(1, Math.max(0, text.endsWith("%") ? n / 100 : n));
}

export function parseColor(raw: string): Ink | "transparent" | "current" | null {
  const value = raw.trim().toLowerCase();
  if (value === "transparent") return "transparent";
  if (value === "currentcolor") return "current";
  const hex = NAMED_COLORS[value] ?? /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.exec(value)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((ch) => ch + ch).join("") : hex;
    const [r, g, b, a = 255] = full.match(/../g)!.map((pair) => parseInt(pair, 16));
    return a === 0 ? "transparent" : { lum: luminance(r!, g!, b!), alpha: a / 255 };
  }
  const fn = /^(rgba?|hsla?)\((.*)\)$/.exec(value);
  if (!fn) return null;
  const parts = fn[2]!.trim().split(/\s*,\s*|\s*\/\s*|\s+/);
  if (parts.length < 3 || parts.length > 4) return null;
  const alpha = parts[3] === undefined ? 1 : fraction(parts[3]);
  if (alpha === null) return null;
  if (alpha === 0) return "transparent";
  if (fn[1]!.startsWith("rgb")) {
    const rgb = parts.slice(0, 3).map((part) => (part.endsWith("%") ? (fraction(part) === null ? null : fraction(part)! * 255) : number(part)));
    if (rgb.some((channel) => channel === null)) return null;
    const [r, g, b] = rgb.map((channel) => Math.min(255, Math.max(0, channel!)));
    return { lum: luminance(r!, g!, b!), alpha };
  }
  const hue = /^([+-]?[\d.]+)(deg|turn|rad)?$/.exec(parts[0]!);
  const s = parts[1]!.endsWith("%") ? fraction(parts[1]!) : null;
  const l = parts[2]!.endsWith("%") ? fraction(parts[2]!) : null;
  if (!hue || s === null || l === null) return null;
  const degrees = Number(hue[1]) * (hue[2] === "turn" ? 360 : hue[2] === "rad" ? 180 / Math.PI : 1);
  const h = (((degrees % 360) + 360) % 360) / 360;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t: number) => {
    const k = ((t % 1) + 1) % 1;
    const v = k < 1 / 6 ? p + (q - p) * 6 * k : k < 1 / 2 ? q : k < 2 / 3 ? p + (q - p) * (2 / 3 - k) * 6 : p;
    return v * 255;
  };
  return { lum: luminance(channel(h + 1 / 3), channel(h), channel(h - 1 / 3)), alpha };
}

export function legacyColor(value: string): string {
  return /^[\da-f]{6}$/.test(value) ? `#${value}` : value;
}

export function length(raw: string, em: number): number | null {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-z]*)$/.exec(raw);
  if (!match) return null;
  const n = Number(match[1]);
  const unit = match[2]!;
  if (!unit) return n === 0 ? 0 : null;
  const absolute = ABSOLUTE_UNITS[unit];
  if (absolute) return n * absolute;
  if (unit === "em") return n * em;
  if (unit === "rem") return n * 16;
  if (unit === "ex" || unit === "ch") return (n * em) / 2;
  return null;
}

export function familyName(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, "").trim().toLowerCase();
}

function fontParts(value: string): Array<[string, string]> {
  if (GLOBAL.test(value)) return [["font-size", value], ["line-height", value], ["font-family", value]];
  if (/^(?:caption|icon|menu|message-box|small-caption|status-bar)$/.test(value)) return [["font-size", "medium"]];
  const match = /(?:^|\s)(0|[\d.]+(?:[a-z]+|%)|xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|smaller|larger)(?:\s*\/\s*(\S+))?\s+(\S.*)$/.exec(value);
  if (!match) return [["font-size", "?"]];
  return [["font-size", match[1]!], ["line-height", match[2] ?? "normal"], ["font-family", match[3]!]];
}

function backgroundParts(value: string): Array<[string, string]> {
  if (GLOBAL.test(value)) return [["background-color", value], ["background-image", value]];
  const layers = split(value, ",");
  const image = /(?:url|gradient|image|element|paint|cross-fade)\(/.test(value) ? "url()" : "none";
  const color = tokens(layers.at(-1) ?? "").find((token) => parseColor(token) !== null) ?? "transparent";
  return [["background-color", color], ["background-image", image]];
}

function expand(name: string, value: string, important: boolean): Decl[] {
  const bare = name.replace(/^-(?:webkit|moz|ms|o|apple)-/, "");
  const [x = value, y = x] = tokens(value);
  const parts: Array<[string, string]> =
    bare === "font" ? fontParts(value)
    : bare === "background" ? backgroundParts(value)
    : bare === "overflow" ? [["overflow-x", x], ["overflow-y", y]]
    : bare === "overflow-inline" ? [["overflow-x", value]]
    : bare === "overflow-block" ? [["overflow-y", value]]
    : bare === "inline-size" ? [["width", value]]
    : bare === "block-size" ? [["height", value]]
    : bare === "max-inline-size" ? [["max-width", value]]
    : bare === "max-block-size" ? [["max-height", value]]
    : [[bare, value]];
  return parts.map(([prop, v]) => ({ prop, value: v, important }));
}

export function declarations(block: string): Decl[] {
  const found: Decl[] = [];
  for (const raw of split(block.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " "), ";")) {
    if (!raw.trim()) continue;
    const colon = scan(raw, 0, ":");
    const name = raw.slice(0, colon).trim().toLowerCase();
    if (name.startsWith("--")) continue;
    let value = raw.slice(colon + 1).trim();
    const important = /!\s*important\s*$/i.test(value);
    if (important) value = value.replace(/!\s*important\s*$/i, "").trim();
    if (colon >= raw.length || !/^-?[a-z][a-z0-9-]*$/.test(name) || /[\\!]/.test(value)) found.push({ prop: "?", value, important });
    else found.push(...expand(name, value.toLowerCase(), important));
  }
  return doubtRepeatedProperties(found);
}

function doubtRepeatedProperties(found: Decl[]): Decl[] {
  const counts = new Map<string, number>();
  for (const decl of found) counts.set(decl.prop, (counts.get(decl.prop) ?? 0) + 1);
  return found.map((decl) => (counts.get(decl.prop)! > 1 ? { ...decl, doubt: true } : decl));
}

function nth(arg: string): ((index: number) => boolean) | null {
  const text = arg.replace(/\s+/g, "").toLowerCase();
  if (text === "odd") return (i) => i % 2 === 1;
  if (text === "even") return (i) => i % 2 === 0;
  if (/^[+-]?\d+$/.test(text)) return (i) => i === Number(text);
  const match = /^([+-]?\d*)n([+-]\d+)?$/.exec(text);
  if (!match) return null;
  const a = match[1] === "" || match[1] === "+" ? 1 : match[1] === "-" ? -1 : Number(match[1]);
  const b = Number(match[2] ?? 0);
  return (i) => (a === 0 ? i === b : (i - b) / a >= 0 && (i - b) % a === 0);
}

function readIdent(src: string, cur: { at: number }): string | null {
  IDENT.lastIndex = cur.at;
  const match = IDENT.exec(src);
  if (!match) return null;
  cur.at += match[0].length;
  return match[0];
}

function skipSpace(src: string, cur: { at: number }): boolean {
  const start = cur.at;
  while (/\s/.test(src[cur.at] ?? "")) cur.at++;
  return cur.at > start;
}

function selectorList(text: string): Complex[] | null {
  const list = split(text, ",").map((part) => parseSelector(part.trim()));
  return list.every((sel): sel is Complex => sel !== null && !sel.element) ? list : null;
}

function readCompound(src: string, cur: { at: number }): { compound: Compound; spec: number; element?: string } | null {
  const compound: Compound = { ids: [], classes: [], attrs: [], pseudos: [] };
  let spec = 0;
  let element: string | undefined;
  let any = false;
  if (src[cur.at] === "*") {
    cur.at++;
    any = true;
  } else {
    const tag = readIdent(src, cur);
    if (tag) {
      compound.tag = tag.toLowerCase();
      spec += 1;
      any = true;
    }
  }
  if (src[cur.at] === "|") return null;
  for (;;) {
    const ch = src[cur.at];
    if (ch === "#" || ch === ".") {
      cur.at++;
      const name = readIdent(src, cur);
      if (!name) return null;
      (ch === "#" ? compound.ids : compound.classes).push(name);
      spec += ch === "#" ? 10_000 : 100;
    } else if (ch === "[") {
      ATTRIBUTE.lastIndex = cur.at;
      const match = ATTRIBUTE.exec(src);
      if (!match) return null;
      cur.at += match[0].length;
      compound.attrs.push({ name: match[1]!.toLowerCase(), op: match[2], value: match[3] ?? match[4] ?? match[5], flag: match[6]?.toLowerCase() });
      spec += 100;
    } else if (ch === ":") {
      const double = src[cur.at + 1] === ":";
      cur.at += double ? 2 : 1;
      const name = readIdent(src, cur)?.toLowerCase();
      if (!name) return null;
      let arg: string | undefined;
      if (src[cur.at] === "(") {
        const end = scan(src, cur.at + 1, ")");
        if (end >= src.length) return null;
        arg = src.slice(cur.at + 1, end);
        cur.at = end + 1;
      }
      if (double || LEGACY_ELEMENTS.has(name)) {
        if (element) return null;
        element = name;
        spec += 1;
      } else {
        const list = arg !== undefined && LISTS.has(name) ? selectorList(arg) : undefined;
        compound.pseudos.push({ name, arg, list });
        spec += name === "where" ? 0 : list ? Math.max(0, ...list.map((sel) => sel.spec)) : 100;
      }
    } else break;
    any = true;
  }
  return any ? { compound, spec, element } : null;
}

function parseSelector(text: string): Complex | null {
  if (!text || text.includes("\\")) return null;
  const cur = { at: 0 };
  const parts: Compound[] = [];
  const combinators: string[] = [];
  let element: string | undefined;
  let spec = 0;
  skipSpace(text, cur);
  for (;;) {
    if (element) return null;
    const read = readCompound(text, cur);
    if (!read) return null;
    parts.push(read.compound);
    spec += read.spec;
    element = read.element;
    const spaced = skipSpace(text, cur);
    const ch = text[cur.at];
    if (ch === undefined) break;
    if (ch === ">" || ch === "+" || ch === "~") {
      combinators.push(ch);
      cur.at++;
      skipSpace(text, cur);
    } else if (spaced) combinators.push(" ");
    else return null;
  }
  return parts.length > 8 ? null : { parts, combinators, element, spec };
}

function parentElement(el: Element): Element | null {
  const parent = el.parentNode;
  return parent && isElement(parent) ? parent : null;
}

function siblingPosition(el: Element, ofType: boolean, fromEnd: boolean): number {
  const siblings = (el.parentNode?.childNodes ?? [el]).filter((node): node is Element => isElement(node) && (!ofType || node.tagName === el.tagName));
  const index = siblings.indexOf(el);
  return fromEnd ? siblings.length - index : index + 1;
}

function among(have: string[], want: string): Tri {
  if (have.includes(want)) return "yes";
  const lower = want.toLowerCase();
  return have.some((name) => name.toLowerCase() === lower) ? "maybe" : "no";
}

function matchAttribute(wanted: Attr, el: Element): Tri {
  const value = attr(el, wanted.name);
  if (value === undefined) return "no";
  if (!wanted.op || wanted.value === undefined) return "yes";
  const test = (have: string, want: string) => {
    switch (wanted.op) {
      case "=": return have === want;
      case "~=": return have.split(/\s+/).includes(want);
      case "|=": return have === want || have.startsWith(`${want}-`);
      case "^=": return want !== "" && have.startsWith(want);
      case "$=": return want !== "" && have.endsWith(want);
      default: return want !== "" && have.includes(want);
    }
  };
  if (test(value, wanted.value)) return "yes";
  if (wanted.flag === "s" || !test(value.toLowerCase(), wanted.value.toLowerCase())) return "no";
  return wanted.flag === "i" ? "yes" : "maybe";
}

function matchPseudo(pseudo: Pseudo, el: Element): Tri {
  const link = (el.tagName === "a" || el.tagName === "area") && attr(el, "href") !== undefined;
  const structural = (ofType: boolean, fromEnd: boolean, test: (i: number) => boolean) => (test(siblingPosition(el, ofType, fromEnd)) ? "yes" : "no");
  const formula = pseudo.arg === undefined ? null : nth(pseudo.arg);
  switch (pseudo.name) {
    case "link": case "any-link": case "-webkit-any-link": return link ? "yes" : "no";
    case "checked": case "default": return attr(el, "checked") !== undefined || attr(el, "selected") !== undefined ? "yes" : "no";
    case "open": return attr(el, "open") !== undefined ? "yes" : "no";
    case "root": return el.parentNode?.nodeName === "#document" ? "yes" : "no";
    case "empty": return el.childNodes.some((node) => isElement(node) || ("value" in node && node.value !== "")) ? "no" : "yes";
    case "first-child": return structural(false, false, (i) => i === 1);
    case "last-child": return structural(false, true, (i) => i === 1);
    case "only-child": return and(structural(false, false, (i) => i === 1), structural(false, true, (i) => i === 1));
    case "first-of-type": return structural(true, false, (i) => i === 1);
    case "last-of-type": return structural(true, true, (i) => i === 1);
    case "only-of-type": return and(structural(true, false, (i) => i === 1), structural(true, true, (i) => i === 1));
    case "nth-child": return formula ? structural(false, false, formula) : "maybe";
    case "nth-last-child": return formula ? structural(false, true, formula) : "maybe";
    case "nth-of-type": return formula ? structural(true, false, formula) : "maybe";
    case "nth-last-of-type": return formula ? structural(true, true, formula) : "maybe";
    case "not": return pseudo.list ? invert(pseudo.list.reduce<Tri>((acc, sel) => or(acc, matchSelector(sel, el)), "no")) : "maybe";
    case "is": case "where": case "matches": case "-webkit-any": case "-moz-any":
      return pseudo.list ? pseudo.list.reduce<Tri>((acc, sel) => or(acc, matchSelector(sel, el)), "no") : "maybe";
    default: return STATES_AFTER_OPENING.has(pseudo.name) ? "no" : "maybe";
  }
}

function matchCompound(compound: Compound, el: Element): Tri {
  if (compound.tag && compound.tag !== el.tagName) return "no";
  let result: Tri = "yes";
  const id = attr(el, "id");
  for (const want of compound.ids) result = and(result, among(id === undefined ? [] : [id], want));
  if (compound.classes.length) {
    const classes = (attr(el, "class") ?? "").split(/\s+/).filter(Boolean);
    for (const want of compound.classes) result = and(result, among(classes, want));
  }
  for (const wanted of compound.attrs) result = and(result, matchAttribute(wanted, el));
  for (const pseudo of compound.pseudos) {
    if (result === "no") return "no";
    result = and(result, matchPseudo(pseudo, el));
  }
  return result;
}

function compoundKeys(part: Compound): string[] {
  return [...(part.tag ? [part.tag] : []), ...part.classes.map((name) => `.${name.toLowerCase()}`), ...part.ids.map((id) => `#${id.toLowerCase()}`)];
}

function elementKeys(el: Element): string[] {
  const id = attr(el, "id");
  return [el.tagName, ...(attr(el, "class") ?? "").split(/\s+/).filter(Boolean).map((name) => `.${name.toLowerCase()}`), ...(id ? [`#${id.toLowerCase()}`] : [])];
}

function ancestry(sheet: Sheet, el: Element): Set<string> {
  const cached = sheet.ancestry.get(el);
  if (cached) return cached;
  const parent = parentElement(el);
  const keys = parent ? new Set([...ancestry(sheet, parent), ...elementKeys(parent)]) : new Set<string>();
  sheet.ancestry.set(el, keys);
  return keys;
}

export function matchedRules(sheet: Sheet, el: Element): Array<{ rule: Rule; match: Tri }> {
  const cached = sheet.matched.get(el);
  if (cached) return cached;
  const above = ancestry(sheet, el);
  const found: Array<{ rule: Rule; match: Tri }> = [];
  for (const rule of new Set(["*", ...elementKeys(el)].flatMap((key) => sheet.rules.get(key) ?? []))) {
    if (!rule.ancestorKeys.every((key) => above.has(key))) continue;
    const match = rule.selector ? matchSelector(rule.selector, el) : "maybe";
    if (match !== "no") found.push({ rule, match });
  }
  sheet.matched.set(el, found);
  return found;
}

export function matchSelector(sel: Complex, el: Element): Tri {
  const memo = sel.parts.map(() => new Map<Element, Tri>());
  const at = (index: number, node: Element): Tri => {
    const cached = memo[index]!.get(node);
    if (cached) return cached;
    let result = matchCompound(sel.parts[index]!, node);
    if (result !== "no" && index > 0) {
      const combinator = sel.combinators[index - 1];
      let rest: Tri = "no";
      if (combinator === " " || combinator === ">") {
        for (let up = parentElement(node); up && rest !== "yes"; up = combinator === ">" ? null : parentElement(up)) rest = or(rest, at(index - 1, up));
      } else {
        const siblings = (node.parentNode?.childNodes ?? []).filter(isElement);
        for (let i = siblings.indexOf(node) - 1; i >= 0 && rest !== "yes"; i--) {
          rest = or(rest, at(index - 1, siblings[i]!));
          if (combinator === "+") break;
        }
      }
      result = and(result, rest);
    }
    memo[index]!.set(node, result);
    return result;
  };
  return at(sel.parts.length - 1, el);
}

function mediaFeature(text: string): Media {
  const match = /^\s*([-a-z]+)\s*(?::\s*(.+?))?\s*$/.exec(text);
  if (!match) return () => "maybe";
  const name = match[1]!.replace(/^-webkit-/, "");
  const value = match[2];
  const px = value === undefined ? null : length(value, 16);
  const n = value === undefined ? null : number(value.replace(/(?:dppx|x)$/, ""));
  const yes = (test: (view: View) => boolean): Media => (view) => (test(view) ? "yes" : "no");
  switch (name) {
    case "max-width": case "max-device-width": return px === null ? () => "maybe" : yes((view) => view.width <= px);
    case "min-width": case "min-device-width": return px === null ? () => "maybe" : yes((view) => view.width >= px);
    case "orientation": return value === "portrait" ? yes((view) => view.portrait) : value === "landscape" ? yes((view) => !view.portrait) : () => "maybe";
    case "prefers-color-scheme": return value === "light" ? () => "yes" : value === "dark" ? () => "no" : () => "maybe";
    case "min-device-pixel-ratio": case "min-resolution": return n === null ? () => "maybe" : yes((view) => view.dpr >= n);
    case "max-device-pixel-ratio": case "max-resolution": return n === null ? () => "maybe" : yes((view) => view.dpr <= n);
    default: return () => "maybe";
  }
}

function parseMedia(text: string): Media {
  const queries = split(text.toLowerCase(), ",").map((query) => query.trim()).filter(Boolean);
  if (!queries.length) return () => "yes";
  const tests = queries.map((query): Media => {
    const negated = /^not\s/.test(query);
    const parts = query.replace(/^(?:not|only)\s+/, "").split(/\s+and\s+/);
    const checks = parts.map((part): Media => {
      if (/^\(.*\)$/.test(part)) return mediaFeature(part.slice(1, -1));
      return part === "all" || part === "screen" ? () => "yes" : () => "no";
    });
    return (view) => {
      const result = checks.reduce<Tri>((acc, check) => and(acc, check(view)), "yes");
      return negated ? invert(result) : result;
    };
  });
  return (view) => tests.reduce<Tri>((acc, test) => or(acc, test(view)), "no");
}

function importUrl(prelude: string): string {
  return /url\(\s*["']?([^"')\s]+)|["']([^"']+)["']/.exec(prelude)?.slice(1).find(Boolean) ?? "";
}

function readSheet(css: string, media: Media, sheet: Sheet): void {
  const text = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " ").replace(/<!--|-->/g, " ");
  for (let at = 0; at < text.length; ) {
    const stop = scan(text, at, "{;}");
    const prelude = text.slice(at, stop).trim();
    if (text[stop] !== "{") {
      if (/^@import\b/i.test(prelude) && !GOOGLE_FONTS.test(importUrl(prelude))) throw new Unverifiable();
      at = stop + 1;
      continue;
    }
    const end = blockEnd(text, stop);
    const body = text.slice(stop + 1, text[end - 1] === "}" ? end - 1 : end);
    at = end;
    if (prelude.startsWith("@")) {
      const name = /^@([-\w]+)/.exec(prelude)?.[1]?.toLowerCase() ?? "";
      if (name === "media") {
        const inner = parseMedia(prelude.slice(6));
        readSheet(body, (view) => and(media(view), inner(view)), sheet);
      } else if (name === "font-face") {
        const decls = declarations(body);
        const family = decls.find((decl) => decl.prop === "font-family")?.value;
        const urls = [...(decls.find((decl) => decl.prop === "src")?.value ?? "").matchAll(/url\(\s*["']?([^"')\s]+)/g)].map((m) => m[1]!);
        if (family && !urls.every((url) => /^(?:https?:)?\/\/fonts\.gstatic\.com\//.test(url))) sheet.customFonts.add(familyName(family));
      } else if (!SKIPPED_AT_RULES.has(name)) {
        readSheet(body, (view) => and(media(view), "maybe"), sheet);
      }
      continue;
    }
    if (body.includes("{")) throw new Unverifiable();
    const decls = declarations(body);
    for (const part of split(prelude, ",")) {
      const selector = parseSelector(part.trim());
      const last = selector?.parts.at(-1);
      const key = (last && compoundKeys(last).reverse()[0]) ?? "*";
      const ancestorKeys = selector ? selector.parts.slice(0, -1).flatMap((part, i) => (selector.combinators[i] === " " || selector.combinators[i] === ">" ? compoundKeys(part) : [])) : [];
      const bucket = sheet.rules.get(key) ?? [];
      bucket.push({ selector, decls, media, order: sheet.count++, ancestorKeys });
      sheet.rules.set(key, bucket);
    }
    if (sheet.count > MAX_RULES) throw new Unverifiable();
  }
}

export function readStyles(root: Node): Sheet {
  const sheet: Sheet = { rules: new Map(), count: 0, customFonts: new Set(), matched: new WeakMap(), ancestry: new WeakMap() };
  const walk = (node: Node) => {
    if (!("childNodes" in node)) return;
    if (isElement(node) && node.tagName === "style") {
      const type = attr(node, "type")?.trim().toLowerCase();
      if (!type || type === "text/css") readSheet(node.childNodes.map((child) => ("value" in child ? child.value : "")).join(""), parseMedia(attr(node, "media") ?? ""), sheet);
      return;
    }
    if (isElement(node) && node.tagName === "link" && /(?:^|\s)stylesheet(?:\s|$)/i.test(attr(node, "rel") ?? "") && !GOOGLE_FONTS.test(attr(node, "href")?.trim() ?? "")) {
      throw new Unverifiable();
    }
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return sheet;
}
