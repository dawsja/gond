import type { z } from "zod";
import type { securitySettingsPatchSchema } from "./schemas.ts";

export const CHECKER_MODES = ["selected", "decision", "llm"] as const;
export type CheckerMode = (typeof CHECKER_MODES)[number];

export const SECURITY_STRICTNESS = ["balanced", "strict", "off"] as const;
export type SecurityStrictness = (typeof SECURITY_STRICTNESS)[number];

export const SECURITY_EVENT_CATEGORIES = ["action_check", "mail_privacy", "taint_escalation", "memory_guard", "ssrf_block"] as const;
export type SecurityEventCategory = (typeof SECURITY_EVENT_CATEGORIES)[number];

export const SECURITY_EVENT_VERDICTS = ["allowed", "confirm", "blocked", "withheld"] as const;
export type SecurityEventVerdict = (typeof SECURITY_EVENT_VERDICTS)[number];

export type SecuritySettings = {
  checkerMode: CheckerMode;
  checkerModel: string | null;
  strictness: SecurityStrictness;
  mailPrivacy: boolean;
  memoryGuard: boolean;
  observerTriggers: boolean;
  allowPrivateNetworkHosts: string[];
  updatedAt: string | null;
};

export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = {
  checkerMode: "selected",
  checkerModel: null,
  strictness: "balanced",
  mailPrivacy: true,
  memoryGuard: true,
  observerTriggers: true,
  allowPrivateNetworkHosts: [],
  updatedAt: null,
};

export type SecurityEvent = {
  id: string;
  botId: string | null;
  threadId: string | null;
  category: SecurityEventCategory;
  tool: string | null;
  source: string | null;
  verdict: SecurityEventVerdict;
  reason: string;
  basis: string | null;
  createdAt: string;
};

export type SecuritySettingsPatch = z.infer<typeof securitySettingsPatchSchema>;

function isValidIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isValidIpv6(value: string): boolean {
  if (!value.includes(":") || value.length > 45) return false;
  if (!/^[0-9a-fA-F:.]+$/.test(value)) return false;
  if (value.split("::").length > 2) return false;
  const groups = value.split(":");
  if (groups.length < 3 || groups.length > 8) return false;
  return groups.every((group) => group === "" || /^[0-9a-fA-F]{1,4}$/.test(group) || isValidIpv4(group));
}

const HOSTNAME_ENTRY = /^(?:\*\.)?[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

export function isValidPrivateHostEntry(raw: string): boolean {
  const value = raw.trim();
  if (!value || value.length > 253 || /[\s\0/?#@]/.test(value.replace(/\/(?=\d+$)/, ""))) return false;
  if (value.includes("/")) {
    const parts = value.split("/");
    if (parts.length !== 2) return false;
    const [addr, prefix] = parts;
    if (!addr || !prefix || !/^(?:0|[1-9]\d{0,2})$/.test(prefix)) return false;
    const bits = Number(prefix);
    if (isValidIpv4(addr)) return bits >= 0 && bits <= 32;
    if (isValidIpv6(addr)) return bits >= 0 && bits <= 128;
    return false;
  }
  return isValidIpv4(value) || isValidIpv6(value) || HOSTNAME_ENTRY.test(value);
}
