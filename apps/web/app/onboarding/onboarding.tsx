"use client";

import type { BotExpression } from "@gond/shared";
import { BOT_TEMPLATES, ENGINE_LABELS, ENGINES, type AiSettings, type Bot, type BoxStatus, type Engine, type EngineSettings, type Message } from "@gond/shared";
import { Check, LogIn } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { SignInWithGrok } from "@/components/grok-plan";
import { readiness } from "@/components/ai-steps";
import { EngineSignInDialog } from "@/components/engine-signin";
import { LoadFailed } from "@/components/load-failed";
import { ModelPicker } from "@/components/model-picker";
import { AddProviderKey, useProviders } from "@/components/providers-card";
import { GondBot } from "@/components/hq/gond-bot";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api, patch, post } from "@/lib/api";
import { cn } from "@/lib/utils";
import { SayHi } from "./say-hi";
import { pollWhileShown } from "@/lib/poll";

type Step = "welcome" | "team" | "ai" | "hello";
const STEPS: Step[] = ["welcome", "team", "ai", "hello"];

// Kept to the outer gutters, and only from lg up, so they never touch the heading or the fields.
const FLOATERS: { color: string; expression: BotExpression; className: string }[] = [
  { color: "#11998A", expression: "happy", className: "left-[4%] top-[16%]" },
  { color: "#D03A3A", expression: "wink", className: "left-[9%] top-[62%]" },
  { color: "#2F6FD6", expression: "happy", className: "left-[5%] top-[84%]" },
  { color: "#D98A08", expression: "surprised", className: "left-[91%] top-[12%]" },
  { color: "#7650D8", expression: "wink", className: "left-[88%] top-[70%]" },
];

function Floaters() {
  return (
    <>
      {FLOATERS.map((f, i) => (
        <span key={i} className={cn("pointer-events-none absolute hidden opacity-90 lg:block", f.className)} aria-hidden="true">
          <GondBot color={f.color} size={36} expression={f.expression} greet={false} />
        </span>
      ))}
    </>
  );
}

