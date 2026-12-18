"use client";

import { useId, useMemo, useState } from "react";
import { Cloud, CloudDrizzle, CloudFog, CloudLightning, CloudRain, CloudSnow, Pause, Play, Sun } from "lucide-react";
import { weatherCondition, weatherInUnit, type WeatherDay, type WeatherForecast, type WeatherPreference, type WeatherUnit } from "@gond/shared";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { PrecipitationLayer, weatherScene } from "@/components/weather-sky";

const metrics = { temperature: "Temperature", rain: "Rain", wind: "Wind" };
type Metric = keyof typeof metrics;
const weekday = new Intl.DateTimeFormat("en", { weekday: "short", timeZone: "UTC" });
const dateLabel = new Intl.DateTimeFormat("en", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });

function DayIcon({ code }: { code: number }) {
  switch (weatherCondition(code)) {
    case "Sunny": return <Sun className="size-3.5 fill-current text-(--sun)" />;
    case "Mostly sunny":
    case "Partly cloudy": return (
      <span aria-hidden="true" className="relative size-4">
        <Sun className="absolute top-0 left-0 size-2.5 fill-current text-(--sun)" />
        <Cloud className="absolute right-0 bottom-0 size-3.5 fill-current" />
      </span>
    );
    case "Fog": return <CloudFog />;
    case "Snow": return <CloudSnow />;
    case "Thunderstorms": return <CloudLightning />;
    case "Drizzle": return <CloudDrizzle />;
    case "Rain":
    case "Freezing rain":
    case "Showers": return <CloudRain className="fill-current [&_path:not(:first-child)]:stroke-(--rain)" />;
    default: return <Cloud className="fill-current" />;
  }
}

function monotoneCurve(y: number[]) {
  const slopes = y.map((height, i) => {
    if (i === 0 || i === y.length - 1) return 0;
    const before = height - y[i - 1];
    const after = y[i + 1] - height;
    return before * after > 0 ? (2 * before * after) / (before + after) : 0;
  });
  let path = `M0 ${y[0]}`;
  for (let i = 1; i < y.length; i++) {
    const x = i * 24;
    path += ` C${x - 16} ${y[i - 1] + slopes[i - 1] / 3} ${x - 8} ${y[i] - slopes[i] / 3} ${x} ${y[i]}`;
  }
  return path;
}

function HourlyChart({ day, unit, initialHour }: { day: WeatherDay; unit: WeatherUnit; initialHour: number }) {
  const [hour, setHour] = useState(initialHour);
  const [metric, setMetric] = useState<Metric>("temperature");
  const fill = useId();
  const values = day[metric];
  const low = metric === "temperature" ? Math.min(...values) : 0;
  const high = metric === "rain" ? 100 : Math.max(...values);
  const y = values.map((v) => high === low ? 50 : 84 - 68 * (v - low) / (high - low));
  const line = monotoneCurve(y);
  const left = `${(hour / 23) * 100}%`;
  const speed = unit === "F" ? "mph" : "km/h";
  const temperature = `${Math.round(day.temperature[hour])}°${unit}`;
  const rain = `${weatherCondition(day.code) === "Snow" ? "snow" : "rain"} ${day.rain[hour]}%`;
  const wind = `${Math.round(day.wind[hour])} ${speed}`;
  const primary = { temperature, rain, wind }[metric];
  const reading = `${weekday.format(new Date(day.date))} ${String(hour).padStart(2, "0")}:00 · ${primary} · ${metric === "rain" ? temperature : rain}`;

  return (
    <div className="flex flex-col gap-2">
      <ToggleGroup aria-label="Hourly forecast" variant="pill" size="sm" spacing={1} value={[metric]}
        onValueChange={([key]) => { if (key && key in metrics) setMetric(key as Metric); }}>
        {Object.entries(metrics).map(([key, label]) => (
          <ToggleGroupItem key={key} value={key}>{label}</ToggleGroupItem>
        ))}
      </ToggleGroup>
      <div data-scroll-x="" className="relative h-18 cursor-crosshair rounded-lg select-none focus-within:ring-2 focus-within:ring-current">
        <div className="absolute inset-x-0 top-5 bottom-0">
          <svg aria-hidden="true" viewBox="0 0 552 100" preserveAspectRatio="none" className="size-full overflow-visible">
            <defs>
              <linearGradient id={fill} x1="0" y1="0" x2="0" y2="1" gradientUnits="objectBoundingBox">
                <stop stopColor="currentColor" stopOpacity=".28" />
                <stop offset="1" stopColor="currentColor" stopOpacity="0" />
              </linearGradient>
            </defs>
            <path d="M0 15H552 M0 50H552 M0 85H552" fill="none" stroke="currentColor" strokeOpacity=".22" vectorEffect="non-scaling-stroke" />
            <path d={`${line} V100 H0 Z`} fill={`url(#${fill})`} />
            <path d={line} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          </svg>
          <span className="absolute inset-y-0 border-l border-dotted border-current/75" style={{ left }} />
          <span className="absolute size-2.5 -translate-1/2 rounded-full border-2 border-tint-solid bg-current" style={{ left, top: `${y[hour]}%` }} />
        </div>
        <span className="absolute top-0 w-max rounded-md bg-control px-2 py-0.5 font-mono text-[clamp(0.5625rem,4cqi,0.6875rem)] font-medium text-control-foreground text-shadow-none"
          style={{ left, transform: `translateX(-${left})` }}>{reading}</span>
        <input type="range" min={0} max={23} value={hour} aria-label={`${metrics[metric]} by hour`} aria-valuetext={reading}
          className="absolute inset-0 size-full cursor-crosshair touch-pan-y opacity-0"
          onChange={(event) => setHour(event.currentTarget.valueAsNumber)}
          onPointerMove={(event) => {
            if (event.pointerType !== "mouse" || event.buttons) return;
            const rect = event.currentTarget.getBoundingClientRect();
            setHour(Math.round(23 * Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))));
          }} />
      </div>
    </div>
  );
}

