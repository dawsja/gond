"use client";

import {
  CHECKER_MODES,
  SECURITY_STRICTNESS,
  isValidPrivateHostEntry,
  type CheckerMode,
  type SecurityEvent,
  type SecurityEventCategory,
  type SecurityEventVerdict,
  type SecuritySettings,
  type SecuritySettingsPatch,
  type SecurityStrictness,
} from "@gond/shared";
import { Plus, ShieldCheck, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Confirm } from "@/components/confirm-dialog";
import { failed } from "@/components/failed";
import { useLiveEvents } from "@/components/hq/live-events";
import { LoadFailed } from "@/components/load-failed";
import { useSingleFlight, useStore } from "@/components/store";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldSeparator, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { clearSecurityEvents, getSecuritySettings, listSecurityEvents, updateSecuritySettings } from "@/lib/api";
import { shortTime } from "@/lib/time";

const STRICTNESS_COPY: Record<SecurityStrictness, { label: string; blurb: string }> = {
  balanced: {
    label: "Balanced",
    blurb: "Checks actions that send messages or change data, and asks you when something looks unexpected. Core safety guards always stay on.",
  },
  strict: {
    label: "Strict",
    blurb: "Checks every write, browser submit, and network command, and ties memory updates to your own messages. Core safety guards always stay on.",
  },
  off: {
    label: "Minimal",
    blurb: "Skips the extra action checker for faster runs. Built-in safety guards on secrets and risky commands always stay on.",
  },
};

const CHECKER_COPY: Record<CheckerMode, { title: string; blurb: string }> = {
  selected: { title: "Your main model", blurb: "Uses the same model your bots already run on." },
  decision: { title: "Decision model", blurb: "Uses a dedicated decision model when configured." },
  llm: { title: "Custom model", blurb: "Uses a specific model name you choose below." },
};

const CHECKER_ITEMS = CHECKER_MODES.map((value) => ({ value, label: CHECKER_COPY[value].title }));

const CATEGORY_LABELS: Record<SecurityEventCategory, string> = {
  action_check: "Action check",
  mail_privacy: "Email privacy",
  taint_escalation: "External content",
  memory_guard: "Memory guard",
  ssrf_block: "Private network",
};

const VERDICT_META: Record<SecurityEventVerdict, { label: string; tone: "ok" | "warn" | "bad" | "info" }> = {
  allowed: { label: "Allowed", tone: "ok" },
  confirm: { label: "Asked you", tone: "warn" },
  blocked: { label: "Blocked", tone: "bad" },
  withheld: { label: "Hidden", tone: "info" },
};

function isStrictness(value: unknown): value is SecurityStrictness {
  return typeof value === "string" && (SECURITY_STRICTNESS as readonly string[]).includes(value);
}

function isCheckerMode(value: unknown): value is CheckerMode {
  return typeof value === "string" && (CHECKER_MODES as readonly string[]).includes(value);
}

function relativeTime(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (seconds < 45) return "Just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return shortTime(iso);
}

