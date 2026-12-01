"use client";

import { joinNames, type Bot } from "@gond/shared";
import { Check, ChevronDown, Lock, Pause, ShieldAlert, TriangleAlert, X } from "lucide-react";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { BotAvatar } from "@/components/bot-avatar";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { codePoint, hasHiddenChars, hiddenParts, splitMonospaceTokens } from "@/lib/hidden-text";
import { cn } from "@/lib/utils";

// Cards the person answered on this page, so the one they just said yes to celebrates as it folds and
// an old answered card loaded from history doesn't.
const answeredHere = new Set<string>();
// How long the bot smiles at a card the person just answered: about one hop.
const GLAD_MS = 1600;

export const NOBODY_ANSWERED = "Nobody answered in time";
export const SET_ASIDE = { status: "Set aside", by: "You wrote instead, so nothing ran" };
export const INTERRUPTED_NOTE = "Interrupted while running; check before retrying";

export const pausedLine = (name: string) => `Paused, since nobody answered in time. Answer now and ${name} picks it back up.`;

export function cheerOnFold(id: string) {
  answeredHere.add(id);
}

function formatTaintSource(raw: string): string {
  const cleaned = raw.trim().replace(/^mcp__/, "").replace(/^mcp:/, "");
  if (!cleaned) return "external content";
  const lower = cleaned.toLowerCase();
  if (lower.startsWith("gmail") || lower === "mail" || lower === "email") return "Gmail";
  if (lower.startsWith("slack")) return "Slack";
  if (lower.startsWith("googlecalendar") || lower.includes("calendar")) return "Calendar";
  if (lower.startsWith("googledrive") || lower.includes("drive")) return "Drive";
  if (lower.startsWith("github")) return "GitHub";
  if (lower.startsWith("notion")) return "Notion";
  if (lower.startsWith("linear")) return "Linear";
  if (lower === "browser" || lower === "web" || lower === "webfetch") return "a web page";
  if (lower === "trigger" || lower === "webhook") return "a trigger";
  if (lower === "attachment") return "an attachment";
  const prefix = cleaned.split(/[_:/]/)[0] ?? cleaned;
  const spaced = prefix.replace(/[-_]+/g, " ").toLowerCase();
  return `${spaced.charAt(0).toUpperCase()}${spaced.slice(1)}`;
}

export function SafeText({ text, monoLinks = false }: { text: string; monoLinks?: boolean }) {
  const parts = hiddenParts(text);
  return (
    <>
      {parts.map((part, index) => {
        if (part.hidden) {
          return (
            <span key={index} className="mx-px rounded-sm bg-destructive/20 px-1 font-mono text-[11px] text-destructive">
              {codePoint(part.text)}
            </span>
          );
        }
        if (!monoLinks) return part.text;
        return splitMonospaceTokens(part.text).map((token, tokenIndex) =>
          token.mono ? (
            <span key={`${index}-${tokenIndex}`} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em] break-all text-foreground">
              {token.text}
            </span>
          ) : (
            <span key={`${index}-${tokenIndex}`}>{token.text}</span>
          ),
        );
      })}
    </>
  );
}

export function HiddenCharsWarning() {
  return (
    <p className="flex items-start gap-1.5 text-[12px] leading-4 text-destructive">
      <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
      <span>This has hidden characters, shown in red by their codes. They can make it read differently from what it does, so check it before you allow it.</span>
    </p>
  );
}

