"use client";

import { Confirm } from "@/components/confirm-dialog";
import { failed } from "@/components/failed";
import { LoadFailed } from "@/components/load-failed";
import { CATALOG_PAGE_SIZE, FOKUS_APP, type CatalogPage, type Connection } from "@gond/shared";
import { Search, X } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppIcon, appName } from "@/components/app-icons";
import { FokusDialog } from "@/components/fokus-dialog";
import { useLiveEvents } from "@/components/hq/live-events";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from "@/components/ui/pagination";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { api, del, post } from "@/lib/api";

export function AppsCard({ refresh = 0 }: { refresh?: number }) {
  const params = useSearchParams();
  const connected = params.get("connected");
  const [connections, setConnections] = useState<Connection[] | null>(null);
  // Unknown until the first answer, so "add your key" never flashes for someone who has one.
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<CatalogPage | null>(null);
  const [fokusOpen, setFokusOpen] = useState(false);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState<{ toolkit: string; name: string } | null>(null);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const told = useRef(false);

  const loadConnections = useCallback(async () => {
    const data = await api<{ configured: boolean; connections: Connection[] }>("/api/connections").catch(() => null);
    if (!data) return null;
    setConnections(data.connections);
    setConfigured(data.configured);
    return data.connections;
  }, []);

  useEffect(() => {
    void Promise.resolve().then(async () => {
      const list = await loadConnections();
      if (!connected || told.current) return;
      told.current = true;
      toast.add({ type: "success", title: `${list?.find((c) => c.toolkit === connected)?.name ?? appName(connected)} connected.` });
    });
  }, [connected, loadConnections, refresh]);
  useLiveEvents((event) => {
    if (event.topic === "settings") void loadConnections();
  });

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const taken = connections?.map((c) => c.toolkit).sort().join(",");

  useEffect(() => {
    let alive = true;
    void Promise.resolve().then(async () => {
      const data = await api<CatalogPage>(`/api/catalog?q=${encodeURIComponent(search)}&page=${page}&per=${CATALOG_PAGE_SIZE}`).catch(() => null);
      if (!alive) return;
      setCatalogFailed(!data);
      if (data) setResult(data);
    });
    return () => {
      alive = false;
    };
  }, [search, page, refresh, taken, attempt]);

  function typed(value: string) {
    setQuery(value);
    setPage(1);
  }

  async function connect(toolkit: string, name: string) {
    setConnecting(toolkit);
    try {
      const data = await post<{ redirectUrl: string | null }>(`/api/connections/${toolkit}/connect`);
      if (data.redirectUrl) window.location.assign(data.redirectUrl);
      else {
        toast.add({ type: "success", title: `${name} connected.` });
        await loadConnections();
      }
    } catch (failure) {
      toast.add({ type: "error", title: `Couldn't connect ${name}.`, description: failure instanceof Error ? failure.message : undefined });
    } finally {
      setConnecting(null);
    }
  }

  const fokus = result?.fokus;
  const mine: Pick<Connection, "name" | "toolkit">[] = [...(connections ?? [])];
  if (fokus?.connected) mine.push(FOKUS_APP);
  mine.sort((a, b) => a.name.localeCompare(b.name));
  const byToolkit = new Map(connections?.map((c) => [c.toolkit, c]));
  const pages = result?.pages ?? 1;

  function row(toolkit: string, name: string, logo: string | undefined, about: string) {
    const c = byToolkit.get(toolkit);
    const native = toolkit === FOKUS_APP.toolkit;
    const subtitle = native && fokus?.connected ? (fokus.error ? "Needs attention" : "Connected")
      : c ? (c.status === "active" ? "Connected" : c.status === "pending" ? "Finishing sign-in…" : "Didn't connect. Try again.") : about;
    const head = (
      <>
        <AppIcon toolkit={toolkit} logo={logo} size={22} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-medium">{name}</span>
          <span className="block truncate text-[11.5px] text-muted-foreground">{subtitle}</span>
        </span>
        {native ? (
          <Button size="xs" onClick={() => setFokusOpen(true)}>{fokus?.connected ? "Manage" : "Connect"}</Button>
        ) : c ? (
          <span className="flex items-center gap-1.5">
            {c.status !== "active" ? (
              <Button variant="outline" size="xs" onClick={() => void post(`/api/connections/${toolkit}/refresh`).then(() => loadConnections()).catch(failed(`Couldn't check ${name}.`))}>
                Check
              </Button>
            ) : null}
            <Button variant="destructive" size="xs" onClick={() => setDisconnecting({ toolkit, name })}>
              Disconnect
            </Button>
          </span>
        ) : (
          <Button size="xs" disabled={configured !== true || connecting === toolkit} onClick={() => void connect(toolkit, name)}>
            {connecting === toolkit ? <Spinner data-icon="inline-start" /> : null}
            Connect
          </Button>
        )}
      </>
    );
    return <li key={toolkit} className="flex items-center gap-2.5 rounded-xl border px-3 py-2">{head}</li>;
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Connected apps</CardTitle>
        <CardDescription>Choose which apps to connect to your bots.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {configured === false ? (
          <Alert>
            <AlertTitle>Some apps need a Composio key.</AlertTitle>
            <AlertDescription>Add it above to enable the remaining apps. Your bots can still use the browser and your MCP servers.</AlertDescription>
          </Alert>
        ) : null}

        {mine.length ? (
          <div className="flex flex-col gap-2">
            <p className="text-[12.5px] font-medium text-muted-foreground">Yours</p>
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">{mine.map((c) => row(c.toolkit, c.name, undefined, c.toolkit))}</ul>
          </div>
        ) : null}

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12.5px] font-medium text-muted-foreground">{result ? `${result.total.toLocaleString()} ${result.total === 1 ? "app" : "apps"}${search ? " found" : " to connect"}` : "Apps"}</p>
            {search || (result && result.total > CATALOG_PAGE_SIZE) ? (
              <InputGroup className="w-full rounded-full sm:w-64">
                <InputGroupInput value={query} onChange={(e) => typed(e.target.value)} placeholder="Search apps" aria-label="Search apps" autoComplete="off" spellCheck={false} />
                <InputGroupAddon>
                  <Search aria-hidden="true" />
                </InputGroupAddon>
                {query ? (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton variant="ghost" size="icon-xs" aria-label="Clear the search" onClick={() => typed("")}>
                      <X />
                    </InputGroupButton>
                  </InputGroupAddon>
                ) : null}
              </InputGroup>
            ) : null}
          </div>

          {catalogFailed && !result ? (
            <LoadFailed what="the apps" onRetry={() => setAttempt((n) => n + 1)} />
          ) : !result ? (
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {Array.from({ length: CATALOG_PAGE_SIZE }, (_, i) => (
                <li key={i}>
                  <Skeleton className="h-14 rounded-xl" />
                </li>
              ))}
            </ul>
          ) : result.apps.length === 0 ? (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Search />
                </EmptyMedia>
                <EmptyTitle>No app called that</EmptyTitle>
                <EmptyDescription>Try fewer letters, or add the app&apos;s own MCP server below.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">{result.apps.map((app) => row(app.toolkit, app.name, app.logo, app.category))}</ul>
          )}
        </div>

        {pages > 1 ? (
          <Pagination>
            <PaginationContent>
              <PaginationItem>
                <PaginationPrevious disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} />
              </PaginationItem>
              {pageWindow(page, pages).map((at, i) =>
                at === "gap" ? (
                  <PaginationItem key={`gap-${i}`}>
                    <PaginationEllipsis />
                  </PaginationItem>
                ) : (
                  <PaginationItem key={at}>
                    <PaginationLink isActive={at === page} aria-label={`Page ${at}`} onClick={() => setPage(at)}>
                      {at}
                    </PaginationLink>
                  </PaginationItem>
                ),
              )}
              <PaginationItem>
                <PaginationNext disabled={page >= pages} onClick={() => setPage((p) => Math.min(pages, p + 1))} />
              </PaginationItem>
            </PaginationContent>
          </Pagination>
        ) : null}
      </CardContent>
      {fokus && (
        <FokusDialog
          open={fokusOpen}
          onOpenChange={setFokusOpen}
          status={fokus}
          onStatus={(next) => setResult((current) => current && { ...current, fokus: next })}
          onDisconnect={() => {
            setFokusOpen(false);
            setPage(1);
            setAttempt((n) => n + 1);
          }}
        />
      )}
      <Confirm
        open={Boolean(disconnecting)}
        onOpenChange={(open) => !open && setDisconnecting(null)}
        title={`Disconnect ${disconnecting?.name ?? "this app"}?`}
        description="Your bots lose its tools on their next reply. You can connect it again any time."
        action="Disconnect"
        onConfirm={async () => {
          if (!disconnecting) return;
          await del(`/api/connections/${disconnecting.toolkit}`);
          await loadConnections();
        }}
      />
    </Card>
  );
}

function pageWindow(page: number, pages: number): (number | "gap")[] {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const near = [page - 1, page, page + 1].filter((p) => p > 1 && p < pages);
  const out: (number | "gap")[] = [1];
  if ((near[0] ?? pages) > 2) out.push("gap");
  out.push(...near);
  if ((near[near.length - 1] ?? 1) < pages - 1) out.push("gap");
  out.push(pages);
  return out;
}