export function Onboarding() {
  const router = useRouter();
  const [step, setStep] = useState<Step>("welcome");
  const [templates, setTemplates] = useState<string[]>(["assistant"]);
  const [status, setStatus] = useState<BoxStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [ai, setAi] = useState<AiSettings | null>(null);
  const [aiFailed, setAiFailed] = useState(false);
  const [aiAttempt, setAiAttempt] = useState(0);
  // Set once the bots are made: the primary one says hi on the last step, and finishing again is never asked.
  const [primary, setPrimary] = useState<Bot | null>(null);
  const [hello, setHello] = useState<Message | null>(null);
  const { providers, reload: reloadProviders } = useProviders();
  useEffect(() => {
    let alive = true;
    void Promise.resolve().then(() =>
      api<{ ai: AiSettings }>("/api/ai")
        .then((d) => {
          if (!alive) return;
          setAi(d.ai);
          setAiFailed(false);
        })
        .catch(() => alive && setAiFailed(true)),
    );
    return () => {
      alive = false;
    };
  }, [aiAttempt]);

  async function saveAi(next: { engine?: Engine; enabled?: Engine[]; engines?: Partial<Record<Engine, Partial<EngineSettings>>> }) {
    try {
      const data = await patch<{ ai: AiSettings }>("/api/ai", next);
      setAi(data.ai);
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't save.");
    }
  }

  useEffect(() => {
    if (step !== "ai") return;
    let alive = true;
    const check = () =>
      api<{ status: BoxStatus }>("/api/status?fresh=1")
        .then((d) => alive && setStatus(d.status))
        .catch(() => undefined);
    void Promise.resolve().then(check);
    const stop = pollWhileShown(check, 5_000);
    return () => {
      alive = false;
      stop();
    };
  }, [step]);

  const index = STEPS.indexOf(step);
  const next = () => setStep(STEPS[Math.min(index + 1, STEPS.length - 1)]!);
  const back = () => setStep(STEPS[Math.max(index - 1, 0)]!);

  function leave() {
    router.replace("/app");
    router.refresh();
  }

  // Makes the bots and stays on this page, so the server's "setup is done" redirect can't cut the last step short.
  async function finish() {
    if (busy) return;
    if (primary) return setStep("hello");
    setBusy(true);
    setError(null);
    try {
      const { bots } = await post<{ bots: Bot[] }>("/api/onboarding/complete", { templates, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
      const first = bots.find((b) => b.primary) ?? bots[0];
      if (!first) return leave();
      setPrimary(first);
      setBusy(false);
      setStep("hello");
    } catch (failure) {
      setBusy(false);
      setError(failure instanceof Error ? failure.message : "Couldn't finish setup.");
    }
  }

  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center bg-background px-4 py-10 text-foreground desktop:pt-[calc(40px+var(--safe-top))]">
      <Floaters />
      <div className="flex w-full max-w-xl flex-col items-center">
        {step === "welcome" ? (
          <>
            <GondBot color="#189C47" size={120} expression="happy" />
            <h1 className="mt-6 text-center text-[28px] font-semibold tracking-[-0.56px]">Meet your team of bots</h1>
            <p className="mt-3 max-w-md text-center text-[15px] leading-6 text-muted-foreground">
              Each one has its own computer, job and memory. Give it real work; it comes back when it needs you.
            </p>
          </>
        ) : null}

        {step === "team" ? (
          <>
            <h1 className="text-center text-[26px] font-semibold tracking-[-0.5px]">Meet your first teammates</h1>
            <p className="mt-2 text-center text-[14px] text-muted-foreground">Pick a few to start with. You can create your own, and change any of them, later.</p>
            <FieldGroup className="mt-6 grid max-h-[50vh] grid-cols-1 gap-2 overflow-y-auto p-1 sm:grid-cols-2">
              {BOT_TEMPLATES.map((t) => (
                <FieldLabel key={t.id} htmlFor={`template-${t.id}`} className="bg-card">
                  <Field orientation="horizontal" className="items-start">
                    <GondBot color={t.color} size={40} expression={t.expression} greet={false} />
                    <FieldContent>
                      <FieldTitle>{t.name}</FieldTitle>
                      <FieldDescription className="text-[12.5px] leading-5">{t.tagline}</FieldDescription>
                    </FieldContent>
                    <Checkbox id={`template-${t.id}`} checked={templates.includes(t.id)} onCheckedChange={(on) => setTemplates(on ? [...templates, t.id] : templates.filter((v) => v !== t.id))} className="mt-0.5" />
                  </Field>
                </FieldLabel>
              ))}
            </FieldGroup>
          </>
        ) : null}

        {step === "ai" ? (
          <>
            <h1 className="text-center text-[26px] font-semibold tracking-[-0.5px]">Choose what your bots run on</h1>
            <p className="mt-2 max-w-md text-center text-[14px] leading-6 text-muted-foreground">Sign in to a plan, or add an API key. You can change this later under Settings → AI.</p>
            {!ai ? (
              aiFailed ? <LoadFailed what="your AI settings" onRetry={() => setAiAttempt((n) => n + 1)} className="mt-6" /> : <Spinner className="mt-6" />
            ) : (
              <AiStep ai={ai} status={status} providers={providers} onSave={saveAi} onProviderSaved={() => void reloadProviders()} />
            )}
          </>
        ) : null}

        {step === "hello" && primary ? <SayHi bot={primary} sent={hello} onSent={setHello} onBack={back} onDone={leave} /> : null}

        {error ? <FieldError className="mt-4">{error}</FieldError> : null}

        {step === "hello" ? null : (
          <div className="mt-8 flex w-full max-w-xs flex-col gap-2">
            {step === "ai" ? (
              <>
                <Button size="xl" onClick={() => void finish()} disabled={busy}>
                  {busy ? <Spinner data-icon="inline-start" /> : null}
                  {busy ? "Setting up…" : "Next"}
                </Button>
                <p className="text-center text-[12.5px] text-muted-foreground">Not set up yet? Go on anyway: your bots answer once it&apos;s done under Settings → AI.</p>
              </>
            ) : (
              <Button size="xl" onClick={next}>
                {step === "welcome" ? "Get started" : "Next"}
              </Button>
            )}
            {/* Once the bots are made, the team can't be picked again. */}
            {index > 0 && !(step === "ai" && primary) ? (
              <Button variant="secondary" size="xl" onClick={back}>
                Back
              </Button>
            ) : null}
          </div>
        )}
        <Progress value={((index + 1) / STEPS.length) * 100} aria-label={`Step ${index + 1} of ${STEPS.length}`} className="mt-6 w-full max-w-xs">
          <span className="w-full text-center text-[12px] text-ash">
            Step {index + 1} of {STEPS.length}
          </span>
        </Progress>
      </div>
    </div>
  );
}

function AiStep({
  ai,
  status,
  providers,
  onSave,
  onProviderSaved,
}: {
  ai: AiSettings;
  status: BoxStatus | null;
  providers: ReturnType<typeof useProviders>["providers"];
  onSave: (next: { engine?: Engine; enabled?: Engine[]; engines?: Partial<Record<Engine, Partial<EngineSettings>>> }) => Promise<void>;
  onProviderSaved: () => void;
}) {
  const [signingIn, setSigningIn] = useState<Engine | null>(null);

  return (
    <FieldGroup className="mt-6 w-full gap-5">
      <Field>
        <FieldTitle>Where your bots run</FieldTitle>
        <ToggleGroup aria-label="Where your bots run" variant="pill" multiple value={ai.enabled} onValueChange={(next) => next.length && void onSave({ enabled: next as Engine[] })} className="flex-wrap">
          {ENGINES.map((engine) => (
            <ToggleGroupItem key={engine} value={engine}>
              {ENGINE_LABELS[engine].name}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <FieldDescription>Pick the ones you have. You can change this later.</FieldDescription>
      </Field>
      {ai.enabled.map((engine) => {
        const info = ENGINE_LABELS[engine];
        const ready = readiness(engine, status, providers, ai.engines[engine]);
        return (
          <Alert key={engine}>
            {ready.state === "ready" ? <Check className="text-mint" /> : ready.state === "waiting" ? <Spinner /> : null}
            <AlertTitle>{ready.state === "ready" ? `${info.name} is ready.` : ready.signIn ? `Sign in to ${info.name}` : `${info.name} isn't ready yet`}</AlertTitle>
            <AlertDescription className="flex flex-col items-start gap-2">
              {ready.text}
              {engine === "grok" && ready.state !== "ready" ? <SignInWithGrok onDone={onProviderSaved} /> : null}
              {ready.signIn ? (
                <Button size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={() => setSigningIn(engine)}>
                  <LogIn data-icon="inline-start" />
                  Sign in to {info.name}
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        );
      })}
      {providers ? (
        <AddProviderKey
          providers={providers}
          onSaved={(kind) => {
            onProviderSaved();

            void onSave({ engine: "api", enabled: [...new Set([...ai.enabled, "api" as Engine])], engines: { api: { provider: kind, access: "api" } } });
          }}
        />
      ) : (
        <Spinner />
      )}
      <Field>
        <FieldLabel htmlFor="model">Model</FieldLabel>
        <ModelPicker engine={ai.engine} model={ai.engines[ai.engine].model} onChange={(next) => void onSave({ engine: next.engine, engines: { [next.engine]: { model: next.model } } })} />
      </Field>
      {signingIn ? (
        <EngineSignInDialog
          engine={signingIn}
          onOpenChange={(open) => !open && setSigningIn(null)}
          onDone={() => {
            if (ai.engine !== signingIn) void onSave({ engine: signingIn });
            onProviderSaved();
          }}
        />
      ) : null}
    </FieldGroup>
  );
}
