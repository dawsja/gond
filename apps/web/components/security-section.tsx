"use client";

import type { SecurityEvent, SecuritySettings, SecuritySettingsPatch } from "@gond/shared";
import { ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { Confirm } from "@/components/confirm-dialog";
import { failed } from "@/components/failed";
import { useLiveEvents } from "@/components/hq/live-events";
import { LoadFailed } from "@/components/load-failed";
import { useSingleFlight, useStore } from "@/components/store";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldContent, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { clearSecurityEvents, getSecuritySettings, listSecurityEvents, updateSecuritySettings } from "@/lib/api";
import { shortTime } from "@/lib/time";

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

  const [saving, setSaving] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const loadSettings = useSingleFlight(async () => {
    try {
      const next = await getSecuritySettings();
      setSettings(next);
      setSettingsFailed(false);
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

  async function saveSettings(patch: SecuritySettingsPatch) {
    setSaving(true);
    try {
      setSettings(await updateSecuritySettings(patch));
    } catch (failure) {
      failed("Couldn't update email privacy.")(failure);
    } finally {
      setSaving(false);
    }
  }

  async function clearEvents() {
    try {
      await clearSecurityEvents();
      setEvents([]);
      toast.add({ type: "success", title: "Email privacy events cleared." });
    } catch (failure) {
      failed("Couldn't clear email privacy events.")(failure);
    } finally {
      setConfirmClear(false);
    }
  }

  if (settingsFailed && !settings) {
    return <LoadFailed what="your security settings" onRetry={() => void loadSettings()} />;
  }

  if (!settings) return <Skeleton className="h-36 rounded-xl" />;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Email privacy</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor="hidden-email-text">Filter hidden text in email</FieldLabel>
              <FieldDescription id="hidden-email-text-description">Gond removes hidden text before sending email to a model. When it can&apos;t verify what is visible, it withholds the body.</FieldDescription>
            </FieldContent>
            <Switch id="hidden-email-text" size="sm" checked={settings.hideHiddenEmailText} disabled={saving} onCheckedChange={(checked) => void saveSettings({ hideHiddenEmailText: checked })} aria-describedby="hidden-email-text-description" />
          </Field>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor="mail-privacy">Hide sign-in codes and reset links in email</FieldLabel>
              <FieldDescription id="mail-privacy-description">Gond checks each message before a bot reads it. If the check cannot verify a message, the bot sees only basic details such as the sender.</FieldDescription>
            </FieldContent>
            <Switch id="mail-privacy" size="sm" checked={settings.mailPrivacy} disabled={saving} onCheckedChange={(checked) => void saveSettings({ mailPrivacy: checked })} aria-describedby="mail-privacy-description" />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Recent security events</CardTitle>
          <CardDescription>Email messages Gond withheld and why.</CardDescription>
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
                <EmptyDescription>Messages Gond withholds will show up here.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ul className="flex flex-col divide-y">
              {events.map((item) => {
                const botName = item.botId ? botById(item.botId)?.name : undefined;
                const toolText = item.tool ? readableLabel(item.tool) : "";
                const sourceText = item.source ? readableLabel(item.source) : "";
                const details = [...new Set([botName, sourceText, toolText].filter(Boolean))];
                return (
                  <li key={item.id} className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-medium">Email privacy</span>
                      <Badge tone="info">Hidden</Badge>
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
        title="Clear email privacy events?"
        description="This clears the email privacy history for this profile."
        action="Clear events"
        onConfirm={clearEvents}
      />
    </>
  );
}
