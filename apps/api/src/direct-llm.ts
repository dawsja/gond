import { DEFAULT_MODEL, ENGINE_LABELS, isCliEngine, isOpenAiShaped, isPlanProvider, type ProviderKind, type UsageSource } from "@gond/shared";
import { boxConfig, closeAgent } from "./box.ts";
import { getAi } from "./data/ai.ts";
import { getProvider, planSession, providerBaseUrl } from "./data/providers.ts";
import { recordUsage, type StepUsage } from "./data/usage.ts";
import { cliTurn } from "./driver.ts";
import { providerFor } from "./engines.ts";
import { keyFor } from "./models.ts";
import { readAnthropic, readOpenAi, readResponses } from "./native.ts";
import { ANTHROPIC_VERSION, authHeaders, isAnthropicHost, isOpenAiHost, upstreamUrl } from "./providers.ts";
import { sseStream } from "./sse.ts";

export type DirectLlmRequest = {
  userId: string;
  purpose: "action-check" | "mail-check" | "memory-curate";
  modelMode: "primary" | "small" | { explicit: string };
  system: string;
  prompt: string;
  maxTokens?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  botId?: string | null;
  threadId?: string | null;
};

export type DirectLlmResult =
  | { ok: true; text: string; model: string }
  | {
      ok: false;
      code: "no_ai" | "timeout" | "aborted" | "http_error" | "network_error" | "unsupported";
      status?: number;
    };

type ResolvedTarget =
  | { ok: true; via: "http"; kind: ProviderKind; baseUrl: string; key: string; model: string }
  | { ok: true; via: "claude_plan"; model: string }
  | { ok: false; code: "no_ai" | "unsupported" };

const DEFAULT_MAX_TOKENS = 1024;
const SMALL_ANTHROPIC_MODEL = "claude-haiku-4-5-20251001";
const SMALL_OPENAI_MODEL = "gpt-4.1-mini";

function selectModel(kind: ProviderKind, baseUrl: string, configuredModel: string, mode: DirectLlmRequest["modelMode"]): string | null {
  if (typeof mode === "object") {
    const explicit = mode.explicit.trim();
    return explicit || null;
  }
  if (mode === "small") {
    if (kind === "anthropic" && isAnthropicHost(baseUrl)) return SMALL_ANTHROPIC_MODEL;
    if (kind === "openai" && isOpenAiHost(baseUrl)) return SMALL_OPENAI_MODEL;
  }
  const primary = configuredModel.trim();
  return primary || null;
}

function explicitProviderKind(userId: string, model: string): ProviderKind | null {
  const lower = model.trim().toLowerCase();
  if (/^claude\b/.test(lower) && getProvider(userId, "anthropic")) return "anthropic";
  if (getProvider(userId, "openai")) return "openai";
  if (getProvider(userId, "anthropic")) return "anthropic";
  if (getProvider(userId, "chatgpt") && planSession(userId, "chatgpt")) return "chatgpt";
  if (getProvider(userId, "grok") && planSession(userId, "grok")) return "grok";
  return null;
}

async function resolveTarget(userId: string, modelMode: DirectLlmRequest["modelMode"]): Promise<ResolvedTarget> {
  const ai = getAi(userId);
  const config = ai.engines[ai.engine];

  let kind: ProviderKind;
  let configuredModel = config.model ?? "";

  if (isCliEngine(ai.engine)) {
    if (ai.engine === "claude" && config.access === "api") {
      kind = "anthropic";
    } else if (typeof modelMode === "object") {
      const explicitKind = explicitProviderKind(userId, modelMode.explicit);
      if (explicitKind) {
        kind = explicitKind;
      } else {
        const model = modelMode.explicit.trim();
        return model && boxConfig(userId) ? { ok: true, via: "claude_plan", model } : { ok: false, code: "unsupported" };
      }
    } else {
      if (!boxConfig(userId)) return { ok: false, code: "unsupported" };
      const model = modelMode === "small" ? "haiku" : configuredModel.trim() || DEFAULT_MODEL;
      return { ok: true, via: "claude_plan", model };
    }
  } else {
    const info = ENGINE_LABELS[ai.engine];
    kind = config.provider && info.providers.includes(config.provider) ? config.provider : providerFor(ai.engine, userId);
  }

  if (!getProvider(userId, kind)) return { ok: false, code: "no_ai" };
  if (isPlanProvider(kind) && !planSession(userId, kind)) return { ok: false, code: "no_ai" };

  const baseUrl = providerBaseUrl(userId, kind);
  const key = await keyFor(userId, kind);
  if (!baseUrl || !key) return { ok: false, code: "no_ai" };

  const model = selectModel(kind, baseUrl, configuredModel, modelMode);
  if (!model) return { ok: false, code: "no_ai" };

  return { ok: true, via: "http", kind, baseUrl, key, model };
}

