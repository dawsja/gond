"use client";

import { handleOf, type Bot, type Skill } from "@gond/shared";
import { BotAvatar } from "@/components/bot-avatar";
import { useEffect, useSyncExternalStore } from "react";
import { useLiveEvents } from "@/components/hq/live-events";
import { api } from "@/lib/api";
import { singleFlight } from "@/lib/single-flight";

// One skills list for every composer, so opening another chat fetches nothing. `skills` events keep it
// current while a composer listens, and a reconnect (`open`) loads it again. Once no composer has
// listened for longer than a chat switch takes, an event could have gone by, so the next one loads it.
const NO_SKILLS: Skill[] = [];
let library = NO_SKILLS;
let current = false;
let composers = 0;
let handled: unknown = null;
const libraryWatchers = new Set<() => void>();
const loadLibrary = singleFlight(async () => {
  const data = await api<{ skills: Skill[] }>("/api/skills");
  library = data.skills;
  for (const notify of libraryWatchers) notify();
});

function watchLibrary(notify: () => void) {
  libraryWatchers.add(notify);
  return () => libraryWatchers.delete(notify);
}

export function useSkillsLibrary(): Skill[] {
  useEffect(() => {
    composers += 1;
    if (!current) {
      current = true;
      void loadLibrary().catch(() => {
        current = false;
      });
    }
    return () => {
      composers -= 1;
      setTimeout(() => {
        if (composers === 0) current = false;
      }, 0);
    };
  }, []);
  useLiveEvents((event) => {
    // Every composer hears the same event; the first to see it loads for all of them.
    if (event === handled || (event.topic !== "skills" && event.topic !== "open") || (event.topic === "open" && event.first)) return;
    handled = event;
    void loadLibrary().catch(() => undefined);
  });
  return useSyncExternalStore(watchLibrary, () => library, () => NO_SKILLS);
}

export function slashQuery(text: string, caret: number): { kind: "skill" | "bot"; query: string; start: number } | null {
  const before = text.slice(0, caret);
  const match = /(?:^|\s)([/@])([a-z0-9_-]*)$/i.exec(before);
  if (!match) return null;
  return { kind: match[1] === "/" ? "skill" : "bot", query: match[2]!.toLowerCase(), start: caret - match[2]!.length - 1 };
}

export type Mentionable = { id: string; name: string; handle: string; detail: string | null; face: Parameters<typeof BotAvatar>[0]["bot"] };

export function mentionOfBot(bot: Bot): Mentionable {
  return { id: bot.id, name: bot.name, handle: handleOf(bot.name), detail: bot.title || null, face: bot };
}

export function matchMentions(people: Mentionable[], query: string): Mentionable[] {
  const q = query.toLowerCase();
  return people.filter((m) => m.handle.includes(q) || m.name.toLowerCase().includes(q)).slice(0, 8);
}

export function MentionFace({ who, size }: { who: Mentionable; size: number }) {
  return <BotAvatar bot={who.face} size={size} />;
}

export function matchSkills(skills: Skill[], query: string): Skill[] {
  const q = query.toLowerCase();
  return skills.filter((s) => s.slug.includes(q) || s.name.toLowerCase().includes(q)).slice(0, 8);
}
