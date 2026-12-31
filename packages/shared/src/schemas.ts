import { z } from "zod";
import { ARTIFACT_BYTES, ARTIFACT_KINDS, ARTIFACT_PAGE_SIZE, ARTIFACT_RETENTION, ARTIFACT_TITLE, type Expression } from "./artifacts.ts";
import { MAX_APPROVAL_NOTE } from "./approvals.ts";
import { APPROVAL_LEVELS, BOT_COLORS, BOT_LIMITS, BOT_SHAPES } from "./bots.ts";
import { MCP_TRANSPORTS } from "./mcp.ts";
import { ROUTINE_LIMITS } from "./routines.ts";
import { SKILL_LIMITS } from "./skills.ts";
import { BOT_TEMPLATE_FORMAT } from "./templates.ts";

export const weatherLocationSchema = z.object({
  name: z.string().min(1).max(120),
  admin1: z.string().max(120).optional(),
  country: z.string().max(120).optional(),
  country_code: z.string().length(2),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

const degrees = z.number().min(-180).max(180);
const percent = z.number().min(0).max(100);
const speed = z.number().min(0).max(500);
const weatherCode = z.int().min(0).max(99);
const localTime = z.iso.datetime({ local: true, precision: -1 });
export const weatherResponseSchema = z.object({
  current: z.object({
    time: localTime,
    is_day: z.union([z.literal(0), z.literal(1)]),
    weather_code: weatherCode,
    temperature_2m: degrees,
    relative_humidity_2m: percent,
    wind_speed_10m: speed,
    wind_direction_10m: z.number().min(0).max(360),
  }),
  daily: z.object({
    time: z.array(z.iso.date()).length(6),
    sunrise: z.array(localTime.nullable()).optional(),
    sunset: z.array(localTime.nullable()).optional(),
    weather_code: z.array(weatherCode).length(6),
    temperature_2m_max: z.array(degrees).length(6),
    temperature_2m_min: z.array(degrees).length(6),
  }),
  hourly: z.object({
    time: z.array(z.string()).length(144),
    temperature_2m: z.array(degrees).length(144),
    precipitation_probability: z.array(percent).length(144),
    wind_speed_10m: z.array(speed).length(144),
  }),
});

export const securitySettingsPatchSchema = z.strictObject({ mailPrivacy: z.boolean().optional(), hideHiddenEmailText: z.boolean().optional() })
  .refine((settings) => settings.mailPrivacy !== undefined || settings.hideHiddenEmailText !== undefined);

const botFields = z.object({
  name: z.string().trim().min(1).max(BOT_LIMITS.name),

  title: z.string().trim().max(BOT_LIMITS.title),

  description: z.string().trim().max(BOT_LIMITS.description),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).transform((color) => {
    switch (color.toUpperCase()) {
      case "#0B8EC8": return "#2F6FD6";
      case "#D8620F": return "#E04E0A";
      default: return color;
    }
  }),
  shape: z.enum(BOT_SHAPES),
  approval: z.enum(APPROVAL_LEVELS),

  notify: z.boolean(),
});

export const botInputSchema = botFields.extend({
  title: botFields.shape.title.default(""),
  description: botFields.shape.description.default(""),
  color: botFields.shape.color.default(BOT_COLORS[0]),
  shape: botFields.shape.shape.default("cog"),
  approval: botFields.shape.approval.default("auto"),
  notify: botFields.shape.notify.default(true),
});

/**
 * A change to some of a bot's fields; the rest stay as they are. Not
 * `botInputSchema.partial()`: with zod 4 that fills every missing field
 * with its default, so pinning a bot would have made it forget its job.
 */
export const botPatchSchema = botFields.partial();

const editedList = z.array(z.string().trim().min(3).max(320)).max(50);

export const emailEditSchema = z.object({
  to: editedList,
  cc: editedList,
  bcc: editedList,
  subject: z.string().max(998),
  body: z.string().max(100_000),
});

export const approvalDecisionSchema = z.object({
  decision: z.enum(["allow", "deny", "always"]),
  /** On a draft's card: send it rather than leave it saved. */
  send: z.boolean().optional(),
  edit: emailEditSchema.optional(),
  /** With a deny: what to change, told to the bot. */
  note: z.string().trim().min(1).max(MAX_APPROVAL_NOTE).optional(),
});

const routineFields = z.object({
  name: z.string().trim().min(1).max(ROUTINE_LIMITS.name),
  cron: z.string().trim().min(9).max(ROUTINE_LIMITS.cron),
  timezone: z.string().trim().min(1).max(64),
  prompt: z.string().trim().min(1).max(ROUTINE_LIMITS.prompt),
  enabled: z.boolean(),
  watch: z.boolean(),

  skillId: z.string().trim().min(1).max(40).nullable(),
});
export const routineInputSchema = routineFields.extend({
  timezone: routineFields.shape.timezone.default("UTC"),
  enabled: routineFields.shape.enabled.default(true),
  watch: routineFields.shape.watch.default(false),
  skillId: routineFields.shape.skillId.default(null),
});

export const routinePatchSchema = routineFields.omit({ timezone: true }).partial().strict()
  .refine((patch) => Object.keys(patch).length > 0);

const newRoutine = routineInputSchema.omit({ timezone: true, cron: true }).strict();
export const routineCreateSchema = z.union([
  newRoutine.extend({ cron: routineFields.shape.cron, once: z.boolean().default(false) }),
  newRoutine.extend({
    trigger: z.strictObject({
      toolkit: z.string().trim().min(1).max(100),
      slug: z.string().trim().min(1).max(200),
      config: z.record(z.string(), z.json()).default({}),
    }),
  }),
]);

export const botTemplateSchema = z.object({
  format: z.literal(BOT_TEMPLATE_FORMAT),
  name: botFields.shape.name,
  title: botFields.shape.title.default(""),
  description: botFields.shape.description.default(""),
  color: botFields.shape.color.default(BOT_COLORS[0]),
  // A template from an older Gond may name a shape since retired; it comes in wearing the cog rather than being refused.
  shape: botFields.shape.shape.catch("cog"),
  approval: botFields.shape.approval.default("auto"),
  routines: z
    .array(z.object({ name: routineFields.shape.name, cron: routineFields.shape.cron, prompt: routineFields.shape.prompt, watch: z.boolean().default(false), skill: z.string().trim().max(80).nullable().default(null) }))
    .max(20)
    .default([]),
});

export const oidcPatchSchema = z.object({
  enabled: z.boolean().optional(),
  name: z.string().trim().min(1).max(40).optional(),
  issuer: z.string().trim().url().max(500).optional(),
  clientId: z.string().trim().max(500).optional(),
  clientSecret: z.string().max(2000).optional(),
  scopes: z.string().trim().max(200).optional(),
});

export const providerInputSchema = z.object({
  baseUrl: z
    .string()
    .trim()
    .max(500)
    .refine((value) => /^https?:\/\/[^\s/]+/i.test(value), "The URL starts with http:// or https://"),

  apiKey: z.string().trim().min(8, "That key looks too short").max(8_000).optional(),
});

const skillFields = z.object({
  name: z.string().trim().min(1).max(SKILL_LIMITS.name),

  description: z.string().trim().max(SKILL_LIMITS.description),

  instructions: z.string().trim().min(1).max(SKILL_LIMITS.instructions),
});
export const skillInputSchema = skillFields.extend({ description: skillFields.shape.description.default("") });

export const skillPatchSchema = skillFields.partial();

export const mcpServerInputSchema = z.object({
  name: z.string().trim().min(1).max(40).regex(/^[a-z0-9][a-z0-9_-]*$/i, "Letters, digits, dashes and underscores"),
  transport: z.enum(MCP_TRANSPORTS),

  url: z.string().trim().url().max(500).optional(),

  headers: z.record(z.string().max(100), z.string().max(4000)).default({}),

  command: z.string().trim().max(500).optional(),
  args: z.array(z.string().max(500)).max(50).default([]),
  env: z.record(z.string().max(100), z.string().max(4000)).default({}),
  enabled: z.boolean().default(true),

  oauthRedirect: z.enum(["app", "localhost"]).optional(),
});

const artifactTitle = z.string().trim().min(1).max(ARTIFACT_TITLE).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const artifactId = z.string().regex(/^art-[a-zA-Z0-9]{12}$/);
const revision = z.int().positive();
const source = z.string().max(ARTIFACT_BYTES).refine((s) => !!s.trim() && !s.includes("\0") && new TextEncoder().encode(s).length <= ARTIFACT_BYTES,
  "Supply nonempty source up to 16 KiB without null characters.");
export const artifactKindSchema = z.enum(ARTIFACT_KINDS);
export const artifactRefSchema = z.strictObject({ id: artifactId, kind: artifactKindSchema, title: artifactTitle, revision, removed: z.literal(true).optional() });
export const createArtifactSchema = z.strictObject({ kind: artifactKindSchema, title: artifactTitle, source });
export const readArtifactSchema = z.strictObject({ id: artifactId, revision: revision.optional() });
export const updateArtifactSchema = z.strictObject({ id: artifactId, baseRevision: revision, title: artifactTitle.optional(), source });
export const restoreArtifactSchema = z.strictObject({ revision, baseRevision: revision, requestId: z.uuid() });
export const deleteArtifactSchema = z.strictObject({ baseRevision: revision });
export const artifactRetentionSchema = z.strictObject({ keepDays: z.literal(ARTIFACT_RETENTION) });
const artifactThreadId = z.string().min(1).max(128);
export const artifactFiltersSchema = z.strictObject({
  threadId: artifactThreadId.optional(),
  kind: artifactKindSchema.optional(),
  q: z.string().trim().max(ARTIFACT_TITLE).optional(),
  age: z.enum(["30", "60", "90"]).optional(),
  limit: z.coerce.number().int().min(1).max(ARTIFACT_PAGE_SIZE).default(ARTIFACT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).max(1_000_000_000).default(0),
});
export const bulkDeleteArtifactsSchema = z.strictObject({
  items: z.array(z.strictObject({ id: artifactId, threadId: artifactThreadId, baseRevision: revision })).min(1).max(ARTIFACT_PAGE_SIZE)
    .refine((items) => new Set(items.map((item) => item.id)).size === items.length),
});
export type ArtifactFilters = z.infer<typeof artifactFiltersSchema>;
export type ArtifactDeletion = z.infer<typeof bulkDeleteArtifactsSchema>["items"][number];

const label = z.string().trim().min(1).max(80);
const amount = z.number().min(-1e15).max(1e15);
const format = z.enum(["number", "currency", "percent"]).default("number");
const chartPanel = z.strictObject({
  type: z.enum(["bar", "line", "doughnut", "table"]),
  title: label,
  format,
  labels: z.array(label).min(1).max(1000),
  series: z.array(z.strictObject({ label, values: z.array(amount).min(1).max(1000) })).min(1).max(6),
});
const status = z.enum(["success", "warning", "error", "info", "neutral"]);
const calendarDate = z.iso.date();
const metricPanel = z.strictObject({
  type: z.literal("metric"), title: label, note: label.optional(),
  value: z.union([amount, label]), status: status.optional(),
  format: z.enum(["number", "currency", "percent", "text", "date"]).optional(),
}).superRefine(({ value, format }, ctx) => {
  if (!format) return;
  if (format === "date") {
    if (!calendarDate.safeParse(value).success) ctx.addIssue({ code: "custom", path: ["value"], message: "Use YYYY-MM-DD for date format or omit format for plain text." });
  } else if ((format === "text") !== (typeof value === "string")) {
    ctx.addIssue({ code: "custom", path: ["format"], message: "Use a numeric format for numbers or omit format for text." });
  }
}).transform((metric) => ({
  ...metric,
  format: metric.format ?? (typeof metric.value === "number" ? "number" : calendarDate.safeParse(metric.value).success ? "date" : "text"),
} as const));
const cell = z.union([z.string().max(240), amount, z.boolean(), z.null(), z.strictObject({ value: label, status })]);
const rowTable = z.strictObject({
  type: z.literal("table"), title: label,
  columns: z.array(label).min(1).max(12),
  rows: z.array(z.array(cell).min(1).max(12)).min(1).max(1000),
});
const dashboardPanel = z.union([z.discriminatedUnion("type", [metricPanel, chartPanel]), rowTable]);
export const dashboardSchema = z.strictObject({
  description: z.string().max(240).optional(),
  panels: z.array(dashboardPanel).min(1).max(8),
}).superRefine(({ panels }, ctx) => {
  let count = 0;
  for (const [index, p] of panels.entries()) {
    if (p.type === "metric") continue;
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path: ["panels", index, ...path], message });
    if ("rows" in p) {
      if (new Set(p.columns).size !== p.columns.length) issue(["columns"], "Use unique column names.");
      const bad = p.rows.findIndex((row) => row.length !== p.columns.length);
      if (bad !== -1) issue(["rows", bad], "Supply one cell per column. Use null for missing data.");
      count += p.rows.length * p.columns.length;
      continue;
    }
    const bad = p.series.findIndex((s) => s.values.length !== p.labels.length);
    if (bad !== -1) issue(["series", bad, "values"], "Supply one number per label.");
    if (new Set(p.series.map((s) => s.label)).size !== p.series.length) issue(["series"], "Use unique series names.");
    if (p.type === "doughnut" && (p.series.length !== 1 || p.series[0].values.some((v) => v < 0))) issue(["series"], "Use one series of non-negative numbers for a doughnut.");
    count += p.labels.length * p.series.length;
  }
  if (count > 1000) ctx.addIssue({ code: "custom", path: ["panels"], message: "Use at most 1000 chart points and table cells combined." });
});

