import { parse, type DefaultTreeAdapterTypes } from "parse5";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type Paint = { ink: number; paper: number; visitedInk?: number };

const MAX_MARKUP = 256_000;
const MAX_VISIBLE_TEXT = 24_000;
const MAX_DEPTH = 64;
const HTML_MARKUP = /<[!/?a-zA-Z][^>]*>/;
const IGNORED = new Set(["audio", "canvas", "embed", "head", "iframe", "img", "input", "meta", "noscript", "object", "script", "select", "svg", "template", "textarea", "title", "video"]);
const INLINE = new Set(["a", "abbr", "b", "bdi", "bdo", "big", "cite", "code", "del", "em", "font", "i", "ins", "kbd", "mark", "q", "s", "samp", "small", "span", "strike", "strong", "sub", "sup", "tt", "u", "var", "wbr"]);
const BLOCK = new Set(["address", "article", "aside", "blockquote", "body", "br", "caption", "center", "dd", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "html", "legend", "li", "main", "nav", "ol", "p", "pre", "section", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul"]);
const NAMED_COLORS: Partial<Record<string, string>> = {
  black: "000000", white: "ffffff", gray: "808080", grey: "808080", silver: "c0c0c0", red: "ff0000", green: "008000", blue: "0000ff", navy: "000080", purple: "800080", yellow: "ffff00", orange: "ffa500", maroon: "800000", teal: "008080",
};
const ALIGN = /^(?:left|right|center|justify|start|end)$/;
const SPACING = /^(?:0|\d+(?:\.\d+)?(?:px|pt|em|rem|%))(?:\s+(?:0|\d+(?:\.\d+)?(?:px|pt|em|rem|%))){0,3}$/;

export function stripInvisibleMailText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu, "");
}

function luminance(value: string): number | "transparent" | null {
  if (value === "transparent") return "transparent";
  let rgb: number[];
  const hex = NAMED_COLORS[value] ?? /^#([\da-f]{3,8})$/.exec(value)?.[1];
  if (hex) {
    if (hex.length === 4 || hex.length === 8) {
      const alpha = hex.length === 4 ? hex.slice(-1).repeat(2) : hex.slice(-2);
      if (alpha === "00") return "transparent";
      if (alpha !== "ff") return null;
    }
    if (hex.length === 3 || hex.length === 4) rgb = [...hex.slice(0, 3)].map((ch) => parseInt(ch.repeat(2), 16));
    else if (hex.length === 6 || hex.length === 8) rgb = [0, 2, 4].map((start) => parseInt(hex.slice(start, start + 2), 16));
    else return null;
  } else {
    const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*(0(?:\.\d+)?|1(?:\.0+)?))?\s*\)$/.exec(value);
    if (!match) return null;
    if (match[4] !== undefined && Number(match[4]) === 0) return "transparent";
    if (match[4] !== undefined && Number(match[4]) !== 1) return null;
    rgb = match.slice(1, 4).map(Number);
    if (rgb.some((channel) => channel > 255)) return null;
  }
  const linear = rgb.map((channel) => { const srgb = channel / 255; return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4; });
  return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722;
}

function textSize(value: string): "shown" | "hidden" | "unknown" {
  if (/^(?:medium|large|x-large|xx-large|normal)$/.test(value)) return "shown";
  if (/^(?:0|xx-small|x-small|smaller|small)$/.test(value)) return "hidden";
  const match = /^(\d+(?:\.\d+)?)(px|pt)$/.exec(value);
  if (!match) return "unknown";
  return Number(match[1]) * (match[2] === "pt" ? 4 / 3 : 1) >= 10 ? "shown" : "hidden";
}

