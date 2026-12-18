"use client";

import type { ArtifactRef } from "@gond/shared";
import { cn } from "cn";
import { Check, ChevronDown, Copy, CornerUpLeft, Download, History, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Confirm } from "@/components/confirm-dialog";
import { copyToClipboard } from "@/components/hq/clipboard";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useArtifact } from "@/hooks/use-artifact";
import { formats } from "./artifact-card";
import { ArtifactPreview } from "./artifact-preview";

type Props = {
  threadId: string;
  initial: Pick<ArtifactRef, "id" | "revision">;
  onClose: () => void;
  onAsk?: (id: string, author: string, artifact: ArtifactRef) => void;
};

function narrow() {
  return document.documentElement.dataset.shell === "phone" || !window.matchMedia("(min-width: 64rem)").matches;
}

const widthOf = (n: number) => Math.min(65, Math.max(38, Math.round(n)));

export function ArtifactViewer({ threadId, initial, onClose, onAsk }: Props) {
  const { version, revision, history, error, select, loadMore, change, refresh, download } = useArtifact(threadId, initial);
  const [mobile, setMobile] = useState(narrow);
  const sheet = mobile || !onAsk;
  const [width, setWidth] = useState(53);
  const [mode, setMode] = useState("preview");
  const [confirm, setConfirm] = useState<{ action: "restore" | "delete"; base: number }>();
  const close = useRef<HTMLButtonElement>(null);
  const pane = useRef<HTMLElement>(null);
  const latest = history?.latest;
  const format = version && formats[version.kind];
  const restoring = confirm?.action === "restore";

  useEffect(() => {
    const update = () => setMobile(narrow());
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useEffect(() => {
    if (sheet) return;
    const trigger = document.activeElement;
    close.current?.focus({ preventScroll: true });
    return () => {
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    };
  }, [sheet]);

  const content = (
    <>
      <header className="flex items-center gap-3 px-4 pt-4 pb-3">
        {format && <format.icon className="size-5 shrink-0 text-tint-ink" />}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold" title={version?.title}>{version?.title ?? "Artifact"}</h2>
          {format && <p className="text-xs text-muted-foreground">{format.label}{latest && latest > revision ? ` · Latest is v${latest}` : ""}</p>}
        </div>
        {history && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="outline" aria-label={`Version history, version ${revision}`} />}>
              <History />v{revision}<ChevronDown />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-80 w-64 overflow-y-auto">
              <DropdownMenuGroup>
                <DropdownMenuLabel>Version history</DropdownMenuLabel>
                {history.versions.map((entry) => (
                  <DropdownMenuItem key={entry.revision} onClick={() => select(entry.revision)}>
                    <div className="flex flex-col gap-0.5">
                      <span>Version {entry.revision}{entry.revision === latest && " · Latest"}</span>
                      <span className="text-xs text-muted-foreground">{new Date(entry.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}{entry.restoredFrom && ` · From v${entry.restoredFrom}`}</span>
                    </div>
                    {entry.revision === revision && <Check className="ml-auto" />}
                  </DropdownMenuItem>
                ))}
                {history.before && <DropdownMenuItem closeOnClick={false} onClick={loadMore}>Show older versions</DropdownMenuItem>}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <Button ref={close} size="icon" variant="ghost" aria-label="Close artifact" onClick={onClose}><X /></Button>
      </header>
      {version && (
        <div className="flex flex-wrap items-center gap-2 border-b px-4 pb-3">
          <ToggleGroup variant="pill" size="sm" value={[mode]} onValueChange={(items) => items[0] && setMode(items[0])} aria-label="Artifact view" className="mr-auto">
            <ToggleGroupItem value="preview">Preview</ToggleGroupItem>
            <ToggleGroupItem value="code">Code</ToggleGroupItem>
          </ToggleGroup>
          <Button size="icon" variant="ghost" aria-label="Copy source" title="Copy source" onClick={async () => {
            const copied = await copyToClipboard(version.source);
            toast.add(copied ? { type: "success", title: "Source copied" } : { type: "error", title: "Couldn't copy source" });
          }}><Copy /></Button>
          <Button size="sm" variant="outline" nativeButton={false} render={<a href={download} download />} aria-label="Download"><Download /><span className="hidden sm:inline">Download</span></Button>
        </div>
      )}
      <div key={revision} className="min-h-0 flex-1 overflow-auto overscroll-contain">
        {error ? (
          <div role="alert" className="flex flex-col items-start gap-3 p-5 text-sm">{error}<Button onClick={refresh}>Retry</Button></div>
        ) : version ? (
          <>
            <div className="h-full" hidden={mode !== "preview"}><ArtifactPreview version={version} /></div>
            {mode === "code" && <pre className="p-5 font-mono text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"><code>{version.source}</code></pre>}
          </>
        ) : <Skeleton className="m-5 h-48" />}
      </div>
      {version && latest && onAsk && (
        <footer className="flex flex-wrap items-center gap-2 border-t p-4">
          <Button className="mr-auto text-muted-foreground" size="icon" variant="ghost" aria-label="Delete artifact" title="Delete artifact" onClick={() => setConfirm({ action: "delete", base: latest })}><Trash2 /></Button>
          {history.writesEnabled && latest > revision && <Button onClick={() => setConfirm({ action: "restore", base: latest })}><RotateCcw />Restore</Button>}
          {history.writesEnabled && version.messageId && <Button variant="control" onClick={() => {
            if (mobile) onClose();
            const { id, kind, title, author, messageId } = version;
            onAsk(messageId!, author, { id, kind, title, revision });
          }}><CornerUpLeft />Ask for changes</Button>}
        </footer>
      )}
      <Confirm open={!!confirm} onOpenChange={(open) => { if (!open) setConfirm(undefined); }}
        title={restoring ? `Restore version ${revision}?` : "Delete this artifact?"}
        description={restoring ? "This creates a new version and keeps the full history." : "All versions will be removed from this chat. This can't be undone."}
        action={restoring ? "Restore" : "Delete"} destructive={!restoring} onConfirm={async () => {
          if (!confirm) return;
          await change(confirm.action, confirm.base);
          if (!restoring) onClose();
        }} />
    </>
  );

  if (sheet) return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent data-no-swipe-back="" showCloseButton={false} className={cn(
        "gap-0 pt-(--safe-top) pb-(--safe-bottom) data-[side=right]:w-full",
        mobile ? "data-[side=right]:sm:max-w-none" : "data-[side=right]:sm:max-w-3xl",
        "desktop:island desktop:m-2 desktop:mt-(--safe-top) wide:desktop:mt-16 desktop:h-auto desktop:w-[calc(100%-1rem)] desktop:max-w-3xl desktop:overflow-hidden desktop:border desktop:pt-0",
      )}>
        <SheetTitle className="sr-only">{version?.title ?? "Artifact"}</SheetTitle>
        {content}
      </SheetContent>
    </Sheet>
  );

  return (
    <aside aria-label="Artifact" ref={pane} style={{ width: width + "%" }}
      className="island relative my-2 mr-2 flex min-w-0 shrink-0 flex-col mac:mt-[calc(var(--safe-top)+8px)] desktop:mt-16"
      onKeyDown={(e) => { if (e.key === "Escape" && !e.defaultPrevented && !confirm && e.currentTarget.contains(e.target as Node)) onClose(); }}>
      <div role="separator" aria-orientation="vertical" aria-label="Resize artifact" tabIndex={0}
        aria-valuemin={38} aria-valuemax={65} aria-valuenow={width}
        className="absolute inset-y-4 -left-1 z-10 w-2 cursor-col-resize touch-none rounded-full hover:bg-tint-wash focus-visible:bg-tint-wash"
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          setWidth(widthOf(width + (e.key === "ArrowLeft" ? 2 : -2)));
        }}
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={(e) => {
          const rect = pane.current?.parentElement?.getBoundingClientRect();
          if (rect && e.currentTarget.hasPointerCapture(e.pointerId)) setWidth(widthOf(100 * (rect.right - e.clientX) / rect.width));
        }}
      />
      {content}
    </aside>
  );
}
