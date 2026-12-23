import { createHash } from "node:crypto";
import {
  ARTIFACT_BYTES, ARTIFACT_QUOTA, artifactValidationHint, calculatorSchema, createArtifactSchema, dashboardSchema, restoreArtifactSchema, updateArtifactSchema,
  type ArtifactHistory, type ArtifactKind, type ArtifactLibrary, type ArtifactRef, type ArtifactRetention, type ArtifactRevision, type ArtifactSummary, type ArtifactVersion,
  type ArtifactFilters, type ArtifactDeletion,
} from "@gond/shared";
import { staticMarkup } from "../artifact-markup.ts";
import { env } from "../config.ts";
import { ensureDatabase, transaction } from "../db/init.ts";
import { settingsChanged, threadChanged } from "../events.ts";
import { newId, now } from "../ids.ts";
import { artifactRedactor } from "./artifact-secrets.ts";
import { removeArtifactSources } from "./artifact-removal.ts";
import { insertMessage, threadOwner } from "./threads.ts";

export const artifactWritesEnabled = () => env("ARTIFACT_WRITES") !== "0";

type Scope = { threadId: string; userId: string };
type Writer = Scope & { botId: string; messageId: string; depth: number; signal?: AbortSignal };
type Change = { type: "create" | "update"; actor: Writer; input: unknown } | { type: "restore"; actor: Scope; input: unknown; id: string };

export class ArtifactError extends Error {
  constructor(public status: 400 | 403 | 404 | 409 | 410 | 413 | 503, public code: string, message: string, public toolHint?: string) {
    super(message);
  }
}

function missing(): never {
  throw new ArtifactError(404, "missing", "Couldn't find that artifact");
}

function invalid(reason = "Check the title, format and size. Artifacts can be up to 16 KB.", toolHint?: string): never {
  throw new ArtifactError(400, "invalid_source", reason, toolHint);
}

function conflict(revision: number): never {
  throw new ArtifactError(409, "conflict", `This changed to version ${revision}. Open the latest version and try again.`);
}

function checkOwner({ threadId, userId }: Scope) {
  if (!userId || threadOwner(threadId) !== userId) missing();
}

function head(scope: Scope, id: string) {
  checkOwner(scope);
  const row = ensureDatabase().query(`
    SELECT a.kind, a.removed_at, v.title, v.revision
    FROM gond_artifacts a JOIN gond_artifact_versions v ON v.artifact_id = a.id
    WHERE a.id = ? AND a.thread_id = ? ORDER BY v.revision DESC LIMIT 1
  `).get(id, scope.threadId) as { kind: ArtifactKind; removed_at: string | null; title: string; revision: number } | null;
  if (!row) missing();
  if (row.removed_at) throw new ArtifactError(410, "removed", "This artifact was removed");
  return row;
}

function guard(userId: string) {
  let redact;
  try {
    redact = artifactRedactor(userId);
  } catch {
    throw new ArtifactError(503, "unavailable", "Couldn't check this artifact for private details. Try again later.");
  }
  return (s: string) => {
    if (redact(s) !== s) throw new ArtifactError(403, "private", "This artifact may contain private details. Remove them before saving or opening it.");
  };
}

function prepare(userId: string, kind: ArtifactKind, title: string, raw: string) {
  const check = guard(userId);
  check(title);
  check(raw);
  let source = raw;
  try {
    if (kind === "html" || kind === "svg") {
      source = staticMarkup(raw, kind === "svg");
      check(source);
      check(source.replace(/<[^>]*>/g, ""));
    }
    if (!source.trim()) invalid("There's nothing safe to display in this artifact");
    if (Buffer.byteLength(source) > ARTIFACT_BYTES) throw new ArtifactError(413, "too_large", "Keep this artifact under 16 KB");
    if (kind === "dashboard" || kind === "calculator") {
      const json = JSON.parse(raw, (key, value) => {
        check(key);
        if (typeof value === "string" || typeof value === "number") check(String(value));
        return value;
      });
      if (kind === "dashboard") {
        const parsed = dashboardSchema.safeParse(json);
        if (!parsed.success) invalid("Check the fields and values in the dashboard.", artifactValidationHint(parsed.error, json));
        return { kind, source, data: parsed.data } as const;
      } else {
        const parsed = calculatorSchema.safeParse(json);
        if (!parsed.success) invalid("Check the fields and values in the calculator.", artifactValidationHint(parsed.error, json));
        return { kind, source, data: parsed.data } as const;
      }
    }
    return { kind, source } as const;
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    if (error instanceof SyntaxError && (kind === "dashboard" || kind === "calculator")) {
      invalid(`Couldn't read the ${kind}. Check its format and try again.`, "source must be a JSON string containing a single object without markdown fences or comments.");
    }
    invalid(`Couldn't read the ${kind}. Check its format and try again.`);
  }
}

const meta = `artifact_id AS id, revision, title, actor AS author, message_id AS messageId, created_at AS createdAt, restored_from AS restoredFrom`;

