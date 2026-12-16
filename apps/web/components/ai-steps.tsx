"use client";

import { ENGINE_LABELS, ENGINES, PROVIDER_LABELS, isCliEngine, isPlanProvider, type AiSettings, type BoxStatus, type Engine, type EngineSettings, type ProviderKind, type ProviderMeta } from "@gond/shared";
import { Check, CircleDashed, RefreshCw, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { EngineSignInDialog } from "@/components/engine-signin";
import { GrokAccount, GrokPlanLine } from "@/components/grok-plan";
import { ModelPicker } from "@/components/model-picker";
import { KeyList, useProviders } from "@/components/providers-card";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError } from "@/components/ui/field";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { failed } from "@/components/failed";
import { Confirm } from "@/components/confirm-dialog";
import { del, patch } from "@/lib/api";
import { cn } from "@/lib/utils";

type Readiness = {
  state: "ready" | "waiting" | "problem";
  text: string;

  signIn?: Engine;
};

function providerFor(engine: Engine, providers: Record<ProviderKind, ProviderMeta | null> | null, chosen?: ProviderKind | null): ProviderKind {
  const info = ENGINE_LABELS[engine];
  if (chosen && info.providers.includes(chosen)) return chosen;
  return info.providers.find((kind) => providers?.[kind]) ?? info.provider;
}

export function readiness(engine: Engine, status: BoxStatus | null, providers: Record<ProviderKind, ProviderMeta | null> | null, config?: EngineSettings): Readiness {
  const keyed = engine === "claude" && config?.access === "api";
  if (!isCliEngine(engine) || keyed) {
    const kind = keyed ? "anthropic" : providerFor(engine, providers, config?.provider);
    const provider = providers?.[kind];
    if (!providers) return { state: "waiting", text: "Checking…" };
    if (isPlanProvider(kind) && !provider?.account) return { state: "problem", text: provider?.check?.detail ?? `Not signed in yet. Sign in under ${PROVIDER_LABELS[kind].name}.` };
    if (!provider) return { state: "problem", text: "No API key saved yet. Add one below." };
    if (provider.check && !provider.check.ok) return { state: "problem", text: provider.check.detail };
    if (isPlanProvider(kind)) return { state: "ready", text: `Runs on your ${PROVIDER_LABELS[kind].name}${provider.account?.email ? `, signed in as ${provider.account.email}` : ""}.` };
    return { state: "ready", text: `Runs on your ${PROVIDER_LABELS[kind].short} key at ${provider.baseUrl}.` };
  }
  if (!status) return { state: "waiting", text: "Checking the computer…" };
  if (!status.configured || !status.reachable) return { state: "problem", text: "The computer isn't reachable, so the sign-in can't be checked." };
  const notYet: Readiness = { state: "waiting", text: "Not signed in yet.", signIn: engine };
  const check = status[engine];
  if (!check || check.status === "missing") return { state: "problem", text: `Update the computer under Settings → Shared computer to install ${ENGINE_LABELS[engine].name}.` };
  if (check.status === "ok") return { state: "ready", text: `Signed in${check.email ? ` as ${check.email}` : ""} on the computer.` };
  return notYet;
}

const PLACES: Record<Engine, { label: string; detail: string; tail: string; note: string; step: string }> = {
  claude: {
    label: "Claude Code",
    detail: "On your Claude plan or a key. Best at long, multi-step work.",
    tail: ", on your Claude plan.",
    note: "Anthropic's agent, run on the computer. Best at long, multi-step work, including running MCP servers that start a command.",
    step: "Sign in to your Claude plan",
  },
  codex: {
    label: "Codex",
    detail: "Use your ChatGPT plan for Codex and image generation.",
    tail: ", on your ChatGPT plan.",
    note: "Codex runs on the computer with your ChatGPT account. It can use command servers and generate or edit pictures where your plan supports it.",
    step: "Connect your ChatGPT account",
  },
  grok: {
    label: "Grok",
    detail: "On your Grok plan.",
    tail: ", on your Grok plan.",
    note: "Gond runs the model itself. Your bots still have the computer and its browser.",
    step: "Sign in to your Grok plan",
  },
  api: {
    label: "An API key",
    detail: "Anthropic, OpenAI or xAI. Pay per use.",
    tail: ", paid per use.",
    note: "Gond calls your key itself. Your bots still have the computer and its browser.",
    step: "Pick the key",
  },
};

type AiPatch = { engine?: Engine; enabled?: Engine[]; engines?: Partial<Record<Engine, Partial<EngineSettings>>> };