export function ApprovalContextNotice({
  taintSources,
  checkReason,
  uncertain = false,
}: {
  taintSources?: string[];
  checkReason?: string | null;
  uncertain?: boolean;
}) {
  const sources = [...new Set((taintSources ?? []).map(formatTaintSource).filter(Boolean))];
  const reason = checkReason?.trim() || null;
  if (!sources.length && !reason && !uncertain) return null;

  return (
    <div className="flex flex-col gap-2">
      {sources.length || reason ? (
        <div className="flex items-start gap-2.5 rounded-2xl border border-primary-edge bg-background/60 px-3 py-2.5 text-[12.5px] leading-4.5">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-tone-warn" aria-hidden="true" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {sources.length ? (
              <p className="font-medium text-foreground">
                Requested after reading external content ({joinNames(sources)}). Check the details before you allow it.
              </p>
            ) : null}
            {reason ? (
              <p className={cn("break-words", sources.length ? "text-muted-foreground" : "text-foreground")}>
                <SafeText text={reason} monoLinks />
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
      {uncertain ? (
        <div className="flex items-center gap-2 rounded-2xl border border-primary-edge bg-background/60 px-3 py-2 text-[12.5px] leading-4.5 text-muted-foreground">
          <Badge tone="warn" className="shrink-0">
            Interrupted
          </Badge>
          <span>{INTERRUPTED_NOTE}.</span>
        </div>
      ) : null}
    </div>
  );
}

export function ActionCard({
  icon,
  title,
  by,
  warning,
  children,
  actions,
  note,
  paused,
  noticed = false,
  needs = true,
  className,
}: {
  icon: ReactNode;
  title: ReactNode;
  by?: ReactNode;
  warning?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  note?: ReactNode;
  paused?: ReactNode;
  noticed?: boolean;
  needs?: boolean;
  className?: string;
}) {
  const headerHasHidden = (typeof title === "string" && hasHiddenChars(title)) || (typeof by === "string" && hasHiddenChars(by));
  return (
    <div className="relative w-full max-w-[440px]">
      <div data-slot="action-card" className={cn("relative flex flex-col gap-3.5 rounded-3xl border p-4", noticed ? "border-tint-edge bg-tint-wash" : "border-primary-edge bg-bubble-bot", className)}>
        <div className="flex items-start gap-3">
          <span className={cn("grid size-10 shrink-0 place-items-center rounded-full [&_svg]:size-[18px]", noticed ? "bg-tint-solid text-tint-foreground" : "border border-primary-edge bg-primary text-foreground")}>{icon}</span>
          <div className="min-w-0 flex-1 self-center">
            <p className="text-[15px] leading-5 font-semibold break-words">{typeof title === "string" ? <SafeText text={title} monoLinks /> : title}</p>
            {by ? <p className="text-[12.5px] leading-4 break-words text-muted-foreground">{typeof by === "string" ? <SafeText text={by} monoLinks /> : by}</p> : null}
          </div>
          {paused ? (
            <Badge tone="neutral" className="shrink-0">
              Paused
            </Badge>
          ) : noticed || !needs ? null : (
            <Badge tone="warn" className="shrink-0">
              Needs you
            </Badge>
          )}
        </div>
        {headerHasHidden ? <HiddenCharsWarning /> : null}
        {warning}
        {children}
        {actions ? (
          // Side by side at equal widths while every label fits on one line; a label that doesn't
          // takes its own row, and one wider than the card wraps inside its button.
          <div className="flex flex-wrap gap-2 max-sm:flex-col *:h-auto *:min-h-11 *:min-w-fit *:flex-1 *:py-2.5 *:text-center *:leading-5 *:whitespace-normal *:[overflow-wrap:anywhere]">{actions}</div>
        ) : null}
        {paused ? (
          <p className="flex items-start gap-1.5 text-[11.5px] leading-4 text-muted-foreground">
            <Pause className="mt-px size-3 shrink-0" aria-hidden="true" />
            <span>{paused}</span>
          </p>
        ) : null}
        {note ? (
          <p className="flex items-start gap-1.5 text-[11.5px] leading-4 text-muted-foreground">
            <Lock className="mt-px size-3 shrink-0" aria-hidden="true" />
            <span>{note}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
}

const CONFETTI: { color: string; dx: number; dy: number; delay: number; shape: string }[] = [
  { color: "var(--tint)", dx: -18, dy: -14, delay: 0, shape: "size-1.5 rounded-[2px]" },
  { color: "var(--gold)", dx: 18, dy: -16, delay: 0.15, shape: "size-[5px] rounded-full" },
  { color: "var(--tone-ok)", dx: 20, dy: 6, delay: 0.25, shape: "h-[3px] w-1.5 rounded-[2px]" },
  { color: "var(--magenta)", dx: -20, dy: 4, delay: 0.08, shape: "h-1.5 w-1 rounded-[2px]" },
];

export function ActionCardDone({ id, bot, icon, title, by, status, tone }: { id?: string; bot?: Bot; icon: ReactNode; title: ReactNode; by?: ReactNode; status: string; tone: "ok" | "bad" | "warn" | "neutral" }) {
  const [celebrate] = useState(() => Boolean(id && tone === "ok" && answeredHere.has(id)));
  const [glad, setGlad] = useState(celebrate);
  useEffect(() => {
    if (id) answeredHere.delete(id);
  }, [id]);
  useEffect(() => {
    if (!glad) return;
    const t = setTimeout(() => setGlad(false), GLAD_MS);
    return () => clearTimeout(t);
  }, [glad]);
  return (
    <div data-slot="action-card" className={cn("flex w-full max-w-[440px] items-center gap-3 rounded-3xl border py-3 pr-3.5 pl-3", tone === "ok" ? "border-tone-ok-edge bg-tone-ok-wash" : "border-primary-edge bg-bubble-bot")}>
      {bot ? (
        <span className="relative grid size-8 shrink-0 place-items-center">
          {celebrate
            ? CONFETTI.map((bit, i) => (
                <span key={i} aria-hidden="true" className={cn("absolute top-1/2 left-1/2 animate-confetti opacity-0 motion-reduce:hidden", bit.shape)} style={{ background: bit.color, animationDelay: `${bit.delay}s`, "--dx": `${bit.dx}px`, "--dy": `${bit.dy}px` } as CSSProperties} />
              ))
            : null}
          <BotAvatar bot={{ ...bot, primary: false }} size={32} mood={glad ? "glad" : undefined} className={cn(celebrate && "animate-hop motion-reduce:animate-none")} />
        </span>
      ) : (
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-muted-foreground [&_svg]:size-4">{icon}</span>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13.5px] leading-5 font-medium">{typeof title === "string" ? <SafeText text={title} /> : title}</p>
        {by ? <p className="truncate text-[12px] leading-4 text-muted-foreground">{typeof by === "string" ? <SafeText text={by} /> : by}</p> : null}
      </div>
      <Badge tone={tone} className="max-w-[45%] shrink-0" title={status}>
        {tone === "ok" ? <Check aria-hidden="true" /> : tone === "bad" ? <X aria-hidden="true" /> : tone === "warn" ? <TriangleAlert aria-hidden="true" /> : null}
        <span className="truncate">{status}</span>
      </Badge>
    </div>
  );
}

export type ActionItem = { label: string; value: string; note?: string };
export type ActionRow = { label: string; value: string; items?: ActionItem[] };

// A value this short (a price, a date) sits on the right of its label; a longer one, like a
// path or a sentence, goes under it, or it would squeeze the label to a letter per line.
const FIGURE_CHARS = 24;

function ItemsRow({ row }: { row: ActionRow & { items: ActionItem[] } }) {
  const long = row.value.length > FIGURE_CHARS;
  return (
    <Collapsible className="border-b border-primary-edge/70 last:border-b-0">
      <CollapsibleTrigger className="flex w-full items-baseline gap-2 px-3.5 py-2 text-left outline-none focus-visible:bg-primary-hover [&[data-panel-open]_svg]:rotate-180">
        <span className={cn("min-w-0 flex-1", long && "flex flex-col gap-0.5")}>
          <span className="wrap-anywhere">
            <SafeText text={row.label} monoLinks /> <span className="font-semibold text-tint-ink">{row.items.length === 1 ? "1 item" : `${row.items.length} items`}</span>
          </span>
          {long ? (
            <span className="wrap-anywhere text-muted-foreground">
              <SafeText text={row.value} monoLinks />
            </span>
          ) : null}
        </span>
        {row.value && !long ? (
          <span className="shrink-0 text-right text-muted-foreground tabular-nums">
            <SafeText text={row.value} monoLinks />
          </span>
        ) : null}
        <ChevronDown className="size-4 shrink-0 self-center text-muted-foreground transition-transform" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent className="max-h-56 overflow-y-auto bg-background/60 py-1">
        {row.items.map((item, i) => (
          <div key={i} className="flex items-center gap-2 py-1.5 pr-3.5 pl-5 text-[13px] leading-5">
            <span className={cn("min-w-0 flex-1", item.value.length > FIGURE_CHARS && "flex flex-col")}>
              <span className="wrap-anywhere">
                <SafeText text={item.label} monoLinks />
              </span>
              {item.value.length > FIGURE_CHARS ? (
                <span className="wrap-anywhere text-muted-foreground">
                  <SafeText text={item.value} monoLinks />
                </span>
              ) : null}
            </span>
            {item.note ? (
              <Badge tone="warn">
                <SafeText text={item.note} />
              </Badge>
            ) : null}
            {item.value && item.value.length <= FIGURE_CHARS ? (
              <span className="shrink-0 text-muted-foreground tabular-nums">
                <SafeText text={item.value} monoLinks />
              </span>
            ) : null}
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function rowsHaveHidden(rows: ActionRow[], total?: { label: string; value: string }): boolean {
  if (total && (hasHiddenChars(total.label) || hasHiddenChars(total.value))) return true;
  for (const row of rows) {
    if (hasHiddenChars(row.label) || hasHiddenChars(row.value)) return true;
    for (const item of row.items ?? []) {
      if (hasHiddenChars(item.label) || hasHiddenChars(item.value) || (item.note && hasHiddenChars(item.note))) return true;
    }
  }
  return false;
}

export function ActionRows({ rows, total }: { rows: ActionRow[]; total?: { label: string; value: string } }) {
  const hasHidden = rowsHaveHidden(rows, total);
  return (
    <>
      <div className="overflow-hidden rounded-2xl border border-primary-edge bg-background/50 text-[13.5px]">
        {rows.map((row, i) =>
          row.items?.length ? (
            <ItemsRow key={i} row={{ ...row, items: row.items }} />
          ) : row.value.length > FIGURE_CHARS ? (
            <div key={i} className="flex flex-col gap-0.5 border-b border-primary-edge/70 px-3.5 py-2 last:border-b-0">
              <span className="wrap-anywhere">
                <SafeText text={row.label} monoLinks />
              </span>
              <span className="wrap-anywhere text-muted-foreground">
                <SafeText text={row.value} monoLinks />
              </span>
            </div>
          ) : (
            <div key={i} className="flex items-baseline justify-between gap-3 border-b border-primary-edge/70 px-3.5 py-2 last:border-b-0">
              <span className="min-w-0 wrap-anywhere">
                <SafeText text={row.label} monoLinks />
              </span>
              {row.value ? (
                <span className="shrink-0 text-right text-muted-foreground tabular-nums">
                  <SafeText text={row.value} monoLinks />
                </span>
              ) : null}
            </div>
          ),
        )}
        {total ? (
          <div className={cn("flex items-baseline justify-between gap-3 px-3.5 pt-2 pb-2.5", rows.length > 0 && "border-t border-primary-edge")}>
            <span className="min-w-0 font-semibold break-words">
              <SafeText text={total.label} monoLinks />
            </span>
            <span className="shrink-0 text-[22px] leading-7 font-bold tabular-nums">
              <SafeText text={total.value} monoLinks />
            </span>
          </div>
        ) : null}
      </div>
      {hasHidden ? <HiddenCharsWarning /> : null}
    </>
  );
}

export function ActionCode({ children }: { children: ReactNode }) {
  const parts = typeof children === "string" ? hiddenParts(children) : null;
  return (
    <>
      <pre data-select-all className="max-h-48 overflow-auto rounded-2xl border border-primary-edge bg-background/50 px-3.5 py-2.5 font-mono text-[12.5px] leading-5 break-words whitespace-pre-wrap">
        {parts
          ? parts.map((part, index) =>
              part.hidden ? (
                <span key={index} className="mx-px rounded-sm bg-destructive/20 px-1 text-[11px] text-destructive">
                  {codePoint(part.text)}
                </span>
              ) : (
                part.text
              ),
            )
          : children}
      </pre>
      {parts?.some((part) => part.hidden) ? <HiddenCharsWarning /> : null}
    </>
  );
}
