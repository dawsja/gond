import { ensureDatabase } from "./db/init.ts";

export type TurnTaint = {
  sources: Set<string>;
  flagged: boolean;
};

export type EffectiveTaint = {
  tainted: boolean;
  sources: string[];
};

const MAX_TAINT_SOURCES = 64;

const turnTaints = new WeakMap<AbortSignal, TurnTaint>();

function normalizeSource(source: string): string {
  const cleaned = source.trim().slice(0, 120);
  return cleaned || "external";
}

function parseSourcesJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return [];
  }
}

function readThreadTaint(threadId: string): EffectiveTaint {
  const db = ensureDatabase();
  try {
    const row = db
      .query("SELECT session_tainted, taint_sources FROM gond_threads WHERE id = ?")
      .get(threadId) as { session_tainted: number | null; taint_sources: string | null } | null;
    if (!row) return { tainted: false, sources: [] };
    const sources = parseSourcesJson(row.taint_sources);
    return { tainted: row.session_tainted === 1 || sources.length > 0, sources };
  } catch (error) {
    if (error instanceof Error && /no such column/i.test(error.message)) {
      return { tainted: false, sources: [] };
    }
    throw error;
  }
}

function persistThreadTaint(threadId: string, source: string): void {
  const db = ensureDatabase();
  try {
    const current = readThreadTaint(threadId);
    const merged = [...new Set([...current.sources, source])].slice(-MAX_TAINT_SOURCES);
    db.query("UPDATE gond_threads SET session_tainted = 1, taint_sources = ? WHERE id = ?").run(
      JSON.stringify(merged),
      threadId,
    );
  } catch (error) {
    if (error instanceof Error && /no such column/i.test(error.message)) return;
    throw error;
  }
}

export function initTurnTaint(signal: AbortSignal, initialSources?: Iterable<string>): TurnTaint {
  let state = turnTaints.get(signal);
  if (!state) {
    state = { sources: new Set<string>(), flagged: false };
    turnTaints.set(signal, state);
  }
  if (initialSources) {
    for (const raw of initialSources) {
      const source = normalizeSource(raw);
      state.sources.add(source);
      state.flagged = true;
    }
  }
  return state;
}

export function markTurnTaint(signal: AbortSignal | undefined, source: string, threadId?: string): void {
  const cleanSource = normalizeSource(source);
  if (signal) {
    const state = initTurnTaint(signal);
    state.sources.add(cleanSource);
    state.flagged = true;
  }
  if (threadId) {
    persistThreadTaint(threadId, cleanSource);
  }
}

export function getTurnTaint(signal: AbortSignal | undefined): TurnTaint | null {
  if (!signal) return null;
  return turnTaints.get(signal) ?? null;
}

export function getEffectiveTaint(signal: AbortSignal | undefined, threadId?: string | null): EffectiveTaint {
  const sources = new Set<string>();
  let tainted = false;
  const turn = getTurnTaint(signal);
  if (turn) {
    if (turn.flagged || turn.sources.size > 0) tainted = true;
    for (const src of turn.sources) sources.add(src);
  }
  if (threadId) {
    const persisted = readThreadTaint(threadId);
    if (persisted.tainted) tainted = true;
    for (const src of persisted.sources) sources.add(src);
  }
  return { tainted, sources: [...sources] };
}
