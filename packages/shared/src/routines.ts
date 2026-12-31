import { Cron } from "croner";
import type { z } from "zod";
import type { routineCreateSchema, routineInputSchema, routinePatchSchema } from "./schemas.ts";

export const ROUTINE_LIMITS = { name: 80, prompt: 4000, cron: 100 } as const;

export type RoutineOutcome = "done" | "quiet" | "failed" | "account" | "unchanged" | "interrupted" | "overlap";

export type RoutineRun = {
  at: string;
  outcome: RoutineOutcome | "queued" | "running" | "waiting";
  messageId: string | null;
  preview: string | null;
};

export type RoutineHistory = {
  active: RoutineRun[];
  runs: RoutineRun[];
  before: string | null;
};

export type Routine = {
  id: string;
  botId: string;
  name: string;

  cron: string;
  timezone: string;

  prompt: string;
  enabled: boolean;
  /** A watch checks for a change and speaks up only when there is one worth telling; its runs show as "<bot> noticed". */
  watch: boolean;
  /** A reminder: it runs the next time its cron matches, then removes itself. */
  once: boolean;
  /** What starts it instead of its cron, which is then empty: an event in one of the person's connected apps. */
  trigger: RoutineTrigger | null;
  skillId: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
  failures: number;
  retryAt: string | null;
  createdAt: string;
  updatedAt: string;
};
/** An event in a connected app that runs a routine the moment it happens (Composio's triggers). */
export type RoutineTrigger = {
  toolkit: string;
  slug: string;
  name: string;
  config: Record<string, unknown>;
};

export type RoutineInput = z.infer<typeof routineInputSchema>;
export type RoutinePatch = z.infer<typeof routinePatchSchema>;
export type RoutineCreate = z.input<typeof routineCreateSchema>;
export type RoutineEvent = Pick<RoutineTrigger, "slug" | "name" | "config"> & { description: string };

export function nextRun(cron: string, timezone: string, from = new Date()): Date | null {
  const job = new Cron(cron, { timezone, paused: true });
  const next = job.nextRun(from);
  job.stop();
  return next;
}

export function previewSchedule(cron: string, timezone: string): Date | null {
  if (cron.trim().split(/\s+/).length !== 5) return null;
  try {
    return nextRun(cron.trim(), timezone);
  } catch {
    return null;
  }
}
