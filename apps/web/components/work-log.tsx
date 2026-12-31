"use client";

import type { Bot } from "@gond/shared";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { BotAvatar, RoomAvatar } from "@/components/bot-avatar";
import { ThinkingIndicator } from "@/components/thinking-indicator";
import { WAITING_FOR_YOU } from "@/lib/message-state";
import { MarkerContent, markerVariants } from "@/components/ui/marker";
import { cn } from "@/lib/utils";

/**
 * What a bot is doing right now, in one line. Its steps are kept by the API but never shown. A bot
 * held on the person (`waiting`) isn't working, so its line doesn't shimmer.
 */
export function WorkLine({ bot, line, waiting = false }: { bot?: Bot; line: string; waiting?: boolean }) {
  return (
    <div className={markerVariants()}>
      {bot ? <BotAvatar bot={bot} size={waiting ? 22 : 18} /> : null}
      {!waiting ? <ThinkingIndicator /> : null}
      <MarkerContent className={cn("min-w-0 flex-1 truncate font-mono text-[12px]", !waiting && "shimmer motion-reduce:animate-none")}>{line}</MarkerContent>
    </div>
  );
}

export function WorkLines({ working, label }: { working: { bot: Bot; line: string; waiting?: boolean }[]; label: string }) {
  const [open, setOpen] = useState(false);
  const busy = working.some(({ waiting }) => !waiting);
  return (
    <div className="flex flex-col gap-2">
      <button type="button" aria-expanded={open} aria-label={`${label} are ${busy ? "working" : "waiting for you"}. ${open ? "Hide" : "Show"} what each is doing.`} onClick={() => setOpen((was) => !was)} className={cn(markerVariants(), "w-fit gap-2.5 rounded-full pr-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11")}>
        <RoomAvatar bots={working.map((w) => w.bot)} size={30} />
        {busy ? <ThinkingIndicator /> : <span>{WAITING_FOR_YOU}</span>}
        <ChevronDown aria-hidden="true" className={cn("size-3.5 transition-transform", open && "rotate-180")} />
      </button>
      {open
        ? working.map(({ bot, line, waiting }) => (
            <div key={bot.id} className="pl-[38px]">
              <WorkLine bot={bot} line={line} waiting={waiting} />
            </div>
          ))
        : null}
    </div>
  );
}
