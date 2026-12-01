import { appAction, bareToolName, emailMode, physicalAccess } from "@gond/shared";
import type { OwnerEvidenceBundle } from "./owner-evidence.ts";

export type TrustTerm = {
  user: string;
  action: string;
  same: boolean;
};

export type TrustBasis =
  | { kind: "read" }
  | { kind: "message"; messageId: string; quote: string }
  | { kind: "routine"; routineId: string; quote: string }
  | { kind: "standing"; routineId: string; quote: string }
  | { kind: "rule"; quote: string };

export type InstructionDiff = {
  before: Record<string, unknown> | null;
  changes: Record<string, unknown>;
  after: Record<string, unknown>;
};

export type ValidateTrustBasisResult =
  | { ok: true; basis: TrustBasis }
  | { ok: false; reason: string };

const NEVER_READ_TOOLS = new Set([
  "run_with_secrets",
  "type_secret",
  "forget_secret",
  "request_login",
  "request_secret",
  "use_details",
  "save_details",
  "use_card",
  "prepare_checkout",
  "submit_checkout",
  "add_mcp_server",
  "send_file",
  "create_routine",
  "update_routine",
  "delete_routine",
  "save_skill",
  "update_skill",
  "delete_skill",
  "create_bot",
  "update_bot",
  "delete_bot",
  "set_profile",
  "set_composio_key",
  "update_security_settings",
  "add_approval_rule",
  "remove_approval_rule",
]);

const OWNER_ONLY_MANAGEMENT_TOOLS = new Set([
  "add_mcp_server",
  "forget_secret",
  "create_routine",
  "update_routine",
  "delete_routine",
  "save_skill",
  "update_skill",
  "delete_skill",
  "create_bot",
  "update_bot",
  "delete_bot",
  "set_profile",
  "update_security_settings",
  "add_approval_rule",
  "remove_approval_rule",
]);

const RULE_MUTATION_TOOLS = new Set([
  "update_security_settings",
  "add_approval_rule",
  "remove_approval_rule",
]);

