"use client";

import type { LiveEvent } from "@gond/shared";
import { useCallback, useEffect, useRef } from "react";
import { pollInterval, useLiveEvents } from "@/components/hq/live-events";
import { pollWhileShown } from "@/lib/poll";
import { singleFlight } from "@/lib/single-flight";
import { useStableCallback } from "./use-stable-callback";

type Options = { key: string; threadId?: string; artifactId?: string; delay?: number };

export function affectsArtifacts(event: LiveEvent | { topic: "open" }, threadId?: string, artifactId?: string): boolean {
  if (event.topic === "open" || event.topic === "settings") return true;
  if (event.topic !== "thread" || (threadId && event.threadId !== threadId)) return false;
  return !!event.cleared || (!!event.artifactId && (!artifactId || event.artifactId === artifactId));
}

export function useArtifactRefresh({ key, threadId, artifactId, delay = 0 }: Options, load: (signal: AbortSignal) => Promise<void>) {
  const read = useStableCallback(load);
  const pending = useRef<() => Promise<void>>(null);
  const refresh = useCallback(() => { void pending.current?.(); }, []);
  const live = useLiveEvents((event) => {
    if (affectsArtifacts(event, threadId, artifactId)) refresh();
  });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = singleFlight(async () => {
      if (!signal.aborted) await read(signal);
    });
    const timer = window.setTimeout(refresh, delay);
    return () => {
      controller.abort();
      pending.current = null;
      window.clearTimeout(timer);
    };
  }, [key, delay, read, refresh]);

  useEffect(() => {
    const stop = pollWhileShown(refresh, pollInterval(live, artifactId ? 8000 : 15_000));
    const onFocus = () => { if (!document.hidden) refresh(); };
    window.addEventListener("focus", onFocus);
    return () => {
      stop();
      window.removeEventListener("focus", onFocus);
    };
  }, [live, artifactId, refresh]);
  return refresh;
}
