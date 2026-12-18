"use client";

import { calculate, type ArtifactVersion, type Calculator } from "@gond/shared";
import { RotateCcw } from "lucide-react";
import dynamic from "next/dynamic";
import { useId, useState } from "react";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { formatted } from "./format";

const DashboardView = dynamic(() => import("./dashboard").then((m) => m.DashboardView), { loading: () => <Skeleton className="h-64" /> });

function CalculatorView({ data }: { data: Calculator }) {
  const id = useId();
  const initial = () => data.inputs.map((i) => String(i.value));
  const [entries, setEntries] = useState(initial);
  const values = new Map<string, number>();
  data.inputs.forEach((input, i) => {
    const n = Number(entries[i]);
    if (entries[i].trim() && Number.isFinite(n) && n >= (input.min ?? -1e15) && n <= (input.max ?? 1e15)) values.set(input.id, n);
  });
  return (
    <div className="mx-auto flex max-w-xl flex-col gap-6 p-5 [overflow-wrap:anywhere] sm:p-7">
      {data.description && <p className="text-sm leading-relaxed text-muted-foreground">{data.description}</p>}
      <section className="grid grid-cols-[repeat(auto-fit,minmax(min(9rem,100%),1fr))] gap-4 rounded-2xl bg-muted p-5" aria-live="polite">
        {data.outputs.map((output, index) => {
          const result = calculate(output.expression, values);
          return (
            <div key={index} className="flex min-w-0 flex-col gap-1">
              <span className="text-sm text-muted-foreground">{output.label}</span>
              <output aria-label={output.label} className="text-2xl font-semibold tracking-tight break-words text-tint-ink tabular-nums">{result === null ? "Unavailable" : formatted(result, output.format)}</output>
            </div>
          );
        })}
      </section>
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Inputs</h3>
        <Button variant="ghost" size="sm" onClick={() => setEntries(initial())}><RotateCcw data-icon="inline-start" />Reset</Button>
      </div>
      <FieldGroup className="gap-5">
        {data.inputs.map((input, index) => {
          const invalid = !values.has(input.id);
          const bounds = [input.min !== undefined ? "Minimum " + input.min : "", input.max !== undefined ? "Maximum " + input.max : ""].filter(Boolean).join(" · ");
          return (
            <Field key={input.id} data-invalid={invalid || undefined}>
              <FieldLabel htmlFor={id + index}>{input.label}{input.unit ? ` (${input.unit})` : ""}</FieldLabel>
              <Input id={id + index} type="number" step="any" min={input.min} max={input.max} value={entries[index]} aria-invalid={invalid}
                onChange={(e) => setEntries(entries.map((entry, i) => i === index ? e.target.value : entry))} />
              {invalid && <FieldDescription role="alert">{bounds || "Enter a valid number"}</FieldDescription>}
            </Field>
          );
        })}
      </FieldGroup>
    </div>
  );
}

const frameStart = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'"><meta name="referrer" content="no-referrer"><style>:root{color-scheme:light dark}body{margin:0;padding:20px;font:15px/1.55 system-ui,sans-serif;overflow-wrap:anywhere}*{box-sizing:border-box}svg{max-width:100%;height:auto;display:block;margin:auto}</style></head><body>`;

export function ArtifactPreview({ version }: { version: ArtifactVersion }) {
  switch (version.kind) {
    case "markdown":
      return <Markdown text={version.source} documentMode className="mx-auto flex max-w-prose flex-col gap-4 p-6 text-[15px] leading-7 [overflow-wrap:anywhere]" />;
    case "calculator":
      return <CalculatorView data={version.data} />;
    case "dashboard":
      return <DashboardView data={version.data} />;
    default:
      return <iframe title={version.title} className="block size-full min-h-72 border-0" sandbox="" referrerPolicy="no-referrer" srcDoc={frameStart + version.source + "</body></html>"} />;
  }
}