export function WeatherCard({ forecast, preference = "auto" }: { forecast: WeatherForecast; preference?: WeatherPreference }) {
  const { days, time, place, unit, temperature, humidity, wind, direction, code, daylight } = useMemo(
    () => weatherInUnit(forecast, preference), [forecast, preference],
  );
  const [selected, setSelected] = useState(0);
  const [paused, setPaused] = useState(false);
  const { sky, precipitation } = weatherScene(forecast);
  const localHour = Number(time.slice(11, 13));
  const today = days[0];
  return (
    <div className="@container w-full max-w-[38rem]">
      <Card role="group" aria-label={`Weather in ${place}`} data-sky={sky} data-night={!daylight || undefined} className="forecast relative isolate gap-3 pb-3 tabular-nums">
        {precipitation ? <PrecipitationLayer kind={precipitation} forecast={forecast} paused={paused} /> : null}
        <CardHeader className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="forecast-temperature text-[2.625rem] leading-none font-light tracking-tight @[24rem]:text-[3.125rem]">
                {Math.round(temperature)}°<span className="align-top text-sm leading-6 font-normal">{unit}</span>
              </span>
              <div className="text-xs font-medium @[24rem]:text-sm">
                {weatherCondition(code, daylight)}
                <p className="mt-0.5 font-mono text-xs font-normal">H {Math.round(today.high)}° L {Math.round(today.low)}°</p>
              </div>
            </div>
            <div>
              <CardTitle>{place}</CardTitle>
              <time className="text-xs" dateTime={time}>{dateLabel.format(new Date(today.date))} · {time.slice(11)}</time>
            </div>
          </div>
          <div className="flex flex-wrap gap-x-3 text-xs leading-[1.6] font-medium @[22rem]:flex-col @[22rem]:text-right">
            <span>{precipitation === "snow" ? "Snow" : "Rain"} chance {today.rain[localHour]}%</span>
            <span>Humidity {humidity}%</span>
            <span>Wind {Math.round(wind)} {unit === "F" ? "mph" : "km/h"} {direction}</span>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <ToggleGroup variant="forecast" size="tile" spacing={1} className="grid w-full grid-cols-6 @[26rem]:gap-1.5"
            aria-label="Forecast day" value={[days[selected].date]} onValueChange={([date]) => {
              if (date) setSelected(days.findIndex((day) => day.date === date));
            }}>
            {days.map((day) => (
              <ToggleGroupItem key={day.date} value={day.date}
                aria-label={`${dateLabel.format(new Date(day.date))}, ${weatherCondition(day.code)}, high ${Math.round(day.high)}°, low ${Math.round(day.low)}°`}>
                <span className="flex flex-col items-center gap-1 @[26rem]:flex-row">
                  {weekday.format(new Date(day.date))}<DayIcon code={day.code} />
                </span>
                <span className="flex flex-col gap-0.5 font-mono font-normal @[26rem]:flex-row @[26rem]:gap-1.5">
                  <span>{Math.round(day.high)}°</span><span className="opacity-90">{Math.round(day.low)}°</span>
                </span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <HourlyChart day={days[selected]} unit={unit} initialHour={localHour} />
          <div className="-mt-2 flex flex-wrap items-center justify-between gap-x-1 text-[11px]">
            <span className="flex items-center gap-1">
              Local time
              {precipitation ? (
                <Button size="icon-xs" variant="ghost" className="-my-1 motion-reduce:hidden"
                  aria-label={paused ? "Play weather animation" : "Pause weather animation"} onClick={() => setPaused(!paused)}>
                  {paused ? <Play /> : <Pause />}
                </Button>
              ) : null}
            </span>
            <span className="[&_a]:underline [&_a]:underline-offset-2">
              <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo</a>
              {" · "}
              <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a>
            </span>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