function presentation(element: Element, parent: Paint): Paint | "hidden" | "unknown" {
  const attrs = new Map(element.attrs.map(({ name, value }) => [name, value]));
  if (attrs.has("hidden") || attrs.get("aria-hidden")?.trim().toLowerCase() === "true") return "hidden";
  if (attrs.has("background")) return "unknown";
  if (element.tagName === "body" && ["link", "vlink", "alink"].some((key) => attrs.has(key))) return "unknown";
  const style = attrs.get("style")?.toLowerCase() ?? "";
  if (/\\|\/\*|[{}@]/.test(style)) return "unknown";
  const entries: Array<[string, string]> = [];
  if (attrs.has("bgcolor")) entries.push(["background-color", attrs.get("bgcolor")!.trim().toLowerCase()]);
  if (element.tagName === "body" && attrs.has("text")) entries.push(["color", attrs.get("text")!.trim().toLowerCase()]);
  if (element.tagName === "font") {
    if (attrs.has("size")) return "unknown";
    if (attrs.has("color")) entries.push(["color", attrs.get("color")!.trim().toLowerCase()]);
  }
  for (const raw of style.split(";")) {
    if (!raw.trim()) continue;
    const declaration = /^\s*([a-z-]+)\s*:\s*(.*?)\s*(?:!\s*important\s*)?$/.exec(raw);
    if (!declaration) return "unknown";
    entries.push([declaration[1]!, declaration[2]!]);
  }
  let unknown = false;
  const paint = { ...parent };
  if (element.tagName === "mark") {
    paint.paper = 0.9278;
    paint.ink = 0;
    delete paint.visitedInk;
  }
  if (element.tagName === "a" && attrs.has("href")) {
    paint.ink = 0.0617;
    paint.visitedInk = 0.0419;
  }
  const declared = new Set<string>();
  for (const [key, value] of entries) {
    const property = key === "background" ? "background-color" : key;
    if (declared.has(property)) return "unknown";
    declared.add(property);
    switch (key) {
      case "display":
        if (value === "none") return "hidden";
        unknown ||= !/^(?:block|inline|inline-block|table|table-row|table-cell|table-row-group|list-item)$/.test(value);
        break;
      case "visibility":
      case "content-visibility":
        if (/^(?:hidden|collapse)$/.test(value)) return "hidden";
        unknown ||= value !== "visible";
        break;
      case "mso-hide":
        if (value === "all") return "hidden";
        unknown = true;
        break;
      case "opacity":
        if (/^(?:0(?:\.\d+)?|\.\d+)$/.test(value)) return "hidden";
        unknown ||= !/^1(?:\.0+)?$/.test(value);
        break;
      case "font-size":
      case "line-height": {
        const size = textSize(value);
        if (size === "hidden") return "hidden";
        unknown ||= size === "unknown";
        break;
      }
      case "color":
      case "background":
      case "background-color": {
        const color = luminance(value);
        if (color === "transparent") {
          if (key === "color") return "hidden";
        } else if (color === null) unknown = true;
        else if (key === "color") {
          paint.ink = color;
          delete paint.visitedInk;
        } else paint.paper = color;
        break;
      }
      case "text-align": unknown ||= !ALIGN.test(value); break;
      case "font-weight": unknown ||= !/^(?:normal|bold|bolder|lighter|[1-9]00)$/.test(value); break;
      case "font-style": unknown ||= !/^(?:normal|italic|oblique)$/.test(value); break;
      case "font-family": unknown ||= !/^[\w\s,'"-]+$/.test(value); break;
      case "text-decoration": unknown ||= !/^(?:none|underline|line-through)(?: (?:none|underline|line-through))?$/.test(value); break;
      case "vertical-align": unknown ||= !/^(?:baseline|top|middle|bottom|sub|super)$/.test(value); break;
      case "margin": case "margin-top": case "margin-right": case "margin-bottom": case "margin-left":
      case "padding": case "padding-top": case "padding-right": case "padding-bottom": case "padding-left":
        unknown ||= value !== "auto" && !SPACING.test(value);
        break;
      case "border": unknown ||= value !== "0" && value !== "none"; break;
      case "border-collapse": unknown ||= value !== "collapse" && value !== "separate"; break;
      case "width": case "max-width": case "height": case "max-height":
        if (/^0(?:px|pt|em|rem|%)?$/.test(value)) return "hidden";
        unknown ||= value !== "auto" && !SPACING.test(value);
        break;
      default: unknown = true;
    }
  }
  return unknown ? "unknown" : paint;
}

function hasContrast(ink: number, paper: number): boolean {
  return (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05) >= 2;
}

export function visibleMailText(raw: string, html = HTML_MARKUP.test(raw)): string | null {
  if (raw.length > MAX_MARKUP) return null;
  if (!html) return stripInvisibleMailText(raw).slice(0, MAX_VISIBLE_TEXT).trim();
  const document = parse(raw, { scriptingEnabled: false });
  const pending: Array<{ node: Node; paint: Paint; depth: number; after?: boolean }> = [{ node: document, paint: { ink: 0, paper: 1 }, depth: 0 }];
  const parts: string[] = [];
  let count = 0;
  while (pending.length) {
    const { node, paint, depth, after } = pending.pop()!;
    if (depth > MAX_DEPTH) return null;
    if (after) { parts.push("\n"); continue; }
    if ("value" in node) {
      if (hasContrast(paint.ink, paint.paper) && (paint.visitedInk === undefined || hasContrast(paint.visitedInk, paint.paper))) {
        parts.push(node.value);
        count += node.value.length;
      }
      continue;
    }
    if (!("childNodes" in node)) continue;
    let nextPaint = paint;
    if ("tagName" in node) {
      const tag = node.tagName;
      if (tag === "style" || tag === "link") return null;
      if (tag === "head") {
        if (node.childNodes.some((child) => "tagName" in child && (child.tagName === "style" || child.tagName === "link"))) return null;
        continue;
      }
      const ignored = IGNORED.has(tag);
      if (ignored && ["meta", "noscript", "script", "template", "title"].includes(tag)) continue;
      if (!ignored && !INLINE.has(tag) && !BLOCK.has(tag)) return null;
      const styled = presentation(node, paint);
      if (styled === "unknown") return null;
      if (ignored || styled === "hidden") continue;
      nextPaint = styled;
      if (BLOCK.has(tag)) { parts.push("\n"); pending.push({ node, paint, depth, after: true }); }
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push({ node: node.childNodes[i]!, paint: nextPaint, depth: depth + 1 });
  }
  if (count > MAX_VISIBLE_TEXT) return null;
  return stripInvisibleMailText(parts.join("")).replace(/[^\S\r\n]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
