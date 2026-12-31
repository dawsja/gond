"use client";

import { ACCENTS, ACCENT_LABELS, DEFAULT_ACCENT, isAccent, THINKING_ANIMATIONS as samples, WORK_STATUS, type ThinkingAnimation } from "@gond/shared";
import { Check, ChevronLeft, ChevronRight, Moon, Pause, Play, Sun } from "lucide-react";
import { useEffect, useState, useSyncExternalStore, type CSSProperties } from "react";
import { animationLabel, ThinkingIndicator } from "@/components/thinking-indicator";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { SWATCHES } from "@/lib/theme/swatches";
import { cn } from "@/lib/utils";
import styles from "./samples.module.css";

const subscribeNever = () => () => {};

function initialAccent() {
  const value = document.documentElement.dataset.accent;
  return isAccent(value) ? value : DEFAULT_ACCENT;
}

export function Gallery() {
  const saved = useSyncExternalStore(subscribeNever, initialAccent, () => DEFAULT_ACCENT);
  const [color, setColor] = useState<typeof saved | null>(null);
  const [sample, setSample] = useState<ThinkingAnimation>(samples[0]);
  const [paused, setPaused] = useState(false);
  const accent = color ?? saved;
  const move = (by: number) => setSample(samples[(samples.indexOf(sample) + by + samples.length) % samples.length]!);

  useEffect(() => {
    const root = document.documentElement;
    const dark = root.classList.contains("dark");
    return () => { root.classList.toggle("dark", dark); };
  }, []);

  return (
    <main className={cn(styles.gallery, paused && styles.paused, "mx-auto flex min-h-dvh w-full max-w-[800px] flex-col justify-center gap-3 px-4 pt-5 sm:gap-4 sm:px-8 sm:pt-8")} style={{ "--tint": SWATCHES[accent] } as CSSProperties}>
      <header className="flex items-center justify-between gap-2">
        <h1 className="text-[clamp(1.3rem,4.6vw,1.875rem)] leading-tight font-semibold tracking-[-0.045em]">Thinking animations</h1>
        <div className="flex items-center gap-2">
          <Button aria-label={paused ? "Play animations" : "Pause animations"} size="icon-lg" className="motion-reduce:hidden" onClick={() => setPaused(!paused)}>
            {paused ? <Play /> : <Pause />}
          </Button>
          <Button aria-label="Switch light and dark mode" size="icon-lg" onClick={() => document.documentElement.classList.toggle("dark")}>
            <Moon className="dark:hidden" />
            <Sun className="hidden dark:block" />
          </Button>
        </div>
      </header>

      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-muted-foreground">Accent</span>
        <ToggleGroup aria-label="Accent color" spacing={0} className="gap-0" value={[accent]} onValueChange={([value]) => { if (isAccent(value)) setColor(value); }}>
          {ACCENTS.map((a) => (
            <ToggleGroupItem key={a} value={a} aria-label={ACCENT_LABELS[a]} title={ACCENT_LABELS[a]} variant="tile" className="size-[clamp(1.9rem,9.3vw,2.5rem)] min-w-0 rounded-full p-0 transition-colors">
              <span aria-hidden="true" className={cn("size-5 rounded-full sm:size-6", a === accent && "ring-2 ring-tint ring-offset-2 ring-offset-background")} style={{ background: SWATCHES[a] }} />
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>

      <ToggleGroup
        aria-label="Loading animation"
        variant="tile"
        size="tile"
        className="island grid w-full grid-cols-3 gap-1 p-1.5 sm:gap-2 sm:p-2.5"
        value={[sample]}
        onValueChange={([value]) => {
          const next = samples.find((item) => item === value);
          if (next) setSample(next);
        }}
      >
        {samples.map((name) => (
          <ToggleGroupItem
            key={name}
            value={name}
            className="relative h-[clamp(5.5rem,12.7dvh,8rem)] gap-2 transition-colors rounded-2xl text-[13px] text-muted-foreground aria-pressed:bg-tint/5 aria-pressed:text-foreground aria-pressed:ring-2 aria-pressed:ring-tint aria-pressed:ring-inset sm:text-sm"
          >
            <span data-slot="tile-check" className="absolute top-2 right-2 size-4 items-center justify-center rounded-full bg-tint text-tint-foreground sm:top-3 sm:right-3 sm:size-5">
              <Check className="size-3 sm:size-3.5" strokeWidth={3} />
            </span>
            <ThinkingIndicator animation={name} className="size-9 sm:size-11" />
            {animationLabel(name)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>

      <section aria-label="Chat preview" className="sticky bottom-0 z-10 flex items-center justify-between gap-2 bg-background px-1 pt-2 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-8">
        <div className="flex items-center gap-3 sm:gap-5">
          <span className="text-sm font-medium text-muted-foreground">In chat</span>
          <div className="flex items-center gap-2 border-l pl-3 text-muted-foreground sm:pl-5" aria-live="polite">
            <span className="sr-only">{animationLabel(sample)}</span>
            <ThinkingIndicator animation={sample} />
            <span className="shimmer font-mono text-[12px]">{WORK_STATUS.thinking}</span>
          </div>
        </div>
        <div className="flex gap-2">
          <Button size="icon-lg" aria-label="Previous animation" onClick={() => move(-1)}><ChevronLeft /></Button>
          <Button size="icon-lg" aria-label="Next animation" onClick={() => move(1)}><ChevronRight /></Button>
        </div>
      </section>
    </main>
  );
}
