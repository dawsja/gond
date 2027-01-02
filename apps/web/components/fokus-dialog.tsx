"use client";

import { FOKUS_APP, type FokusStatus } from "@gond/shared";
import { useEffect, useState } from "react";
import { AppIcon } from "@/components/app-icons";
import { Confirm } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { useStableCallback } from "@/hooks/use-stable-callback";
import { api, post } from "@/lib/api";

export function FokusConnect({ url, busy, connect }: { url: string; busy: boolean; connect: (url: string) => void }) {
  return (
    <form className="contents" onSubmit={(event) => {
      event.preventDefault();
      connect(String(new FormData(event.currentTarget).get("url")).trim());
    }}>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="fokus-url">Fokus URL</FieldLabel>
          <Input id="fokus-url" name="url" type="url" required placeholder="https://fokus.example.com" defaultValue={url} />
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
  const [busy, setBusy] = useState<"connect" | "sync" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const update = useStableCallback((next: FokusStatus) => {
    if (next.connected) onStatus(next);
    else onDisconnect();
  });

  useEffect(() => {
    if (!open || !status.connected || busy || confirm) return;
    let current = true;
    const load = () => {
      void api<FokusStatus>("/api/fokus").then((next) => {
        if (current) update(next);
      }).catch(() => {
        if (current) toast.add({ type: "error", title: "Couldn't check Fokus. Try syncing again." });
      });
    };
    load();
    const timer = setInterval(load, 30000);
    return () => { current = false; clearInterval(timer); };
  }, [open, status.connected, busy, confirm, update]);

  async function run(action: "connect" | "sync", url = status.url) {
    setBusy(action);
    try {
      if (action === "connect") {
        const login = await post<{ url: string }>("/api/fokus/connect", { url });
        window.location.assign(login.url);
        return;
      }
      const next = await post<FokusStatus>("/api/fokus/sync");
      update(next);
      if (next.connected && !next.error) toast.add({ type: "success", title: "Synced bots with Fokus." });
    } catch (error) {
      toast.add({ type: "error", title: error instanceof Error ? error.message : "Couldn't reach Fokus." });
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
              <p className="text-muted-foreground">{status.approved} approved · {status.syncedAt ? "Last synced " + new Date(status.syncedAt).toLocaleString() : "Waiting for first sync"}</p>
              {status.error && <p role="alert" className="text-destructive">{status.error}</p>}
            </div>
            <DialogFooter>
              <Button variant="destructive" disabled={!!busy} onClick={() => setConfirm(true)}>Disconnect</Button>
              {status.error && <Button variant="outline" disabled={!!busy} onClick={() => void run("connect")}>Reconnect</Button>}
              <Button disabled={!!busy} onClick={() => void run("sync")}>{busy === "sync" && <Spinner data-icon="inline-start" />}Sync now</Button>
            </DialogFooter>
          </>
        ) : <FokusConnect url={status.url} busy={!!busy} connect={(url) => void run("connect", url)} />}
        <Confirm
          open={confirm}
          onOpenChange={setConfirm}
          title="Disconnect Fokus?"
          description="This revokes access for all synced bots and stops their timers. Their work history stays in Fokus."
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