const fieldName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/);
const calculatorInput = z.strictObject({
  id: fieldName, label, value: amount, min: amount.optional(), max: amount.optional(), unit: z.string().max(16).optional(),
}).refine((i) => (i.min ?? -Infinity) <= i.value && i.value <= (i.max ?? Infinity));

function validExpression(value: unknown, depth = 0): value is Expression {
  if (depth > 10) return false;
  if (typeof value === "number") return amount.safeParse(value).success;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if ("field" in value) return keys.length === 1 && fieldName.safeParse(value.field).success;
  return keys.length === 3 && "op" in value && typeof value.op === "string" && ["+", "-", "*", "/"].includes(value.op)
    && "left" in value && validExpression(value.left, depth + 1) && "right" in value && validExpression(value.right, depth + 1);
}

export const calculatorSchema = z.strictObject({
  description: z.string().max(240).optional(),
  inputs: z.array(calculatorInput).min(1).max(12),
  outputs: z.array(z.strictObject({ label, format, expression: z.custom<Expression>((v) => validExpression(v)) })).min(1).max(8),
}).refine(({ inputs, outputs }) => {
  const ids = new Set(inputs.map((i) => i.id));
  const known = (v: Expression): boolean => typeof v === "number" || ("field" in v ? ids.has(v.field) : known(v.left) && known(v.right));
  return ids.size === inputs.length && outputs.every((o) => validExpression(o.expression) && known(o.expression));
});
