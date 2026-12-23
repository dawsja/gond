"use client";

import type { Skill } from "@gond/shared";
import { useMemo } from "react";
import { matchMentions, matchSkills, MentionFace, type Mentionable } from "@/components/slash-menu";
import { Command, CommandEmpty, CommandGroup, CommandItem, CommandList } from "@/components/ui/command";
import { Kbd } from "@/components/ui/kbd";

export function SlashMenu({ kind, skills, people, query, selected, onPickSkill, onPickPerson }: { kind: "skill" | "bot"; skills: Skill[]; people: Mentionable[]; query: string; selected: number; onPickSkill: (skill: Skill) => void; onPickPerson: (who: Mentionable) => void }) {
  const skillMatches = useMemo(() => (kind === "skill" ? matchSkills(skills, query) : []), [kind, skills, query]);
  const botMatches = useMemo(() => (kind === "bot" ? matchMentions(people, query) : []), [kind, people, query]);
  const current = kind === "skill" ? (skillMatches[selected]?.id ?? "") : (botMatches[selected]?.id ?? "");
  const empty = kind === "skill" ? (skills.length ? "No skill matches." : "No skills yet. Add one under Settings → Skills.") : "No bot matches.";
  return (
    <div className="absolute inset-x-0 bottom-full z-10 mb-2 overflow-hidden rounded-2xl border border-primary-edge bg-popover p-1.5 shadow-subtle-3 pointer-coarse:rounded-3xl" aria-label={kind === "skill" ? "Skills" : "Bots"}>
      <Command value={current} shouldFilter={false} loop>
        <CommandList className="max-h-64">
          {skillMatches.length === 0 && botMatches.length === 0 ? <CommandEmpty>{empty}</CommandEmpty> : null}
          {kind === "skill" ? (
            <CommandGroup heading="Skills">
              {skillMatches.map((skill) => (
                <CommandItem key={skill.id} value={skill.id} onSelect={() => onPickSkill(skill)} onMouseDown={(e) => e.preventDefault()}>
                  <span className="font-mono text-[12.5px]">/{skill.slug}</span>
                  <span className="truncate text-muted-foreground">{skill.description || skill.name}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          ) : (
            <CommandGroup heading="Bots">
              {botMatches.map((who) => (
                <CommandItem key={who.id} value={who.id} onSelect={() => onPickPerson(who)} onMouseDown={(e) => e.preventDefault()}>
                  <MentionFace who={who} size={18} />
                  <span className="font-medium">{who.name}</span>
                  <span className="truncate font-mono text-[12px] text-muted-foreground">@{who.handle}</span>
                  {who.detail ? <span className="truncate text-muted-foreground">· {who.detail}</span> : null}
                </CommandItem>
              ))}
            </CommandGroup>
          )}
        </CommandList>
        <div className="flex items-center gap-2 border-t px-2.5 pt-1.5 text-[11px] text-muted-foreground pointer-coarse:hidden">
          <Kbd>↑↓</Kbd> choose <Kbd>Tab</Kbd> insert <Kbd>Esc</Kbd> close
        </div>
      </Command>
    </div>
  );
}
