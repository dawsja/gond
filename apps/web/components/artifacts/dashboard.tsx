"use client";

import type { Dashboard, DashboardStatus } from "@gond/shared";
import Chart from "chart.js/auto";
import { cn } from "cn";
import { ChartColumn, Check, ChevronDown, CircleCheck, CircleX, Info, Minus, Table2, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatted } from "./format";

type Panel = Dashboard["panels"][number];
type SeriesPanel = Extract<Panel, { series: unknown }>;
type RowTable = Extract<Panel, { rows: unknown }>;

const statuses = {
  success: { tone: "ok", Icon: CircleCheck },
  warning: { tone: "warn", Icon: TriangleAlert },
  error: { tone: "bad", Icon: CircleX },
  info: { tone: "info", Icon: Info },
  neutral: { tone: "neutral", Icon: Minus },
} as const;

const calendar = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

function displayText(value: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value);
    if (Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)) return <time dateTime={value}>{calendar.format(date)}</time>;
  }
  return value;
}

function StatusBadge({ status, value }: { status: DashboardStatus; value: ReactNode }) {
  const { tone, Icon } = statuses[status];
  return <Badge tone={tone} wrap><Icon aria-hidden="true" /><span><span className="sr-only">{status} </span>{value}</span></Badge>;
}

function metricValue({ value, format, status }: Extract<Panel, { type: "metric" }>) {
  const display = typeof value === "number"
    ? formatted(value, format === "currency" || format === "percent" ? format : "number")
    : format === "text" ? value : displayText(value);
  return status ? <StatusBadge status={status} value={display} /> : display;
}

function cellValue(value: RowTable["rows"][number][number]) {
  if (value === null || value === "") return <span className="text-muted-foreground"><span aria-hidden="true">—</span><span className="sr-only">No data</span></span>;
  if (typeof value === "object") return <StatusBadge {...value} />;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return typeof value === "number" ? formatted(value, "number") : displayText(value);
}

function Rows({ panel, start }: { panel: RowTable; start: number }) {
  const stacked = panel.columns.length > 2;
  return (
    <Table aria-label={panel.title} className={cn("tabular-nums", stacked && "@max-sm:block")}>
      <TableHeader className={cn(stacked && "@max-sm:sr-only")}>
        <TableRow>{panel.columns.map((column) => <TableHead key={column} scope="col" className="whitespace-normal @sm:min-w-24">{column}</TableHead>)}</TableRow>
      </TableHeader>
      <TableBody className={cn(stacked && "@max-sm:block")}>
        {panel.rows.slice(start).map((row, i) => (
          <TableRow key={i} className={cn(stacked && "@max-sm:flex @max-sm:flex-col @max-sm:gap-2 @max-sm:py-3")}>
            {row.map((value, j) => (
              <TableCell key={j} className={cn("whitespace-normal", stacked && "@max-sm:grid @max-sm:grid-cols-[2fr_3fr] @max-sm:items-baseline @max-sm:gap-3 @max-sm:p-0")}>
                {stacked && <span aria-hidden="true" className="hidden text-muted-foreground @max-sm:block">{panel.columns[j]}</span>}
                <span className={cn("block min-w-0", stacked && "@max-sm:text-right")}>{cellValue(value)}</span>
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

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

function DataView({ panel }: { panel: SeriesPanel | RowTable }) {
  const [table, setTable] = useState(panel.type === "table");
  const [count, setCount] = useState(0);
  const length = "rows" in panel ? panel.rows.length : panel.labels.length;
  const start = count ? length - count : 0;
  const ranges = [0, 12, 6, 3, 1].filter((n) => n < length);
  const rangeLabel = (n: number) => n ? "Last " + n : "All rows";
  return (
    <section className="@container flex min-w-0 flex-col gap-4 rounded-2xl border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto text-sm font-semibold">{panel.title}</h3>
        {ranges.length > 1 && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" variant="outline" />}>{rangeLabel(count)}<ChevronDown data-icon="inline-end" /></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuGroup>
                {ranges.map((n) => <DropdownMenuItem key={n} onClick={() => setCount(n)}>{rangeLabel(n)}{count === n && <Check className="ml-auto" />}</DropdownMenuItem>)}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {panel.type !== "table" && <Button size="sm" variant="ghost" onClick={() => setTable(!table)}>{table ? <><ChartColumn />Chart</> : <><Table2 />Table</>}</Button>}
      </div>
      {"rows" in panel ? <Rows panel={panel} start={start} /> : table ? (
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
    <div className="@container mx-auto flex max-w-4xl flex-col gap-4 p-4 [overflow-wrap:anywhere] sm:p-5">
      {data.description && <p className="text-sm leading-relaxed text-muted-foreground">{data.description}</p>}
      {!!metrics.length && (
        <dl className={cn("grid gap-2", metrics.length % 4 === 0
          ? "@min-[18rem]:grid-cols-2 @min-[34.5rem]:grid-cols-4"
          : "grid-cols-[repeat(auto-fit,minmax(min(9rem,100%),1fr))]")}>
          {metrics.map((metric, i) => (
            <div key={i} className="rounded-2xl bg-muted p-4">
              <dt className="text-sm text-muted-foreground">{metric.title}</dt>
              <dd className={cn("mt-1 font-semibold tabular-nums", typeof metric.value === "number" && !metric.status && "text-xl tracking-tight")}>{metricValue(metric)}</dd>
              {metric.note && <dd className="mt-1 text-xs text-tint-ink">{metric.note}</dd>}
            </div>
          ))}
        </dl>
      )}
      {data.panels.map((panel, i) => panel.type !== "metric" && <DataView key={i} panel={panel} />)}
    </div>
  );
}
