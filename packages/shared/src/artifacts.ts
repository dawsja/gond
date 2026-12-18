import type { z } from "zod";
import type { calculatorSchema, dashboardSchema } from "./schemas.ts";

export const ARTIFACT_KINDS = ["markdown", "html", "svg", "dashboard", "calculator"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
export const ARTIFACT_BYTES = 16 * 1024;
export const ARTIFACT_QUOTA = 25 * 1024 * 1024;
export const ARTIFACT_TITLE = 100;
export const ARTIFACT_RETENTION = [0, 30, 60, 90] as const;
export type ArtifactRetention = (typeof ARTIFACT_RETENTION)[number];
export const ARTIFACT_PAGE_SIZE = 50;

export type ArtifactRef = { id: string; kind: ArtifactKind; title: string; revision: number; removed?: true };
export type ArtifactSummary = ArtifactRef & {
  threadId: string;
  chat: string;
  messageId: string | null;
  updatedAt: string;
  bytes: number;
};
export type ArtifactLibrary = {
  items: ArtifactSummary[];
  total: number;
  usage: { artifacts: number; chats: number; bytes: number; quota: number };
  keepDays: ArtifactRetention;
};
export type ArtifactRevision = ArtifactRef & { author: string; messageId: string | null; createdAt: string; restoredFrom: number | null };
export type ArtifactHistory = { writesEnabled: boolean; latest: number; versions: ArtifactRevision[]; before: number | null };
export type Dashboard = z.infer<typeof dashboardSchema>;
export type Calculator = z.infer<typeof calculatorSchema>;
export type ArtifactVersion = ArtifactRevision & { formatVersion: 1; source: string } & (
  | { kind: "markdown" | "html" | "svg" }
  | { kind: "dashboard"; data: Dashboard }
  | { kind: "calculator"; data: Calculator }
);

export type Expression = number | { field: string } | { op: "+" | "-" | "*" | "/"; left: Expression; right: Expression };

export function calculate(expression: Expression, values: ReadonlyMap<string, number>): number | null {
  if (typeof expression === "number") return Number.isFinite(expression) ? expression : null;
  if ("field" in expression) {
    const n = values.get(expression.field);
    return n !== undefined && Number.isFinite(n) ? n : null;
  }
  const a = calculate(expression.left, values);
  const b = calculate(expression.right, values);
  if (a === null || b === null) return null;
  const result = expression.op === "+" ? a + b : expression.op === "-" ? a - b : expression.op === "*" ? a * b : a / b;
  return Number.isFinite(result) ? result : null;
}
