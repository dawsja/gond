"use client";

import { useEffect, useState } from "react";
import { Confirm } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { api, post } from "@/lib/api";

type Status = { connected: boolean; url: string; syncedAt: string | null; approved: number; error: string | null };

export function FokusConnect({ url, busy, connect }: { url: string; busy: boolean; connect: (url: string) => void }) {
  return (
    <form className="flex flex-wrap gap-2" onSubmit={(event) => {
      event.preventDefault();
      connect(String(new FormData(event.currentTarget).get("url")).trim());
    }}>
      <Input className="min-w-44 flex-1" aria-label="Fokus URL" name="url" type="url" required placeholder="https://fokus.example.com" defaultValue={url} />
      <Button type="submit" disabled={busy}>Connect Fokus</Button>
    </form>
  );
}

export function FokusCard() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    const load = () => {
      void api<Status>("/api/fokus").then((row) => {
        if (current) {
          setStatus(row);
          setFailed(false);
        }
      }).catch(() => { if (current) setFailed(true); });
    };
    load();
    const timer = setInterval(load, 30000);
    return () => { current = false; clearInterval(timer); };
  }, []);

  async function run(action: "connect" | "sync" | "disconnect", url = status?.url) {
    setBusy(true);
    try {
      if (action === "connect") {
        const login = await post<{ url: string }>("/api/fokus/connect", { url });
        window.location.assign(login.url);
        return;
      }
      if (action === "disconnect") {
        const result = await post<{ confirmed: boolean }>("/api/fokus/disconnect");
        if (!result.confirmed) toast.add({ type: "error", title: "Disconnected here. Check Employees in Fokus to remove access there." });
        setStatus(await api<Status>("/api/fokus"));
      } else {
        const row = await post<Status>("/api/fokus/sync");
        setStatus(row);
        if (!row.error) toast.add({ type: "success", title: "Synced bots with Fokus." });
      }
    } catch (error) {
      toast.add({ type: "error", title: error instanceof Error ? error.message : "Couldn't reach Fokus." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card id="fokus">
      <CardHeader>
        <CardTitle>Fokus</CardTitle>
        <CardDescription>Sync this profile’s visible bots as employees. Fokus receives their IDs, names, job titles and pictures. Approve each bot’s role and projects under Employees in Fokus. Connecting disables the shared MCP entry at the same address.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {failed && <p role="alert">Couldn’t check the connection.</p>}
        {status?.connected ? <>
          <div className="text-sm">
            <a href={status.url} className="underline underline-offset-4" target="_blank" rel="noreferrer">{status.url}</a>
            <p className="text-muted-foreground mt-1">{status.approved} approved · {status.syncedAt ? "Last synced " + new Date(status.syncedAt).toLocaleString() : "Waiting for first sync"}</p>
            {status.error && <p role="alert" className="text-destructive">{status.error}</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={busy} onClick={() => void run("sync")}>Sync now</Button>
            {status.error && <Button variant="outline" disabled={busy} onClick={() => void run("connect")}>Reconnect</Button>}
            <Button variant="ghost" disabled={busy} onClick={() => setConfirm(true)}>Disconnect</Button>
          </div>
        </> : status && <FokusConnect url={status.url} busy={busy} connect={(url) => void run("connect", url)} />}
      </CardContent>
      <Confirm open={confirm} onOpenChange={setConfirm} title="Disconnect Fokus?" description="This revokes access for all synced bots and stops their timers. Their work history stays in Fokus." action="Disconnect" onConfirm={() => run("disconnect")} />
    </Card>
  );
}
