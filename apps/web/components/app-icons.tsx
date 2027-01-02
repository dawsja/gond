"use client";

import { APP_CATALOG, FOKUS_APP, appLogoUrl } from "@gond/shared";
import { Plug } from "lucide-react";
import { useState } from "react";
import { rem } from "@/lib/utils";

const COLORS: Record<string, string> = {
  gmail: "#EA4335",
  googlecalendar: "#4285F4",
  googledrive: "#34A853",
  googledocs: "#4285F4",
  googlesheets: "#0F9D58",
  googleslides: "#F4B400",
  googletasks: "#4285F4",
  googlemeet: "#00897B",
};

export function appName(toolkit: string) {
  if (toolkit === FOKUS_APP.toolkit) return FOKUS_APP.name;
  return APP_CATALOG.find((a) => a.toolkit === toolkit)?.name ?? toolkit;
}

export function AppIcon({ toolkit, logo, size = 24, className }: { toolkit: string; logo?: string; size?: number; className?: string }) {
  const [failed, setFailed] = useState(false);
  const name = appName(toolkit);
  const src = toolkit === FOKUS_APP.toolkit ? FOKUS_APP.logo : logo ?? appLogoUrl(toolkit);
  if (failed) {
    return (
      <span aria-hidden="true" className={`inline-flex shrink-0 items-center justify-center rounded-md font-semibold text-white ${className ?? ""}`} style={{ width: rem(size), height: rem(size), background: COLORS[toolkit] ?? "#6B7280", fontSize: rem(Math.round(size * 0.5)) }}>
        {name.charAt(0).toUpperCase()}
      </span>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt="" width={size} height={size} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} className={`inline-block shrink-0 rounded-md bg-white object-contain ${className ?? ""}`} style={{ width: rem(size), height: rem(size), padding: rem(Math.round(size * 0.06)) }} />
  );
}

export function McpIcon({ id, transport, size = 24, className }: { id: string; transport: "http" | "stdio"; size?: number; className?: string }) {
  const [failed, setFailed] = useState(false);
  if (transport !== "http" || failed) return <Plug aria-hidden="true" className={`shrink-0 text-muted-foreground ${className ?? ""}`} style={{ width: rem(size), height: rem(size) }} />;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={`/api/mcp-servers/${id}/icon`} alt="" width={size} height={size} loading="lazy" decoding="async" onError={() => setFailed(true)} className={`inline-block shrink-0 rounded-md bg-white object-contain ${className ?? ""}`} style={{ width: rem(size), height: rem(size), padding: rem(Math.round(size * 0.06)) }} />
  );
}
