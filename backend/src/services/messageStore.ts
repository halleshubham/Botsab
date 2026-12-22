import { BufferJSON } from "@whiskeysockets/baileys";
import { db } from "../db/index.js";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";
import type { ContextMessage } from "./messageBuffer.js";
import type { DownloadableMessage } from "./incoming.js";

/**
 * Stored message history: the newest `messageHistoryPerChat` messages of each
 * chat, for `messageRetentionDays`. Holds what the API returns (text, sender,
 * media details, link previews) and, for media, what a download needs (no
 * thumbnail, no file).
 */

export type StoredMessage = Omit<ContextMessage, "message">;

const enabled = () => config.messageHistoryPerChat > 0 && config.messageRetentionDays > 0;
const cutoff = () => Math.floor(Date.now() / 1000) - config.messageRetentionDays * 24 * 60 * 60;

// one write at a time per chat, so concurrent trims don't contend
const queues = new Map<string, Promise<void>>();

/** Save messages of one chat (re-delivery replaces), then trim the chat to the cap. */
export function saveMessages(
  instanceId: string,
  chatJid: string,
  items: { item: ContextMessage; participant?: string | null }[]
): Promise<void> {
  const key = `${instanceId}|${chatJid}`;
  const run = (queues.get(key) ?? Promise.resolve()).then(() => writeMessages(instanceId, chatJid, items));
  const tail = run.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

async function writeMessages(
  instanceId: string,
  chatJid: string,
  items: { item: ContextMessage; participant?: string | null }[]
): Promise<void> {
  if (!enabled()) return;
  const min = cutoff();
  const rows = items
    .filter(({ item }) => item.timestamp == null || item.timestamp >= min)
    .slice(-config.messageHistoryPerChat)
    .map(({ item, participant }) => {
      const { message: _raw, ...data } = item;
      return {
        instance_id: instanceId, chat_jid: chatJid, msg_id: item.id, from_me: item.fromMe,
        participant: participant ?? null, ts: item.timestamp, data: JSON.stringify(data),
        media: item.message ? JSON.stringify(item.message, BufferJSON.replacer) : null,
      };
    });
  if (rows.length === 0) return;
  await db.transaction(async (trx) => {
    await trx("chat_messages").insert(rows)
      .onConflict(["instance_id", "chat_jid", "msg_id"]).merge(["from_me", "participant", "ts", "data", "media"]);
    // keep the newest N of this chat
    await trx.raw(
      `DELETE FROM chat_messages WHERE instance_id = ? AND chat_jid = ? AND msg_id NOT IN (
         SELECT msg_id FROM chat_messages WHERE instance_id = ? AND chat_jid = ?
         ORDER BY ts DESC NULLS LAST, created_at DESC LIMIT ?)`,
      [instanceId, chatJid, instanceId, chatJid, config.messageHistoryPerChat]
    );
  });
}

/** History sync: keep each chat's newest messages. */
export async function saveHistory(
  instanceId: string,
  items: { chatJid: string; item: ContextMessage; participant?: string | null }[]
): Promise<void> {
  if (!enabled()) return;
  const byChat = new Map<string, { item: ContextMessage; participant?: string | null }[]>();
  for (const m of items) {
    if (!byChat.has(m.chatJid)) byChat.set(m.chatJid, []);
    byChat.get(m.chatJid)!.push(m);
  }
  for (const [chatJid, list] of byChat) {
    list.sort((a, b) => (a.item.timestamp ?? 0) - (b.item.timestamp ?? 0));
    await saveMessages(instanceId, chatJid, list);
  }
}

/** A chat's newest `n` stored messages across the given IDs, oldest first. */
export async function storedMessages(
  instanceId: string,
  chatJids: string[],
  n: number
): Promise<{ chatJid: string; participant: string | null; hasMedia: boolean; item: StoredMessage }[]> {
  if (chatJids.length === 0 || n <= 0) return [];
  const rows = await db("chat_messages")
    .select("chat_jid", "participant", "data", db.raw("media IS NOT NULL AS has_media"))
    .where({ instance_id: instanceId }).whereIn("chat_jid", chatJids)
    .orderByRaw("ts DESC NULLS LAST, created_at DESC").limit(n);
  return rows.reverse().map((r) => ({ chatJid: r.chat_jid, participant: r.participant, hasMedia: !!r.has_media, item: r.data as StoredMessage }));
}

/** A stored message's downloadable media, by message id */
export async function storedMedia(instanceId: string, messageId: string): Promise<DownloadableMessage | null> {
  const row = await db("chat_messages").select("media")
    .where({ instance_id: instanceId, msg_id: messageId }).whereNotNull("media").first();
  return row ? (JSON.parse(row.media, BufferJSON.reviver) as DownloadableMessage) : null;
}

/** Remove stored messages: all of an instance's, or those of some chats. */
export async function deleteMessages(instanceId: string, chatJids?: string[]): Promise<void> {
  const q = db("chat_messages").where({ instance_id: instanceId });
  if (chatJids) q.whereIn("chat_jid", chatJids);
  await q.delete();
}

/** Messages past the retention period go; run hourly with the chat cleanup. */
export async function pruneOldMessages(): Promise<number> {
  if (config.messageRetentionDays <= 0) return 0;
  return db("chat_messages").where("ts", "<", cutoff()).delete();
}

export function startMessagesCleanup(): void {
  const run = () =>
    pruneOldMessages()
      .then((n) => { if (n > 0) logger.info({ removed: n }, "Removed old stored messages"); })
      .catch((err) => logger.error({ err: err instanceof Error ? err.message : err }, "Message history cleanup failed"));
  void run();
  setInterval(run, 60 * 60 * 1000).unref();
}
