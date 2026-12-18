import type { Database } from "bun:sqlite";

export function removeArtifactSources(db: Database, id: string, at: string) {
  db.query("UPDATE gond_artifacts SET removed_at = ? WHERE id = ?").run(at, id);
  db.query("UPDATE gond_artifact_versions SET source = NULL, title = 'Removed artifact' WHERE artifact_id = ?").run(id);
}

export function pruneArtifacts(db: Database, at: string) {
  const threads = new Set<string>();
  let freedBytes = 0;
  let count = 0;
  const pick = db.query(`
    SELECT a.id, a.thread_id, (SELECT SUM(bytes) FROM gond_artifact_versions WHERE artifact_id = a.id) AS bytes
    FROM gond_user_prefs p JOIN gond_threads t ON t.user_id = p.user_id JOIN gond_artifacts a ON a.thread_id = t.id
    WHERE p.artifact_keep_days > 0 AND a.removed_at IS NULL
      AND (SELECT created_at FROM gond_artifact_versions WHERE artifact_id = a.id ORDER BY revision DESC LIMIT 1)
        <= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || p.artifact_keep_days || ' days')
    LIMIT 25
  `);
  const batch = db.transaction(() => {
    const rows = pick.all(at) as { id: string; thread_id: string; bytes: number }[];
    for (const row of rows) {
      removeArtifactSources(db, row.id, at);
      threads.add(row.thread_id);
      freedBytes += row.bytes;
      count++;
    }
    return rows.length;
  });
  while (batch.immediate()) continue;
  return { count, freedBytes, threads: [...threads] };
}
