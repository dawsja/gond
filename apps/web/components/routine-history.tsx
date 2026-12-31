"use client";

import type { Routine, RoutineHistory, RoutineRun } from "@gond/shared";
import { AlertCircle, ArrowLeft, ChevronLeft, ChevronRight, CircleCheck, CirclePause, CircleStop, Clock, Equal, Inbox, SkipForward, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useLiveEvents } from "@/components/hq/live-events";
import { LoadFailed } from "@/components/load-failed";
import { useSingleFlight } from "@/components/store";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader } from "@/components/ui/empty";
import { Field, FieldTitle } from "@/components/ui/field";
import { Pagination, PaginationContent, PaginationItem } from "@/components/ui/pagination";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api } from "@/lib/api";
import { settingsHref } from "@/lib/settings-sections";
import { cn } from "@/lib/utils";

export function useRoutineHistory(id: string, threadId: string) {
  const [history, setHistory] = useState<RoutineHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useSingleFlight(async () => {
    try {
      setHistory(await api<RoutineHistory>(`/api/routines/${id}/runs`));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  });
  useEffect(() => { void load(); }, [load]);
  useLiveEvents((event) => {
    if (event.topic === "settings" || event.topic === "approvals" || event.topic === "open" ||
      (event.topic === "thread" && event.threadId === threadId) ||
      (event.topic === "activity" && event.threadId === threadId && event.line && history?.active.some((run) => run.outcome === "queued"))) void load();
  });
  return { history, failed, load };
}

const results = {
  queued: { label: "Queued", icon: Clock, tone: "text-muted-foreground" },
  running: { label: "Running", icon: Spinner, tone: "text-tint-ink" },
  waiting: { label: "Waiting for your approval", icon: CirclePause, tone: "text-tone-warn" },
  done: { label: "Completed", icon: CircleCheck, tone: "text-tone-ok" },
  quiet: { label: "Nothing to report", icon: Inbox, tone: "text-muted-foreground" },
  unchanged: { label: "No changes", icon: Equal, tone: "text-muted-foreground" },
  failed: { label: "Couldn't finish", icon: AlertCircle, tone: "text-tone-bad" },
  account: { label: "AI setup needed", icon: TriangleAlert, tone: "text-tone-warn" },
  interrupted: { label: "Interrupted", icon: CircleStop, tone: "text-muted-foreground" },
  overlap: { label: "Skipped while a previous run was open", icon: SkipForward, tone: "text-muted-foreground" },
};

function RunRow({ run, time, onJump }: { run: RoutineRun; time: string; onJump: (id: string) => void }) {
  const { label, icon: Icon, tone } = results[run.outcome];
  const { messageId } = run;
  const content = (
    <>
      <Icon className={cn("size-4 shrink-0", tone)} aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex flex-wrap items-baseline justify-between gap-x-2">
          <span className="font-medium">{label}</span>
          <time className="text-xs text-muted-foreground tabular-nums" dateTime={run.at}>{time}</time>
        </span>
        {run.preview ? <span className="line-clamp-1 text-xs wrap-anywhere text-muted-foreground">{run.preview}</span> : null}
      </span>
      {messageId ? <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" /> : <span className="size-4" />}
    </>
  );
  const row = "flex min-h-11 w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left text-sm";
  return (
    <li>
      {messageId ? (
        <button type="button" className={cn(row, "hover:bg-muted focus-visible:outline-primary-edge-focus")} onClick={() => onJump(messageId)}>
          <span className="sr-only">Show in chat</span>
          {content}
        </button>
      ) : <div className={row}>{content}</div>}
    </li>
  );
}

type HistoryProps = { routine: Routine; state: ReturnType<typeof useRoutineHistory>; onJump: (id: string) => void };

function RunList({ runs, timezone, onJump, dates = "inline" }: { runs: RoutineRun[]; timezone: string; onJump: (id: string) => void; dates?: "inline" | "grouped" | "selected" }) {
  const date = new Intl.DateTimeFormat(undefined, { timeZone: timezone, dateStyle: "medium" });
  const time = new Intl.DateTimeFormat(undefined, { timeZone: timezone, timeStyle: "short" });
  const full = new Intl.DateTimeFormat(undefined, { timeZone: timezone, dateStyle: "medium", timeStyle: "short" });
  const groups: { day: string; items: RoutineRun[] }[] = [];
  for (const run of runs) {
    const day = dates === "grouped" ? date.format(Date.parse(run.at)) : "";
    const last = groups.at(-1);
    if (last?.day === day) last.items.push(run);
    else groups.push({ day, items: [run] });
  }
  return (
    <div aria-live="polite">
      {groups.map(({ day, items }, index) => {
        const grouped = Boolean(day) && items.length > 1;
        const format = grouped || dates === "selected" ? time : full;
        return (
          <div key={`${day}-${index}`} className={grouped && index ? "pt-3" : undefined}>
            {grouped ? <h3 className="pb-1 text-xs font-medium text-muted-foreground">{day}</h3> : null}
            <ul className="-mx-2">
              {items.map((run, i) => <RunRow key={run.messageId ?? `${run.at}-${i}`} run={run} time={format.format(Date.parse(run.at))} onJump={onJump} />)}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

export function RecentRuns({ routine, state, onJump, onBrowse }: HistoryProps & { onBrowse: () => void }) {
  const { history, failed, load } = state;
  if (failed) return <LoadFailed what="recent runs" onRetry={load} />;
  if (!history) return <Skeleton className="h-20" />;
  const { runs, active } = history;
  const last = runs.find((r) => r.outcome !== "overlap");
  const account = last?.outcome === "account";
  const retry = routine.enabled && routine.retryAt && new Date(routine.retryAt) > new Date() ? routine.retryAt : null;
  const visible = [...active, ...runs].slice(0, 4);
  return (
    <Field>
      <div className="flex items-center justify-between gap-2">
        <FieldTitle>Recent runs</FieldTitle>
        {active.length + runs.length > 4 ? <Button size="sm" variant="ghost" onClick={onBrowse}>View all<ChevronRight data-icon="inline-end" /></Button> : null}
      </div>
      {!active.length && (routine.failures > 0 || (routine.once && (account || last?.outcome === "failed"))) ? (
        <Alert role="status">
          <TriangleAlert />
          <AlertTitle>{routine.failures > 1 ? `${routine.failures} runs in a row failed` : "The last run failed"}</AlertTitle>
          <AlertDescription className="flex flex-col gap-1">
            {account ? <span>Check your connection in <Link href={settingsHref("ai")}>AI settings</Link> before trying again.</span> : "Check the instructions and try running it again."}
            {retry ? (
              <span>{routine.trigger ? "App events can run again after" : "Automatic runs are on hold until"} {new Date(retry).toLocaleString(undefined, { timeZone: routine.timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })}.</span>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {visible.length ? (
        <RunList runs={visible} timezone={routine.timezone} onJump={onJump} />
      ) : (
        <Empty className="py-3">
          <EmptyHeader><EmptyDescription>No recent runs.</EmptyDescription></EmptyHeader>
        </Empty>
      )}
    </Field>
  );
}

export function RunHistoryDialog({ routine, state, onJump, onBack, onClose }: HistoryProps & { onBack: () => void; onClose: () => void }) {
  const [day, setDay] = useState("");
  const [failures, setFailures] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const [page, setPage] = useState<{ query: string; data: RoutineHistory | null } | null>(null);
  const [retry, setRetry] = useState(0);
  const before = pages.at(-1);
  const query = new URLSearchParams({ ...(before && { before }), ...(day && { day }), ...(failures && { failed: "1" }) }).toString();
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    api<RoutineHistory>(`/api/routines/${routine.id}/runs?${query}`, { signal: controller.signal })
      .then((data) => setPage({ query, data }))
      .catch(() => { if (!controller.signal.aborted) setPage({ query, data: null }); });
    return () => controller.abort();
  }, [query, routine.id, retry]);
  const result = query ? page?.query === query ? page.data : undefined : state.history;
  const failed = query ? result === null : state.failed;
  const older = result?.before;
  const runs = result ? query ? result.runs : [...result.active, ...result.runs] : [];
  function reset() {
    setPages([]);
    setDay("");
    setFailures(false);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="h-[min(90dvh,48rem)] sm:max-w-lg" bodyClassName="grid-rows-[auto_1fr_auto]">
        <DialogHeader className="pr-6">
          <div className="flex items-center gap-2 pr-12">
            <Button variant="ghost" size="icon" aria-label="Back to routine" onClick={onBack}><ArrowLeft /></Button>
            <div className="min-w-0">
              <DialogTitle>Run history</DialogTitle>
              <DialogDescription className="truncate">{routine.name}</DialogDescription>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <ToggleGroup variant="pill" size="sm" aria-label="Run outcome" value={[failures ? "failed" : "all"]} onValueChange={([value]) => {
              if (!value) return;
              setPages([]);
              setFailures(value === "failed");
            }}>
              <ToggleGroupItem value="all">All</ToggleGroupItem>
              <ToggleGroupItem value="failed">Failures</ToggleGroupItem>
            </ToggleGroup>
            <DatePicker value={day} placeholder="Any date" aria-label="Filter by date" className="min-w-34 flex-1"
              fromYear={new Date(routine.createdAt).getFullYear()} toYear={new Date().getFullYear()} clearable
              onChange={(value) => { setPages([]); setDay(value); }} />
          </div>
        </DialogHeader>
        <div className="min-w-0" key={query}>
          {failed ? (
            <LoadFailed what="run history" onRetry={() => { setPage(null); setRetry((n) => n + 1); if (!query) void state.load(); }} />
          ) : !result ? <Skeleton className="h-40" /> : runs.length ? (
            <RunList runs={runs} timezone={routine.timezone} onJump={onJump} dates={day ? "selected" : "grouped"} />
          ) : (
            <Empty>
              <EmptyHeader><EmptyDescription>{failures ? "No failed runs" : "No runs"}{day ? " on this date" : ""}.</EmptyDescription></EmptyHeader>
              <Button variant="outline" size="sm" onClick={reset}>Clear filters</Button>
            </Empty>
          )}
        </div>
        <DialogFooter>
          <Pagination aria-label="Run history">
            <PaginationContent className="w-full justify-between">
              <PaginationItem><Button variant="ghost" size="sm" disabled={!before} onClick={() => setPages(pages.slice(0, -1))}><ChevronLeft data-icon="inline-start" />Newer</Button></PaginationItem>
              <PaginationItem>{before ? <Button variant="outline" size="sm" onClick={() => setPages([])}>Latest</Button> : null}</PaginationItem>
              <PaginationItem><Button variant="ghost" size="sm" disabled={!older} onClick={() => older && setPages([...pages, older])}>Older<ChevronRight data-icon="inline-end" /></Button></PaginationItem>
            </PaginationContent>
          </Pagination>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
