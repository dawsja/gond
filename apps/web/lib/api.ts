"use client";

import type { SecurityEvent, SecuritySettings, SecuritySettingsPatch } from "@gond/shared";

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function statusMessage(status: number): string {
  if (status === 401) return "You've been signed out. Sign in again to carry on.";
  if (status === 403) return "You don't have access to that.";
  if (status === 404) return "That isn't there any more.";
  if (status === 413) return "That's too large to send.";
  if (status === 429) return "Too many tries at once. Wait a moment and try again.";
  if (status === 503) return "Gond is busy updating. Try again in a minute.";
  if (status >= 500) return "Gond couldn't do that just now. Try again in a moment.";
  return "That didn't work. Try again.";
}

export async function apiResponse(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init.body && !(init.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  }).catch((failure: unknown) => {
    if (init.signal?.aborted) throw failure;
    throw new ApiError("Can't reach Gond. Check your connection and try again.", 0);
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(data.error ?? statusMessage(res.status), res.status);
  }
  return res;
}

export async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await apiResponse(path, init);
  if (res.status === 204) return undefined as T;
  return (await res.json().catch(() => ({}))) as T;
}

export const post = <T = unknown>(path: string, body?: unknown) => api<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
export const patch = <T = unknown>(path: string, body: unknown) => api<T>(path, { method: "PATCH", body: JSON.stringify(body) });
export const del = <T = unknown>(path: string) => api<T>(path, { method: "DELETE" });

const inFlight = new Map<string, Promise<unknown>>();

export function apiShared<T = unknown>(path: string): Promise<T> {
  let pending = inFlight.get(path) as Promise<T> | undefined;
  if (!pending) {
    pending = api<T>(path).finally(() => inFlight.delete(path));
    inFlight.set(path, pending);
  }
  return pending;
}

export async function getSecuritySettings(): Promise<SecuritySettings> {
  const data = await api<{ settings: SecuritySettings }>("/api/security");
  return data.settings;
}

export async function updateSecuritySettings(body: SecuritySettingsPatch): Promise<SecuritySettings> {
  const data = await patch<{ settings: SecuritySettings }>("/api/security", body);
  return data.settings;
}

export async function listSecurityEvents(limit?: number): Promise<SecurityEvent[]> {
  const query = limit ? `?limit=${Math.max(1, Math.floor(limit))}` : "";
  const data = await api<{ events: SecurityEvent[] }>(`/api/security/events${query}`);
  return data.events;
}

export function clearSecurityEvents(): Promise<void> {
  return del<void>("/api/security/events");
}