function fullTime(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function readableLabel(raw: string): string {
  const cleaned = raw.trim().replace(/^mcp__[^_]+__/, "").replace(/^mcp:/, "");
  if (!cleaned) return "";
  const words = cleaned.replace(/[_-]+/g, " ").toLowerCase();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

export function SecuritySection() {
  const { botById } = useStore();
  const [settings, setSettings] = useState<SecuritySettings | null>(null);
  const [settingsFailed, setSettingsFailed] = useState(false);
  const [events, setEvents] = useState<SecurityEvent[] | null>(null);
  const [eventsFailed, setEventsFailed] = useState(false);

  const [modelDraft, setModelDraft] = useState("");
  const [modelDirty, setModelDirty] = useState(false);
  const modelDirtyRef = useRef(false);
  const [savingModel, setSavingModel] = useState(false);

  const [hostDraft, setHostDraft] = useState("");
  const [hostError, setHostError] = useState<string | null>(null);
  const [savingHost, setSavingHost] = useState(false);

  const [confirmClear, setConfirmClear] = useState(false);

  const loadSettings = useSingleFlight(async () => {
    try {
      const next = await getSecuritySettings();
      setSettings(next);
      setSettingsFailed(false);
      if (!modelDirtyRef.current) setModelDraft(next.checkerModel ?? "");
    } catch {
      setSettingsFailed(true);
    }
  });

  const loadEvents = useSingleFlight(async () => {
    try {
      const next = await listSecurityEvents(50);
      setEvents(next);
      setEventsFailed(false);
    } catch {
      setEventsFailed(true);
    }
  });

  useEffect(() => {
    void Promise.resolve().then(() => {
      void loadSettings();
      void loadEvents();
    });
  }, [loadSettings, loadEvents]);

  useLiveEvents((event) => {
    if (event.topic === "security" || (event.topic === "open" && !event.first)) {
      void loadSettings();
      void loadEvents();
    }
  });

  async function savePatch(change: SecuritySettingsPatch, fallback = "Couldn't save that security setting.") {
    if (!settings) return null;
    const before = settings;
    const optimistic: SecuritySettings = {
      ...settings,
      ...change,
      checkerModel: change.checkerModel !== undefined ? change.checkerModel : settings.checkerModel,
      allowPrivateNetworkHosts: change.allowPrivateNetworkHosts ?? settings.allowPrivateNetworkHosts,
    };
    setSettings(optimistic);
    try {
      const saved = await updateSecuritySettings(change);
      setSettings(saved);
      if (!modelDirtyRef.current) setModelDraft(saved.checkerModel ?? "");
      return saved;
    } catch (failure) {
      setSettings(before);
      failed(fallback)(failure);
      return null;
    }
  }

  async function saveCustomModel(event: FormEvent) {
    event.preventDefault();
    if (!settings || savingModel) return;
    const trimmed = modelDraft.trim();
    const nextValue = trimmed || null;
    setSavingModel(true);
    try {
      const patchBody: SecuritySettingsPatch = nextValue ? { checkerModel: nextValue } : { checkerMode: "selected", checkerModel: null };
      const saved = await savePatch(patchBody, "Couldn't save the custom model.");
      if (saved) {
        modelDirtyRef.current = false;
        setModelDirty(false);
        setModelDraft(saved.checkerModel ?? "");
        toast.add({ type: "success", title: nextValue ? "Custom checker model saved." : "Switched back to your main model." });
      }
    } finally {
      setSavingModel(false);
    }
  }

  async function addHosts(event: FormEvent) {
    event.preventDefault();
    if (!settings || savingHost) return;
    const entries = hostDraft
      .split(/[\n,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (!entries.length) {
      setHostError("Enter a hostname, IP address, or address range.");
      return;
    }
    const invalid = entries.find((entry) => !isValidPrivateHostEntry(entry));
    if (invalid) {
      setHostError(`"${invalid}" isn't a valid hostname, IP address, or address range.`);
      return;
    }
    const existing = new Set(settings.allowPrivateNetworkHosts);
    const added = entries.filter((entry) => !existing.has(entry));
    if (!added.length) {
      setHostError("That host is already in your allowlist.");
      return;
    }
    setHostError(null);
    setSavingHost(true);
    try {
      const saved = await savePatch(
        { allowPrivateNetworkHosts: [...settings.allowPrivateNetworkHosts, ...added] },
        "Couldn't add that host.",
      );
      if (saved) setHostDraft("");
    } finally {
      setSavingHost(false);
    }
  }

  async function removeHost(host: string) {
    if (!settings || savingHost) return;
    setSavingHost(true);
    try {
      await savePatch(
        { allowPrivateNetworkHosts: settings.allowPrivateNetworkHosts.filter((entry) => entry !== host) },
        "Couldn't remove that host.",
      );
    } finally {
      setSavingHost(false);
    }
  }

  async function clearEvents() {
    try {
      await clearSecurityEvents();
      setEvents([]);
      toast.add({ type: "success", title: "Security events cleared." });
    } catch (failure) {
      failed("Couldn't clear security events.")(failure);
    } finally {
      setConfirmClear(false);
    }
  }

  if (settingsFailed && !settings) {
    return <LoadFailed what="your security settings" onRetry={() => void loadSettings()} />;
  }

  if (!settings) {
    return (
      <>
        <Skeleton className="h-64 rounded-xl" />
        <Skeleton className="h-56 rounded-xl" />
        <Skeleton className="h-44 rounded-xl" />
      </>
    );
  }

  const savedModel = settings.checkerModel ?? "";
  const modelChanged = modelDraft.trim() !== savedModel;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Protection</CardTitle>
          <CardDescription>Choose how closely Gond checks bot actions before they run. Built-in safety guards on secrets and risky commands always stay on.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <FieldGroup>
            <Field>
              <FieldTitle id="strictness-label">Protection level</FieldTitle>
              <ToggleGroup
                aria-labelledby="strictness-label"
                variant="pill"
                value={[settings.strictness]}
                onValueChange={(next) => {
                  const picked = next[0];
                  if (isStrictness(picked) && picked !== settings.strictness) void savePatch({ strictness: picked });
                }}
                className="w-full max-w-sm"
              >
                {SECURITY_STRICTNESS.map((level) => (
                  <ToggleGroupItem key={level} value={level} className="flex-1">
                    {STRICTNESS_COPY[level].label}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              <FieldDescription>{STRICTNESS_COPY[settings.strictness].blurb}</FieldDescription>
            </Field>

            <FieldSeparator />

            <Field orientation="horizontal">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <FieldTitle id="checker-mode-label">Action checker</FieldTitle>
                <FieldDescription>
                  {settings.strictness === "off"
                    ? "Which model checks actions when protection is set to Balanced or Strict."
                    : "Which model verifies that a bot's proposed action matches what you asked for."}
                </FieldDescription>
              </div>
              <Select
                items={CHECKER_ITEMS}
                value={settings.checkerMode}
                onValueChange={(value) => {
                  if (isCheckerMode(value) && value !== settings.checkerMode) void savePatch({ checkerMode: value });
                }}
              >
                <SelectTrigger aria-labelledby="checker-mode-label" className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {CHECKER_MODES.map((mode) => (
                      <SelectItem key={mode} value={mode}>
                        <span className="flex flex-col gap-0.5 whitespace-normal">
                          <span className="font-medium">{CHECKER_COPY[mode].title}</span>
                          <span className="text-[12px] text-muted-foreground">{CHECKER_COPY[mode].blurb}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>

            {settings.checkerMode === "llm" ? (
              <form onSubmit={(event) => void saveCustomModel(event)} className="flex flex-col gap-2">
                <Field>
                  <FieldLabel htmlFor="security-checker-model">Custom model name</FieldLabel>
                  <div className="flex items-center gap-2">
                    <Input
                      id="security-checker-model"
                      value={modelDraft}
                      onChange={(event) => {
                        setModelDraft(event.target.value);
                        modelDirtyRef.current = true;
                        setModelDirty(true);
                      }}
                      placeholder="claude-sonnet-4-6"
                      autoComplete="off"
                      spellCheck={false}
                      className="min-w-0 flex-1 font-mono text-[13px]"
                    />
                    <Button type="submit" variant="outline" disabled={savingModel || (!modelChanged && !modelDirty)}>
                      {savingModel ? <Spinner data-icon="inline-start" /> : null}
                      Save
                    </Button>
                  </div>
                  <FieldDescription>Enter a model name to use for security checks. Saving an empty field switches back to your main model.</FieldDescription>
                </Field>
              </form>
            ) : null}
          </FieldGroup>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Guards</CardTitle>
          <CardDescription>Extra boundaries that protect sign-in codes, bot memory, and background triggers from external content.</CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="flex flex-col divide-y">
            <GuardRow
              title="Hide sign-in codes and reset links in email"
              description="Scans incoming email for one-time codes, password resets, and sign-in links before a bot sees them."
              checked={settings.mailPrivacy}
              onChange={(checked) => void savePatch({ mailPrivacy: checked })}
            />
            <GuardRow
              title="Protect bot memory from external content"
              description="Asks you before a bot saves new memory after reading emails, web pages, or other external content."
              checked={settings.memoryGuard}
              onChange={(checked) => void savePatch({ memoryGuard: checked })}
            />
            <GuardRow
              title="Keep email and webhook triggers read-only by default"
              description="Background triggers can read and notify you, but can't send messages or make changes unless you approve them."
              checked={settings.observerTriggers}
              onChange={(checked) => void savePatch({ observerTriggers: checked })}
            />
          </ul>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Private network allowlist</CardTitle>
          <CardDescription>Gond blocks bots from reaching local or private network addresses by default. Add any home or LAN hosts you want your bots to reach.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <form onSubmit={(event) => void addHosts(event)}>
            <Field>
              <FieldLabel htmlFor="security-private-host">Host, IP address, or address range</FieldLabel>
              <div className="flex items-center gap-2">
                <Input
                  id="security-private-host"
                  value={hostDraft}
                  onChange={(event) => {
                    setHostDraft(event.target.value);
                    if (hostError) setHostError(null);
                  }}
                  placeholder="192.168.1.50 or ollama.local"
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={Boolean(hostError) || undefined}
                  className="min-w-0 flex-1 font-mono text-[13px]"
                />
                <Button type="submit" variant="outline" disabled={savingHost || !hostDraft.trim()}>
                  {savingHost ? <Spinner data-icon="inline-start" /> : <Plus data-icon="inline-start" aria-hidden="true" />}
                  Add
                </Button>
              </div>
              {hostError ? <FieldError>{hostError}</FieldError> : null}
              <FieldDescription>Accepts hostnames like ollama.local, IP addresses like 192.168.1.50, or address ranges like 10.0.0.0/24.</FieldDescription>
            </Field>
          </form>

          {settings.allowPrivateNetworkHosts.length ? (
            <ul className="flex flex-wrap gap-2" aria-label="Allowed private hosts">
              {settings.allowPrivateNetworkHosts.map((host) => (
                <li key={host} className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-primary-edge bg-muted/60 py-1 pr-1.5 pl-3 text-[12.5px]">
                  <span className="truncate font-mono">{host}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={savingHost}
                    onClick={() => void removeHost(host)}
                    aria-label={`Remove ${host}`}
                    className="size-5 rounded-full text-muted-foreground"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-muted-foreground">No private hosts allowed.</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Recent security events</CardTitle>
          <CardDescription>Recent action checks, hidden sign-in emails, and blocked network requests.</CardDescription>
          {events && events.length > 0 ? (
            <CardAction>
              <Button variant="outline" size="sm" onClick={() => setConfirmClear(true)}>
                Clear
              </Button>
            </CardAction>
          ) : null}
        </CardHeader>
        <CardContent>
          {eventsFailed && !events ? (
            <LoadFailed what="recent security events" onRetry={() => void loadEvents()} />
          ) : !events ? (
            <Skeleton className="h-24 rounded-xl" />
          ) : events.length === 0 ? (
            <Empty className="border py-6">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ShieldCheck />
                </EmptyMedia>
                <EmptyTitle>No security events yet</EmptyTitle>
                <EmptyDescription>When Gond checks an action, hides a sign-in email, or blocks a private address, it shows up here.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ul className="flex flex-col divide-y">
              {events.map((item) => {
                const verdict = VERDICT_META[item.verdict];
                const botName = item.botId ? botById(item.botId)?.name : undefined;
                const toolText = item.tool ? readableLabel(item.tool) : "";
                const sourceText = item.source ? readableLabel(item.source) : "";
                const details = [botName, sourceText, toolText].filter(Boolean);
                return (
                  <li key={item.id} className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-medium">{CATEGORY_LABELS[item.category]}</span>
                      <Badge tone={verdict.tone}>{verdict.label}</Badge>
                      <span className="ml-auto text-[12px] text-muted-foreground tabular-nums" title={fullTime(item.createdAt)}>
                        {relativeTime(item.createdAt)}
                      </span>
                    </div>
                    <p className="text-[13px] leading-5 break-words text-foreground">{item.reason}</p>
                    {details.length ? <p className="text-[12px] text-muted-foreground">{details.join(" · ")}</p> : null}
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      <Confirm
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="Clear security events?"
        description="This removes the security event history for this profile. Your security settings stay as they are."
        action="Clear events"
        onConfirm={clearEvents}
      />
    </>
  );
}

function GuardRow({ title, description, checked, onChange }: { title: string; description: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <li className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1">
        <p className="text-[14.5px] font-medium">{title}</p>
        <p className="text-[13px] text-muted-foreground">{description}</p>
      </div>
      <Switch size="sm" checked={checked} onCheckedChange={onChange} aria-label={title} />
    </li>
  );
}
