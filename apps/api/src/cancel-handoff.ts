import { getBot } from "./data/bots.ts";
import { type Delegation, finishDelegation, openDelegationsFrom } from "./data/delegations.ts";
import { cancelFollowUpsIn } from "./data/follow-ups.ts";
import { markAnswered } from "./data/threads.ts";
import { transaction } from "./db/init.ts";
import { threadChanged } from "./events.ts";

type Report = { teammates: string[]; sent: number; followUps: number };

export async function cancelHandoff(root: Delegation, why: string, interrupt: (id: string) => Promise<boolean>, report?: Report) {
  const messages = new Set<string>();
  const threads = new Set<string>();
  transaction((db) => {
    const pending = [root];
    while (pending.length) {
      const handoff = pending.pop()!;
      finishDelegation(handoff.id, "cancelled", why);
      pending.push(...openDelegationsFrom(handoff.toThreadId, handoff.id));
      const followUps = cancelFollowUpsIn(handoff.toThreadId, handoff.id);
      const linked = db.query(`SELECT id, thread_id FROM gond_messages WHERE answered_at IS NULL AND
        (delegation_id = ? OR id IN (SELECT result_message_id FROM gond_delegations WHERE parent_id = ?))`)
        .all(handoff.id, handoff.id) as { id: string; thread_id: string }[];
      if (report) {
        const name = getBot(handoff.toBotId)?.name;
        if (name && !report.teammates.includes(name)) report.teammates.push(name);
        report.followUps += followUps;
        report.sent += linked.length;
      }
      messages.add(handoff.messageId);
      threads.add(handoff.toThreadId);
      for (const row of linked) {
        messages.add(row.id);
        threads.add(row.thread_id);
      }
    }
    for (const id of messages) markAnswered(id);
  });
  for (const threadId of threads) threadChanged(threadId);
  await Promise.all([...messages].map(interrupt));
}