function Step({ n, state, title, children }: { n: number; state: "done" | "active" | "waiting"; title: string; children: ReactNode }) {
  return (
    <Card className={cn(state === "waiting" && "opacity-60")}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2.5">
          <span
            aria-hidden="true"
            className={cn(
              "flex size-6 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold",
              state === "waiting" ? "border border-primary-edge text-muted-foreground" : "bg-control text-control-foreground",
            )}
          >
            {state === "done" ? <Check className="size-3.5" strokeWidth={3} /> : n}
          </span>
          <span className="sr-only">{state === "done" ? `Step ${n}, done: ` : `Step ${n}: `}</span>
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">{children}</CardContent>
    </Card>
  );
}

const CLAUDE_ON_KEY = { tail: ", on your API key.", step: "Pick the API key" };

function AgentAccount({ engine, ready, onRefresh }: { engine: "claude" | "codex"; ready: Readiness; onRefresh: () => Promise<void> }) {
  const [checking, setChecking] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  async function check() {
    setChecking(true);
    await onRefresh().catch(failed("Couldn't check the sign-in. Try again."));
    setChecking(false);
  }

  const Icon = ready.state === "ready" ? Check : ready.state === "problem" ? TriangleAlert : CircleDashed;
  return (
    <>
      <p className="text-[14px]">{engine === "codex" ? "Connect your ChatGPT account to Codex on the computer. OpenAI manages the sign-in." : "Claude Code runs on the computer and signs in there, with your Claude Pro or Max plan. There is no key to keep."}</p>
      <div className="flex flex-wrap items-center gap-3 rounded-2xl border p-3 pl-4">
        <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-full bg-muted", ready.state === "ready" && !checking && "text-mint", ready.state === "problem" && !checking && "text-destructive")}>
          {checking ? <Spinner /> : <Icon className="size-4" aria-hidden="true" />}
        </span>
        <span aria-live="polite" className={cn("min-w-40 flex-1 text-[14px] font-medium", ready.state === "problem" && !checking && "text-destructive")}>
          {checking ? "Checking the computer…" : ready.text}
        </span>
        <span className="ml-auto flex items-center gap-2">
          {ready.signIn && !checking ? (
            <Button size="lg" className="pointer-coarse:min-h-11" onClick={() => setSigningIn(true)}>
              Sign in to {ENGINE_LABELS[engine].name}
            </Button>
          ) : null}
          {engine === "codex" && ready.state === "ready" ? (
            <Button variant="outline" disabled={checking} onClick={() => setSigningOut(true)}>Sign out</Button>
          ) : null}
          <Button variant="outline" size="icon-lg" className="pointer-coarse:size-11" aria-label="Check the sign-in again" title="Check again" disabled={checking} onClick={() => void check()}>
            <RefreshCw className={cn(checking && "animate-spin motion-reduce:animate-none")} />
          </Button>
        </span>
      </div>
      <p className="text-[12.5px] text-muted-foreground">
        {ready.state === "ready" ? `What your bots do counts toward your ${engine === "codex" ? "ChatGPT" : "Claude"} plan limits.` : "Signed in from a terminal on the computer instead? Tap the circle to check again."}
      </p>
      <Confirm
        open={signingOut}
        onOpenChange={setSigningOut}
        title="Sign out of Codex?"
        description="Your bots will need a new sign-in or a different AI to keep working."
        action="Sign out"
        onConfirm={() => del("/api/box/engines/codex/account").then(check).catch(failed("Couldn't sign out of Codex."))}
      />
      {signingIn ? <EngineSignInDialog engine={engine} onOpenChange={setSigningIn} onDone={() => void check()} /> : null}
    </>
  );
}

