"use client";

import { failed } from "@/components/failed";
import { LoadFailed } from "@/components/load-failed";
import { APPROVAL_LEVEL_LABELS, screenOf, type ArtifactRef, type Bot, type Routine, type Thread } from "@gond/shared";
import Link from "next/link";
import { formats } from "@/components/artifacts/artifact-card";
import { useArtifactLibrary } from "@/hooks/use-artifact-library";
import { settingsHref } from "@/lib/settings-sections";
import { Clock, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { BotAvatar } from "@/components/bot-avatar";
import { BotFiles } from "@/components/bot-files";
import type { useBotRoutines } from "@/components/noticed";
import { RoutineDetails, setRoutineEnabled } from "@/components/routine-dialog";
import { SCREEN_PREVIEW_MS, ScreenPanel, SleepingScreen, useScreenAwake, useScreenDrivers, wakeScreen } from "@/components/screen-panel";
import { openShellDialog } from "@/components/shell";
import { useStore } from "@/components/store";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { describeRoutine } from "@/lib/schedule";
import { cn } from "@/lib/utils";

function ComputerSlot({ thread, bot, screen }: { thread: Thread; bot: Bot; screen?: ScreenProps }) {
  const { desktop } = useStore();
  const driving = Boolean(desktop?.drivers.some((driver) => driver.threadId === thread.id && driver.botId === bot.id));
  const awake = useScreenAwake(bot.id);
  const live = driving || screenOf(desktop, bot.id).control === "person" || awake;
  const wasDriving = useRef(driving);

  useEffect(() => {
    if (wasDriving.current && !driving) wakeScreen(bot.id, SCREEN_PREVIEW_MS);
    wasDriving.current = driving;
  }, [driving, bot.id]);

  const open = () => (screen ? screen.onExpand(bot.id) : openShellDialog({ kind: "computer", botId: bot.id }));

  if (screen?.open === bot.id) {
    return <div className="flex aspect-[16/10] w-full items-center justify-center rounded-xl border bg-muted text-[12px] text-muted-foreground">Showing on screen</div>;
  }
  if (live && screen) return <ScreenPanel botId={bot.id} expanded={false} onExpand={() => screen.onExpand(bot.id)} onCollapse={screen.onCollapse} />;
  return <SleepingScreen bot={bot} onWake={open} />;
}

function RoutineRow({ routine, onOpen, onChange }: { routine: Routine; onOpen: () => void; onChange: () => Promise<void> }) {
  return (
    <li className="flex items-start gap-2 rounded-lg px-1 py-1.5 hover:bg-muted">
      {routine.failures ? <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-tone-warn" aria-hidden="true" /> : <Clock className={cn("mt-0.5 size-3.5 shrink-0", routine.enabled ? "text-muted-foreground" : "text-ash")} aria-hidden="true" />}
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left outline-none focus-visible:underline">
        <span className={cn("block truncate text-[13px] font-medium", !routine.enabled && "text-muted-foreground")}>{routine.name}</span>
        <span className="block text-[12px] text-muted-foreground">{routine.enabled ? describeRoutine(routine) : "Paused"}</span>
        {routine.failures > 0 ? <span className="block text-xs text-tone-warn">Last run failed</span> : null}
      </button>
      <Switch size="sm" checked={routine.enabled} onCheckedChange={(on) => void setRoutineEnabled(routine, on).then(onChange).catch(failed(on ? "Couldn't switch the routine on." : "Couldn't switch the routine off."))} aria-label={`${routine.name} on or off`} className="ml-1 shrink-0" />
    </li>
  );
}

type ScreenProps = { open: string | null; onExpand: (botId: string) => void; onCollapse: () => void };

type DetailsProps = { routineList: ReturnType<typeof useBotRoutines>; thread: Thread; bot: Bot | null; screen?: ScreenProps; onArtifact: (ref: ArtifactRef) => void; onJump: (id: string) => void };

function ChatArtifacts({ threadId, onArtifact }: { threadId: string; onArtifact: (ref: ArtifactRef) => void }) {
  const { data, failed, refresh } = useArtifactLibrary({ threadId, limit: "3" });
  if (failed) return <LoadFailed what="artifacts" onRetry={refresh} />;
  if (!data?.total) return null;
  return (
    <section>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[13px] font-semibold">Artifacts <span className="ml-1 font-normal text-muted-foreground">{data.total}</span></h2>
        <Link className="text-xs font-medium text-tint-ink hover:underline" href={settingsHref("artifacts") + "?thread=" + encodeURIComponent(threadId)}>View all</Link>
      </div>
      <ul className="mt-2">
        {data.items.map((item) => {
          const { icon: Icon, label } = formats[item.kind];
          return (
            <li key={item.id}>
              <button type="button" onClick={() => onArtifact(item)} className="flex w-full items-center gap-2.5 rounded-lg px-1 py-1.5 text-left hover:bg-muted">
                <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted"><Icon className="size-4 text-tint-ink" /></span>
                <span className="min-w-0">
                  <span className="block truncate text-[13px] font-medium">{item.title}</span>
                  <span className="block text-xs text-muted-foreground">{label} · v{item.revision}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function RightPanelContent({ thread, bot, screen, onArtifact, routineList, onJump }: DetailsProps) {
  const { bots } = useStore();
  const { routines, failed: routinesFailed, load } = routineList;
  const [viewing, setViewing] = useState<string | null>(null);
  const selected = routines?.find((r) => r.id === viewing);
  const drivers = useScreenDrivers(thread.id);

  if (!bot) {
    const members = thread.members.map((id) => bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b));
    return (
      <>
        <section>
          <h2 className="text-[13px] font-semibold">In this room</h2>
          <ul className="mt-2 flex flex-col gap-1.5">
            {members.map((b) => (
              <li key={b.id} className="flex items-center gap-2 text-[13px]">
                <BotAvatar bot={b} size={24} />
                <span className="font-medium">{b.name}</span>
                <span className="truncate text-muted-foreground">{b.title}</span>
              </li>
            ))}
          </ul>
          <Button variant="outline" size="sm" onClick={() => openShellDialog({ kind: "edit-room", threadId: thread.id })} className="mt-3 w-full">
            Edit room
          </Button>
        </section>
        <ChatArtifacts threadId={thread.id} onArtifact={onArtifact} />
        {drivers.map((driver) => (
          <section key={driver.id}>
            <h2 className="text-[13px] font-semibold">{driver.name}&apos;s computer</h2>
            <div className="mt-2">
              <ComputerSlot thread={thread} bot={driver} screen={screen} />
            </div>
          </section>
        ))}
      </>
    );
  }

  return (
    <>
      <section>
        <h2 className="text-[13px] font-semibold">{bot.name}&apos;s computer</h2>
        <div className="mt-2">
          <ComputerSlot thread={thread} bot={bot} screen={screen} />
        </div>
      </section>

      <ChatArtifacts threadId={thread.id} onArtifact={onArtifact} />

      <section>
        <h2 className="text-[13px] font-semibold">Routines</h2>
        {routines === null ? (
          routinesFailed ? <LoadFailed what="the routines" onRetry={() => void load()} className="mt-2" /> : <Skeleton className="mt-2 h-14 rounded-xl" />
        ) : routines.length === 0 ? (
          <Empty className="mt-2 rounded-2xl border-0 bg-muted px-3 py-5">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Clock />
              </EmptyMedia>
              <EmptyTitle>Nothing scheduled</EmptyTitle>
              <EmptyDescription className="text-xs">Ask {bot.name} to run something on a schedule, like a morning briefing.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ul className="mt-2 flex flex-col gap-1">
            {routines.map((r) => (
              <RoutineRow key={r.id} routine={r} onOpen={() => setViewing(r.id)} onChange={load} />
            ))}
          </ul>
        )}
      </section>

      <BotFiles bot={bot} />

      <section>
        <h2 className="text-[13px] font-semibold">Profile</h2>
        <dl className="mt-2 flex flex-col gap-1.5 text-[12.5px]">
          <div className="flex justify-between gap-2">
            <dt className="text-muted-foreground">Approvals</dt>
            <dd>{APPROVAL_LEVEL_LABELS[bot.approval].title}</dd>
          </div>
        </dl>
        <Button variant="outline" size="sm" onClick={() => openShellDialog({ kind: "edit-bot", botId: bot.id })} className="mt-3 w-full">
          Edit profile
        </Button>
      </section>

      {selected ? <RoutineDetails key={selected.id} bot={bot} routine={selected} onClose={() => setViewing(null)} onChange={load} onJump={onJump} /> : null}
    </>
  );
}

export function RightPanel(props: DetailsProps) {
  const panel = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = panel.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setVisible(element.offsetWidth > 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <aside ref={panel} className="island my-2 mr-2 hidden w-72 shrink-0 flex-col gap-6 overflow-y-auto overscroll-contain px-4 pt-5 pb-4 xwide:flex mac:flex mac:mt-[calc(var(--safe-top)+8px)] desktop:mt-16">
      {visible ? <RightPanelContent {...props} /> : null}
    </aside>
  );
}

export function DetailsSheet({ open, onOpenChange, ...props }: DetailsProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="gap-0 xwide:hidden">
        <SheetHeader className="pb-3">
          <SheetTitle>{props.bot ? props.bot.name : props.thread.name}</SheetTitle>
          <SheetDescription>{props.bot ? props.bot.title || "Your bot" : `${props.thread.members.length} ${props.thread.members.length === 1 ? "bot" : "bots"}`}</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-col gap-5 overflow-y-auto px-6 pb-6">{open ? <RightPanelContent {...props} /> : null}</div>
      </SheetContent>
    </Sheet>
  );
}
