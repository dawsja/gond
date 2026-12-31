export type EngineStatus = {
  status: "ok" | "missing" | "unauthenticated" | "error" | "no-box";
  detail: string;
  email?: string | null;
};

export type BoxStatus = {
  configured: boolean;
  reachable: boolean;

  updating: boolean;

  claude: EngineStatus;
  codex?: EngineStatus;

  composio: { configured: boolean; connected: number };

  agents: { id: string; running: boolean; busy: boolean }[];

  versions: { node: string | null; bun: string | null; claude: string | null; codex?: string | null } | null;
  /**
   * The admin's alone: how full the computer is and what each person's (and profile's) bots use of it, in bytes.
   * `disk` per person is measured now and then (`diskAt`); `memory` per person is null when the box can't tell.
   */
  health?: {
    disk: { total: number; free: number };
    memory: { total: number; used: number };
    load: number[];
    cpus: number;
    people: { id: string; name: string; bots: number; screens: number; browsers: number; memory: number | null; disk: number | null }[];
    diskAt: string | null;
    at: string;
  };
};

export type BoxUpdatePhase = "idle" | "pausing" | "pulling" | "restarting" | "resetting" | "patching" | "resuming" | "done" | "failed";

export const BOX_UPDATE_PHASE_LABELS: Record<BoxUpdatePhase, string> = {
  idle: "Up to date as far as we know",
  pausing: "Pausing the computer",
  pulling: "Pulling the newest image",
  restarting: "Restarting on the new image",
  resetting: "Wiping the computer and rebuilding it",
  patching: "Patching Debian and Bun",
  resuming: "Bringing the computer back",
  done: "Updated",
  failed: "Update failed",
};

export type ServerUpdatePhase = "idle" | "pulling" | "computer" | "web" | "server" | "done" | "failed";

export type ServerUpdate = {
  /** The version this server runs, "dev" when it wasn't built by a release. */
  current: string;
  latest: string | null;
  available: boolean;
  notes: string[];
  blocked: string | null;
  phase: ServerUpdatePhase;
  error: string | null;
  /** The last try stopped because the database couldn't be backed up first; the admin may go on without one. */
  backupFailed: boolean;
};

export function newerVersion(a: string, b: string): boolean {
  const parse = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim())?.slice(1).map(Number) ?? null;
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

export type BoxUpdate = {
  phase: BoxUpdatePhase;
  startedAt: string | null;
  finishedAt: string | null;
  log: string[];
  error: string | null;

  pulled: boolean;

  patched: boolean;

  kind: "update" | "reset";
};
