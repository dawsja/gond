"use client";

import type { Connection, RoutineCreate, RoutineEvent } from "@gond/shared";
import { useEffect, useState } from "react";
import { LoadFailed } from "@/components/load-failed";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";

export type EventInput = Extract<RoutineCreate, { trigger: unknown }>["trigger"];
type Config = NonNullable<EventInput["config"]>;
type Option = { type?: string; title?: string; description?: string; default?: Config[string]; enum?: (string | number)[] };
type Schema = { properties?: Record<string, Option>; required?: string[] };

function parseConfig(schema: Schema, values: Record<string, string>) {
  const config: Config = Object.create(null);
  const errors: Record<string, string> = Object.create(null);
  for (const [key, option] of Object.entries(schema.properties ?? {})) {
    const value = values[key]?.trim();
    if (!value) continue;
    if (option.type === "number" || option.type === "integer") {
      const number = Number(value);
      if (!Number.isFinite(number)) errors[key] = "Enter a number.";
      else if (option.type === "integer" && !Number.isInteger(number)) errors[key] = "Enter a whole number.";
      else config[key] = number;
    } else if (option.type === "boolean") {
      config[key] = value === "true";
    } else if (option.type === "array" || option.type === "object") {
      try {
        const parsed = JSON.parse(value);
        const type = Array.isArray(parsed) ? "array" : typeof parsed;
        if (parsed === null || type !== option.type) throw new Error();
        config[key] = parsed;
      } catch {
        errors[key] = `Enter a valid JSON ${option.type}.`;
      }
    } else {
      config[key] = value;
    }
  }
  const missing = schema.required?.some((key) => !Object.hasOwn(config, key));
  return { config: missing || Object.keys(errors).length ? null : config, errors };
}

export function RoutineEventFields({ onChange }: { onChange: (trigger: EventInput | null) => void }) {
  const [apps, setApps] = useState<Connection[] | null>(null);
  const [toolkit, setToolkit] = useState<string | null>(null);
  const [events, setEvents] = useState<RoutineEvent[] | null>(null);
  const [event, setEvent] = useState<RoutineEvent | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const schema = event?.config as Schema | undefined;
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    const request = toolkit
      ? api<{ events: RoutineEvent[] }>(`/api/connections/${encodeURIComponent(toolkit)}/triggers`).then((data) => {
          if (!cancelled) setEvents(data.events);
        })
      : api<{ connections: Connection[] }>("/api/connections").then((data) => {
          if (!cancelled) setApps(data.connections.filter((app) => app.status === "active"));
        });
    void request.catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [toolkit, retry]);

  function update(selected: RoutineEvent | null, fields: Record<string, string>) {
    setEvent(selected);
    setValues(fields);
    const { config, errors } = parseConfig(selected?.config ?? {}, fields);
    setErrors(errors);
    onChange(toolkit && selected && config ? { toolkit, slug: selected.slug, config } : null);
  }

  return (
    <>
      {apps?.length === 0 ? <FieldDescription>Connect an app in Settings → Apps to use its events.</FieldDescription> : null}
      {apps?.length ? (
        <Field>
          <FieldLabel htmlFor="routine-app">Connected app</FieldLabel>
          <Select items={apps.map((app) => ({ value: app.toolkit, label: app.name }))} value={toolkit} onValueChange={(value) => {
            if (value === toolkit) return;
            setToolkit(value);
            setFailed(false);
            setEvents(null);
            update(null, {});
          }}>
            <SelectTrigger id="routine-app" className="w-full"><SelectValue placeholder="Choose an app" /></SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {apps.map((app) => <SelectItem key={app.toolkit} value={app.toolkit}>{app.name}</SelectItem>)}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
      ) : null}
      {failed ? (
        <LoadFailed what={toolkit ? "app events" : "connected apps"} onRetry={() => { setFailed(false); setRetry((n) => n + 1); }} />
      ) : !apps || (toolkit && !events) ? <Skeleton className="h-9 rounded-lg" /> : null}
      {events?.length === 0 ? <FieldDescription>This app has no available events.</FieldDescription> : null}
      {events?.length ? (
        <Field>
          <FieldLabel htmlFor="routine-event">Event</FieldLabel>
          <Select items={events.map((item) => ({ value: item.slug, label: item.name }))} value={event?.slug ?? null} onValueChange={(slug) => {
            const selected = events.find((item) => item.slug === slug) ?? null;
            const fields: Record<string, string> = {};
            for (const [key, option] of Object.entries((selected?.config as Schema)?.properties ?? {})) {
              if (option.default != null) fields[key] = typeof option.default === "string" ? option.default : JSON.stringify(option.default);
            }
            update(selected, fields);
          }}>
            <SelectTrigger id="routine-event" className="w-full"><SelectValue placeholder="Choose an event" className="truncate" /></SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {events.map((item) => <SelectItem key={item.slug} value={item.slug}>{item.name}</SelectItem>)}
              </SelectGroup>
            </SelectContent>
          </Select>
          {event?.description ? <FieldDescription>{event.description}</FieldDescription> : null}
        </Field>
      ) : null}
      {Object.entries(schema?.properties ?? {}).map(([key, option]) => {
        const required = schema?.required?.includes(key);
        const choices = option.type === "boolean"
          ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }]
          : option.enum?.map((value) => ({ value: String(value), label: String(value) }));
        if (!required && choices?.length) choices.unshift({ value: "", label: "Use app default" });
        const change = (value: string) => update(event, { ...values, [key]: value });
        return (
          <Field key={key} data-invalid={!!errors[key] || undefined}>
            <FieldLabel htmlFor={`event-${key}`}>{option.title || key.replaceAll("_", " ")}{required ? "" : " (optional)"}</FieldLabel>
            {choices?.length ? (
              <Select items={choices} value={values[key] ?? null} onValueChange={(value) => change(value ?? "")}>
                <SelectTrigger id={`event-${key}`} className="w-full"><SelectValue placeholder="Choose a value" className="truncate" /></SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {choices.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                  </SelectGroup>
                </SelectContent>
              </Select>
            ) : (
              <Input id={`event-${key}`} value={values[key] ?? ""} onChange={(e) => change(e.target.value)} required={required} aria-invalid={!!errors[key]} />
            )}
            {errors[key] ? <FieldError>{errors[key]}</FieldError> : null}
            {option.description ? <FieldDescription>{option.description}</FieldDescription> : null}
          </Field>
        );
      })}
    </>
  );
}
