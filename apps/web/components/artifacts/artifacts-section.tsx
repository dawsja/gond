"use client";

import { ARTIFACT_KINDS, ARTIFACT_PAGE_SIZE, ARTIFACT_RETENTION, ARTIFACT_TITLE, type ArtifactRetention, type ArtifactSummary } from "@gond/shared";
import { ChevronLeft, ChevronRight, Download, Ellipsis, Eye, Files, MessageSquare, Search, Trash2 } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useState } from "react";
import { BotAvatar } from "@/components/bot-avatar";
import { Confirm } from "@/components/confirm-dialog";
import { failed } from "@/components/failed";
import { LoadFailed } from "@/components/load-failed";
import { useStore } from "@/components/store";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { useArtifactLibrary } from "@/hooks/use-artifact-library";
import { api, post } from "@/lib/api";
import { formatBytes } from "@/lib/bytes";
import { cn } from "@/lib/utils";
import { formats } from "./artifact-card";

const ArtifactViewer = dynamic(() => import("./artifact-viewer").then((m) => m.ArtifactViewer), { ssr: false });

const types = [{ value: "", label: "All types" }, ...ARTIFACT_KINDS.map((kind) => ({ value: kind, label: formats[kind].label }))];
const ages = ARTIFACT_RETENTION.map((days) => ({ value: days ? String(days) : "", label: days ? `${days}+ days old` : "Any age" }));
const retention = ARTIFACT_RETENTION.map((days) => ({ value: String(days), label: days ? `${days} days` : "Off" }));
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const versionKey = (item: ArtifactSummary) => item.id + ":" + item.revision;
const chatHref = (item: ArtifactSummary) => "/app/t/" + item.threadId + (item.messageId ? "?m=" + item.messageId : "");
const totals = (items: ArtifactSummary[]) => ({
  versions: items.reduce((n, item) => n + item.revision, 0),
  bytes: items.reduce((n, item) => n + item.bytes, 0),
});

type PickerProps = {
  label: string;
  options: { value: string; label: string }[];
  value: string;
  change: (value: string) => void;
  disabled?: boolean;
};

