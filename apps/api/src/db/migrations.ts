import type { Database } from "bun:sqlite";
import { decryptSecret, encryptSecret, SecretKeyError } from "../secrets.ts";

const CALLS_OUT = `DELETE FROM gond_messages WHERE spoken = 1 OR (kind = 'event' AND author = 'system' AND (body = 'Call started' OR body LIKE 'Call ended · %'));`;

// Voice has a key of its own now, so Settings → AI is only the bots': each person's OpenAI-compatible
// key, which voice used until now, becomes their voice key too.
const VOICE_KEYS = `
  INSERT INTO gond_providers (id, user_id, kind, base_url, api_key, proxy_token, last_check, created_at, updated_at)
    SELECT 'prov_' || lower(hex(randomblob(12))), user_id, 'voice', base_url, api_key, lower(hex(randomblob(24))), last_check, created_at, updated_at
    FROM gond_providers p
    WHERE kind = 'openai' AND user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM gond_providers v WHERE v.user_id = p.user_id AND v.kind = 'voice');
  `;

const MIGRATIONS: Array<string | ((db: Database) => void)> = [
  `
  CREATE TABLE kru_bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    voice TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL,
    expression TEXT NOT NULL DEFAULT 'happy',
    tilt REAL NOT NULL DEFAULT 0,
    model TEXT NOT NULL,
    effort TEXT,
    approval TEXT NOT NULL DEFAULT 'ask' CHECK (approval IN ('ask', 'edits', 'full')),
    is_chief INTEGER NOT NULL DEFAULT 0,
    toolkits TEXT NOT NULL DEFAULT '[]',
    thread_id TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE kru_threads (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('bot', 'room')),
    bot_id TEXT,
    name TEXT NOT NULL DEFAULT '',
    last_read_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE kru_thread_members (
    thread_id TEXT NOT NULL REFERENCES kru_threads (id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, bot_id)
  );

  CREATE TABLE kru_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES kru_threads (id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'event', 'activity', 'approval')),
    body TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    depth INTEGER NOT NULL DEFAULT 0,
    approval_id TEXT,
    from_thread_id TEXT,
    -- Which process is answering this message, and when it was answered.
    claimed_by TEXT,
    answered_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX kru_messages_thread ON kru_messages (thread_id, created_at);
  CREATE INDEX kru_messages_pending ON kru_messages (answered_at) WHERE answered_at IS NULL AND author IN ('you', 'routine');

  CREATE TABLE kru_attachments (
    id TEXT PRIMARY KEY,
    message_id TEXT,
    name TEXT NOT NULL,
    media_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    data BLOB NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE kru_approvals (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    summary TEXT NOT NULL,
    input TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'allowed', 'denied', 'expired')),
    rule TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );
  CREATE INDEX kru_approvals_pending ON kru_approvals (status, created_at);

  -- "Always allow" rules: a tool (and optionally a command prefix) a bot may
  -- use without asking again.
  CREATE TABLE kru_approval_rules (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    rule TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (bot_id, rule)
  );

  CREATE TABLE kru_routines (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL,
    cron TEXT NOT NULL,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    prompt TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at TEXT,
    next_run_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE kru_routine_runs (
    id TEXT PRIMARY KEY,
    routine_id TEXT NOT NULL REFERENCES kru_routines (id) ON DELETE CASCADE,
    message_id TEXT,
    status TEXT NOT NULL DEFAULT 'started',
    started_at TEXT NOT NULL,
    finished_at TEXT
  );

  CREATE TABLE kru_connections (
    toolkit TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    account_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL
  );

  CREATE TABLE kru_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    onboarding TEXT NOT NULL DEFAULT '{"done":false,"apps":[],"templates":[]}',
    concurrency INTEGER,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    updated_at TEXT NOT NULL
  );

  -- Bot-to-bot handoffs: which thread a delegated task reports back to.
  CREATE TABLE kru_delegations (
    id TEXT PRIMARY KEY,
    from_bot_id TEXT NOT NULL,
    from_thread_id TEXT NOT NULL,
    to_bot_id TEXT NOT NULL,
    to_thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    brief TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    result TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  `,

  `
  ALTER TABLE kru_settings ADD COLUMN model TEXT;
  ALTER TABLE kru_settings ADD COLUMN effort TEXT;
  `,

  `
  CREATE TABLE kru_avatar (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    media_type TEXT NOT NULL,
    data BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,

  `
  CREATE TABLE kru_skills (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'written',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE kru_mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    transport TEXT NOT NULL CHECK (transport IN ('http', 'stdio')),
    url TEXT,
    headers TEXT NOT NULL DEFAULT '{}',
    command TEXT,
    args TEXT NOT NULL DEFAULT '[]',
    env TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    proxy_token TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE kru_secrets (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    requested_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE kru_secret_requests (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    name TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE TABLE kru_push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  ALTER TABLE kru_bots ADD COLUMN notify INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE kru_routines ADD COLUMN skill_id TEXT;
  ALTER TABLE kru_delegations ADD COLUMN nudged_at TEXT;
  ALTER TABLE kru_delegations ADD COLUMN escalated_at TEXT;
  `,

  `
  ALTER TABLE kru_mcp_servers ADD COLUMN oauth TEXT;
  ALTER TABLE kru_mcp_servers ADD COLUMN auth_status TEXT NOT NULL DEFAULT 'none';
  ALTER TABLE kru_mcp_servers ADD COLUMN auth_error TEXT;
  `,

  `
  CREATE TABLE kru_messages_next (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES kru_threads (id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'event', 'activity', 'approval', 'secret', 'prompt')),
    body TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    depth INTEGER NOT NULL DEFAULT 0,
    approval_id TEXT,
    from_thread_id TEXT,
    claimed_by TEXT,
    answered_at TEXT,
    created_at TEXT NOT NULL
  );
  INSERT INTO kru_messages_next SELECT id, thread_id, author, kind, body, attachments, depth, approval_id, from_thread_id, claimed_by, answered_at, created_at FROM kru_messages;
  DROP TABLE kru_messages;
  ALTER TABLE kru_messages_next RENAME TO kru_messages;
  CREATE INDEX kru_messages_thread ON kru_messages (thread_id, created_at);
  CREATE INDEX kru_messages_pending ON kru_messages (answered_at) WHERE answered_at IS NULL AND author IN ('you', 'routine');
  `,

  `
  CREATE TABLE kru_providers (
    kind TEXT PRIMARY KEY,
    base_url TEXT NOT NULL,
    api_key TEXT NOT NULL,
    proxy_token TEXT NOT NULL,
    last_check TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE kru_settings ADD COLUMN engine TEXT;
  ALTER TABLE kru_settings ADD COLUMN engines TEXT;
  `,

  `
  CREATE TABLE kru_messages_next (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES kru_threads (id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'event', 'activity', 'approval', 'secret', 'prompt', 'signin')),
    body TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    depth INTEGER NOT NULL DEFAULT 0,
    approval_id TEXT,
    from_thread_id TEXT,
    claimed_by TEXT,
    answered_at TEXT,
    created_at TEXT NOT NULL
  );
  INSERT INTO kru_messages_next SELECT id, thread_id, author, kind, body, attachments, depth, approval_id, from_thread_id, claimed_by, answered_at, created_at FROM kru_messages;
  DROP TABLE kru_messages;
  ALTER TABLE kru_messages_next RENAME TO kru_messages;
  CREATE INDEX kru_messages_thread ON kru_messages (thread_id, created_at);
  CREATE INDEX kru_messages_pending ON kru_messages (answered_at) WHERE answered_at IS NULL AND author IN ('you', 'routine');
  `,

  `
  ALTER TABLE kru_mcp_servers ADD COLUMN oauth_redirect TEXT NOT NULL DEFAULT 'app';
  UPDATE kru_mcp_servers SET oauth_redirect = 'localhost' WHERE url LIKE 'https://agent.robinhood.com/%';
  `,

  `
  UPDATE kru_bots SET toolkits = (
    SELECT json_group_array(value) FROM (
      SELECT value FROM json_each(kru_bots.toolkits)
      UNION SELECT 'mcp:' || id FROM kru_mcp_servers
    )
  );
  `,

  `
  ALTER TABLE kru_bots ADD COLUMN user_id TEXT;
  ALTER TABLE kru_threads ADD COLUMN user_id TEXT;
  ALTER TABLE kru_push_subscriptions ADD COLUMN user_id TEXT;
  CREATE INDEX kru_bots_user ON kru_bots (user_id);
  CREATE INDEX kru_threads_user ON kru_threads (user_id);
  ALTER TABLE kru_connections ADD COLUMN shared INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE kru_mcp_servers ADD COLUMN shared INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE kru_user_avatars (
    user_id TEXT PRIMARY KEY,
    media_type TEXT NOT NULL,
    data BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE kru_settings ADD COLUMN oidc TEXT;
  `,

  `
  CREATE TABLE kru_connections_new (
    user_id TEXT,
    toolkit TEXT NOT NULL,
    name TEXT NOT NULL,
    account_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    UNIQUE (user_id, toolkit)
  );
  INSERT INTO kru_connections_new (user_id, toolkit, name, account_id, status, created_at)
    SELECT NULL, toolkit, name, account_id, status, created_at FROM kru_connections;
  DROP TABLE kru_connections;
  ALTER TABLE kru_connections_new RENAME TO kru_connections;

  CREATE TABLE kru_mcp_servers_new (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    name TEXT NOT NULL,
    transport TEXT NOT NULL CHECK (transport IN ('http', 'stdio')),
    url TEXT,
    headers TEXT NOT NULL DEFAULT '{}',
    command TEXT,
    args TEXT NOT NULL DEFAULT '[]',
    env TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    proxy_token TEXT NOT NULL,
    oauth TEXT,
    auth_status TEXT NOT NULL DEFAULT 'none',
    auth_error TEXT,
    oauth_redirect TEXT NOT NULL DEFAULT 'app',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (user_id, name)
  );
  INSERT INTO kru_mcp_servers_new (id, user_id, name, transport, url, headers, command, args, env, enabled, proxy_token, oauth, auth_status, auth_error, oauth_redirect, created_at, updated_at)
    SELECT id, NULL, name, transport, url, headers, command, args, env, enabled, proxy_token, oauth, auth_status, auth_error, oauth_redirect, created_at, updated_at FROM kru_mcp_servers;
  DROP TABLE kru_mcp_servers;
  ALTER TABLE kru_mcp_servers_new RENAME TO kru_mcp_servers;

  CREATE TABLE kru_secrets_new (
    user_id TEXT,
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    requested_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (user_id, name)
  );
  INSERT INTO kru_secrets_new (user_id, name, value, requested_by, created_at, updated_at)
    SELECT NULL, name, value, requested_by, created_at, updated_at FROM kru_secrets;
  DROP TABLE kru_secrets;
  ALTER TABLE kru_secrets_new RENAME TO kru_secrets;

  CREATE TABLE kru_composio_keys (
    user_id TEXT PRIMARY KEY,
    api_key TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,

  `
  ALTER TABLE kru_secret_requests ADD COLUMN target TEXT NOT NULL DEFAULT 'secret';
  `,

  `
  UPDATE kru_bots SET approval = 'ask' WHERE approval = 'edits';
  `,

  `
  CREATE TABLE kru_user_ai (
    user_id TEXT PRIMARY KEY,
    engine TEXT NOT NULL DEFAULT 'claude',
    engines TEXT NOT NULL DEFAULT '{}',
    effort TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE kru_providers_new (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    kind TEXT NOT NULL,
    base_url TEXT NOT NULL,
    api_key TEXT NOT NULL,
    proxy_token TEXT NOT NULL UNIQUE,
    last_check TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (user_id, kind)
  );
  INSERT INTO kru_providers_new (id, user_id, kind, base_url, api_key, proxy_token, last_check, created_at, updated_at)
    SELECT 'legacy-' || kind, NULL, kind, base_url, api_key, proxy_token, last_check, created_at, updated_at FROM kru_providers;
  DROP TABLE kru_providers;
  ALTER TABLE kru_providers_new RENAME TO kru_providers;
  CREATE INDEX kru_providers_user ON kru_providers (user_id);
  `,

  `
  ALTER TABLE kru_user_ai ADD COLUMN enabled TEXT;
  UPDATE kru_user_ai SET enabled = json_array(engine) WHERE enabled IS NULL;
  `,

  `
  CREATE TABLE kru_follow_ups (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    note TEXT NOT NULL,
    due_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    fired_at TEXT
  );
  CREATE INDEX kru_follow_ups_due ON kru_follow_ups (fired_at, due_at);
  `,

  `
  CREATE TABLE kru_board_cleared (
    user_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    cleared_at TEXT NOT NULL,
    PRIMARY KEY (user_id, item_id)
  );
  `,

  `
  ALTER TABLE kru_messages ADD COLUMN steered INTEGER NOT NULL DEFAULT 0;
  `,

  `
  CREATE TABLE IF NOT EXISTS kru_usage (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    input INTEGER NOT NULL DEFAULT 0,
    output INTEGER NOT NULL DEFAULT 0,
    cached_input INTEGER NOT NULL DEFAULT 0,
    cost REAL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS kru_usage_user_time ON kru_usage (user_id, created_at);
  `,

  `
  CREATE TABLE kru_skills_new (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'written',
    meta TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (user_id, slug)
  );
  INSERT INTO kru_skills_new (id, user_id, slug, name, description, instructions, source, created_at, updated_at)
    SELECT id, NULL, slug, name, description, instructions, source, created_at, updated_at FROM kru_skills;
  DROP TABLE kru_skills;
  ALTER TABLE kru_skills_new RENAME TO kru_skills;
  CREATE INDEX IF NOT EXISTS kru_skills_user ON kru_skills (user_id);

  CREATE TABLE IF NOT EXISTS kru_skill_files (
    skill_id TEXT NOT NULL REFERENCES kru_skills(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    data BLOB NOT NULL,
    executable INTEGER NOT NULL DEFAULT 0,
    text INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (skill_id, path)
  );
  `,

  `
  ALTER TABLE kru_delegations ADD COLUMN parent_id TEXT;
  ALTER TABLE kru_delegations ADD COLUMN result_message_id TEXT;
  CREATE INDEX kru_delegations_parent ON kru_delegations (parent_id) WHERE parent_id IS NOT NULL;
  CREATE INDEX kru_delegations_result ON kru_delegations (result_message_id) WHERE result_message_id IS NOT NULL;
  `,

  `
  UPDATE kru_bots SET color = CASE upper(color)
    WHEN '#FF5A0F' THEN '#E04E0A' WHEN '#3B82F6' THEN '#2F6FD6' WHEN '#EF4444' THEN '#D03A3A'
    WHEN '#F59E0B' THEN '#D98A08' WHEN '#8B5CF6' THEN '#7650D8' WHEN '#EC4899' THEN '#CF3D85'
    WHEN '#14B8A6' THEN '#11998A' WHEN '#1DB954' THEN '#189C47' WHEN '#0EA5E9' THEN '#0B8EC8'
    WHEN '#F97316' THEN '#D8620F' WHEN '#22C55E' THEN '#189C47' ELSE color END;
  UPDATE kru_bots SET expression = 'happy' WHERE expression IN ('sleepy', 'excited');
  `,
  renameLegacyObjects,
  `
  DROP TABLE IF EXISTS gond_board_cleared;
  DROP TABLE IF EXISTS gond_usage;
  `,
  `
  ALTER TABLE gond_bots ADD COLUMN is_primary INTEGER NOT NULL DEFAULT 0;
  UPDATE gond_bots SET is_primary = 1 WHERE id IN (
    SELECT id FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY (is_chief = 1 AND hidden = 0) DESC, hidden ASC, position ASC, created_at ASC) AS rn FROM gond_bots
    ) WHERE rn = 1
  );
  ALTER TABLE gond_bots DROP COLUMN is_chief;
  `,
  `
  UPDATE gond_bots SET toolkits = (SELECT json_group_array(value) FROM json_each(gond_bots.toolkits) WHERE value NOT LIKE 'mcp:%')
  WHERE EXISTS (SELECT 1 FROM json_each(gond_bots.toolkits) WHERE value LIKE 'mcp:%');
  `,
  `
  CREATE TABLE gond_bots_next (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    voice TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL,
    expression TEXT NOT NULL DEFAULT 'happy',
    tilt REAL NOT NULL DEFAULT 0,
    model TEXT NOT NULL,
    effort TEXT,
    approval TEXT NOT NULL DEFAULT 'auto' CHECK (approval IN ('ask', 'auto', 'full')),
    toolkits TEXT NOT NULL DEFAULT '[]',
    thread_id TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    notify INTEGER NOT NULL DEFAULT 1,
    user_id TEXT,
    is_primary INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO gond_bots_next (id, name, title, description, voice, color, expression, tilt, model, effort, approval, toolkits, thread_id, hidden, pinned, position, created_at, updated_at, notify, user_id, is_primary)
  SELECT id, name, title, description, voice, color, expression, tilt, model, effort, approval, toolkits, thread_id, hidden, pinned, position, created_at, updated_at, notify, user_id, is_primary FROM gond_bots;
  DROP TABLE gond_bots;
  ALTER TABLE gond_bots_next RENAME TO gond_bots;
  CREATE INDEX gond_bots_user ON gond_bots (user_id);
  `,
  `
  CREATE TABLE gond_user_prefs (
    user_id TEXT PRIMARY KEY,
    timezone TEXT,
    updated_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE gond_secret_requests ADD COLUMN site TEXT;
  ALTER TABLE gond_secret_requests ADD COLUMN fields TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE gond_secrets ADD COLUMN site TEXT;
  `,
  `
  CREATE TABLE gond_thread_summaries (
    thread_id TEXT PRIMARY KEY REFERENCES gond_threads (id) ON DELETE CASCADE,
    summary TEXT NOT NULL,
    through TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE gond_bots ADD COLUMN shape TEXT NOT NULL DEFAULT 'cog';
  `,
  `
  CREATE TABLE gond_bot_avatars (
    bot_id TEXT PRIMARY KEY REFERENCES gond_bots (id) ON DELETE CASCADE,
    media_type TEXT NOT NULL,
    data BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE gond_message_reactions (
    message_id TEXT NOT NULL REFERENCES gond_messages (id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    emoji TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (message_id, author)
  );
  `,
  `ALTER TABLE gond_push_subscriptions ADD COLUMN device TEXT;`,
  `ALTER TABLE gond_user_prefs ADD COLUMN voice TEXT;`,
  `ALTER TABLE gond_user_prefs ADD COLUMN voice_model TEXT;`,
  // Search: a trigram index over every message's text, kept by triggers. It follows the messages'
  // rowids, so a migration that rebuilds gond_messages (or a VACUUM) must end with a 'rebuild'.
  `
  CREATE VIRTUAL TABLE gond_messages_fts USING fts5(body, content='gond_messages', content_rowid='rowid', tokenize='trigram');
  INSERT INTO gond_messages_fts (gond_messages_fts) VALUES ('rebuild');
  CREATE TRIGGER gond_messages_fts_insert AFTER INSERT ON gond_messages BEGIN
    INSERT INTO gond_messages_fts (rowid, body) VALUES (new.rowid, new.body);
  END;
  CREATE TRIGGER gond_messages_fts_delete AFTER DELETE ON gond_messages BEGIN
    INSERT INTO gond_messages_fts (gond_messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  END;
  CREATE TRIGGER gond_messages_fts_update AFTER UPDATE OF body ON gond_messages BEGIN
    INSERT INTO gond_messages_fts (gond_messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
    INSERT INTO gond_messages_fts (rowid, body) VALUES (new.rowid, new.body);
  END;
  `,
  `ALTER TABLE gond_threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;`,
  // Held a table for bot templates that was taken out before release; kept so later versions keep their numbers.
  `DROP TABLE IF EXISTS gond_bot_templates;`,
  `ALTER TABLE gond_user_prefs ADD COLUMN accent TEXT;`,
  `ALTER TABLE gond_routines ADD COLUMN watch INTEGER NOT NULL DEFAULT 0;`,
  // A ChatGPT plan's sign-in (refresh token, client, account), encrypted; and the client a person's
  // ChatGPT account was registered as, kept past a sign-out so signing in again reuses it.
  `
  ALTER TABLE gond_providers ADD COLUMN oauth TEXT;
  ALTER TABLE gond_user_prefs ADD COLUMN chatgpt_client TEXT;
  `,
  // When the person last refreshed an MCP server; a new value relaunches the sessions that use it.
  `ALTER TABLE gond_mcp_servers ADD COLUMN refreshed_at TEXT;`,
  // An email card's answer past yes or no: sent from a draft, saved, or sent back with a note;
  // whether the person edited the letter; and the draft a redraft follows, to mark what changed.
  `
  ALTER TABLE gond_approvals ADD COLUMN outcome TEXT;
  ALTER TABLE gond_approvals ADD COLUMN note TEXT;
  ALTER TABLE gond_approvals ADD COLUMN edited INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE gond_approvals ADD COLUMN revises TEXT;
  `,
  `ALTER TABLE gond_messages ADD COLUMN reply_to TEXT;`,
  `
  CREATE TABLE gond_bot_shares (
    token TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL UNIQUE REFERENCES gond_bots (id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  );
  `,
  `ALTER TABLE gond_messages ADD COLUMN spoken INTEGER NOT NULL DEFAULT 0;`,
  // The voice a call speaks in, per provider, as JSON.
  `ALTER TABLE gond_user_prefs ADD COLUMN call_voice TEXT;`,
  CALLS_OUT,
  // Indexes for the queries that run most: a thread's routine runs and the person's last line (the
  // thread list, rooms), the messages still waiting (every dispatcher tick), and what a
  // conversation sent elsewhere (its messages, with the exchanges it opened).
  `
  CREATE INDEX gond_messages_author ON gond_messages (thread_id, author, created_at);
  CREATE INDEX gond_messages_open ON gond_messages (created_at) WHERE answered_at IS NULL AND claimed_by IS NULL;
  CREATE INDEX gond_messages_from ON gond_messages (from_thread_id, created_at) WHERE from_thread_id IS NOT NULL;
  `,
  // A bot's line in a room keeps the message it answered, so naming a bot that answered it too wakes nobody.
  `ALTER TABLE gond_messages ADD COLUMN answering TEXT;`,
  `
  ALTER TABLE gond_user_prefs ADD COLUMN reply_style TEXT;
  ALTER TABLE gond_user_prefs ADD COLUMN emoji TEXT;
  `,
  `ALTER TABLE gond_routines ADD COLUMN once INTEGER NOT NULL DEFAULT 0;`,
  // Whom the room's router judged a person's unnamed line was for, as a JSON array of bot ids.
  `ALTER TABLE gond_messages ADD COLUMN sent_to TEXT;`,
  `
  CREATE TABLE gond_exports (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    thread_id TEXT,
    since TEXT,
    label TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('preparing', 'ready', 'failed', 'expired')),
    done INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    size INTEGER,
    error TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT,
    expires_at TEXT
  );
  CREATE INDEX gond_exports_user ON gond_exports (user_id, created_at);
  CREATE TABLE gond_export_files (
    export_id TEXT PRIMARY KEY REFERENCES gond_exports (id) ON DELETE CASCADE,
    data BLOB NOT NULL
  );
  `,
  `ALTER TABLE gond_secret_requests ADD COLUMN replaces INTEGER NOT NULL DEFAULT 0;`,
  `
  CREATE TABLE gond_notify_services (
    user_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    settings TEXT NOT NULL,
    secrets TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_sent_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE gond_teachings (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('offered', 'recording', 'paused', 'review', 'looking', 'ready', 'saved', 'discarded', 'failed')),
    steps TEXT NOT NULL DEFAULT '[]',
    notes TEXT NOT NULL DEFAULT '[]',
    skipped TEXT NOT NULL DEFAULT '[]',
    hidden TEXT NOT NULL DEFAULT '[]',
    active_ms INTEGER NOT NULL DEFAULT 0,
    paused_for TEXT,
    full INTEGER NOT NULL DEFAULT 0,
    draft TEXT,
    previous TEXT,
    started_at TEXT,
    ended_at TEXT,
    ended_why TEXT,
    error TEXT,
    skill_id TEXT,
    message_id TEXT,
    prompt_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX gond_teachings_user ON gond_teachings (user_id, status);
  CREATE TABLE gond_teaching_frames (
    teaching_id TEXT NOT NULL REFERENCES gond_teachings (id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    step INTEGER,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (teaching_id, n)
  );
  `,
  allowTeachMessages,
  `
  CREATE TABLE gond_federation (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL DEFAULT '',
    relay TEXT NOT NULL DEFAULT 'gond' CHECK (relay IN ('gond', 'own')),
    relay_url TEXT NOT NULL DEFAULT '',
    invites TEXT NOT NULL DEFAULT 'everyone' CHECK (invites IN ('everyone', 'admin')),
    key TEXT,
    identity TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE gond_peers (
    key TEXT PRIMARY KEY,
    box TEXT NOT NULL,
    sig TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    relay_url TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    blocked INTEGER NOT NULL DEFAULT 0,
    last_seen TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE gond_spaces (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE REFERENCES gond_threads (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    host_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('joining', 'active', 'left', 'closed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE gond_space_gonds (
    space_id TEXT NOT NULL REFERENCES gond_spaces (id) ON DELETE CASCADE,
    peer_key TEXT NOT NULL,
    PRIMARY KEY (space_id, peer_key)
  );
  CREATE TABLE gond_space_members (
    space_id TEXT NOT NULL REFERENCES gond_spaces (id) ON DELETE CASCADE,
    member_id TEXT NOT NULL,
    peer_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('person', 'bot')),
    name TEXT NOT NULL,
    color TEXT,
    PRIMARY KEY (space_id, member_id)
  );
  CREATE TABLE gond_space_rules (
    space_id TEXT NOT NULL REFERENCES gond_spaces (id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('talk', 'look', 'act')),
    memory INTEGER NOT NULL DEFAULT 0,
    bots_wake INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (space_id, bot_id)
  );
  CREATE TABLE gond_space_invites (
    hash TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES gond_spaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_by TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE gond_space_lines (
    space_id TEXT NOT NULL REFERENCES gond_spaces (id) ON DELETE CASCADE,
    line_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (space_id, line_id)
  );
  CREATE INDEX gond_space_lines_message ON gond_space_lines (message_id);
  CREATE TABLE gond_space_seen (
    peer_key TEXT NOT NULL,
    envelope_id TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (peer_key, envelope_id)
  );
  CREATE TABLE gond_space_outbox (
    id TEXT PRIMARY KEY,
    peer_key TEXT NOT NULL,
    body TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  ALTER TABLE gond_user_prefs ADD COLUMN space_level TEXT;
  ALTER TABLE gond_user_prefs ADD COLUMN space_bots TEXT;
  `,

  `
  CREATE TABLE gond_usage (
    id INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL,
    bot_id TEXT,
    thread_id TEXT,
    source TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    input INTEGER NOT NULL DEFAULT 0,
    output INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    cost REAL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX gond_usage_user_time ON gond_usage (user_id, created_at);
  CREATE TABLE gond_plan_limits (
    user_id TEXT NOT NULL,
    source TEXT NOT NULL,
    windows TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    PRIMARY KEY (user_id, source)
  );
  `,

  `
  ALTER TABLE gond_secrets ADD COLUMN card TEXT;
  ALTER TABLE gond_secret_requests ADD COLUMN total TEXT;
  ALTER TABLE gond_secret_requests ADD COLUMN card TEXT;
  `,
  allowControlMessages,
  // What a teammate's note is: an action the bot it reaches must act on, or information that needs nothing.
  `ALTER TABLE gond_messages ADD COLUMN note TEXT;`,
  // A bot may say something in a space when its own person asks it in their chat; off until they say so.
  `ALTER TABLE gond_space_rules ADD COLUMN relay INTEGER NOT NULL DEFAULT 0;`,
  // Whether the people on the other Gonds can wake a bot by naming it: on, as it always was, until turned off.
  `ALTER TABLE gond_space_rules ADD COLUMN people_wake INTEGER NOT NULL DEFAULT 1;`,
  // A space's members are keyed by the Gond that declared them too, so one Gond reusing another's
  // member id makes a member of its own instead of writing over theirs. Row ids are kept for the order.
  `
  CREATE TABLE gond_space_members_next (
    space_id TEXT NOT NULL REFERENCES gond_spaces (id) ON DELETE CASCADE,
    member_id TEXT NOT NULL,
    peer_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('person', 'bot')),
    name TEXT NOT NULL,
    color TEXT,
    PRIMARY KEY (space_id, peer_key, member_id)
  );
  INSERT INTO gond_space_members_next (rowid, space_id, member_id, peer_key, kind, name, color)
    SELECT rowid, space_id, member_id, peer_key, kind, name, color FROM gond_space_members;
  DROP TABLE gond_space_members;
  ALTER TABLE gond_space_members_next RENAME TO gond_space_members;
  `,
  // Who checked another Gond's words is each person's own. The old flag was one for everyone and
  // anyone sharing a space with that Gond could set it, so nobody knows whose check it was: it is
  // not carried over, and the column stays unread.
  `
  CREATE TABLE gond_peer_checks (
    user_id TEXT NOT NULL,
    peer_key TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    PRIMARY KEY (user_id, peer_key)
  );
  `,
  // A person's profiles: each one but the default is a "user" row of its own that nobody signs in to,
  // so everything keyed by user is the profile's. The default is the person's own id. Which one a
  // session has open is kept per session, so each device stays where it was.
  `
  CREATE TABLE gond_profiles (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    label TEXT NOT NULL,
    muted INTEGER NOT NULL DEFAULT 0,
    last_active_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX gond_profiles_person ON gond_profiles (person_id);
  CREATE TABLE gond_session_profiles (
    session_id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `ALTER TABLE gond_profiles ADD COLUMN icon TEXT;`,
  // What each browser or app gets: every bot but the ones muted on it, and the notices about no bot.
  `
  ALTER TABLE gond_push_subscriptions ADD COLUMN muted_bots TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE gond_push_subscriptions ADD COLUMN other INTEGER NOT NULL DEFAULT 1;
  `,
  `
  CREATE TABLE gond_space_rules_next (
    space_id TEXT NOT NULL REFERENCES gond_spaces (id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('talk', 'look', 'act', 'full')),
    memory INTEGER NOT NULL DEFAULT 0,
    bots_wake INTEGER NOT NULL DEFAULT 0,
    relay INTEGER NOT NULL DEFAULT 0,
    people_wake INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (space_id, bot_id)
  );
  INSERT INTO gond_space_rules_next (space_id, bot_id, level, memory, bots_wake, relay, people_wake)
    SELECT space_id, bot_id, level, memory, bots_wake, relay, people_wake FROM gond_space_rules;
  DROP TABLE gond_space_rules;
  ALTER TABLE gond_space_rules_next RENAME TO gond_space_rules;
  `,
  `
  CREATE TABLE gond_households (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    head_id TEXT NOT NULL UNIQUE,
    members_ai TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE TABLE gond_household_members (
    household_id TEXT NOT NULL REFERENCES gond_households (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('asked', 'joined')),
    asked_at TEXT NOT NULL,
    joined_at TEXT,
    PRIMARY KEY (household_id, person_id)
  );
  CREATE TABLE gond_household_shares (
    bot_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('talk', 'look', 'act', 'full')),
    memory INTEGER NOT NULL DEFAULT 0,
    set_at TEXT NOT NULL,
    PRIMARY KEY (bot_id, member_id)
  );
  CREATE TABLE gond_household_errands (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    from_bot_id TEXT NOT NULL,
    from_thread_id TEXT NOT NULL,
    errand_thread_id TEXT NOT NULL,
    request TEXT NOT NULL,
    level TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'done', 'denied', 'cancelled', 'failed')),
    prompt_id TEXT,
    answer TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX gond_household_errands_open ON gond_household_errands (status) WHERE status = 'open';
  ALTER TABLE gond_threads ADD COLUMN errand_bot TEXT;
  ALTER TABLE gond_threads ADD COLUMN errand_for TEXT;
  `,
  `
  CREATE TABLE gond_check_ins (
    user_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    every_hours INTEGER NOT NULL DEFAULT 3,
    quiet_from INTEGER NOT NULL DEFAULT 21,
    quiet_to INTEGER NOT NULL DEFAULT 8,
    email INTEGER NOT NULL DEFAULT 1,
    offered_at TEXT,
    last_run_at TEXT,
    last_looked_at TEXT,
    last_seen TEXT
  );
  ALTER TABLE gond_messages ADD COLUMN check_in INTEGER NOT NULL DEFAULT 0;
  `,
  foldXaiKeys,
  `
  DROP INDEX IF EXISTS gond_household_errands_open;
  DROP TABLE IF EXISTS gond_household_errands;
  DROP TABLE IF EXISTS gond_household_shares;
  DROP TABLE IF EXISTS gond_household_members;
  DROP TABLE IF EXISTS gond_households;
  ALTER TABLE gond_threads DROP COLUMN errand_bot;
  ALTER TABLE gond_threads DROP COLUMN errand_for;
  DROP TABLE IF EXISTS gond_notify_services;
  `,
  VOICE_KEYS,
  `
  CREATE TABLE gond_push_devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    seal_key TEXT NOT NULL,
    answer_key TEXT NOT NULL,
    muted_bots TEXT NOT NULL DEFAULT '[]',
    other INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX gond_push_devices_user ON gond_push_devices (user_id);
  `,
  // The model a call on OpenAI runs on; null is GPT-Live.
  `ALTER TABLE gond_user_prefs ADD COLUMN call_model TEXT;`,
  // Sharing the server's token count (Settings → Usage), as {"epoch","since"} while on; null is off.
  `ALTER TABLE gond_settings ADD COLUMN usage_sharing TEXT;`,
  // A bot's own model, kept with where it was picked; the old column only ever held the default, read by nothing.
  `
  UPDATE gond_bots SET model = '';
  ALTER TABLE gond_bots ADD COLUMN model_for TEXT NOT NULL DEFAULT '';
  `,
  `
  ALTER TABLE gond_messages ADD COLUMN commerce_id TEXT;
  CREATE TABLE gond_commerce (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, thread_id TEXT NOT NULL REFERENCES gond_threads(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL REFERENCES gond_bots(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('products','checkout','order')), state TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, private TEXT,
    parent_id TEXT REFERENCES gond_commerce(id), action_key TEXT UNIQUE,
    next_check_at TEXT, lease_until TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX gond_commerce_owner ON gond_commerce(user_id, thread_id);
  CREATE INDEX gond_commerce_due ON gond_commerce(next_check_at) WHERE kind = 'order';
  CREATE UNIQUE INDEX gond_commerce_browser ON gond_commerce(bot_id) WHERE kind = 'checkout' AND state IN ('preparing','review','approved','submitting','unknown');
  CREATE TABLE gond_commerce_events (
    id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES gond_commerce(id) ON DELETE CASCADE,
    event_key TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(record_id, event_key)
  );
  `,
  forgetCardCodes,
  // Indexes for what runs on every tick or page load. A partial index is used only by a query whose
  // terms read exactly as its WHERE does, so `UNREAD_LINES` in data/threads.ts must keep these words.
  // A checkout's deadline is kept readable beside its sealed payload, so the tick reads only what is due;
  // no open row needs filling, since every checkout in review or approved expires at start.
  `
  CREATE INDEX gond_messages_unread ON gond_messages (thread_id, created_at, from_thread_id) WHERE author NOT IN ('you') AND kind IN ('message', 'approval', 'signin', 'teach') AND spoken = 0;
  CREATE INDEX gond_messages_cards ON gond_messages (approval_id) WHERE kind = 'signin';
  DROP INDEX IF EXISTS gond_messages_pending;
  CREATE INDEX gond_routines_due ON gond_routines (next_run_at) WHERE enabled = 1;
  CREATE INDEX gond_routine_runs_message ON gond_routine_runs (message_id);
  CREATE INDEX gond_attachments_message ON gond_attachments (message_id);
  CREATE INDEX gond_delegations_open ON gond_delegations (from_thread_id, created_at) WHERE status = 'open';
  CREATE INDEX gond_delegations_message ON gond_delegations (message_id) WHERE status = 'open';
  CREATE INDEX gond_teachings_thread ON gond_teachings (thread_id, status);
  CREATE INDEX gond_teachings_prompt ON gond_teachings (prompt_id) WHERE prompt_id IS NOT NULL;
  CREATE INDEX gond_space_seen_at ON gond_space_seen (at);
  CREATE INDEX gond_space_outbox_peer ON gond_space_outbox (peer_key, next_at);
  ALTER TABLE gond_commerce ADD COLUMN expires_at TEXT;
  CREATE INDEX gond_commerce_expiry ON gond_commerce (expires_at) WHERE kind = 'checkout' AND state IN ('review', 'approved');
  `,
  // Gumdrop and hex were retired; a bot that wore one wears the cog, as `toBot` already reads any shape it doesn't know.
  `UPDATE gond_bots SET shape = 'cog' WHERE shape IN ('gumdrop', 'hex')`,
  // Memory lives here, not on the computer: a bot's own (topic '' is its MEMORY.md) and each profile's team
  // memory. `moved_hash` is the last text moved in from a file on the computer, so a file that couldn't be
  // removed there isn't merged in again. The CLI session each agent is on, and what it has seen, live here too.
  `
  CREATE TABLE gond_bot_memory (
    bot_id TEXT NOT NULL REFERENCES gond_bots (id) ON DELETE CASCADE,
    topic TEXT NOT NULL,
    content TEXT NOT NULL,
    moved_hash TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (bot_id, topic)
  );
  CREATE TABLE gond_team_memory (
    user_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    content TEXT NOT NULL,
    moved_hash TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, topic)
  );
  CREATE TABLE gond_memory_moves (
    bot_id TEXT REFERENCES gond_bots (id) ON DELETE CASCADE,
    user_id TEXT,
    CHECK ((bot_id IS NULL) != (user_id IS NULL))
  );
  CREATE UNIQUE INDEX gond_memory_moves_owner ON gond_memory_moves (COALESCE(bot_id, ''), COALESCE(user_id, ''));
  CREATE TABLE gond_agent_sessions (
    agent_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES gond_bots (id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES gond_threads (id) ON DELETE CASCADE,
    run TEXT NOT NULL,
    session_id TEXT,
    seen_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX gond_agent_sessions_bot ON gond_agent_sessions (bot_id);
  `,
  markMemoryOnComputer,
  `DROP TABLE IF EXISTS gond_bot_avatars`,
  // Your details: what a person keeps about their household for bots to fill forms with. The fields are
  // sealed together, so a private one's value never leaves the API; the expiry stays readable for the
  // minute's sweep, and `reminded` is the last reminder sent for it (days before, 0 on the day).
  `
  CREATE TABLE gond_details (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    fields TEXT NOT NULL,
    expires_on TEXT,
    reminded INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX gond_details_user ON gond_details (user_id, label);
  CREATE INDEX gond_details_expiry ON gond_details (expires_on) WHERE expires_on IS NOT NULL;
  `,
  // A routine an app's event starts instead of its cron: the event it waits for, and the trigger Composio
  // keeps for it while it is on, by which an arriving event finds it.
  `
  ALTER TABLE gond_routines ADD COLUMN event TEXT;
  ALTER TABLE gond_routines ADD COLUMN event_id TEXT;
  CREATE INDEX gond_routines_event ON gond_routines (event_id) WHERE event_id IS NOT NULL;
  `,
  `
  ALTER TABLE gond_settings ADD COLUMN usage_keep_days INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE gond_settings ADD COLUMN attachments_keep_days INTEGER NOT NULL DEFAULT 0;
  `,
  // Bots may wear a picture again. The ones dropped above are gone, so every bot starts on its mascot.
  `
  CREATE TABLE gond_bot_avatars (
    bot_id TEXT PRIMARY KEY REFERENCES gond_bots (id) ON DELETE CASCADE,
    media_type TEXT NOT NULL,
    data BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  DELETE FROM gond_providers WHERE kind = 'voice';
  DELETE FROM gond_messages WHERE spoken = 1;
  DROP INDEX IF EXISTS gond_messages_unread;
  ALTER TABLE gond_messages DROP COLUMN spoken;
  CREATE INDEX gond_messages_unread ON gond_messages (thread_id, created_at, from_thread_id) WHERE author NOT IN ('you') AND kind IN ('message', 'approval', 'signin', 'teach');
  ALTER TABLE gond_user_prefs DROP COLUMN voice;
  ALTER TABLE gond_user_prefs DROP COLUMN voice_model;
  ALTER TABLE gond_user_prefs DROP COLUMN call_voice;
  ALTER TABLE gond_user_prefs DROP COLUMN call_model;
  `,
  `
  CREATE TABLE gond_server_identity (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    key TEXT NOT NULL,
    identity TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO gond_server_identity (id, key, identity, updated_at)
    SELECT 1, key, identity, updated_at FROM gond_federation
    WHERE id = 1 AND key IS NOT NULL AND identity IS NOT NULL;
  DELETE FROM gond_message_reactions WHERE author LIKE 'remote:%' OR message_id IN (SELECT id FROM gond_messages WHERE author LIKE 'remote:%');
  DELETE FROM gond_attachments WHERE message_id IN (SELECT id FROM gond_messages WHERE author LIKE 'remote:%');
  UPDATE gond_messages SET reply_to = NULL WHERE reply_to IN (SELECT id FROM gond_messages WHERE author LIKE 'remote:%');
  UPDATE gond_messages SET answering = NULL WHERE answering IN (SELECT id FROM gond_messages WHERE author LIKE 'remote:%');
  DELETE FROM gond_messages WHERE author LIKE 'remote:%';
  DROP INDEX IF EXISTS gond_space_lines_message;
  DROP INDEX IF EXISTS gond_space_seen_at;
  DROP INDEX IF EXISTS gond_space_outbox_peer;
  DROP TABLE IF EXISTS gond_space_outbox;
  DROP TABLE IF EXISTS gond_space_seen;
  DROP TABLE IF EXISTS gond_space_lines;
  DROP TABLE IF EXISTS gond_space_invites;
  DROP TABLE IF EXISTS gond_space_rules;
  DROP TABLE IF EXISTS gond_space_members;
  DROP TABLE IF EXISTS gond_space_gonds;
  DROP TABLE IF EXISTS gond_spaces;
  DROP TABLE IF EXISTS gond_peer_checks;
  DROP TABLE IF EXISTS gond_peers;
  DROP TABLE IF EXISTS gond_federation;
  ALTER TABLE gond_user_prefs DROP COLUMN space_level;
  ALTER TABLE gond_user_prefs DROP COLUMN space_bots;
  `,
  `
  CREATE TABLE IF NOT EXISTS gond_security_settings (
    user_id TEXT PRIMARY KEY,
    checker_mode TEXT NOT NULL DEFAULT 'selected',
    checker_model TEXT,
    strictness TEXT NOT NULL DEFAULT 'balanced',
    mail_privacy INTEGER NOT NULL DEFAULT 1,
    memory_guard INTEGER NOT NULL DEFAULT 1,
    observer_triggers INTEGER NOT NULL DEFAULT 1,
    allow_private_network_hosts TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS gond_security_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    bot_id TEXT,
    thread_id TEXT,
    category TEXT NOT NULL,
    tool TEXT,
    source TEXT,
    verdict TEXT NOT NULL,
    reason TEXT NOT NULL,
    basis TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS gond_security_events_user ON gond_security_events (user_id, created_at DESC);
  ALTER TABLE gond_routines ADD COLUMN owner_approved INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE gond_routines ADD COLUMN mode TEXT NOT NULL DEFAULT 'observer';
  ALTER TABLE gond_messages ADD COLUMN tainted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE gond_messages ADD COLUMN withdrawn_at TEXT;
  ALTER TABLE gond_messages ADD COLUMN from_check_in INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE gond_messages ADD COLUMN approval_answer INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE gond_threads ADD COLUMN session_tainted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE gond_threads ADD COLUMN taint_sources TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE gond_approvals ADD COLUMN execution_state TEXT;
  ALTER TABLE gond_approvals ADD COLUMN taint_sources TEXT;
  ALTER TABLE gond_approvals ADD COLUMN check_reason TEXT;
  `,
  `ALTER TABLE gond_security_settings ADD COLUMN hide_hidden_email_text INTEGER NOT NULL DEFAULT 1;`,
  useCodex,
  `
  CREATE TABLE gond_artifacts (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL REFERENCES gond_threads(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('markdown','html','svg','dashboard','calculator')),
    created_at TEXT NOT NULL,
    removed_at TEXT
  );
  CREATE INDEX gond_artifacts_thread ON gond_artifacts(thread_id, created_at);

  CREATE TABLE gond_artifact_versions (
    artifact_id TEXT NOT NULL REFERENCES gond_artifacts(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision > 0),
    message_id TEXT UNIQUE REFERENCES gond_messages(id) ON DELETE SET NULL,
    actor TEXT NOT NULL,
    write_key TEXT NOT NULL UNIQUE,
    request_hash TEXT NOT NULL,
    title TEXT NOT NULL,
    source TEXT,
    source_sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    format_version INTEGER NOT NULL,
    restored_from INTEGER,
    created_at TEXT NOT NULL,
    PRIMARY KEY (artifact_id, revision)
  );
  `,
  `ALTER TABLE gond_user_prefs ADD COLUMN artifact_keep_days INTEGER NOT NULL DEFAULT 0 CHECK (artifact_keep_days IN (0, 30, 60, 90));`,
  `ALTER TABLE gond_messages ADD COLUMN weather TEXT;`,
  `ALTER TABLE gond_user_prefs ADD COLUMN weather_unit TEXT NOT NULL DEFAULT 'auto' CHECK (weather_unit IN ('auto', 'C', 'F'));`,
  `
  CREATE INDEX gond_routine_runs_started ON gond_routine_runs (routine_id, message_id) WHERE status = 'started';
  ALTER TABLE gond_routines ADD COLUMN overlap_skips INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE gond_event_receipts (
    routine_id TEXT NOT NULL REFERENCES gond_routines (id) ON DELETE CASCADE,
    delivery_id TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (routine_id, delivery_id)
  );
  CREATE INDEX gond_event_receipts_age ON gond_event_receipts (received_at);
  CREATE TABLE gond_send_receipts (
    thread_id TEXT NOT NULL REFERENCES gond_threads (id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    PRIMARY KEY (thread_id, client_id)
  );
  ALTER TABLE gond_messages ADD COLUMN delegation_id TEXT;
  CREATE INDEX gond_pending_handoff ON gond_messages (delegation_id) WHERE delegation_id IS NOT NULL AND answered_at IS NULL;
  ALTER TABLE gond_follow_ups ADD COLUMN delegation_id TEXT;
  `,
  `
  ALTER TABLE gond_routines ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE gond_thread_summaries ADD COLUMN through_id TEXT;
  ALTER TABLE gond_routines ADD COLUMN retry_at TEXT;
  ALTER TABLE gond_routines ADD COLUMN watch_snapshot TEXT;
  ALTER TABLE gond_routine_runs ADD COLUMN scheduled INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE gond_routine_history (
    bot_id TEXT NOT NULL, routine_id TEXT NOT NULL, outcome TEXT NOT NULL, occurred_at TEXT NOT NULL
  );
  CREATE INDEX gond_history_by_bot ON gond_routine_history (bot_id, occurred_at);
  CREATE INDEX gond_message_answers ON gond_messages (answering) WHERE answering IS NOT NULL;
  CREATE TABLE gond_action_receipts (
    message_id TEXT NOT NULL REFERENCES gond_messages(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL, tool TEXT NOT NULL, request_key TEXT NOT NULL,
    confirmed_at TEXT, receipt TEXT,
    PRIMARY KEY (message_id, bot_id, tool, request_key)
  );
  CREATE TABLE gond_interrupted_steps (
    message_id TEXT PRIMARY KEY REFERENCES gond_messages(id) ON DELETE CASCADE,
    steps TEXT NOT NULL, failed INTEGER NOT NULL, pending INTEGER NOT NULL, updated_at TEXT NOT NULL
  );
  `,
  `
  CREATE INDEX gond_messages_thread_rowid ON gond_messages (thread_id);
  CREATE INDEX gond_messages_unanswered_thread ON gond_messages (thread_id) WHERE answered_at IS NULL;
  CREATE INDEX gond_messages_check_ins ON gond_messages (thread_id, created_at) WHERE check_in = 1;
  CREATE INDEX gond_bots_hidden_thread ON gond_bots (thread_id) WHERE hidden = 1;
  CREATE INDEX gond_routines_bot_created ON gond_routines (bot_id, created_at);
  CREATE INDEX gond_routine_runs_time ON gond_routine_runs (routine_id, started_at);
  CREATE INDEX gond_approvals_thread_created ON gond_approvals (thread_id, created_at);
  CREATE INDEX gond_approvals_created ON gond_approvals (created_at);
  CREATE INDEX gond_usage_created ON gond_usage (created_at);
  CREATE INDEX gond_attachments_created ON gond_attachments (created_at);
  `,
  `
  ALTER TABLE gond_routine_runs ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE gond_routine_runs ADD COLUMN outcome TEXT;
  ALTER TABLE gond_routine_runs ADD COLUMN failure_id TEXT;
  CREATE INDEX gond_runs_finished ON gond_routine_runs (routine_id, finished_at);
  CREATE INDEX gond_runs_failed ON gond_routine_runs (routine_id, finished_at) WHERE status = 'failed';
  UPDATE gond_routine_runs AS x SET outcome = h.outcome FROM gond_routine_history h
    WHERE x.routine_id = h.routine_id AND x.finished_at = h.occurred_at
      AND h.outcome IN ('quiet', 'unchanged', 'account')
      AND (SELECT COUNT(*) FROM gond_routine_runs r WHERE r.routine_id = h.routine_id AND r.finished_at = h.occurred_at) = 1;
  INSERT INTO gond_routine_runs (id, routine_id, status, started_at, finished_at, scheduled, outcome)
    SELECT 'skip-' || h.rowid, h.routine_id, 'skipped', h.occurred_at, h.occurred_at, 1, 'overlap'
    FROM gond_routine_history h JOIN gond_routines r ON r.id = h.routine_id WHERE h.outcome = 'overlap';
  CREATE INDEX gond_approval_messages ON gond_messages (approval_id) WHERE kind = 'approval';
  `,
  `
  ALTER TABLE gond_bots DROP COLUMN expression;
  UPDATE gond_bots SET color = '#2F6FD6' WHERE upper(color) = '#0B8EC8';
  UPDATE gond_bots SET color = '#E04E0A' WHERE upper(color) = '#D8620F';
  `,
  `ALTER TABLE gond_user_prefs ADD COLUMN thinking_animation TEXT;`,
  `CREATE TABLE gond_fokus (
     user_id TEXT PRIMARY KEY, origin TEXT NOT NULL, client_id TEXT NOT NULL,
     oauth TEXT, synced_at TEXT, error TEXT
   );`,
  `ALTER TABLE gond_fokus ADD COLUMN subscription TEXT;
   CREATE TABLE gond_fokus_wakes (
     user_id TEXT NOT NULL, delivery TEXT NOT NULL, message_id TEXT NOT NULL, bot_id TEXT NOT NULL,
     received INTEGER NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id,delivery)
   );
   CREATE INDEX gond_fokus_wakes_bot ON gond_fokus_wakes(user_id,bot_id,received);`,
];

/**
 * Every bot and profile there was when memory moved into the database still has its memory on the
 * computer; each waits there until it is moved in (`moveMemoryIn`). One made after this never had any.
 * On a new install the sign-in tables aren't made yet, and nobody is waiting.
 */
function markMemoryOnComputer(db: Database) {
  db.exec("INSERT OR IGNORE INTO gond_memory_moves (bot_id) SELECT id FROM gond_bots");
  const users = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user'").get();
  if (users) db.exec(`INSERT OR IGNORE INTO gond_memory_moves (user_id) SELECT id FROM "user"`);
  else db.exec("INSERT OR IGNORE INTO gond_memory_moves (user_id) SELECT DISTINCT user_id FROM gond_bots WHERE user_id IS NOT NULL");
}

/**
 * A saved card never keeps its security code: it is typed at each payment. Cards saved while codes
 * were kept lose theirs here, once.
 */
export function forgetCardCodes(db: Database) {
  const rows = db.query("SELECT rowid AS rid, value FROM gond_secrets WHERE card IS NOT NULL").all() as { rid: number; value: string }[];
  for (const row of rows) {
    let card: Record<string, unknown>;
    try {
      card = JSON.parse(decryptSecret(row.value)) as Record<string, unknown>;
    } catch (error) {
      // Without the key nothing here can be read or changed; the card is useless either way.
      if (error instanceof SecretKeyError) return;
      continue;
    }
    if (card.cvc) db.query("UPDATE gond_secrets SET value = ? WHERE rowid = ?").run(encryptSecret(JSON.stringify({ ...card, cvc: "" })), row.rid);
  }
}

/**
 * A message may now be a "Show me how" card. The CHECK on its kind can only change by rebuilding the
 * table, inside the migration's transaction where foreign keys stay on, so dropping the old table
 * would take every reaction with it: they are set aside and put back. Row ids are kept, since the
 * search index follows them, and the index is rebuilt at the end.
 */
function allowTeachMessages(db: Database) {
  db.exec(`
  CREATE TEMP TABLE gond_reactions_kept AS SELECT * FROM gond_message_reactions;
  CREATE TABLE gond_messages_next (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES "gond_threads" (id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'event', 'activity', 'approval', 'secret', 'prompt', 'signin', 'teach')),
    body TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    depth INTEGER NOT NULL DEFAULT 0,
    approval_id TEXT,
    from_thread_id TEXT,
    claimed_by TEXT,
    answered_at TEXT,
    created_at TEXT NOT NULL,
    steered INTEGER NOT NULL DEFAULT 0,
    reply_to TEXT,
    spoken INTEGER NOT NULL DEFAULT 0,
    answering TEXT,
    sent_to TEXT
  );
  INSERT INTO gond_messages_next (rowid, id, thread_id, author, kind, body, attachments, depth, approval_id, from_thread_id, claimed_by, answered_at, created_at, steered, reply_to, spoken, answering, sent_to)
    SELECT rowid, id, thread_id, author, kind, body, attachments, depth, approval_id, from_thread_id, claimed_by, answered_at, created_at, steered, reply_to, spoken, answering, sent_to FROM gond_messages;
  DROP TABLE gond_messages;
  ALTER TABLE gond_messages_next RENAME TO gond_messages;
  INSERT OR IGNORE INTO gond_message_reactions SELECT * FROM gond_reactions_kept;
  DROP TABLE gond_reactions_kept;
  CREATE INDEX gond_messages_thread ON gond_messages (thread_id, created_at);
  CREATE INDEX gond_messages_pending ON gond_messages (answered_at) WHERE answered_at IS NULL AND author IN ('you', 'routine');
  CREATE INDEX gond_messages_author ON gond_messages (thread_id, author, created_at);
  CREATE INDEX gond_messages_open ON gond_messages (created_at) WHERE answered_at IS NULL AND claimed_by IS NULL;
  CREATE INDEX gond_messages_from ON gond_messages (from_thread_id, created_at) WHERE from_thread_id IS NOT NULL;
  CREATE TRIGGER gond_messages_fts_insert AFTER INSERT ON gond_messages BEGIN
    INSERT INTO gond_messages_fts (rowid, body) VALUES (new.rowid, new.body);
  END;
  CREATE TRIGGER gond_messages_fts_delete AFTER DELETE ON gond_messages BEGIN
    INSERT INTO gond_messages_fts (gond_messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  END;
  CREATE TRIGGER gond_messages_fts_update AFTER UPDATE OF body ON gond_messages BEGIN
    INSERT INTO gond_messages_fts (gond_messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
    INSERT INTO gond_messages_fts (rowid, body) VALUES (new.rowid, new.body);
  END;
  INSERT INTO gond_messages_fts (gond_messages_fts) VALUES ('rebuild');
  `);
}

/**
 * A message may now be a "Take Control" card. As with the teach card, the CHECK on the kind can
 * only change by rebuilding the table; reactions are set aside and put back, row ids are kept for
 * the search index, and the index is rebuilt.
 */
function allowControlMessages(db: Database) {
  db.exec(`
  CREATE TEMP TABLE gond_reactions_kept AS SELECT * FROM gond_message_reactions;
  CREATE TABLE gond_messages_next (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES "gond_threads" (id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'event', 'activity', 'approval', 'secret', 'prompt', 'signin', 'teach', 'control')),
    body TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    depth INTEGER NOT NULL DEFAULT 0,
    approval_id TEXT,
    from_thread_id TEXT,
    claimed_by TEXT,
    answered_at TEXT,
    created_at TEXT NOT NULL,
    steered INTEGER NOT NULL DEFAULT 0,
    reply_to TEXT,
    spoken INTEGER NOT NULL DEFAULT 0,
    answering TEXT,
    sent_to TEXT
  );
  INSERT INTO gond_messages_next (rowid, id, thread_id, author, kind, body, attachments, depth, approval_id, from_thread_id, claimed_by, answered_at, created_at, steered, reply_to, spoken, answering, sent_to)
    SELECT rowid, id, thread_id, author, kind, body, attachments, depth, approval_id, from_thread_id, claimed_by, answered_at, created_at, steered, reply_to, spoken, answering, sent_to FROM gond_messages;
  DROP TABLE gond_messages;
  ALTER TABLE gond_messages_next RENAME TO gond_messages;
  INSERT OR IGNORE INTO gond_message_reactions SELECT * FROM gond_reactions_kept;
  DROP TABLE gond_reactions_kept;
  CREATE INDEX gond_messages_thread ON gond_messages (thread_id, created_at);
  CREATE INDEX gond_messages_pending ON gond_messages (answered_at) WHERE answered_at IS NULL AND author IN ('you', 'routine');
  CREATE INDEX gond_messages_author ON gond_messages (thread_id, author, created_at);
  CREATE INDEX gond_messages_open ON gond_messages (created_at) WHERE answered_at IS NULL AND claimed_by IS NULL;
  CREATE INDEX gond_messages_from ON gond_messages (from_thread_id, created_at) WHERE from_thread_id IS NOT NULL;
  CREATE TRIGGER gond_messages_fts_insert AFTER INSERT ON gond_messages BEGIN
    INSERT INTO gond_messages_fts (rowid, body) VALUES (new.rowid, new.body);
  END;
  CREATE TRIGGER gond_messages_fts_delete AFTER DELETE ON gond_messages BEGIN
    INSERT INTO gond_messages_fts (gond_messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  END;
  CREATE TRIGGER gond_messages_fts_update AFTER UPDATE OF body ON gond_messages BEGIN
    INSERT INTO gond_messages_fts (gond_messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
    INSERT INTO gond_messages_fts (rowid, body) VALUES (new.rowid, new.body);
  END;
  INSERT INTO gond_messages_fts (gond_messages_fts) VALUES ('rebuild');
  `);
}

export const RENAME_VERSION = MIGRATIONS.indexOf(renameLegacyObjects) + 1;
export const CALLS_OUT_VERSION = MIGRATIONS.indexOf(CALLS_OUT) + 1;
export const TEACH_CARDS_VERSION = MIGRATIONS.indexOf(allowTeachMessages) + 1;
export const CONTROL_CARDS_VERSION = MIGRATIONS.indexOf(allowControlMessages) + 1;
export const SEARCH_INDEX_VERSION = MIGRATIONS.findIndex((step) => typeof step === "string" && step.includes("CREATE VIRTUAL TABLE gond_messages_fts")) + 1;
export const XAI_KEYS_VERSION = MIGRATIONS.indexOf(foldXaiKeys) + 1;
export const VOICE_KEYS_VERSION = MIGRATIONS.indexOf(VOICE_KEYS) + 1;
export const MEMORY_MOVES_VERSION = MIGRATIONS.indexOf(markMemoryOnComputer) + 1;
export const BOT_PICTURES_GONE_VERSION = MIGRATIONS.findIndex((step) => typeof step === "string" && step.includes("DROP TABLE IF EXISTS gond_bot_avatars")) + 1;
export const VOICE_GONE_VERSION = MIGRATIONS.findIndex((step) => typeof step === "string" && step.includes("ALTER TABLE gond_messages DROP COLUMN spoken")) + 1;
export const SPACES_GONE_VERSION = MIGRATIONS.findIndex((step) => typeof step === "string" && step.includes("CREATE TABLE gond_server_identity")) + 1;
export const CODEX_VERSION = MIGRATIONS.indexOf(useCodex) + 1;
export const ARTIFACTS_VERSION = MIGRATIONS.findIndex((step) => typeof step === "string" && step.includes("CREATE TABLE gond_artifacts (")) + 1;
export const ROUTINE_HISTORY_VERSION = MIGRATIONS.findIndex((step) => typeof step === "string" && step.includes("CREATE INDEX gond_runs_finished")) + 1;
export const LATEST_VERSION = MIGRATIONS.length;

type Named = { name: string; sql: string | null };

function renameLegacyObjects(db: Database) {
  db.exec("DROP TRIGGER IF EXISTS kru_single_user");
  const tables = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'kru\\_%' ESCAPE '\\'").all() as Named[];
  for (const table of tables) {
    db.exec(`ALTER TABLE "${table.name}" RENAME TO "${table.name.replace(/^kru_/, "gond_")}"`);
  }
  const indexes = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'kru\\_%' ESCAPE '\\' AND sql IS NOT NULL").all() as Named[];
  for (const index of indexes) {
    db.exec(`DROP INDEX "${index.name}"`);
    db.exec(index.sql!.replaceAll("kru_", "gond_"));
  }
  const left = db.query("SELECT name FROM sqlite_master WHERE name LIKE 'kru\\_%' ESCAPE '\\'").all() as { name: string }[];
  if (left.length > 0) throw new Error(`Legacy objects still named kru_: ${left.map((r) => r.name).join(", ")}`);
}

/**
 * xAI's API was a kind of key of its own. It speaks OpenAI's, so a saved one becomes the person's
 * OpenAI-compatible key, unless they have one already, and whatever named it names that.
 */
function foldXaiKeys(db: Database) {
  db.exec("DELETE FROM gond_providers WHERE kind = 'xai' AND user_id IN (SELECT user_id FROM gond_providers WHERE kind = 'openai')");
  db.exec("UPDATE gond_providers SET kind = 'openai' WHERE kind = 'xai'");
  db.exec("UPDATE gond_usage SET source = 'openai' WHERE source = 'xai'");
  const rows = db.query("SELECT user_id, engines FROM gond_user_ai WHERE engines LIKE '%\"xai\"%'").all() as { user_id: string; engines: string }[];
  for (const row of rows) {
    let engines: Record<string, unknown>;
    try {
      engines = JSON.parse(row.engines) as Record<string, unknown>;
    } catch {
      continue;
    }
    for (const config of Object.values(engines)) {
      if (config && typeof config === "object" && (config as { provider?: unknown }).provider === "xai") (config as { provider: string }).provider = "openai";
    }
    db.query("UPDATE gond_user_ai SET engines = ? WHERE user_id = ?").run(JSON.stringify(engines), row.user_id);
  }
}

function useCodex(db: Database) {
  const rows = db.query("SELECT user_id, engine, enabled, engines FROM gond_user_ai").all() as { user_id: string; engine: string; enabled: string | null; engines: string }[];
  for (const row of rows) {
    let engines: Record<string, { provider?: string; model?: string }> = {};
    let enabled: string[] = [];
    try {
      const settings = JSON.parse(row.engines);
      if (settings && typeof settings === "object" && !Array.isArray(settings)) engines = settings;
      const list = JSON.parse(row.enabled ?? "[]");
      if (Array.isArray(list)) enabled = list;
    } catch {
    }
    const legacy = engines.api?.provider === "chatgpt";
    const rename = (engine: string) => engine === "chatgpt" || (legacy && engine === "api") ? "codex" : engine;
    if (!legacy && !engines.chatgpt && row.engine !== "chatgpt" && !enabled.includes("chatgpt")) continue;
    const model = engines.chatgpt?.model || (legacy ? engines.api?.model : "") || engines.codex?.model || "";
    const next = { ...engines, codex: { access: "plan", model } } as Record<string, unknown>;
    delete next.chatgpt;
    if (legacy) delete next.api;
    db.query("UPDATE gond_user_ai SET engine = ?, enabled = ?, engines = ? WHERE user_id = ?")
      .run(rename(row.engine), JSON.stringify([...new Set(enabled.map(rename))]), JSON.stringify(next), row.user_id);
  }
  db.exec(`
    UPDATE gond_bots SET model_for = 'codex:plan' WHERE model_for IN ('chatgpt', 'api:chatgpt');
    UPDATE gond_usage SET source = 'codex' WHERE source = 'chatgpt';
    DELETE FROM gond_providers WHERE kind = 'chatgpt';
    ALTER TABLE gond_user_prefs DROP COLUMN chatgpt_client;
  `);
}

function hasTable(db: Database, name: string) {
  return Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

export function runMigrations(db: Database, upTo = MIGRATIONS.length) {
  if (hasTable(db, "kru_schema") && !hasTable(db, "gond_schema")) db.exec("ALTER TABLE kru_schema RENAME TO gond_schema");
  db.exec("CREATE TABLE IF NOT EXISTS gond_schema (version INTEGER NOT NULL)");
  const row = db.query("SELECT MAX(version) AS v FROM gond_schema").get() as { v: number | null } | null;
  let version = row?.v ?? 0;
  while (version < Math.min(upTo, MIGRATIONS.length)) {
    const step = MIGRATIONS[version]!;
    db.transaction(() => {
      if (typeof step === "string") db.exec(step);
      else step(db);
      db.query("INSERT INTO gond_schema (version) VALUES (?)").run(version + 1);
    })();
    version += 1;
  }
  return version;
}
