"use client";

import type { ArtifactHistory, ArtifactRef, ArtifactVersion } from "@gond/shared";
import { useState } from "react";
import { useArtifactRefresh } from "./use-artifact-refresh";
import { api, post } from "@/lib/api";

export function useArtifact(threadId: string, initial: Pick<ArtifactRef, "id" | "revision">) {
  const base = `/api/threads/${threadId}/artifacts/${initial.id}`;
  const [revision, select] = useState(initial.revision);
  const [history, setHistory] = useState<ArtifactHistory>();
  const [loaded, setLoaded] = useState<ArtifactVersion>();
  const [error, setError] = useState<string>();
  const [pages, setPages] = useState(1);
  const url = base + "/versions/" + revision;
  const refresh = useArtifactRefresh({ key: url + ":" + pages, threadId, artifactId: initial.id }, async (signal) => {
    try {
      const [version, list] = await Promise.all([api<ArtifactVersion>(url, { signal }), api<ArtifactHistory>(base, { signal })]);
      for (let i = 1; i < pages && list.before; i++) {
        const next = await api<ArtifactHistory>(base + "?before=" + list.before, { signal });
        list.before = next.before;
        list.versions.push(...next.versions);
      }
      if (signal.aborted) return;
      setLoaded((old) => old?.revision === version.revision && old.source === version.source ? old : version);
      setHistory(list);
      setError(undefined);
    } catch (failure) {
      if (signal.aborted) return;
      setLoaded(undefined);
      setHistory(undefined);
      setError(failure instanceof Error ? failure.message : "Couldn't load this version");
    }
  });

  async function change(action: "restore" | "delete", baseRevision: number) {
    try {
      if (action === "delete") {
        await api(base, { method: "DELETE", body: JSON.stringify({ baseRevision }) });
      } else {
        const ref = await post<ArtifactRef>(base + "/restore", { revision, baseRevision, requestId: crypto.randomUUID() });
        select(ref.revision);
      }
    } finally {
      refresh();
    }
  }

  return {
    version: loaded?.revision === revision ? loaded : undefined, revision, history, error,
    select, refresh, change, loadMore: () => setPages((n) => n + 1), download: url + "/download",
  };
}
