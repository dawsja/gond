"use client";

import type { ArtifactLibrary } from "@gond/shared";
import { useState } from "react";
import { useArtifactRefresh } from "./use-artifact-refresh";
import { api } from "@/lib/api";

export function useArtifactLibrary(filters: Record<string, string>) {
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value)).toString();
  const [result, setResult] = useState<{ query: string; data: ArtifactLibrary }>();
  const [error, setError] = useState<string>();
  const refresh = useArtifactRefresh({ key: query, threadId: filters.threadId, delay: filters.q ? 180 : 0 }, async (signal) => {
    try {
      const data = await api<ArtifactLibrary>("/api/artifacts?" + query, { signal });
      if (signal.aborted) return;
      setResult({ query, data });
      setError(undefined);
    } catch {
      if (!signal.aborted) setError(query);
    }
  });
  return {
    data: result?.query === query && error !== query ? result.data : undefined,
    usage: result?.data.usage,
    keepDays: result?.data.keepDays,
    failed: error === query,
    refresh,
  };
}
