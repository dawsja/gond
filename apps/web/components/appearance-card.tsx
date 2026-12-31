"use client";

import {
  ACCENT_LABELS,
  ACCENTS,
  DEFAULT_THINKING_ANIMATION,
  isAccent,
  isThinkingAnimation,
  isWeatherPreference,
  THINKING_ANIMATIONS,
  type Accent,
  type ThinkingAnimation,
} from "@gond/shared";
import { Eye, Mail, Moon, Sun, SunMoon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { useStore } from "@/components/store";
import { useTheme } from "@/components/theme-provider";
import { animationLabel, ThinkingIndicator } from "@/components/thinking-indicator";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldGroup, FieldSeparator, FieldTitle } from "@/components/ui/field";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api } from "@/lib/api";
import { SWATCHES } from "@/lib/theme/swatches";
import { applySize, isSize, isTheme, readStoredSize, SIZE_LABELS, SIZES, sizeOffered, type Theme } from "@/lib/theme/theme";

const subscribeNever = () => () => {};

function subscribeSize(onChange: () => void) {
  window.addEventListener("gond:size", onChange);
  return () => window.removeEventListener("gond:size", onChange);
}

const THEME_OPTIONS: Record<Theme, { Icon: typeof Sun; label: string }> = {
  system: { Icon: SunMoon, label: "System" },
  light: { Icon: Sun, label: "Light" },
  dark: { Icon: Moon, label: "Dark" },
};

const THEME_ITEMS = Object.entries(THEME_OPTIONS).map(([value, { label }]) => ({ value, label }));

function ThemeLabel({ theme }: { theme: Theme }) {
  const { Icon, label } = THEME_OPTIONS[theme];
  return (
    <>
      <Icon data-icon="inline-start" />
      {label}
    </>
  );
}

const ANIMATION_ITEMS = THINKING_ANIMATIONS.map((value) => ({ value, label: animationLabel(value) }));

function AnimationLabel({ animation }: { animation: ThinkingAnimation }) {
  return (
    <span className="flex items-center gap-2.5">
      <ThinkingIndicator animation={animation} />
      {animationLabel(animation)}
    </span>
  );
}

const ITEMS = ACCENTS.map((value) => ({ value, label: ACCENT_LABELS[value] }));

function Swatch({ accent }: { accent: Accent }) {
  return <span aria-hidden="true" className="size-3.5 shrink-0 self-center rounded-full" style={{ background: SWATCHES[accent] }} />;
}

