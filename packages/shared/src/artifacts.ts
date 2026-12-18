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
export type DashboardStatus = NonNullable<Extract<Dashboard["panels"][number], { type: "metric" }>["status"]>;
export type Calculator = z.infer<typeof calculatorSchema>;
export type ArtifactVersion = ArtifactRevision & { formatVersion: 1; source: string } & (
  | { kind: "markdown" | "html" | "svg" }
  | { kind: "dashboard"; data: Dashboard }
  | { kind: "calculator"; data: Calculator }
);

export type Expression = number | { field: string } | { op: "+" | "-" | "*" | "/"; left: Expression; right: Expression };

export function artifactValidationHint(error: z.ZodError, source: unknown): string {
  function describe(issue: z.core.$ZodIssue, input: unknown, prefix = ""): string {
    let path = prefix;
    for (const key of issue.path) {
      path += typeof key === "number" ? `[${key}]` : (path ? "." : "") + String(key);
      input = input && typeof input === "object" ? Reflect.get(input, key) : undefined;
    }
    const field = path || "source";
    switch (issue.code) {
      case "invalid_union": {
        if (path.endsWith(".type")) return field + " must be metric, bar, line, doughnut or table.";
        if (path.endsWith(".value")) return field + " must be a number or short text.";
        if (path.includes(".rows[")) {
          const badge = issue.errors.at(-1)?.[0];
          if (badge && input && typeof input === "object" && !Array.isArray(input)) return describe(badge, input, path);
          return field + " must be text, a number, a boolean, null or {value, status}.";
        }
        const rows = input && typeof input === "object" && "type" in input && input.type === "table" && ("columns" in input || "rows" in input);
        const nested = issue.errors[rows ? 1 : 0]?.[0];
        return nested ? describe(nested, input, path) : field + " has an invalid format.";
      }
      case "invalid_type": return field + " must be of type " + issue.expected + ".";
      case "invalid_value": return field + " must be one of " + issue.values.join(", ") + ".";
      case "unrecognized_keys": return field + " has unsupported fields. Remove extra keys.";
      case "too_small": return field + " requires at least " + issue.minimum + (issue.origin === "string" ? " characters." : issue.origin === "array" ? " items." : ".");
      case "too_big": return field + " allows at most " + issue.maximum + (issue.origin === "string" ? " characters." : issue.origin === "array" ? " items." : ".");
      case "custom": return field + " — " + issue.message;
      default: return field + " has an invalid format.";
    }
  }
  return error.issues.slice(0, 3).map((issue) => describe(issue, source)).join(" ");
}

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