function recordDirectUsage(
  req: DirectLlmRequest,
  source: UsageSource,
  model: string,
  usage: StepUsage | null,
): void {
  if (!usage) return;
  try {
    recordUsage({
      userId: req.userId,
      botId: req.botId ?? null,
      threadId: req.threadId ?? null,
      source,
      model,
      tokens: usage.tokens,
      cost: usage.cost,
    });
  } catch {
  }
}

export async function callDirectLlm(req: DirectLlmRequest): Promise<DirectLlmResult> {
  if (req.signal?.aborted) return { ok: false, code: "aborted" };

  const target = await resolveTarget(req.userId, req.modelMode);
  if (!target.ok) return target;

  const maxTokens = Math.max(1, Math.min(req.maxTokens ?? DEFAULT_MAX_TOKENS, 8192));
  const timeoutMs = Math.max(100, req.timeoutMs);

  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(req.signal?.reason);
  if (req.signal) {
    if (req.signal.aborted) return { ok: false, code: "aborted" };
    req.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Direct LLM request timed out"));
  }, timeoutMs);

  try {
    if (target.via === "claude_plan") {
      const box = boxConfig(req.userId);
      if (!box) return { ok: false, code: "unsupported" };
      const agentId = `sec-${req.purpose}-${crypto.randomUUID().slice(0, 12)}`;
      try {
        const result = await cliTurn({
          box,
          agentId,
          botId: req.botId ?? "security-checker",
          engine: "claude",
          access: { kind: "plan" },
          modelId: target.model,
          maxTurns: 1,
          permission: "ask",
          instructions: req.system,
          prompt: req.prompt,
          tools: {},
          timeoutMs,
          signal: controller.signal,
          onUsage: (usage) => recordDirectUsage(req, "claude", usage.model || target.model, usage),
        });
        if (!result.ok) return { ok: false, code: result.signedOut ? "no_ai" : "network_error" };
        return { ok: true, text: result.text, model: target.model };
      } finally {
        void closeAgent(box, agentId).catch(() => undefined);
      }
    }

    const { kind, baseUrl, key, model } = target;

    if (isPlanProvider(kind)) {
      const url = upstreamUrl(baseUrl, "responses", "");
      const body = {
        model,
        instructions: req.system,
        input: [{ role: "user", content: req.prompt }],
        store: false,
        stream: true,
        ...(kind === "grok" ? { include: ["reasoning.encrypted_content"] } : {}),
      };
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...authHeaders(kind, baseUrl, key),
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, code: "http_error", status: res.status };
      }
      if (!res.body) return { ok: false, code: "network_error" };
      const events: unknown[] = [];
      for await (const event of sseStream(res.body)) events.push(event);
      const step = readResponses(events, kind);
      recordDirectUsage(req, kind, model, step.usage);
      return { ok: true, text: step.text, model };
    }

    const openai = isOpenAiShaped(kind);
    const url = upstreamUrl(baseUrl, openai ? "chat/completions" : "v1/messages", "");
    const body = openai
      ? {
          model,
          messages: [
            { role: "system", content: req.system },
            { role: "user", content: req.prompt },
          ],
          ...(isOpenAiHost(baseUrl) ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
          stream: false,
        }
      : {
          model,
          system: req.system,
          messages: [{ role: "user", content: req.prompt }],
          max_tokens: maxTokens,
          stream: false,
        };

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders(kind, baseUrl, key),
        ...(openai ? {} : { "anthropic-version": ANTHROPIC_VERSION }),
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, code: "http_error", status: res.status };
    }
    const payload = (await res.json().catch(() => null)) as unknown;
    if (!payload || typeof payload !== "object") return { ok: false, code: "network_error" };
    const step = openai ? readOpenAi(payload) : readAnthropic(payload);
    recordDirectUsage(req, kind, model, step.usage);
    return { ok: true, text: step.text, model };
  } catch {
    if (req.signal?.aborted) return { ok: false, code: "aborted" };
    if (timedOut) return { ok: false, code: "timeout" };
    return { ok: false, code: "network_error" };
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener("abort", onAbort);
  }
}