function Picker({ label, options, value, change, disabled }: PickerProps) {
  return (
    <Select items={options} value={value} onValueChange={(v) => { if (v !== null) change(v); }} disabled={disabled}>
      <SelectTrigger size="sm" aria-label={label} className="min-w-0 text-[13px] @max-xl:w-full @xl:max-w-44">
        <SelectValue className="min-w-0 truncate" />
      </SelectTrigger>
      <SelectContent align="end">
        <SelectGroup>
          {options.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

function AutoCleanup({ days, refresh }: { days: ArtifactRetention; refresh: () => void }) {
  const [pending, setPending] = useState<ArtifactRetention>();
  const [saving, setSaving] = useState(false);
  async function save(keepDays: ArtifactRetention) {
    setSaving(true);
    try {
      await api("/api/artifacts/retention", { method: "PUT", body: JSON.stringify({ keepDays }) });
      refresh();
      toast.add({ type: "success", title: keepDays ? `Auto-cleanup set to ${keepDays} days` : "Auto-cleanup turned off" });
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="flex items-center gap-3 text-[13px] font-medium @max-lg:justify-between">
      Auto-cleanup
      <div className="min-w-24">
        <Picker label="Auto-cleanup" options={retention} value={String(days)} disabled={saving} change={(value) => {
          if (value === "0") void save(0).catch(failed("Couldn't turn off auto-cleanup."));
          else setPending(Number(value) as ArtifactRetention);
        }} />
      </div>
      <Confirm open={!!pending} onOpenChange={(open) => { if (!open) setPending(undefined); }}
        title={`Delete artifacts after ${pending} days?`} action="Enable auto-cleanup"
        description={`Daily cleanup permanently deletes all versions of artifacts in this profile that haven’t been updated in ${pending} days, including existing artifacts. Your chat messages stay intact.`}
        onConfirm={() => pending && save(pending)} />
    </div>
  );
}

function KindIcon({ item }: { item: ArtifactSummary }) {
  const Icon = formats[item.kind].icon;
  return <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-muted text-tint-ink"><Icon className="size-[18px]" /></span>;
}

function DeleteDialog({ items, close, deleted }: { items: ArtifactSummary[]; close: () => void; deleted: () => void }) {
  const { versions, bytes } = totals(items);
  const label = items.length === 1 ? "artifact" : count(items.length, "artifact");
  const remove = async () => {
    await post("/api/artifacts/bulk-delete", { items: items.map(({ id, threadId, revision }) => ({ id, threadId, baseRevision: revision })) });
    deleted();
    toast.add({ type: "success", title: count(items.length, "artifact") + " deleted", description: formatBytes(bytes) + " freed up." });
  };
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) close(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {items.length === 1 ? "this artifact" : label}?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently deletes {versions > 1 ? "all " : ""}{count(versions, "version")} and frees up {formatBytes(bytes)}. Your chat messages stay intact.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="max-h-[40dvh] divide-y overflow-auto overscroll-contain rounded-xl border">
          {items.map((item) => (
            <li key={item.id} className="flex items-center gap-3 px-3 py-2.5">
              <KindIcon item={item} />
              <div className="min-w-0 flex-1 wrap-anywhere">
                <div className="text-sm font-medium">{item.title}</div>
                <div className="text-xs text-muted-foreground">{item.chat} · {count(item.revision, "version")}</div>
              </div>
              <span title={item.bytes + " bytes"} className="shrink-0 text-xs text-muted-foreground">{formatBytes(item.bytes)}</span>
            </li>
          ))}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onAction={remove}>Delete {label}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function Actions({ item, preview, remove }: { item: ArtifactSummary; preview: () => void; remove: () => void }) {
  const download = `/api/threads/${item.threadId}/artifacts/${item.id}/versions/${item.revision}/download`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="icon" variant="ghost" aria-label={`Actions for ${item.title}`} />}><Ellipsis /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuItem onClick={preview}><Eye />Preview</DropdownMenuItem>
        <DropdownMenuItem render={<Link href={chatHref(item)} />}><MessageSquare />Go to chat</DropdownMenuItem>
        <DropdownMenuItem render={<a href={download} download />}><Download />Download</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={remove}><Trash2 />Delete artifact</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const rowLayout = "grid grid-cols-[1rem_minmax(0,1fr)_2rem] items-center gap-3 px-4 @2xl:grid-cols-[1rem_minmax(0,1fr)_minmax(5rem,18%)_6rem_4rem_2rem]";

export function ArtifactsSection({ threadId }: { threadId: string }) {
  const { threads, bots } = useStore();
  const [filters, setFilters] = useState({ kind: "", q: "", age: "" });
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [removing, setRemoving] = useState<ArtifactSummary[]>();
  const [preview, setPreview] = useState<ArtifactSummary>();
  const { data, refresh, failed: loadFailed, usage, keepDays } = useArtifactLibrary({ threadId, ...filters, offset: String(offset) });
  const chats = [{ value: "", label: "All chats" }, ...threads.map((t) => ({ value: t.id, label: t.name }))];
  const rows = data?.items ?? [];
  const checked = rows.filter((item) => selected.includes(versionKey(item)));
  const { versions, bytes } = totals(checked);
  const filtered = !!threadId || Object.values(filters).some(Boolean);
  function page(start: number) {
    setSelected([]);
    setOffset(start);
  }
  function filter({ threadId: nextThread, ...patch }: Partial<typeof filters> & { threadId?: string }) {
    if (nextThread !== undefined) {
      const url = new URL(window.location.href);
      if (nextThread) url.searchParams.set("thread", nextThread);
      else url.searchParams.delete("thread");
      window.history.replaceState(null, "", url);
    }
    setFilters({ ...filters, ...patch });
    page(0);
  }
  return (
    <div className="@container flex min-w-0 flex-col gap-4">
      {usage && keepDays !== undefined ? (
        <Card className="gap-3 px-4 @lg:flex-row @lg:items-center @lg:justify-between @lg:gap-8">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h3 className="font-semibold">{count(usage.artifacts, "artifact")} in {count(usage.chats, "chat")}</h3>
              <span className="text-xs text-muted-foreground" title={usage.bytes + " of " + usage.quota + " bytes"}>
                {formatBytes(usage.bytes)} of {formatBytes(usage.quota)} used
              </span>
            </div>
            <Progress value={usage.bytes} max={usage.quota} aria-label="Artifact storage used" tone="info" />
          </div>
          <AutoCleanup days={keepDays} refresh={refresh} />
        </Card>
      ) : !loadFailed && <Skeleton className="h-16 rounded-xl" />}

      <div className="grid grid-cols-3 gap-2 @xl:flex @xl:items-center">
        <div className="relative col-span-3 min-w-0 flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input aria-label="Search artifacts" type="search" placeholder="Search artifacts" maxLength={ARTIFACT_TITLE} className="h-8 pl-9 pointer-coarse:h-11"
            value={filters.q} onChange={(event) => filter({ q: event.target.value })} />
        </div>
        <Picker label="Filter by chat" options={chats} value={threadId} change={(threadId) => filter({ threadId })} />
        <Picker label="Filter by type" options={types} value={filters.kind} change={(kind) => filter({ kind })} />
        <Picker label="Time since last update" options={ages} value={filters.age} change={(age) => filter({ age })} />
      </div>

      {loadFailed ? <LoadFailed what="artifacts" onRetry={refresh} /> : !data ? <Skeleton className="h-52 rounded-xl" /> : !rows.length ? (
        <Card className="items-center gap-2 px-4 py-10 text-center">
          <Files className="size-6 text-muted-foreground" />
          <h3 className="font-medium">{filtered || offset ? "No matching artifacts" : "No artifacts yet"}</h3>
          {filtered || offset ? <Button variant="outline" onClick={() => filter({ threadId: "", kind: "", age: "", q: "" })}>Show all artifacts</Button>
            : <p className="text-muted-foreground">Artifacts your bots create in chat will appear here.</p>}
        </Card>
      ) : (
        <>
          <Card className="gap-0 divide-y py-0">
            <div className={cn(rowLayout, "min-h-11 bg-muted/50 text-xs font-medium text-muted-foreground")}>
              <Checkbox aria-label="Select all on this page" checked={checked.length === rows.length} indeterminate={checked.length > 0 && checked.length < rows.length}
                onCheckedChange={(on) => setSelected(on ? rows.map(versionKey) : [])} />
              <span>Artifact</span>
              <span className="hidden @2xl:block">Chat</span>
              <span className="hidden @2xl:block">Updated</span>
              <span className="hidden @2xl:block">Size</span>
            </div>
            {rows.map((item) => {
              const key = versionKey(item);
              const chosen = selected.includes(key);
              const date = new Date(item.updatedAt);
              const when = date.toLocaleDateString(undefined, { dateStyle: "medium" });
              const bot = bots.find((b) => b.threadId === item.threadId);
              return (
                <div key={item.id} className={cn(rowLayout, "py-3", chosen && "bg-tint-wash")}>
                  <Checkbox aria-label={`Select ${item.title}`} checked={chosen} onCheckedChange={(on) => setSelected((prev) => on ? [...prev, key] : prev.filter((v) => v !== key))} />
                  <div className="min-w-0">
                    <button type="button" className="flex max-w-full items-center gap-3 rounded-lg text-left hover:[&_strong]:underline" onClick={() => setPreview(item)}>
                      <KindIcon item={item} />
                      <span className="min-w-0">
                        <strong className="block truncate text-sm font-medium" title={item.title}>{item.title}</strong>
                        <span className="block text-xs text-muted-foreground">{formats[item.kind].label} · {count(item.revision, "version")}</span>
                      </span>
                    </button>
                    <div className="mt-1 truncate text-xs text-muted-foreground @2xl:hidden">{item.chat} · {when} · {formatBytes(item.bytes)}</div>
                  </div>
                  <Link href={chatHref(item)} className="hidden min-w-0 items-center gap-1.5 text-[13px] hover:underline @2xl:flex">
                    {bot && <BotAvatar bot={bot} size={23} />}<span className="truncate">{item.chat}</span>
                  </Link>
                  <time className="hidden text-xs text-muted-foreground @2xl:block" dateTime={item.updatedAt} title={date.toLocaleString()}>{when}</time>
                  <span className="hidden text-xs tabular-nums text-muted-foreground @2xl:block" title={item.bytes + " bytes"}>{formatBytes(item.bytes)}</span>
                  <Actions item={item} preview={() => setPreview(item)} remove={() => setRemoving([item])} />
                </div>
              );
            })}
          </Card>
          {data.total > ARTIFACT_PAGE_SIZE && (
            <div className="flex items-center justify-end gap-3 text-xs text-muted-foreground">
              {offset + 1} to {offset + rows.length} of {data.total}
              <Button variant="outline" size="icon" aria-label="Previous page" disabled={!offset} onClick={() => page(offset - ARTIFACT_PAGE_SIZE)}><ChevronLeft /></Button>
              <Button variant="outline" size="icon" aria-label="Next page" disabled={offset + rows.length >= data.total} onClick={() => page(offset + ARTIFACT_PAGE_SIZE)}><ChevronRight /></Button>
            </div>
          )}
          {checked.length > 0 && (
            <div className="island sticky bottom-[max(12px,var(--safe-bottom))] z-10 flex flex-wrap items-center gap-2 px-4 py-3 shadow-subtle-3">
              <div className="mr-auto text-[13px]" aria-live="polite">
                <strong className="font-semibold">{checked.length} selected</strong>
                <span className="block text-xs text-muted-foreground @lg:ml-3 @lg:inline">{count(versions, "version")} · {formatBytes(bytes)}</span>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setSelected([])}>Clear</Button>
              <Button variant="destructive" onClick={() => setRemoving(checked)}><Trash2 />Delete selected</Button>
            </div>
          )}
        </>
      )}
      {preview && <ArtifactViewer threadId={preview.threadId} initial={preview} onClose={() => setPreview(undefined)} />}
      {removing && <DeleteDialog items={removing} close={() => setRemoving(undefined)} deleted={() => {
        page(offset && removing.length === rows.length ? offset - ARTIFACT_PAGE_SIZE : offset);
        refresh();
      }} />}
    </div>
  );
}
