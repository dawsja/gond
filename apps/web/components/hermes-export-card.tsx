"use client";

import { ChevronDown, Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { BotAvatar } from "@/components/bot-avatar";
import { CopyButton } from "@/components/copy-button";
import { failed } from "@/components/failed";
import { InfoTip } from "@/components/info-tip";
import { useStore } from "@/components/store";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { apiResponse } from "@/lib/api";

type Downloaded = { botId: string; filename: string; chat: boolean; review: boolean };

export function HermesExportCard() {
  const { bots } = useStore();
  const [selected, setSelected] = useState("");
  const [includeChat, setIncludeChat] = useState(false);
  const [pending, setPending] = useState<"profile" | "sessions" | null>(null);
  const [downloaded, setDownloaded] = useState<Downloaded | null>(null);
  const instructions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (downloaded) instructions.current?.scrollIntoView({ block: "nearest" });
  }, [downloaded]);
  const bot = bots.find((b) => b.id === selected) ?? bots.find((b) => b.primary) ?? bots[0];
  if (!bot) return null;
  const ready = downloaded?.botId === bot.id ? downloaded : null;
  const command = ready ? `hermes profile import ./${ready.filename}` : "";

  async function download(botId: string, format: "profile" | "sessions") {
    setPending(format);
    try {
      const res = await apiResponse("/api/exports/hermes", { method: "POST", body: JSON.stringify({ botId, includeChat, format }) });
      const filename = /filename="(gond-[a-z0-9-]+\.(?:tar\.gz|json))"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
      if (!filename) throw new Error("Couldn't download the file. Try again.");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(await res.blob());
      link.download = filename;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      if (format === "profile") {
        setDownloaded({ botId, filename, chat: res.headers.get("X-Gond-Chat") === "true", review: res.headers.get("X-Gond-Review") === "true" });
      }
    } catch (failure) {
      failed("Couldn't prepare the download.")(failure);
    } finally {
      setPending(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1">
          Export to Hermes Agent
          <InfoTip label="What’s included">
            <p>Includes instructions, bot and team memory, skills and paused routines. Rooms, attachments and credentials stay in Gond.</p>
            <p>Keep the file private. Reconnect your model and apps in Hermes.</p>
          </InfoTip>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <FieldGroup className="gap-4">
          <Field>
            <Select
              items={bots.map((b) => ({ value: b.id, label: b.name }))}
              value={bot.id}
              disabled={!!pending}
              onValueChange={(id) => {
                if (!id) return;
                setSelected(id);
                setDownloaded(null);
              }}
            >
              <SelectTrigger aria-label="Bot to export" className="w-full">
                <span aria-hidden="true" className="flex"><BotAvatar bot={bot} size={21} /></span>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {bots.map((b) => (
                    <SelectItem key={b.id} value={b.id}>
                      <span aria-hidden="true" className="flex"><BotAvatar bot={b} size={21} /></span>
                      {b.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          <Field orientation="horizontal">
            <FieldLabel htmlFor="hermes-chat" className="flex-1">Include chat history</FieldLabel>
            <Switch
              id="hermes-chat"
              checked={includeChat}
              disabled={!!pending}
              onCheckedChange={(checked) => {
                setIncludeChat(checked);
                setDownloaded(null);
              }}
            />
          </Field>
        </FieldGroup>
      </CardContent>
      <CardFooter ref={instructions}>
        <Collapsible key={ready?.filename} className="flex min-w-0 flex-1 flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button disabled={!!pending} onClick={() => void download(bot.id, "profile")}>
              {pending === "profile" ? <Spinner data-icon="inline-start" /> : <Download data-icon="inline-start" aria-hidden="true" />}
              {pending === "profile" ? "Preparing…" : ready ? "Download again" : "Download for Hermes"}
            </Button>
            {ready ? (
              <CollapsibleTrigger render={<Button variant="ghost" size="sm" />} className="[&[data-panel-open]_svg]:rotate-180">
                Import details
                <ChevronDown data-icon="inline-end" aria-hidden="true" />
              </CollapsibleTrigger>
            ) : null}
          </div>
          {ready ? (
            <>
              <p role="status" className="text-sm text-muted-foreground">
                Choose <strong>Import agent</strong> in Hermes Desktop.
                {includeChat && !ready.chat ? " No messages to include." : null}
              </p>
              <CollapsibleContent className="flex min-w-0 flex-col gap-3 text-sm text-muted-foreground">
                <div className="flex min-w-0 flex-col gap-1">
                  <span>From the download folder</span>
                  <div className="flex items-center gap-2 rounded-md bg-muted py-1 pl-2 pr-1">
                    <code className="min-w-0 flex-1 wrap-anywhere text-foreground">{command}</code>
                    <CopyButton text={command} label="Copy import command" />
                  </div>
                </div>
                {ready.review ? <p>Check <code>/gond-archive</code> for skills and routines to review.</p> : null}
                {ready.chat ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" size="sm" disabled={!!pending} onClick={() => void download(bot.id, "sessions")}>
                      {pending === "sessions" ? <Spinner data-icon="inline-start" /> : <Download data-icon="inline-start" aria-hidden="true" />}
                      Download chat JSON
                    </Button>
                    <span>Import under <strong>Sessions</strong> in the Hermes dashboard.</span>
                  </div>
                ) : null}
              </CollapsibleContent>
            </>
          ) : null}
        </Collapsible>
      </CardFooter>
    </Card>
  );
}