export function AiSteps({ ai, status, onChange, onRefresh }: { ai: AiSettings; status: BoxStatus | null; onChange: (next: AiSettings) => void; onRefresh: () => Promise<void> }) {
  const { providers, reload } = useProviders();
  const [choice, setChoice] = useState<Engine | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [wantsKey, setWantsKey] = useState(false);

  const engine = choice ?? ai.engine;
  const pending = engine !== ai.engine;
  const claudeKeyed = ai.engines.claude.access === "api" || wantsKey;
  const keyed = engine === "claude" && claudeKeyed;
  const ready = readiness(engine, status, providers, engine === "claude" ? { ...ai.engines.claude, access: claudeKeyed ? "api" : "plan" } : ai.engines[engine]);
  const keyKind = providerFor("api", providers, ai.engines.api.provider);
  const place = keyed ? { ...PLACES.claude, ...CLAUDE_ON_KEY } : PLACES[engine];

  const save = useCallback(
    async (next: AiPatch) => {
      setSaving(true);
      setError(null);
      try {
        const data = await patch<{ ai: AiSettings }>("/api/ai", next);
        onChange(data.ai);
        return true;
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : "Couldn't save.");
        return false;
      } finally {
        setSaving(false);
      }
    },
    [onChange],
  );

  // The bots move only once the account behind the new place works, so they never sit on one that can't answer.
  const switching = useRef(false);
  useEffect(() => {
    if (!pending || ready.state !== "ready" || switching.current) return;
    switching.current = true;
    void Promise.resolve().then(async () => {
      const ok = await save({ engine, enabled: [engine], ...(engine === "api" ? { engines: { api: { provider: keyKind, access: "api" } } } : {}) });
      switching.current = false;
      if (ok) setChoice(null);
    });
  }, [pending, ready.state, engine, keyKind, save]);

  const stepTwoDone = ready.state === "ready";
  const modelReady = !pending && stepTwoDone;
  // A key has no model in common with the plan, so a move either way starts the model afresh.
  const claudeOn = async (access: "plan" | "api", hasKey = Boolean(providers?.anthropic)) => {
    setWantsKey(access === "api" && !hasKey);
    if (access === ai.engines.claude.access || (access === "api" && !hasKey)) return;
    await save({ engines: { claude: { access, model: "" } } });
  };

  const stayingOn = ai.engine === "api" ? "your API key" : ENGINE_LABELS[ai.engine].name;
  const waitText =
    ready.state === "waiting" && !ready.signIn ? "Checking…" : engine === "api" || keyed ? "Add a key first, then pick from its models" : "Sign in first, then pick from your plan's models";

  return (
    <div className="flex flex-col gap-4">
      <Step n={1} state="active" title="Where should your bots run?">
        <div className="text-xl leading-loose font-medium">
          On{" "}
          <Select
            items={ENGINES.map((value) => ({ value, label: PLACES[value].label }))}
            value={engine}
            disabled={saving}
            onValueChange={(value) => {
              if (!value) return;
              setError(null);
              setChoice(value === ai.engine ? null : (value as Engine));
            }}
          >
            <SelectTrigger size="lg" aria-label="Where your bots run" className="mx-0.5 inline-flex align-middle">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {ENGINES.map((value) => (
                  <SelectItem key={value} value={value}>
                    <span className="flex flex-col gap-0.5 whitespace-normal">
                      <span className="font-medium">{PLACES[value].label}</span>
                      <span className="text-[12px] text-muted-foreground">{PLACES[value].detail}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          {place.tail}
        </div>
        <p className="text-[13px] text-muted-foreground">{place.note}</p>
        {pending ? <p className="text-[13px] font-medium">Your bots stay on {stayingOn} until this is set up.</p> : null}
        {error ? <FieldError>{error}</FieldError> : null}
      </Step>

      <Step n={2} state={stepTwoDone ? "done" : "active"} title={place.step}>
        {engine === "claude" ? (
          <ToggleGroup aria-label="What Claude Code runs on" variant="pill" value={[keyed ? "api" : "plan"]} disabled={saving} onValueChange={(next) => (next[0] === "plan" || next[0] === "api") && void claudeOn(next[0])}>
            <ToggleGroupItem value="plan">My Claude plan</ToggleGroupItem>
            <ToggleGroupItem value="api">API key</ToggleGroupItem>
          </ToggleGroup>
        ) : null}
        {isCliEngine(engine) && !keyed ? <AgentAccount key={engine} engine={engine} ready={ready} onRefresh={onRefresh} /> : null}
        {keyed ? (
          providers ? (
            <>
              <p className="text-[14px]">Claude Code runs on the computer and calls your Anthropic-compatible key through Gond. For a coding plan like Kimi Code, use the address it gives for Claude Code and the model it names.</p>
              <KeyList providers={providers} only={["anthropic"]} chosen="anthropic" onPick={() => void claudeOn("api", true)} onChange={() => void reload()} />
            </>
          ) : (
            <Spinner />
          )
        ) : null}
        {engine === "grok" ? <GrokAccount providers={providers} reload={() => void reload()} /> : null}
        {engine === "api" ? (
          providers ? (
            <KeyList providers={providers} chosen={keyKind} onPick={(kind) => void save({ engines: { api: { provider: kind, access: "api" } } })} onChange={() => void reload()} />
          ) : (
            <Spinner />
          )
        ) : null}
      </Step>

      <Step n={3} state={modelReady ? "active" : "waiting"} title="Pick a model">
        {modelReady ? (
          <Field data-disabled={saving || undefined}>
            <ModelPicker engine={ai.engine} model={ai.engines[ai.engine].model} only disabled={saving} onChange={(next) => void save({ engine: next.engine, engines: { [next.engine]: { model: next.model } } })} />
            {ai.engine === "grok" ? (
              <FieldDescription>
                <GrokPlanLine />
              </FieldDescription>
            ) : null}
          </Field>
        ) : (
          <p className="flex min-h-10 max-w-sm items-center rounded-full border border-dashed border-primary-edge px-4 text-[13px] text-muted-foreground">{pending && ready.state === "ready" ? "Moving your bots…" : waitText}</p>
        )}
      </Step>
    </div>
  );
}