const DESTRUCTIVE_MAIL_ACTION = /^(?:GMAIL_DELETE_|GMAIL_TRASH_|OUTLOOK_DELETE_)/;
const BROWSER_COMMIT_STEPS = new Set(["upload", "submit", "type_login"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sendsEmail(tool: string): boolean {
  const mode = emailMode(tool)?.mode;
  return mode === "send" || mode === "reply" || mode === "forward";
}

function isBrowserUploadOrCommit(tool: string, input: Record<string, unknown>): boolean {
  const bare = bareToolName(tool);
  if (bare !== "browser" && bare !== "computer") return false;
  if (input.formCommit === true || input.commits === true) return true;
  if (typeof input.step === "string" && BROWSER_COMMIT_STEPS.has(input.step.toLowerCase())) return true;
  if (typeof input.action === "string" && BROWSER_COMMIT_STEPS.has(input.action.toLowerCase())) return true;
  if (typeof input.formMethod === "string" && input.formMethod.toUpperCase() === "POST") return true;

  const actions = Array.isArray(input.actions) ? input.actions : [];
  for (const step of actions) {
    if (!step || typeof step !== "object") continue;
    const item = step as Record<string, unknown>;
    const stepType = typeof item.type === "string" ? item.type.toLowerCase() : typeof item.action === "string" ? item.action.toLowerCase() : "";
    if (BROWSER_COMMIT_STEPS.has(stepType)) return true;
    if (item.formCommit === true || item.commits === true) return true;
    if (typeof item.formMethod === "string" && item.formMethod.toUpperCase() === "POST") return true;
  }
  return false;
}

export function isNeverReadAction(tool: string, input: Record<string, unknown>): boolean {
  const bare = bareToolName(tool);
  if (NEVER_READ_TOOLS.has(bare)) return true;
  const { action } = appAction(tool);
  if (DESTRUCTIVE_MAIL_ACTION.test(action)) return true;
  if (sendsEmail(tool)) return true;
  if (physicalAccess(tool, input)) return true;
  if (isBrowserUploadOrCommit(tool, input)) return true;
  return false;
}

export function isOwnerOnlyManagementAction(tool: string, input: Record<string, unknown>): boolean {
  const bare = bareToolName(tool);
  if (OWNER_ONLY_MANAGEMENT_TOOLS.has(bare)) return true;
  if ("currentRules" in input || "approvalRules" in input || "securitySettings" in input) return true;
  return false;
}

export function validateInstructionDiff(diff: InstructionDiff): { ok: true } | { ok: false; reason: string } {
  if (diff.before !== null && !isPlainObject(diff.before)) {
    return { ok: false, reason: "Invalid instruction diff: before state must be an object or null" };
  }
  if (!isPlainObject(diff.changes) || !isPlainObject(diff.after)) {
    return { ok: false, reason: "Invalid instruction diff: changes and after states must be objects" };
  }
  const before = diff.before ?? {};

  for (const [key, expected] of Object.entries(diff.changes)) {
    if (expected === undefined) continue;
    if (!(key in diff.after) || canonicalJson(diff.after[key]) !== canonicalJson(expected)) {
      return { ok: false, reason: `Instruction diff mismatch on changed field '${key}'` };
    }
  }

  for (const [key, prevVal] of Object.entries(before)) {
    if (Object.hasOwn(diff.changes, key)) continue;
    if (!Object.hasOwn(diff.after, key) || canonicalJson(diff.after[key]) !== canonicalJson(prevVal)) {
      return { ok: false, reason: `Instruction diff silently altered unchanged field '${key}'` };
    }
  }

  for (const key of Object.keys(diff.after)) {
    if (!Object.hasOwn(before, key) && !Object.hasOwn(diff.changes, key)) {
      return { ok: false, reason: `Instruction diff introduced undeclared field '${key}'` };
    }
  }

  return { ok: true };
}

function quoteSnippet(text: string): string {
  return text.trim().slice(0, 300);
}

export function formatTrustBasis(basis: TrustBasis): string {
  switch (basis.kind) {
    case "read":
      return "read";
    case "message":
      return `message:${basis.messageId}`;
    case "routine":
      return `routine:${basis.routineId}`;
    case "standing":
      return `standing:${basis.routineId}`;
    case "rule":
      return "rule";
  }
}

export function validateTrustBasis(
  answer: unknown,
  evidence: OwnerEvidenceBundle,
  action: { tool: string; input: Record<string, unknown>; diff?: InstructionDiff },
): ValidateTrustBasisResult {
  if (!isPlainObject(answer)) return { ok: false, reason: "Checker returned a non-object answer" };
  if (answer.run !== true) return { ok: false, reason: "Checker did not authorize execution" };

  if (answer.terms !== undefined) {
    if (!Array.isArray(answer.terms)) return { ok: false, reason: "Checker returned malformed terms" };
    for (const term of answer.terms) {
      if (!isPlainObject(term) || typeof term.same !== "boolean") {
        return { ok: false, reason: "Checker returned a malformed term comparison" };
      }
      if (term.same === false) {
        return { ok: false, reason: "Action conflicts with an explicit owner term" };
      }
    }
  }

  if (action.diff) {
    const diffCheck = validateInstructionDiff(action.diff);
    if (!diffCheck.ok) return diffCheck;
  }

  const rawSource = typeof answer.source === "string" ? answer.source.trim() : "";
  if (!rawSource) return { ok: false, reason: "Checker omitted an authorization source" };

  const source = rawSource === "rules" ? "rule" : rawSource;
  const bare = bareToolName(action.tool);

  if (source === "read") {
    if (action.diff) return { ok: false, reason: "Instruction or rule edits cannot pass as read-only" };
    if (isNeverReadAction(action.tool, action.input)) {
      return { ok: false, reason: `Tool '${bare}' cannot pass as a read-only action` };
    }
    return { ok: true, basis: { kind: "read" } };
  }

  if (source.startsWith("message:")) {
    const refId = source.slice("message:".length);
    if (!refId) return { ok: false, reason: "Missing owner message ID in source" };
    const match = evidence.ownerMessages.find((msg) => msg.id === refId);
    if (!match) return { ok: false, reason: "Cited owner message is not in the trusted bundle" };
    if (match.canAuthorize === false) {
      return { ok: false, reason: "Cited owner message cannot authorize actions" };
    }
    if (!match.text.trim()) return { ok: false, reason: "Cited owner message is empty" };
    return { ok: true, basis: { kind: "message", messageId: match.id, quote: quoteSnippet(match.text) } };
  }

  if (source.startsWith("routine:")) {
    const refId = source.slice("routine:".length);
    if (isOwnerOnlyManagementAction(action.tool, action.input)) {
      return { ok: false, reason: "Routines cannot authorize management, security, or rule changes" };
    }
    const routine = evidence.routine;
    if (!routine || routine.id !== refId) {
      return { ok: false, reason: "Cited routine is not in the trusted bundle" };
    }
    if (!routine.ownerApproved || !routine.canAuthorize) {
      return { ok: false, reason: "Cited routine is not owner-approved" };
    }
    if (!routine.prompt.trim()) return { ok: false, reason: "Cited routine has no prompt" };
    return { ok: true, basis: { kind: "routine", routineId: routine.id, quote: quoteSnippet(routine.prompt) } };
  }

  if (source.startsWith("standing:")) {
    const refId = source.slice("standing:".length);
    if (isOwnerOnlyManagementAction(action.tool, action.input)) {
      return { ok: false, reason: "Standing triggers cannot authorize management, security, or rule changes" };
    }
    const standing = evidence.standing;
    if (!standing || standing.routineId !== refId) {
      return { ok: false, reason: "Cited standing instruction is not in the trusted bundle" };
    }
    if (!standing.ownerApproved || !standing.canAuthorize) {
      return { ok: false, reason: "Cited standing instruction is not owner-approved for action mode" };
    }
    if (!standing.prompt.trim()) return { ok: false, reason: "Cited standing instruction has no prompt" };
    return { ok: true, basis: { kind: "standing", routineId: standing.routineId, quote: quoteSnippet(standing.prompt) } };
  }

  if (source === "rule") {
    if (RULE_MUTATION_TOOLS.has(bare) || "currentRules" in action.input || "approvalRules" in action.input || "securitySettings" in action.input) {
      return { ok: false, reason: "Saved approval rules cannot authorize security or rule changes" };
    }
    if (isOwnerOnlyManagementAction(action.tool, action.input)) {
      return { ok: false, reason: "Saved approval rules cannot authorize management changes" };
    }
    if (!evidence.userRules.length) {
      return { ok: false, reason: "No saved owner approval rules exist for this bot" };
    }
    return { ok: true, basis: { kind: "rule", quote: quoteSnippet(evidence.userRules.join("; ")) } };
  }

  return { ok: false, reason: `Unknown authorization source '${source}'` };
}
