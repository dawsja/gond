"use client";

import type { Dashboard } from "@gond/shared";
import Chart from "chart.js/auto";
import { ChartColumn, Check, ChevronDown, Table2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatted } from "./format";

type SeriesPanel = Exclude<Dashboard["panels"][number], { type: "metric" }>;

function Plot({ panel, start }: { panel: SeriesPanel; start: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const { type, series, format } = panel;
    if (!canvas || type === "table") return;
    const circular = type === "doughnut";
    const draw = () => {
      const style = getComputedStyle(document.documentElement);
      const color = (name: string) => style.getPropertyValue("--" + name).trim();
      const palette = ["chart-2", "chart-3", "chart-4", "chart-5", "chart-1", "destructive"].map(color);
      const ink = color("muted-foreground");
      const labels = panel.labels.slice(start);
      return new Chart(canvas, {
        type,
        data: {
          labels,
          datasets: series.map((s, i) => ({
            label: s.label,
            data: s.values.slice(start),
            backgroundColor: circular ? labels.map((_, n) => palette[(n + start) % palette.length]) : palette[i],
            borderColor: circular ? color("card") : palette[i],
            borderWidth: type === "bar" ? 0 : 2,
            borderRadius: type === "bar" ? 5 : 0,
            tension: 0.25,
            pointRadius: labels.length > 50 ? 0 : 3,
          })),
        },
        options: {
          responsive: true, maintainAspectRatio: false, animation: false,
          interaction: { mode: "index", intersect: false },
          plugins: {
            legend: { display: circular ? labels.length <= 12 : series.length > 1, position: "bottom", labels: { color: ink, usePointStyle: true, boxHeight: 7, padding: 16 } },
            tooltip: { callbacks: { label: (item) => item.dataset.label + "  " + formatted(Number(item.raw), format) } },
          },
          scales: circular ? {} : {
            x: { border: { display: false }, grid: { display: false }, ticks: { color: ink, maxRotation: 0 } },
            y: { border: { display: false }, grid: { color: color("border") }, ticks: { color: ink, maxTicksLimit: 6, callback: (n) => formatted(Number(n), format) } },
          },
        },
      });
    };
    let chart = draw();
    const observer = new MutationObserver(() => {
      chart.destroy();
      chart = draw();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-tint"] });
    return () => {
      observer.disconnect();
      chart.destroy();
    };
  }, [panel, start]);
  return <div className="relative h-52"><canvas ref={ref} role="img" aria-label={panel.title + ". Select Table for values."} /></div>;
}

function SeriesView({ panel }: { panel: SeriesPanel }) {
  const [table, setTable] = useState(panel.type === "table");
  const [count, setCount] = useState(0);
  const start = count ? panel.labels.length - count : 0;
  const ranges = [0, 12, 6, 3, 1].filter((n) => n < panel.labels.length);
  const rangeLabel = (n: number) => n ? "Last " + n : "All rows";
  return (
    <section className="flex min-w-0 flex-col gap-4 rounded-2xl border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto text-sm font-semibold">{panel.title}</h3>
        {ranges.length > 1 && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" variant="outline" />}>{rangeLabel(count)}<ChevronDown data-icon="inline-end" /></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {ranges.map((n) => <DropdownMenuItem key={n} onClick={() => setCount(n)}>{rangeLabel(n)}{count === n && <Check className="ml-auto" />}</DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {panel.type !== "table" && <Button size="sm" variant="ghost" onClick={() => setTable(!table)}>{table ? <><ChartColumn />Chart</> : <><Table2 />Table</>}</Button>}
      </div>
      {table ? (
        <Table aria-label={panel.title} className="tabular-nums">
          <TableHeader><TableRow><TableHead scope="col">Label</TableHead>{panel.series.map((s) => <TableHead scope="col" className="text-right" key={s.label}>{s.label}</TableHead>)}</TableRow></TableHeader>
          <TableBody>
            {panel.labels.slice(start).map((label, i) => (
              <TableRow key={i}>
                <TableHead scope="row">{label}</TableHead>
                {panel.series.map((s) => <TableCell key={s.label} className="text-right">{formatted(s.values[i + start], panel.format)}</TableCell>)}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : <Plot panel={panel} start={start} />}
    </section>
  );
}

export function DashboardView({ data }: { data: Dashboard }) {
  const metrics = data.panels.filter((p) => p.type === "metric");
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4 p-4 [overflow-wrap:anywhere] sm:p-5">
      {data.description && <p className="text-sm leading-relaxed text-muted-foreground">{data.description}</p>}
      {!!metrics.length && (
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(9rem,100%),1fr))] gap-2">
          {metrics.map((metric, i) => (
            <div key={i} className="rounded-2xl bg-muted p-4">
              <dt className="text-sm text-muted-foreground">{metric.title}</dt>
              <dd className="mt-1 text-xl font-semibold tracking-tight tabular-nums">{formatted(metric.value, metric.format)}</dd>
              {metric.note && <dd className="mt-1 text-xs text-tint-ink">{metric.note}</dd>}
            </div>
          ))}
        </dl>
      )}
      {data.panels.map((panel, i) => panel.type !== "metric" && <SeriesView key={i} panel={panel} />)}
    </div>
  );
}
