import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import postcss, { type Container } from "postcss";

const html = new Set("article section header footer main aside nav div span p strong b i em small br hr h1 h2 h3 h4 h5 h6 ol ul li dl dt dd blockquote pre code figure figcaption table thead tbody tfoot tr th td caption time mark sub sup details summary".split(" "));
const shapes = new Set("svg g path rect line circle ellipse polygon polyline text tspan title desc".split(" "));
const geometry = new Set("viewBox preserveAspectRatio width height x y x1 x2 y1 y2 dx dy cx cy r rx ry d points transform opacity fill fill-rule fill-opacity stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset text-anchor dominant-baseline font-family font-weight font-size letter-spacing".split(" "));
const properties = new Set(`display flex flex-wrap flex-direction flex-grow flex-shrink flex-basis align-items align-content align-self justify-content justify-items justify-self gap row-gap column-gap grid-template-columns grid-template-rows grid-column grid-row
width min-width max-width height min-height max-height box-sizing margin padding border border-width border-style border-color border-radius border-collapse background background-color color opacity box-shadow
font font-size font-family font-weight font-style line-height letter-spacing text-align text-transform text-decoration white-space overflow-wrap vertical-align list-style-type fill stroke stroke-width`.split(/\s+/));
for (const side of ["top", "right", "bottom", "left"]) {
  for (const prop of ["margin", "padding", "border"]) properties.add(`${prop}-${side}`);
}

function safeValue(value: string) {
  if (value.length > 1500 || !/^[\w\s.,%#+()'"\-]+$/.test(value)) return false;
  for (const match of value.matchAll(/([\w-]+)\s*\(/g)) {
    if (!/^(rgba?|hsla?|repeat|minmax|linear-gradient|radial-gradient|translate|rotate|matrix|scale|skewX|skewY)$/.test(match[1])) return false;
  }
  return !/url\s*\(/i.test(value);
}

function declarations(container: Container): string {
  return (container.nodes ?? []).flatMap((node) =>
    node.type === "decl" && properties.has(node.prop) && safeValue(node.value) ? [node.prop + ":" + node.value] : [],
  ).join(";");
}

function css(source: string, inline: boolean) {
  try {
    const tree = postcss.parse(source);
    if (inline) return declarations(tree);
    return tree.nodes.flatMap((node) => {
      if (node.type !== "rule" || !/^[a-zA-Z0-9.,#_ >*-]{1,200}$/.test(node.selector)) return [];
      const body = declarations(node);
      return body ? [node.selector + "{" + body + "}"] : [];
    }).join("\n");
  } catch {
    return "";
  }
}

const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function staticMarkup(source: string, svg: boolean): string {
  const tree = parseFragment(source);
  let count = 0;
  function render(node: DefaultTreeAdapterMap["childNode"], depth: number): string {
    if (++count > 1500 || depth > 40) throw new Error("Too many elements");
    if (node.nodeName === "#text" && "value" in node) return escape(node.value);
    if (!("tagName" in node)) return "";
    const tag = node.tagName;
    const shape = node.namespaceURI === "http://www.w3.org/2000/svg";
    if (!svg && !shape && tag === "style") {
      const styles = css(node.childNodes.map((c) => "value" in c ? c.value : "").join(""), false);
      return styles ? "<style>" + styles + "</style>" : "";
    }
    if (shape ? !shapes.has(tag) : svg || node.namespaceURI !== "http://www.w3.org/1999/xhtml" || !html.has(tag)) return "";
    const attrs = node.attrs.flatMap(({ name, value, prefix }) => {
      if (prefix) return [];
      if (name === "style") value = css(value, true);
      else if (name === "class" || name === "id") {
        if (!/^[a-zA-Z0-9 _-]{1,128}$/.test(value)) return [];
      } else if (name !== "aria-label" && name !== "title") {
        if (!shape || !geometry.has(name)) return [];
        if (name === "d" || name === "points") {
          if (!/^[a-zA-Z+0-9.,\s-]+$/.test(value)) return [];
        } else if (!safeValue(value)) return [];
      }
      return value ? [` ${name}="${escape(value)}"`] : [];
    });
    if (tag === "svg") attrs.push(' xmlns="http://www.w3.org/2000/svg"');
    const start = "<" + tag + attrs.join("") + ">";
    if (tag === "br" || tag === "hr") return start;
    return start + node.childNodes.map((n) => render(n, depth + 1)).join("") + "</" + tag + ">";
  }
  if (svg) {
    const roots = tree.childNodes.filter((n) => "tagName" in n);
    if (roots.length !== 1 || !("tagName" in roots[0]) || roots[0].tagName !== "svg") throw new Error("Expected SVG");
    return render(roots[0], 0);
  }
  return tree.childNodes.map((n) => render(n, 0)).join("").trim();
}
