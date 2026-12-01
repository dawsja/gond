import { isCliEngine, isPlanProvider } from "@gond/shared";
import { getAi } from "./data/ai.ts";
import { getProvider, providerBaseUrl, providerKey } from "./data/providers.ts";
import { recordUsage } from "./data/usage.ts";
import { isOpenAiHost } from "./providers.ts";

export type DecisionSelectRequest = {
  userId: string;
  system: string;
  prompt: string;
  options: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type DecisionSelectResult =
  | { ok: true; choice: string; probabilities: Record<string, number>; servedModel: string }
  | {
      ok: false;
      code:
        | "unavailable"
        | "timeout"
        | "aborted"
        | "http_error"
        | "invalid_response"
        | "model_mismatch"
        | "oauth_blocked";
      status?: number;
    };

type DecisionProvider = "typesafe" | "openai" | "openrouter";

type ResolvedDecisionEndpoint =
  | { ok: true; provider: DecisionProvider; url: string; key: string; model: string }
  | { ok: false; code: "unavailable" | "oauth_blocked" };

const DEFAULT_TIMEOUT_MS = 45_000;
const PROBABILITY_TOLERANCE = 0.001;

const TYPESAFE_URL = "https://api.typesafe.ai/v1/systemone";
const OPENROUTER_DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";

function isOpenRouterHost(baseUrl: string): boolean {
  try {
    return /(^|\.)openrouter\.ai$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isServedModelMatch(provider: DecisionProvider, requested: string, served: string): boolean {
  if (served === requested) return true;
  if (provider === "openai") return served.startsWith(`${requested}-`);
  if (provider === "openrouter") return served.startsWith(`${requested}-`) || served.startsWith(`${requested}.`);
  return false;
}

function resolveDecisionEndpoint(userId: string): ResolvedDecisionEndpoint {
  const typesafeKey = (process.env.GOND_TYPESAFE_API_KEY ?? "").trim();
  if (typesafeKey) {
    return {
      ok: true,
      provider: "typesafe",
      url: TYPESAFE_URL,
      key: typesafeKey,
      model: "jev-1.13.0",
    };
  }

  const openAiBase = providerBaseUrl(userId, "openai");
  const openAiKey = openAiBase ? providerKey(userId, "openai") : null;
  if (openAiBase && openAiKey) {
    if (isOpenAiHost(openAiBase)) {
      return {
        ok: true,
        provider: "openai",
        url: `${openAiBase.replace(/\/+$/, "")}/decisions`,
        key: openAiKey,
        model: "gpt-6-luna",
      };
    }
    if (isOpenRouterHost(openAiBase)) {
      return {
        ok: true,
        provider: "openrouter",
        url: OPENROUTER_DECISIONS_URL,
        key: openAiKey,
        model: "typesafe/jev-1.13",
      };
    }
  }

  const ai = getAi(userId);
  const activeEngine = ai.engine;
  const activeConfig = ai.engines[activeEngine];
  const usesPlanOAuth =
    activeEngine === "chatgpt" ||
    activeEngine === "grok" ||
    (isCliEngine(activeEngine) && activeConfig.access === "plan") ||
    (activeConfig.provider ? isPlanProvider(activeConfig.provider) : false) ||
    Boolean(getProvider(userId, "chatgpt")) ||
    Boolean(getProvider(userId, "grok"));

  return { ok: false, code: usesPlanOAuth ? "oauth_blocked" : "unavailable" };
}

function parseUsage(raw: unknown): { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number | null } | null {
  if (!isPlainRecord(raw)) return null;
  const inputTokens = raw.input_tokens;
  const outputTokens = raw.output_tokens === undefined ? 0 : raw.output_tokens;
  if (typeof inputTokens !== "number" || !Number.isInteger(inputTokens) || inputTokens < 0) return null;
  if (typeof outputTokens !== "number" || !Number.isInteger(outputTokens) || outputTokens < 0) return null;
  let cacheRead = 0;
  let cacheWrite = 0;
  if (raw.input_tokens_details !== undefined) {
    if (!isPlainRecord(raw.input_tokens_details)) return null;
    const cached = raw.input_tokens_details.cached_tokens ?? 0;
    const write = raw.input_tokens_details.cache_write_tokens ?? 0;
    if (typeof cached !== "number" || !Number.isInteger(cached) || cached < 0) return null;
    if (typeof write !== "number" || !Number.isInteger(write) || write < 0) return null;
    if (cached + write > inputTokens) return null;
    cacheRead = cached;
    cacheWrite = write;
  }
  let cost: number | null = null;
  if (raw.cost !== undefined) {
    if (typeof raw.cost !== "number" || !Number.isFinite(raw.cost) || raw.cost < 0) return null;
    cost = raw.cost;
  }
  return {
    input: Math.max(0, inputTokens - cacheRead - cacheWrite),
    output: outputTokens,
    cacheRead,
    cacheWrite,
    cost,
  };
}

function parseChoiceAnswer(
  provider: DecisionProvider,
  options: readonly string[],
  rawAnswer: unknown,
): { choice: string; probabilities: Record<string, number> } | null {
  if (!isPlainRecord(rawAnswer)) return null;
  if (rawAnswer.type === "refusal") return null;
  if (rawAnswer.type !== "choice") return null;

  const rawChoice = rawAnswer.choice;
  if (typeof rawChoice !== "string" && typeof rawChoice !== "boolean") return null;
  const choiceStr = String(rawChoice);
  if (!options.includes(choiceStr)) return null;

  const entries: Array<[string, number]> = [];
  if (provider === "openai") {
    if (!Array.isArray(rawAnswer.probabilities)) return null;
    for (const item of rawAnswer.probabilities) {
      if (!isPlainRecord(item)) return null;
      if (typeof item.value !== "string" && typeof item.value !== "boolean") return null;
      if (typeof item.probability !== "number" || !Number.isFinite(item.probability)) return null;
      if (item.probability < 0 || item.probability > 1) return null;
      entries.push([String(item.value), item.probability]);
    }
  } else {
    if (!isPlainRecord(rawAnswer.probabilities)) return null;
    for (const [k, v] of Object.entries(rawAnswer.probabilities)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) return null;
      entries.push([k, v]);
    }
  }

  const expected = new Set(options);
  if (entries.length !== expected.size) return null;
  const seen = new Set<string>();
  let sum = 0;
  let chosenProb: number | undefined;
  for (const [key, prob] of entries) {
    if (!expected.has(key) || seen.has(key)) return null;
    seen.add(key);
    sum += prob;
    if (key === choiceStr) chosenProb = prob;
  }
  if (Math.abs(sum - 1) > PROBABILITY_TOLERANCE) return null;
  if (chosenProb === undefined) return null;
  if (entries.some(([, prob]) => prob > chosenProb!)) return null;

  return {
    choice: choiceStr,
    probabilities: Object.fromEntries(entries),
  };
}

export async function selectDecision(req: DecisionSelectRequest): Promise<DecisionSelectResult> {
  if (req.signal?.aborted) return { ok: false, code: "aborted" };
  const endpoint = resolveDecisionEndpoint(req.userId);
  if (!endpoint.ok) return endpoint;

  const { provider, url, key, model } = endpoint;
  const timeoutMs = Math.max(100, req.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const requestBody = JSON.stringify({
    model,
    ...(provider === "openrouter" ? { provider: { allow_fallbacks: false } } : {}),
    ...(provider === "openai"
      ? {
          input: req.prompt,
          questions: [{
            type: "choice",
            name: "access",
            instructions: req.system,
            choices: req.options.map((value) => ({ value, description: value })),
          }],
        }
      : {
          state: req.prompt,
          questions: {
            access: {
              type: "choice",
              instructions: req.system,
              criteria: Object.fromEntries(req.options.map((value) => [value, value])),
            },
          },
        }),
  });

  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(req.signal?.reason);
  if (req.signal) {
    if (req.signal.aborted) return { ok: false, code: "aborted" };
    req.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Decision API request timed out"));
  }, timeoutMs);

  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: requestBody,
      signal: controller.signal,
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, code: "http_error", status: res.status };
    }

    const rawText = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return { ok: false, code: "invalid_response" };
    }

    if (!isPlainRecord(parsed)) return { ok: false, code: "invalid_response" };
    const usage = parseUsage(parsed.usage);
    if (!usage) return { ok: false, code: "invalid_response" };

    let servedModel = model;
    if (parsed.model !== undefined) {
      if (typeof parsed.model !== "string" || !parsed.model.trim() || parsed.model.length > 200) {
        return { ok: false, code: "model_mismatch" };
      }
      servedModel = parsed.model.trim();
      if (!isServedModelMatch(provider, model, servedModel)) {
        return { ok: false, code: "model_mismatch" };
      }
    }

    let rawAnswer: unknown;
    if (provider === "openai") {
      const answers = parsed.answers;
      if (!Array.isArray(answers) || answers.length !== 1 || !isPlainRecord(answers[0]) || answers[0].name !== "access") {
        return { ok: false, code: "invalid_response" };
      }
      rawAnswer = answers[0];
    } else {
      const answers = parsed.answers;
      if (!isPlainRecord(answers) || Object.keys(answers).length !== 1) return { ok: false, code: "invalid_response" };
      rawAnswer = answers.access;
    }
    const answer = parseChoiceAnswer(provider, req.options, rawAnswer);
    if (!answer) return { ok: false, code: "invalid_response" };

    try {
      recordUsage({
        userId: req.userId,
        botId: null,
        threadId: null,
        source: "openai",
        model: servedModel,
        tokens: {
          input: usage.input,
          output: usage.output,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
        },
        cost: usage.cost,
      });
    } catch {
    }

    return { ok: true, ...answer, servedModel };
  } catch {
    if (req.signal?.aborted) return { ok: false, code: "aborted" };
    if (timedOut) return { ok: false, code: "timeout" };
    return { ok: false, code: "http_error" };
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener("abort", onAbort);
  }
}
