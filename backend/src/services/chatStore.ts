import { db } from "../db/index.js";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";

// Chat list with unread counts, built from Baileys' chat events:
// - chats from sync (messaging-history.set, chats.upsert) carry the TOTAL
//   unread count from WhatsApp
// - chats.update carries a CHANGE: n > 0 new unread messages, 0 read (on the
//   phone or via Botsab), -1 marked unread without a count, null no change
// Unread counts are only as complete as what WhatsApp sent: the full chat
// list arrives when a device is first linked.

export type ChatType = "all" | "direct" | "group";

/** Chats worth listing: direct chats and groups (not status, broadcasts or channels). */
export function isListableChat(jid: string | null | undefined): jid is string {
  return !!jid && /@(s\.whatsapp\.net|lid|g\.us)$/.test(jid);
}

const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "");
const phoneOf = (jid: string) => (jid.endsWith("@s.whatsapp.net") ? digits(jid.split("@")[0].split(":")[0]) : null);

/** New unread count after a chats.update change (null/undefined = no change). */
export function applyUnreadChange(current: number, change: number | null | undefined): number {
  if (change === null || change === undefined) return current;
  if (change > 0) return Math.max(current, 0) + change;
  if (change === 0) return 0;
  return current > 0 ? current : -1; // marked unread: keep a real count if we have one
}

type SyncedChat = {
  id?: string | null;
  name?: string | null;
  unreadCount?: number | null;
  archived?: boolean | null;
  conversationTimestamp?: number | { toNumber(): number } | null;
};
const toSeconds = (t: SyncedChat["conversationTimestamp"]) =>
  t == null ? null : typeof t === "number" ? t : Number(t.toNumber());

/** Chats from sync: their unread count is a total, so it replaces ours. */
export async function upsertSyncedChats(instanceId: string, chats: SyncedChat[]): Promise<void> {
  const rows = chats
    .filter((c) => isListableChat(c.id))
    .map((c) => ({
      instance_id: instanceId,
      jid: c.id as string,
      phone: phoneOf(c.id as string),
      name: c.name ?? null,
      is_group: (c.id as string).endsWith("@g.us"),
      unread_count: typeof c.unreadCount === "number" ? c.unreadCount : 0,
      archived: !!c.archived,
      last_message_at: toSeconds(c.conversationTimestamp),
      updated_at: new Date(),
    }));
  for (let i = 0; i < rows.length; i += 500) {
    await db("chats")
      .insert(rows.slice(i, i + 500))
      .onConflict(["instance_id", "jid"])
      .merge({
        unread_count: db.raw("excluded.unread_count"),
        archived: db.raw("excluded.archived"),
        name: db.raw("COALESCE(excluded.name, chats.name)"),
        phone: db.raw("COALESCE(chats.phone, excluded.phone)"),
        last_message_at: db.raw("GREATEST(chats.last_message_at, excluded.last_message_at)"),
        updated_at: db.raw("excluded.updated_at"),
      });
  }
}

type ChatChange = { id?: string | null; unreadCount?: number | null; archived?: boolean | null; name?: string | null };

/** chats.update: unread count changes are applied atomically in SQL, so concurrent events add up. */
export async function applyChatUpdates(instanceId: string, updates: ChatChange[]): Promise<void> {
  for (const u of updates) {
    if (!isListableChat(u.id)) continue;
    const jid = u.id;
    const change = u.unreadCount;
    const initial = applyUnreadChange(0, change);
    const merge: Record<string, unknown> = { updated_at: new Date() };
    if (change !== null && change !== undefined) {
      merge.unread_count =
        change > 0 ? db.raw("GREATEST(chats.unread_count, 0) + ?", [change])
        : change === 0 ? 0
        : db.raw("CASE WHEN chats.unread_count > 0 THEN chats.unread_count ELSE -1 END");
    }
    if (typeof u.archived === "boolean") merge.archived = u.archived;
    if (u.name) merge.name = u.name;
    await db("chats")
      .insert({
        instance_id: instanceId, jid, phone: phoneOf(jid), name: u.name ?? null, is_group: jid.endsWith("@g.us"),
        unread_count: initial, archived: !!u.archived, updated_at: new Date(),
      })
      .onConflict(["instance_id", "jid"])
      .merge(merge);
  }
}

