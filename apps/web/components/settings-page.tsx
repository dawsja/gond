"use client";

import type { AiSettings, BoxStatus } from "@gond/shared";
import { ChevronLeft, ChevronRight, LogOut } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { AboutCard } from "@/components/about-card";
import { ServerUpdateCard } from "@/components/server-update-card";
import { AccountSection } from "@/components/account-section";
import { AppearanceCard } from "@/components/appearance-card";
import { PersonalizationCard } from "@/components/personalization-card";
import { ProfilesCard } from "@/components/profiles";
import { HomeResetCard } from "@/components/home-reset-card";
import { DetailsCard } from "@/components/details-card";
import { ServerCard } from "@/components/server-card";
import { useLiveEvents } from "@/components/hq/live-events";
import { useSwipeBack } from "@/hooks/use-swipe-back";
import { useStableCallback } from "@/hooks/use-stable-callback";
import { useCovered } from "@/components/conversation-chrome";
import { useNativeApp, useNativeChrome } from "@/lib/native-ui";
import { useSingleFlight, useStore } from "@/components/store";
import { Button } from "@/components/ui/button";
import { PersonAvatar } from "@/components/bot-avatar";
import { useSignOut } from "@/components/profile-menu";
import { failed } from "@/components/failed";
import { LoadFailed } from "@/components/load-failed";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { api } from "@/lib/api";
import type { SessionUser } from "@/lib/session";
import { SETTINGS_SECTIONS, groupedSections, settingsHref, type SettingsSection } from "@/lib/settings-sections";
import { cn } from "@/lib/utils";

const ArtifactsSection = dynamic(() => import("@/components/artifacts/artifacts-section").then((m) => m.ArtifactsSection));
const ExportCard = dynamic(() => import("@/components/export-card").then((m) => m.ExportCard));
const HermesExportCard = dynamic(() => import("@/components/hermes-export-card").then((m) => m.HermesExportCard));
const AppsCard = dynamic(() => import("@/components/apps-card").then((m) => m.AppsCard));
const ComposioCard = dynamic(() => import("@/components/composio-card").then((m) => m.ComposioCard));
const ComputerCard = dynamic(() => import("@/components/computer-card").then((m) => m.ComputerCard));
const AiSteps = dynamic(() => import("@/components/ai-steps").then((m) => m.AiSteps));
const FokusCard = dynamic(() => import("@/components/fokus-card").then((m) => m.FokusCard));
const McpCard = dynamic(() => import("@/components/mcp-card").then((m) => m.McpCard));
const NotificationsSection = dynamic(() => import("@/components/notifications-section").then((m) => m.NotificationsSection));
const OidcCard = dynamic(() => import("@/components/oidc-card").then((m) => m.OidcCard));
const UsageSection = dynamic(() => import("@/components/usage-section").then((m) => m.UsageSection));
const SecretsCard = dynamic(() => import("@/components/secrets-card").then((m) => m.SecretsCard));
const SecuritySection = dynamic(() => import("@/components/security-section").then((m) => m.SecuritySection));
const ServerStorageSection = dynamic(() => import("@/components/server-storage-section").then((m) => m.ServerStorageSection));
const SkillsCard = dynamic(() => import("@/components/skills-card").then((m) => m.SkillsCard));
const RoutinesSection = dynamic(() => import("@/components/routines-section").then((m) => m.RoutinesSection));
const UsersCard = dynamic(() => import("@/components/users-card").then((m) => m.UsersCard));

