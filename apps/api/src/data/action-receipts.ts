import { createHash } from "node:crypto";
import { ensureDatabase } from "../db/init.ts";
import { now } from "../ids.ts";

export type ActionScope = { botId: string; messageId: string; signal?: AbortSignal; original?: Record<string, unknown> };
type ProviderResult = { successful: boolean; logId?: string | null; data?: unknown };
const where = "message_id = ? AND bot_id = ? AND tool = ? AND request_key = ?";

function requestKey(input: Record<string, unknown>) {
  const text = JSON.stringify(input, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash("sha256").update(text).digest("hex");
}

export function previousWrite(scope: ActionScope, tool: string, input: Record<string, unknown>): string | null {
  const row = ensureDatabase().query(`SELECT confirmed_at, receipt FROM gond_action_receipts WHERE ${where}`)
    .get(scope.messageId, scope.botId, tool, requestKey(input)) as { confirmed_at: string | null; receipt: string | null } | null;
  if (!row) return null;
  return row.confirmed_at
    ? `${tool} already succeeded for this request${row.receipt ? ` (receipt ${row.receipt})` : ""}. Do not repeat it.`
    : `The outcome of ${tool} is uncertain. Check the app before doing anything else. Do not repeat the action.`;
}

export async function sendOnce<T extends ProviderResult>(scope: ActionScope, tool: string, input: Record<string, unknown>, send: () => Promise<T>): Promise<T> {
  scope.signal?.throwIfAborted();
  const db = ensureDatabase();
  const requests = new Map([[requestKey(input), input]]);
  if (scope.original) requests.set(requestKey(scope.original), scope.original);
  const prefix = [scope.messageId, scope.botId, tool];
  db.transaction(() => {
    for (const [key, args] of requests) {
      const claimed = db.query("INSERT INTO gond_action_receipts (message_id, bot_id, tool, request_key) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").run(...prefix, key);
      if (!claimed.changes) throw new Error(previousWrite(scope, tool, args)!);
    }
  }).immediate();
  const result = await send();
  const id = result.logId ?? (result.data as { id?: unknown } | null)?.id;
  const receipt = typeof id === "string" && /^[\w.:-]{1,200}$/.test(id) ? id : null;
  db.transaction(() => {
    for (const key of requests.keys()) {
      if (result.successful) db.query(`UPDATE gond_action_receipts SET confirmed_at = ?, receipt = ? WHERE ${where}`).run(now(), receipt, ...prefix, key);
      else if (result.successful === false) db.query(`DELETE FROM gond_action_receipts WHERE ${where}`).run(...prefix, key);
    }
  }).immediate();
  return result;
}