/** Every message: keeps the chat's last message, and its name/phone when we learn them. */
export async function recordMessage(
  instanceId: string,
  m: { chat: string; isGroup: boolean; text: string | null; fromMe: boolean; timestamp: number | null; senderName?: string | null; senderPhone?: string | null }
): Promise<void> {
  if (!isListableChat(m.chat)) return;
  const at = m.timestamp ?? Math.floor(Date.now() / 1000);
  // A direct chat is named after the other person: their pushName, only from their own messages
  const name = !m.isGroup && !m.fromMe ? m.senderName ?? null : null;
  const phone = !m.isGroup ? (m.fromMe ? phoneOf(m.chat) : digits(m.senderPhone) || phoneOf(m.chat)) : null;
  await db("chats")
    .insert({
      instance_id: instanceId, jid: m.chat, phone, name, is_group: m.isGroup, unread_count: 0,
      last_message_at: at, last_message_text: m.text, last_message_from_me: m.fromMe, updated_at: new Date(),
    })
    .onConflict(["instance_id", "jid"])
    .merge({
      // only move forward: an older message (e.g. from offline delivery) doesn't replace a newer one
      last_message_text: db.raw("CASE WHEN chats.last_message_at IS NULL OR excluded.last_message_at >= chats.last_message_at THEN excluded.last_message_text ELSE chats.last_message_text END"),
      last_message_from_me: db.raw("CASE WHEN chats.last_message_at IS NULL OR excluded.last_message_at >= chats.last_message_at THEN excluded.last_message_from_me ELSE chats.last_message_from_me END"),
      last_message_at: db.raw("GREATEST(chats.last_message_at, excluded.last_message_at)"),
      name: db.raw("COALESCE(chats.name, excluded.name)"),
      phone: db.raw("COALESCE(chats.phone, excluded.phone)"),
      updated_at: db.raw("excluded.updated_at"),
    });
}

export async function markChatsRead(instanceId: string, jids: string[]): Promise<void> {
  if (jids.length === 0) return;
  await db("chats").where({ instance_id: instanceId }).whereIn("jid", jids).update({ unread_count: 0, updated_at: new Date() });
}

export async function deleteChats(instanceId: string, jids?: string[]): Promise<void> {
  const q = db("chats").where({ instance_id: instanceId });
  if (jids) q.whereIn("jid", jids);
  await q.delete();
}

export async function listChats(instanceId: string, opts: { unread: boolean; type: ChatType; limit: number; includeArchived: boolean }) {
  const base = () => {
    const q = db("chats as c").where("c.instance_id", instanceId);
    if (opts.type === "direct") q.where("c.is_group", false);
    if (opts.type === "group") q.where("c.is_group", true);
    if (!opts.includeArchived) q.where("c.archived", false);
    return q;
  };
  const rowsQ = base()
    .leftJoin("whatsapp_contacts as wc", function () {
      this.on("wc.instance_id", "=", "c.instance_id").andOn("wc.phone_number", "=", "c.phone");
    })
    .select("c.*", "wc.name as contact_name", "wc.notify as contact_notify")
    .orderByRaw("c.last_message_at DESC NULLS LAST")
    .limit(opts.limit);
  if (opts.unread) rowsQ.whereNot("c.unread_count", 0);

  const [rows, totals] = await Promise.all([
    rowsQ,
    base().select(
      db.raw("COUNT(*)::int AS chats"),
      db.raw("COUNT(*) FILTER (WHERE c.unread_count <> 0)::int AS unread_chats"),
      db.raw("COALESCE(SUM(GREATEST(c.unread_count, 0)), 0)::int AS unread_messages")
    ).first(),
  ]);

  return {
    totals: { chats: totals?.chats ?? 0, unreadChats: totals?.unread_chats ?? 0, unreadMessages: totals?.unread_messages ?? 0 },
    chats: rows.map((r: Record<string, any>) => ({
      jid: r.jid,
      isGroup: r.is_group,
      name: r.contact_name || r.name || r.contact_notify || null,
      phone: r.phone,
      unreadCount: Math.max(r.unread_count, 0),
      markedUnread: r.unread_count === -1,
      archived: r.archived,
      lastMessage: r.last_message_at
        ? { text: r.last_message_text, fromMe: r.last_message_from_me, timestamp: Number(r.last_message_at) }
        : null,
    })),
  };
}

/**
 * The table holds one row per chat (each message updates its chat's row), so
 * it is bounded by how many chats the accounts have. Chats that went quiet
 * with nothing unread are removed after CHAT_RETENTION_DAYS; a removed chat
 * comes back with its next message.
 */
export async function pruneIdleChats(retentionDays = config.chatRetentionDays): Promise<number> {
  if (retentionDays <= 0) return 0;
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 24 * 60 * 60;
  return db("chats")
    .where("unread_count", 0)
    .whereRaw("COALESCE(last_message_at, EXTRACT(EPOCH FROM updated_at)::bigint) < ?", [cutoff])
    .delete();
}

export function startChatsCleanup(): void {
  if (config.chatRetentionDays <= 0) {
    logger.info("Chat list cleanup disabled (CHAT_RETENTION_DAYS <= 0)");
    return;
  }
  const run = () =>
    pruneIdleChats()
      .then((n) => { if (n > 0) logger.info({ removed: n, retentionDays: config.chatRetentionDays }, "Removed idle chats"); })
      .catch((err) => logger.error({ err: err instanceof Error ? err.message : err }, "Chat list cleanup failed"));
  void run();
  setInterval(run, 60 * 60 * 1000).unref();
}