export function artifactHistory(scope: Scope, id: string, before = Number.MAX_SAFE_INTEGER): ArtifactHistory {
  const latest = head(scope, id);
  const rows = ensureDatabase().query(`SELECT ${meta} FROM gond_artifact_versions WHERE artifact_id = ? AND revision < ? ORDER BY revision DESC LIMIT 50`).all(id, before) as Omit<ArtifactRevision, "kind">[];
  const check = guard(scope.userId);
  for (const row of rows) check(row.title);
  const versions = rows.map((row) => ({ ...row, kind: latest.kind }));
  const last = versions.at(-1)?.revision;
  return { writesEnabled: artifactWritesEnabled(), latest: latest.revision, versions, before: last && last > 1 ? last : null };
}

export function readArtifact(scope: Scope, id: string, revision?: number): ArtifactVersion {
  const latest = head(scope, id);
  const row = ensureDatabase().query(`SELECT ${meta}, source, source_sha256, format_version FROM gond_artifact_versions WHERE artifact_id = ? AND revision = ?`).get(id, revision ?? latest.revision) as (Omit<ArtifactRevision, "kind"> & { source: string | null; source_sha256: string; format_version: number }) | null;
  if (!row?.source) missing();
  const { source_sha256, format_version, source: raw, ...entry } = row;
  if (format_version !== 1 || hash(raw) !== source_sha256) invalid("Couldn't verify this version");
  return { ...entry, formatVersion: 1, ...prepare(scope.userId, latest.kind, entry.title, raw) };
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export function saveArtifact(change: Change): ArtifactRef {
  const { actor } = change;
  const { threadId, userId } = actor;
  checkOwner(actor);
  if (!artifactWritesEnabled()) throw new ArtifactError(403, "disabled", "Saving artifacts is disabled on this server");
  if (change.type !== "restore" && change.input && typeof change.input === "object" && "source" in change.input &&
    typeof change.input.source === "string" && Buffer.byteLength(change.input.source) > ARTIFACT_BYTES) {
    throw new ArtifactError(413, "too_large", "Keep this artifact under 16 KB");
  }
  const data = change.type === "create" ? createArtifactSchema.safeParse(change.input)
    : change.type === "update" ? updateArtifactSchema.safeParse(change.input) : restoreArtifactSchema.safeParse(change.input);
  if (!data.success) invalid(undefined, artifactValidationHint(data.error, change.input));
  const input = data.data;
  const id = change.type === "restore" ? change.id : "id" in input ? input.id : newId("art");
  const requestHash = hash(JSON.stringify([change.type, change.type === "restore" ? id : null, input]));
  const key = hash(JSON.stringify([threadId, userId, "botId" in actor ? [actor.botId, actor.messageId] : "requestId" in input ? input.requestId : invalid()]));
  const db = ensureDatabase();
  const prior = db.query(`SELECT a.id, a.kind, v.revision, v.title, v.request_hash FROM gond_artifact_versions v
    JOIN gond_artifacts a ON a.id = v.artifact_id WHERE v.write_key = ? AND a.thread_id = ?`).get(key, threadId) as (ArtifactRef & { request_hash: string }) | null;
  if (prior) {
    if (prior.request_hash !== requestHash) throw new ArtifactError(409, "already_saved", "An artifact was already saved for this request");
    const { id, kind, revision, title } = readArtifact(actor, prior.id, prior.revision);
    return { id, kind, revision, title };
  }

  const current = "kind" in input ? null : head(actor, id);
  const restored = "revision" in input ? readArtifact(actor, id, input.revision) : null;
  const kind = "kind" in input ? input.kind : current!.kind;
  const title = ("title" in input ? input.title : restored?.title) ?? current!.title;
  const { source } = prepare(userId, kind, title, "source" in input ? input.source : restored!.source);
  const bytes = Buffer.byteLength(source);
  const revision = (current?.revision ?? 0) + 1;
  const result = transaction((db) => {
    checkOwner(actor);
    if ("botId" in actor) {
      actor.signal?.throwIfAborted();
      const allowed = db.query(`SELECT 1 FROM gond_bots b JOIN gond_threads t ON t.user_id = b.user_id
        JOIN gond_messages m ON m.thread_id = t.id WHERE t.id = ? AND b.id = ? AND m.id = ? AND m.author = 'you'
        AND (t.bot_id = b.id OR EXISTS (SELECT 1 FROM gond_thread_members WHERE thread_id = t.id AND bot_id = b.id))`).get(threadId, actor.botId, actor.messageId);
      if (!allowed) missing();
    }
    if ("baseRevision" in input) {
      const latest = head(actor, id).revision;
      if (input.baseRevision !== latest || revision !== latest + 1) conflict(latest);
    }
    const used = db.query(`SELECT COALESCE(SUM(v.bytes), 0) AS bytes FROM gond_artifact_versions v JOIN gond_artifacts a
      ON v.artifact_id = a.id JOIN gond_threads t ON a.thread_id = t.id WHERE t.user_id = ? AND a.removed_at IS NULL`).get(userId) as { bytes: number };
    if (used.bytes + bytes > ARTIFACT_QUOTA) throw new ArtifactError(413, "quota", "Remove an older artifact to free some space");
    const at = now();
    if (!current) db.query("INSERT INTO gond_artifacts (id, thread_id, kind, created_at) VALUES (?, ?, ?, ?)").run(id, threadId, kind, at);
    const author = "botId" in actor ? actor.botId : "you";
    const message = insertMessage(db, {
      threadId, author, depth: "depth" in actor ? actor.depth + 1 : 0, answered: true,
      answering: "botId" in actor ? actor.messageId : null,
      body: `${restored ? "Restored" : current ? "Updated" : "Created"} an artifact · v${revision}`,
    });
    db.query(`INSERT INTO gond_artifact_versions (artifact_id, revision, message_id, actor, write_key, request_hash, title, source, source_sha256, bytes, format_version, restored_from, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(id, revision, message, author, key, requestHash, title, source, hash(source), bytes, restored?.revision ?? null, at);
    return { id, kind, title, revision };
  });
  threadChanged(threadId, { artifactId: id });
  return result;
}

export function artifactRetention(userId: string): ArtifactRetention {
  const prefs = ensureDatabase().query("SELECT artifact_keep_days FROM gond_user_prefs WHERE user_id = ?").get(userId) as { artifact_keep_days: ArtifactRetention } | null;
  return prefs?.artifact_keep_days ?? 0;
}

export function setArtifactRetention(userId: string, keepDays: ArtifactRetention) {
  ensureDatabase().query(`INSERT INTO gond_user_prefs (user_id, artifact_keep_days, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET artifact_keep_days = excluded.artifact_keep_days, updated_at = excluded.updated_at`).run(userId, keepDays, now());
  settingsChanged(userId);
}

export function listArtifacts(userId: string, filters: ArtifactFilters): ArtifactLibrary {
  const db = ensureDatabase();
  const usage = db.query(`
    SELECT COUNT(DISTINCT a.id) AS artifacts, COUNT(DISTINCT a.thread_id) AS chats, COALESCE(SUM(v.bytes), 0) AS bytes
    FROM gond_threads t JOIN gond_artifacts a ON a.thread_id = t.id JOIN gond_artifact_versions v ON v.artifact_id = a.id
    WHERE t.user_id = ? AND a.removed_at IS NULL
  `).get(userId) as Omit<ArtifactLibrary["usage"], "quota">;
  const before = filters.age ? new Date(Date.now() - Number(filters.age) * 86_400_000).toISOString() : null;
  const rows = db.query<ArtifactSummary, [string, string | null, string | null, string | null]>(`
    SELECT a.id, a.kind, a.thread_id AS threadId, t.name AS chat, v.title, v.revision,
      v.created_at AS updatedAt, v.message_id AS messageId,
      (SELECT SUM(bytes) FROM gond_artifact_versions WHERE artifact_id = a.id) AS bytes
    FROM gond_threads t JOIN gond_artifacts a ON a.thread_id = t.id
    JOIN gond_artifact_versions v ON v.artifact_id = a.id AND v.revision = (
      SELECT MAX(revision) FROM gond_artifact_versions WHERE artifact_id = a.id
    )
    WHERE t.user_id = ?1 AND a.removed_at IS NULL AND (?2 IS NULL OR a.thread_id = ?2)
      AND (?3 IS NULL OR a.kind = ?3) AND (?4 IS NULL OR v.created_at <= ?4)
    ORDER BY v.created_at DESC, a.id
  `);
  const search = filters.q?.toLowerCase();
  const items: ArtifactSummary[] = [];
  let total = 0;
  let redact: ReturnType<typeof artifactRedactor> | undefined;
  for (const row of rows.iterate(userId, filters.threadId ?? null, filters.kind ?? null, before)) {
    const onPage = total >= filters.offset && items.length < filters.limit;
    if (search || onPage) {
      try {
        redact ??= artifactRedactor(userId);
        row.title = redact(row.title);
      } catch {
        redact = () => "Private artifact";
        row.title = "Private artifact";
      }
      if (search && !row.title.toLowerCase().includes(search)) continue;
      if (onPage) items.push(row);
    }
    total++;
  }
  return { items, total, usage: { ...usage, quota: ARTIFACT_QUOTA }, keepDays: artifactRetention(userId) };
}

export function deleteArtifacts(userId: string, items: ArtifactDeletion[]) {
  transaction((db) => {
    const at = now();
    for (const { threadId, id, baseRevision } of items) {
      const latest = head({ threadId, userId }, id).revision;
      if (latest !== baseRevision) conflict(latest);
      removeArtifactSources(db, id, at);
    }
  });
  for (const threadId of new Set(items.map((item) => item.threadId))) threadChanged(threadId, true);
}

export function deleteArtifact(scope: Scope, id: string, baseRevision: number) {
  deleteArtifacts(scope.userId, [{ threadId: scope.threadId, id, baseRevision }]);
}
