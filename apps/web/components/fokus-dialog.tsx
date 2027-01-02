"use client";

import { FOKUS_APP, type FokusStatus } from "@gond/shared";
import { useEffect, useState } from "react";
import { AppIcon } from "@/components/app-icons";
import { Confirm } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { useStableCallback } from "@/hooks/use-stable-callback";
import { api, post } from "@/lib/api";

export function FokusConnect({ url, busy, error, connect }: { url: string; busy: boolean; error?: string; connect: (url: string) => void }) {
  return (
    <form className="contents" onSubmit={(event) => {
      event.preventDefault();
      connect(String(new FormData(event.currentTarget).get("url")).trim());
    }}>
      <FieldGroup>
        <Field data-invalid={!!error}>
          <FieldLabel htmlFor="fokus-url">Fokus URL</FieldLabel>
          <Input id="fokus-url" name="url" type="url" required placeholder="https://fokus.example.com" defaultValue={url} aria-invalid={!!error} />
          {error && <FieldError>{error}</FieldError>}
        </Field>
      </FieldGroup>
      <DialogFooter>
        <Button type="submit" disabled={busy}>{busy && <Spinner data-icon="inline-start" />}Connect Fokus</Button>
      </DialogFooter>
    </form>
  );
}

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: FokusStatus;
  onStatus: (status: FokusStatus) => void;
  onDisconnect: () => void;
};

export function FokusDialog({ open, onOpenChange, status, onStatus, onDisconnect }: Props) {
  const [busy, setBusy] = useState<"connect" | "sync" | "wakes" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [checkFailed, setCheckFailed] = useState(false);
  useEffect(() => {
    if (open) toast.close("fokus-connection");
  }, [open]);
  const update = useStableCallback((next: FokusStatus) => {
    if (next.connected) onStatus(next);
    else onDisconnect();
  });

  useEffect(() => {
    if (!open || !status.connected || busy || confirm) return;
    let current = true;
    const load = () => {
      void api<FokusStatus>("/api/fokus").then((next) => {
        if (current) {
          setCheckFailed(false);
          update(next);
        }
      }).catch(() => {
        if (current) setCheckFailed(true);
      });
    };
    load();
    const timer = setInterval(load, 30000);
    return () => { current = false; clearInterval(timer); };
  }, [open, status.connected, busy, confirm, update]);

  async function run(action: "connect" | "sync" | "wakes", url = status.url) {
    setBusy(action);
    setError("");
    try {
      if (action === "connect") {
        const login = await post<{ url: string }>("/api/fokus/connect", { url });
        window.location.assign(login.url);
        return;
      }
      const next = action === "wakes"
        ? await post<FokusStatus>("/api/fokus/wakes", { enabled: !status.wakes, url })
        : await post<FokusStatus>("/api/fokus/sync");
      update(next);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn't reach Fokus.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (!next) setError("");
      onOpenChange(next);
    }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <AppIcon toolkit={FOKUS_APP.toolkit} size={22} />
            {status.connected ? "Manage Fokus" : "Connect Fokus"}
          </DialogTitle>
          <DialogDescription>
            {status.connected
              ? "Manage each bot’s role and project access under Employees in Fokus."
              : "Sync this profile’s visible bots as employees. Fokus receives their IDs, names, job titles and pictures. Approve each bot under Employees in Fokus. Connecting turns off the shared MCP entry at the same address."}
          </DialogDescription>
        </DialogHeader>
        {status.connected ? (
          <>
            <div className="flex flex-col gap-1">
              <a href={status.url} className="w-fit wrap-anywhere underline underline-offset-4" target="_blank" rel="noreferrer">{status.url}</a>
              <p role="status" className="text-muted-foreground">{status.approved} approved · {busy === "sync" ? "Syncing…" : status.syncedAt ? "Last synced " + new Date(status.syncedAt).toLocaleString() : "Waiting for first sync"}</p>
              {(error || status.error || checkFailed) && <FieldError>{error || status.error || "Couldn't check Fokus. Try syncing again."}</FieldError>}
            </div>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="fokus-wakes">Let Fokus wake bots</FieldLabel>
                <FieldDescription id="fokus-wake-details">
                  Assignments, approval decisions, reviews and returned work can start a turn. Rejections request revisions only. A missing Reviewer wakes the project manager. Members and approved teammates can also wake an assigned bot manually. Turns use tools and can cost credits.
                </FieldDescription>
              </FieldContent>
              <Switch id="fokus-wakes" aria-describedby="fokus-wake-details" checked={!!status.wakes} disabled={!!busy} onCheckedChange={() => void run("wakes")} />
            </Field>
            <DialogFooter>
              <Button variant="destructive" disabled={!!busy} onClick={() => setConfirm(true)}>Disconnect</Button>
              {status.error && <Button variant="outline" disabled={!!busy} onClick={() => void run("connect")}>Reconnect</Button>}
              <Button disabled={!!busy} onClick={() => void run("sync")}>{busy === "sync" && <Spinner data-icon="inline-start" />}Sync now</Button>
            </DialogFooter>
          </>
        ) : <FokusConnect url={status.url} busy={!!busy} error={error} connect={(url) => void run("connect", url)} />}
        <Confirm
          open={confirm}
          onOpenChange={setConfirm}
          title="Disconnect Fokus?"
          description="This stops wake-ups and revokes access for all synced bots. Their work history stays in Fokus."
          action="Disconnect"
          onConfirm={async () => {
            const result = await post<{ confirmed: boolean }>("/api/fokus/disconnect");
            if (!result.confirmed) toast.add({ type: "error", title: "Disconnected here. Check Employees in Fokus to remove access there." });
            setConfirm(false);
            onDisconnect();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
