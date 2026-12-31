"use client";

import type { Routine } from "@gond/shared";
import { Clock, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { BotAvatar } from "@/components/bot-avatar";
import { LoadFailed } from "@/components/load-failed";
import { useBotRoutines } from "@/components/noticed";
import { RoutineDetails, RoutineEditor, RoutineRow } from "@/components/routine-dialog";
import { openShellDialog } from "@/components/shell";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";

export function RoutinesSection() {
  const router = useRouter();
  const { routines, bots, timezone, load, failed } = useBotRoutines();
  const [viewing, setViewing] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState("");
  const available = bots.filter((bot) => !bot.hidden);
  const selected = routines?.find((r) => r.id === viewing);
  const owner = bots.find((bot) => bot.id === selected?.botId);
  const query = search.trim().toLowerCase();
  const byBot = new Map<string, Routine[]>();
  for (const routine of routines ?? []) {
    const group = byBot.get(routine.botId) ?? [];
    group.push(routine);
    byBot.set(routine.botId, group);
  }
  const groups = bots.flatMap((bot) => {
    const items = byBot.get(bot.id) ?? [];
    const matches = bot.name.toLowerCase().includes(query) ? items : items.filter((r) => r.name.toLowerCase().includes(query));
    return matches.length ? [{ bot, matches }] : [];
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>All routines</CardTitle>
        {routines ? (
          <CardAction>
            {available.length ? (
              <Button size="sm" onClick={() => setCreating(true)}><Plus data-icon="inline-start" />New routine</Button>
            ) : (
              <Button size="sm" onClick={() => openShellDialog({ kind: "new-bot" })}>Create a bot</Button>
            )}
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {failed ? <LoadFailed what="the routines" onRetry={load} /> : null}
        {!routines && !failed ? <Skeleton className="h-24 rounded-xl" /> : null}
        {routines?.length === 0 ? (
          <Empty className="border py-6">
            <EmptyHeader>
              <EmptyMedia variant="icon"><Clock /></EmptyMedia>
              <EmptyTitle>No routines yet</EmptyTitle>
              <EmptyDescription>{available.length ? "Schedule a task, set a reminder or have a bot respond to an app event." : "Create a bot to give it a routine."}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}
        {routines?.length ? (
          <Input type="search" aria-label="Search by routine or bot" placeholder="Search by routine or bot" value={search} onChange={(event) => setSearch(event.target.value)} />
        ) : null}
        {routines?.length && !groups.length ? <p className="text-sm text-muted-foreground">No matching routines.</p> : null}
        {groups.map(({ bot, matches }) => (
          <section key={bot.id} aria-label={bot.name}>
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <BotAvatar bot={bot} size={24} />
              <span className="truncate">{bot.name}</span>
              {bot.hidden ? <span className="text-xs font-normal text-muted-foreground">Hidden</span> : null}
            </h3>
            <ul className="mt-1 flex flex-col gap-1">
              {matches.map((r) => <RoutineRow key={r.id} routine={r} onOpen={() => setViewing(r.id)} onChange={load} />)}
            </ul>
          </section>
        ))}
      </CardContent>
      {creating ? (
        <RoutineEditor bots={available} timezone={timezone} onClose={() => setCreating(false)} onChange={async () => { setSearch(""); await load(); }} />
      ) : null}
      {selected && owner ? (
        <RoutineDetails key={selected.id} bot={owner} routine={selected} onClose={() => setViewing(null)} onChange={load} onJump={(id) => router.push(`/app/t/${owner.threadId}?m=${id}`)} />
      ) : null}
    </Card>
  );
}
