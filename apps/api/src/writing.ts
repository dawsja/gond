import { QUIET_REPLY, withoutQuietReply, type Message } from "@gond/shared";

/** True while the text so far could still turn out to be `NOTHING_NEW` (see `isQuietReply`). */
export function couldBeQuiet(text: string): boolean {
  const core = text.replace(/^[\s`*_]+/, "").replace(/[\s`*_.]+$/, "").toLowerCase();
  return QUIET_REPLY.toLowerCase().startsWith(core);
}

export const WRITING_INTERVAL_MS = 80;

export type TextSink = (draft: string | null, completedProgress?: string) => void;

function visibleText(draft: string): string {
  const text = draft.trim();
  if (couldBeQuiet(text)) return "";
  // A last line on its way to being the marker never shows, nor does the marker itself (see `withoutQuietReply`).
  const end = text.lastIndexOf("\n");
  const visible = end >= 0 && couldBeQuiet(text.slice(end + 1)) ? text.slice(0, end) : text;
  return withoutQuietReply(visible);
}

type Timers = { now: () => number; later: (run: () => void, ms: number) => () => void };

const realTimers: Timers = {
  now: Date.now,
  later: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

export function createWriting(send: (text: string | null, posted?: Message) => void, redact: (text: string) => string, timers: Timers = realTimers) {
  let latest: string | null = null;
  let shown = false;
  let sentAt = -Infinity;
  let cancel: (() => void) | null = null;

  const flush = () => {
    cancel = null;
    if (latest === null) return;
    const visible = visibleText(latest);
    if (!visible) return;
    sentAt = timers.now();
    shown = true;
    send(redact(visible));
  };

  const stop = (posted?: Message) => {
    cancel?.();
    cancel = null;
    if (shown || (posted && latest !== null)) send(null, posted);
    latest = null;
    shown = false;
  };

  return {
    progress(text: string) {
      return redact(visibleText(text));
    },
    text(text: string) {
      latest = text;
      if (cancel) return;
      const wait = sentAt + WRITING_INTERVAL_MS - timers.now();
      if (wait <= 0) flush();
      else cancel = timers.later(flush, wait);
    },
    close: stop,
  };
}