export function AppearanceCard() {
  const { theme, setTheme } = useTheme();
  const { me, setMe } = useStore();
  const [savingAnimation, setSavingAnimation] = useState(false);
  const [savingUnit, setSavingUnit] = useState(false);
  const mounted = useSyncExternalStore(subscribeNever, () => true, () => false);
  const size = useSyncExternalStore(subscribeSize, readStoredSize, () => "default" as const);
  const offersSize = useSyncExternalStore(subscribeNever, sizeOffered, () => true);

  async function pick(accent: Accent) {
    if (accent === me.accent) return;
    setMe((current) => ({ ...current, accent }));
    try {
      await api("/api/me/accent", { method: "PUT", body: JSON.stringify({ accent }) });
    } catch {
      setMe((current) => current.profile.id === me.profile.id && current.accent === accent ? { ...current, accent: me.accent } : current);
      toast.add({ type: "error", title: "Couldn't change the color." });
    }
  }

  async function pickAnimation(animation: ThinkingAnimation) {
    if (savingAnimation || animation === me.thinkingAnimation) return;
    setSavingAnimation(true);
    try {
      await api("/api/me/thinking-animation", { method: "PUT", body: JSON.stringify({ animation }) });
      setMe((current) => current.profile.id === me.profile.id ? { ...current, thinkingAnimation: animation } : current);
    } catch {
      toast.add({ type: "error", title: "Couldn't save the thinking animation." });
    } finally {
      setSavingAnimation(false);
    }
  }

  async function pickUnit(unit: string) {
    if (savingUnit || !isWeatherPreference(unit) || unit === me.weatherUnit) return;
    setSavingUnit(true);
    try {
      await api("/api/me/weather-unit", { method: "PUT", body: JSON.stringify({ unit }) });
      setMe((current) => current.profile.id === me.profile.id ? { ...current, weatherUnit: unit } : current);
    } catch {
      toast.add({ type: "error", title: "Couldn't save the temperature unit." });
    } finally {
      setSavingUnit(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Display preferences</CardTitle>
        <CardDescription>{offersSize ? "Theme and size apply to this device." : "Theme applies to this device."} The other settings follow this profile across devices.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <FieldGroup>
          <Field orientation="horizontal">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <FieldTitle id="theme-label">Theme</FieldTitle>
              <FieldDescription>Follow your device, or pick one.</FieldDescription>
            </div>
            <Select items={THEME_ITEMS} value={mounted ? theme : "system"} onValueChange={(value) => isTheme(value) && setTheme(value)}>
              <SelectTrigger aria-labelledby="theme-label" className="w-44">
                <SelectValue>{(value: string) => (isTheme(value) ? <span className="flex items-center gap-2.5"><ThemeLabel theme={value} /></span> : null)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {Object.keys(THEME_OPTIONS).map((value) => (
                    <SelectItem key={value} value={value}>
                      <ThemeLabel theme={value as Theme} />
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          {offersSize ? (
            <>
              <FieldSeparator />
              <Field orientation="horizontal">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <FieldTitle id="size-label">Size</FieldTitle>
                  <FieldDescription>Large draws everything bigger.</FieldDescription>
                </div>
                <ToggleGroup aria-labelledby="size-label" variant="pill" value={[size]} onValueChange={(next) => isSize(next[0]) && next[0] !== size && applySize(next[0])} className="w-44">
                  {SIZES.map((value) => (
                    <ToggleGroupItem key={value} value={value} className="flex-1">
                      {SIZE_LABELS[value]}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </Field>
            </>
          ) : null}
          <FieldSeparator />
          <Field orientation="horizontal">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <FieldTitle id="accent-label">Color</FieldTitle>
              <FieldDescription>Your bubbles, cards and buttons.</FieldDescription>
            </div>
            <Select items={ITEMS} value={me.accent} onValueChange={(value) => isAccent(value) && void pick(value)}>
              <SelectTrigger aria-labelledby="accent-label" className="w-44">
                <SelectValue>
                  {(value: string) =>
                    isAccent(value) ? (
                      <span className="flex items-center gap-2.5">
                        <Swatch accent={value} />
                        {ACCENT_LABELS[value]}
                      </span>
                    ) : null
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {ACCENTS.map((accent) => (
                    <SelectItem key={accent} value={accent}>
                      <Swatch accent={accent} />
                      {ACCENT_LABELS[accent]}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          <FieldSeparator />
          <Field orientation="responsive">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <FieldTitle id="thinking-animation-label">Thinking animation</FieldTitle>
              <FieldDescription>Shown while a bot works.</FieldDescription>
            </div>
            <Select
              items={ANIMATION_ITEMS}
              value={me.thinkingAnimation ?? DEFAULT_THINKING_ANIMATION}
              disabled={savingAnimation}
              onValueChange={(value) => isThinkingAnimation(value) && void pickAnimation(value)}
            >
              <SelectTrigger aria-labelledby="thinking-animation-label" className="@md/field-group:min-w-44">
                <SelectValue>{(value: string) => isThinkingAnimation(value) ? <AnimationLabel animation={value} /> : null}</SelectValue>
              </SelectTrigger>
              <SelectContent className="max-h-[min(var(--available-height),32rem)]">
                <SelectGroup>
                  {THINKING_ANIMATIONS.map((animation) => (
                    <SelectItem key={animation} value={animation}>
                      <AnimationLabel animation={animation} />
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          <FieldSeparator />
          <Field orientation="responsive">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <FieldTitle id="temperature-label">Temperature</FieldTitle>
              <FieldDescription>
                {me.weatherUnit === "F" ? "Fahrenheit with wind in mph." : me.weatherUnit === "C" ? "Celsius with wind in km/h." : "Auto uses °F for U.S. locations and °C elsewhere."}
              </FieldDescription>
            </div>
            <ToggleGroup aria-labelledby="temperature-label" variant="pill" disabled={savingUnit} value={[me.weatherUnit]} onValueChange={([unit]) => void pickUnit(unit)} className="@md/field-group:min-w-44">
              <ToggleGroupItem value="auto" className="flex-1">Auto</ToggleGroupItem>
              <ToggleGroupItem value="F" aria-label="Fahrenheit" className="flex-1">°F</ToggleGroupItem>
              <ToggleGroupItem value="C" aria-label="Celsius" className="flex-1">°C</ToggleGroupItem>
            </ToggleGroup>
          </Field>
        </FieldGroup>

        <div className="flex flex-col gap-2" aria-label="Preview" role="group">
          <p className="text-[12.5px] font-medium text-muted-foreground">Preview</p>
          <div className="flex flex-col gap-2 rounded-3xl border border-primary-edge bg-background p-3.5">
            <p className="max-w-[80%] self-end rounded-2xl bg-bubble-you px-3.5 py-2 text-[14px] leading-6 text-bubble-you-foreground">Anything I should know about tomorrow?</p>
            <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
              <Eye className="size-3.5 text-tint-ink" aria-hidden="true" />
              <span className="font-semibold text-tint-ink">Juniper noticed</span> · 7:42
            </p>
            <div className="flex flex-col gap-3 rounded-3xl border border-tint-edge bg-tint-wash p-3.5">
              <div className="flex items-center gap-3">
                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-tint-solid text-tint-foreground">
                  <Mail className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <p className="text-[14px] leading-5 font-semibold">Ask Dana to keep 9:30?</p>
                  <p className="text-[12px] leading-4 text-muted-foreground">
                    <span className="font-semibold text-tint-ink">Juniper</span> · Gmail
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Button variant="tint" size="lg" tabIndex={-1}>
                  Send it
                </Button>
                <Button variant="outline" size="lg" tabIndex={-1} className="border-tint-edge">
                  I&apos;ll handle it
                </Button>
              </div>
            </div>
          </div>
          <p className="text-[12px] text-muted-foreground">Each bot keeps its own color for its face, and status badges stay green, amber and red whatever you pick.</p>
        </div>
      </CardContent>
    </Card>
  );
}
