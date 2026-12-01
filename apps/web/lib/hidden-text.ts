/**
 * Characters a card can't show as themselves: controls, ones that draw nothing (zero-width spaces and
 * joiners, fillers) and ones that reorder the text around them (bidirectional overrides). A command
 * holding them can read one way on its card and run another.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\u115f\u1160\u2028\u2029\u3164\uffa0]/u;
const SHOWN = new Set(["\n", "\t"]);

export type TextPart = { text: string; hidden: boolean };

export function hiddenParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let run = "";
  for (const char of text) {
    if (HIDDEN.test(char) && !SHOWN.has(char)) {
      if (run) parts.push({ text: run, hidden: false });
      run = "";
      parts.push({ text: char, hidden: true });
    } else run += char;
  }
  if (run) parts.push({ text: run, hidden: false });
  return parts;
}

export function hasHiddenChars(text: string): boolean {
  for (const char of text) {
    if (HIDDEN.test(char) && !SHOWN.has(char)) return true;
  }
  return false;
}

export function codePoint(char: string): string {
  return `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
}

export type MonoPart = { text: string; mono: boolean };

const LINK_OR_EMAIL = /(?:https?:\/\/|mailto:)[^\s<>()[\]"']+|(?<![\w.+-])[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const TRAILING_PUNCT = /[.,;:!?\])]+$/;

export function splitMonospaceTokens(text: string): MonoPart[] {
  if (!text) return [];
  const parts: MonoPart[] = [];
  let cursor = 0;
  LINK_OR_EMAIL.lastIndex = 0;
  for (const match of text.matchAll(LINK_OR_EMAIL)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const isUrl = raw.startsWith("http://") || raw.startsWith("https://") || raw.startsWith("mailto:");
    const trimmed = isUrl ? raw.replace(TRAILING_PUNCT, "") : raw;
    if (!trimmed) continue;
    if (start > cursor) parts.push({ text: text.slice(cursor, start), mono: false });
    parts.push({ text: trimmed, mono: true });
    cursor = start + trimmed.length;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), mono: false });
  return parts;
}