export function SettingsPage({ user, section, index = false }: { user: SessionUser; section: SettingsSection; index?: boolean }) {
  const { me, admin } = useStore();
  const params = useSearchParams();
  const [status, setStatus] = useState<BoxStatus | null>(null);
  const [ai, setAi] = useState<AiSettings | null>(null);

  const [appsRefresh, setAppsRefresh] = useState(0);
  const current = SETTINGS_SECTIONS.find((s) => s.id === section) ?? SETTINGS_SECTIONS[0];
  const signOut = useSignOut();

  const back = index ? "/app" : "/app/settings";
  useSwipeBack(back);
  // In the iPhone app the back button is the app's own, in Liquid Glass, and stays put while the page scrolls under it.
  // The Mac app lists the sections in its sidebar instead.
  const native = useNativeApp() === "iphone";

  const activeLink = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    activeLink.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current.id]);

  const showsAi = current.id === "ai";
  const showsStatus = current.id === "ai" || current.id === "shared-computer";
  const connected = params.get("connected");
  const [aiFailed, setAiFailed] = useState(false);
  const loadAi = useSingleFlight(async () => {
    try {
      const data = await api<{ ai: AiSettings }>("/api/ai");
      setAi(data.ai);
      setAiFailed(false);
    } catch (error) {
      setAiFailed(true);
      throw error;
    }
  });
  // A check the person asked for (or the return from connecting an app) reads past the server's cache.
  const freshStatus = useRef(false);
  const loadStatus = useSingleFlight(async () => {
    const fresh = freshStatus.current;
    freshStatus.current = false;
    const data = await api<{ status: BoxStatus }>(`/api/status${fresh ? "?fresh=1" : ""}`);
    setStatus(data.status);
  });
  const checkStatus = useCallback(() => {
    freshStatus.current = true;
    return loadStatus();
  }, [loadStatus]);

  const refreshAi = useCallback(async () => {
    const [a, st] = await Promise.allSettled([loadAi(), checkStatus()]);
    if (a.status === "rejected" || st.status === "rejected") throw new Error("Couldn't check the computer. Try again.");
  }, [loadAi, checkStatus]);

  useEffect(() => {
    const mcp = params.get("mcp");
    const mcpError = params.get("mcp_error");
    void Promise.resolve().then(() => {
      if (params.get("fokus") === "connected") toast.add({ type: "success", title: "Connected to Fokus.", description: "Open Employees in Fokus to approve your bots." });
      if (params.get("fokus") === "failed") toast.add({ type: "error", title: "Fokus sign-in didn't finish.", description: "Start again from the same profile." });
      if (mcp) toast.add({ type: "success", title: `Signed in to ${mcp}.`, description: "Its tools work for every bot from their next reply." });
      if (mcpError) toast.add({ type: "error", title: "The sign-in to that tool server didn't finish.", description: "Try signing in again from its row under MCP servers." });
    });
  }, [params]);
  useEffect(() => {
    if (showsAi) void Promise.resolve().then(loadAi).catch(() => undefined);
  }, [showsAi, loadAi]);
  useEffect(() => {
    if (!showsStatus) return;
    void Promise.resolve()
      .then(() => (connected ? checkStatus() : loadStatus()))
      .catch(() => undefined);
  }, [showsStatus, connected, loadStatus, checkStatus]);
  useLiveEvents((event) => {
    if (event.topic !== "settings" && event.topic !== "ai" && event.topic !== "box") return;
    if (showsAi) void loadAi().catch(() => undefined);
    if (showsStatus) void loadStatus().catch(() => undefined);
  });

  const list = (
    <nav aria-label="Settings sections" className="flex flex-col gap-1">
      <Link href={settingsHref("account")} className="mb-2 flex items-center gap-3 rounded-2xl bg-card px-3 py-3 shadow-subtle outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <PersonAvatar name={me.name} avatar={me.avatar} size={44} />
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{me.name}</span>
        <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
      </Link>
      {groupedSections(me.role, "account").map((group) => (
        <div key={group.id ?? "rest"} className="flex flex-col gap-1 pt-3 first-of-type:pt-0">
          {group.label ? <h2 className="px-3 pb-1 text-[12px] font-medium uppercase tracking-wide text-muted-foreground">{group.label}</h2> : null}
          {group.sections.map((s) => {
            const Icon = s.icon;
            return (
              <Link key={s.id} href={settingsHref(s.id)} className="flex min-h-14 items-start gap-3 rounded-xl px-3 py-2 outline-none hover:bg-card/60 focus-visible:ring-3 focus-visible:ring-ring/50">
                <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-foreground">
                  <Icon className="size-4" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-medium">{s.label}</span>
                  <span className="line-clamp-2 block text-[12.5px] text-muted-foreground">{s.blurb}</span>
                </span>
                <ChevronRight className="size-4 shrink-0 self-center text-muted-foreground" aria-hidden="true" />
              </Link>
            );
          })}
        </div>
      ))}

      <button type="button" onClick={() => void signOut()} className="mt-4 flex min-h-14 items-center gap-3 rounded-xl px-3 py-2 text-left outline-none hover:bg-card/60 focus-visible:ring-3 focus-visible:ring-ring/50">
        <span className="flex size-9 items-center justify-center rounded-full bg-muted text-foreground">
          <LogOut className="size-4" aria-hidden="true" />
        </span>
        <span className="block text-[15px] font-medium">Sign out</span>
      </button>
    </nav>
  );

  const nav = (
    <nav aria-label="Settings sections" className="flex flex-col gap-1">
      {groupedSections(me.role).map((group) => (
        <div key={group.id ?? "rest"} className="flex flex-col gap-1 pt-4 first-of-type:pt-0">
          {group.label ? <h2 className="px-3 pb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{group.label}</h2> : null}
          {group.sections.map((s) => {
            const active = s.id === current.id;
            const Icon = s.icon;
            return (
              <Link
                key={s.id}
                ref={active ? activeLink : undefined}
                href={settingsHref(s.id)}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex h-9 shrink-0 items-center gap-2.5 rounded-xl px-3 text-[13.5px] font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50",
                  active ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                )}
              >
                <Icon className="size-4" aria-hidden="true" />
                {s.label}
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );

  let body: React.ReactNode;
  switch (current.id) {
    case "account":
      body = (
        <>
          <AccountSection user={user} />
          <ExportCard />
          <HermesExportCard key={me.profile.id} />
        </>
      );
      break;
    case "profiles":
      body = <ProfilesCard />;
      break;
    case "artifacts":
      body = <ArtifactsSection threadId={params.get("thread") ?? ""} />;
      break;
    case "notifications":
      body = <NotificationsSection />;
      break;
    case "appearance":
      body = <AppearanceCard />;
      break;
    case "details":
      body = <DetailsCard />;
      break;
    case "personalization":
      body = <PersonalizationCard />;
      break;
    case "shared-computer":
      body = <ComputerCard status={status} admin={admin} onCheck={() => checkStatus().catch(failed("Couldn't check the computer. Try again."))} />;
      break;
    case "ai":
      body = (
        ai ? <AiSteps ai={ai} status={status} onChange={setAi} onRefresh={refreshAi} /> : aiFailed ? <LoadFailed what="your AI settings" onRetry={() => void loadAi().catch(() => undefined)} /> : <Skeleton className="h-96 rounded-xl" />
      );
      break;
    case "usage":
      body = <UsageSection />;
      break;
    case "computer":
      body = <HomeResetCard />;
      break;
    case "routines":
      body = <RoutinesSection />;
      break;
    case "skills":
      body = <SkillsCard />;
      break;
    case "apps":
      body = (
        <>
          <ComposioCard onChange={() => setAppsRefresh((n) => n + 1)} />
          <AppsCard refresh={appsRefresh} />
          <FokusCard />
          <McpCard />
        </>
      );
      break;
    case "secrets":
      body = <SecretsCard />;
      break;
    case "security":
      body = <SecuritySection />;
      break;
    case "data":
      body = <ServerStorageSection />;
      break;
    case "about":
      body = (
        <>
          <ServerUpdateCard />
          <ServerCard />
          <AboutCard />
        </>
      );
      break;
    case "auth":
      body = (
        <>
          <OidcCard />
          <UsersCard />
        </>
      );
      break;
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={cn("mx-auto flex w-full flex-col gap-5 px-4 pt-[max(16px,var(--safe-top))] pb-[calc(32px+var(--safe-bottom))] wide:px-6 wide:py-8 mac:pt-(--safe-top) wide:desktop:pt-16", current.id === "artifacts" ? "max-w-6xl" : "max-w-4xl")}>

        <div className="flex h-11 items-center gap-3 wide:hidden">
          <Button size="icon-xl" aria-label={index ? "Back to chats" : "All settings"} render={<Link href={back} />} nativeButton={false} className={cn(native && "invisible")}>
            <ChevronLeft aria-hidden="true" />
          </Button>
          {native ? <SettingsChrome back={back} label={index ? "Back to chats" : "All settings"} /> : null}
          <h1 className="text-[22px] font-semibold tracking-[-0.4px]">{index ? "Settings" : current.label}</h1>
        </div>
        {index ? <div className="wide:hidden">{list}</div> : null}
        <div className={cn("flex flex-col gap-5 wide:flex-row wide:items-start wide:gap-8", index && "hidden wide:flex")}>
          <div className="hidden wide:island wide:sticky wide:top-8 wide:flex wide:max-h-[calc(100dvh-4rem)] wide:desktop:top-16 wide:desktop:max-h-[calc(100dvh-6rem)] wide:w-52 wide:shrink-0 wide:flex-col wide:gap-4 wide:overflow-y-auto wide:overscroll-contain wide:p-3 wide:pt-4 mac:hidden">
            <h1 className="px-3 text-[20px] leading-8 font-semibold tracking-[-0.4px]">Settings</h1>
            {nav}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-5 wide:pt-4">
            <div className={cn(!index && "hidden wide:block")}>
              <h2 className="text-[17px] font-semibold">{current.label}</h2>
              <p className="text-[13.5px] text-muted-foreground">{current.blurb}</p>
            </div>
            {!index ? <p className="-mt-3 text-[13.5px] text-muted-foreground wide:hidden">{current.blurb}</p> : null}
            {body}
          </div>
        </div>
      </div>
    </div>
  );
}

function SettingsChrome({ back, label }: { back: string; label: string }) {
  const router = useRouter();
  const covered = useCovered();
  const onEvent = useStableCallback((event: { type: string }) => {
    if (event.type === "back") router.push(back);
  });
  useNativeChrome({ screen: "settings", label, covered }, onEvent);
  return null;
}
