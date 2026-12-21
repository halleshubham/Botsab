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
const nowS = () => Math.floor(Date.now() / 1000);

/**
 * Chat-list writes of one instance run one at a time, in the order they were
 * queued: Baileys emits events without waiting for async handlers, so
 * otherwise a later event's write could land before an earlier one's.
 */
const chatQueues = new Map<string, Promise<unknown>>();
export function withChatLock<T>(instanceId: string, fn: () => Promise<T>): Promise<T> {
  const prev = chatQueues.get(instanceId) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  chatQueues.set(instanceId, tail);
  void tail.then(() => { if (chatQueues.get(instanceId) === tail) chatQueues.delete(instanceId); });
  return run;
}

/**
 * Our own reads (POST /chats/:jid/read): Baileys echoes them back as a
 * chats.update with unreadCount 0, possibly after a newer message was
 * counted. The first such 0 within a short while only applies if the
 * chat's count hasn't changed since our read; later reads apply normally.
 */
const OWN_READ_ECHO_MS = 10_000;
const ownReads = new Map<string, { version: number; until: number }>();
export function noteOwnRead(instanceId: string, jid: string, version: number): void {
  ownReads.set(`${instanceId}|${jid}`, { version, until: Date.now() + OWN_READ_ECHO_MS });
}
/** The version our own read left, once: the first 0 after it is taken as its echo. */
function takeOwnRead(instanceId: string, jid: string): number | null {
  const k = `${instanceId}|${jid}`;
  const o = ownReads.get(k);
  if (!o) return null;
  ownReads.delete(k);
  return o.until < Date.now() ? null : o.version;
}

/** Baileys' LID mapping store, both ways (local lookups only). */
export type IdResolver = {
  pnForLid?: (lid: string) => Promise<string | null>;
  lidForPn?: (pn: string) => Promise<string | null>;
};

/** "9198…", "9198…:3@s.whatsapp.net" or "9198…@s.whatsapp.net" → "9198…@s.whatsapp.net" */
export function toPnJid(pn: string | null | undefined): string | null {
  if (!pn) return null;
  const d = digits(String(pn).split("@")[0].split(":")[0]);
  return d ? `${d}@s.whatsapp.net` : null;
}

/** New unread count after a chats.update change (null/undefined = no change). */
export function applyUnreadChange(current: number, change: number | null | undefined): number {
  if (change === null || change === undefined) return current;
  if (change > 0) return Math.max(current, 0) + change;
  if (change === 0) return 0;
  return current > 0 ? current : -1; // marked unread: keep a real count if we have one
}

/** Two counts for one person (their LID and phone-number chats count different messages). */
export function combineUnread(a: number | undefined, b: number): number {
  if (a === undefined) return b;
  const sum = Math.max(a, 0) + Math.max(b, 0);
  return sum > 0 ? sum : Math.min(a, b); // both zero or marked unread (-1)
}

/**
 * WhatsApp addresses one person by a phone-number JID or a LID. Direct chats
 * are stored under the phone-number JID whenever it is known (given, or from
 * Baileys' LID mapping), so a person is one chat. A row kept under the LID
 * before the mapping was known is folded into it.
 */
export async function canonicalChatId(instanceId: string, jid: string, pn?: string | null, ids?: IdResolver): Promise<string> {
  if (jid.endsWith("@s.whatsapp.net")) {
    jid = toPnJid(jid) ?? jid; // "9198…:3@s.whatsapp.net" (a device) is the same chat
    // a row kept under this person's LID before the mapping was known
    const lid = ids?.lidForPn ? await ids.lidForPn(jid).catch(() => null) : null;
    if (lid && lid.endsWith("@lid")) await foldAlias(instanceId, lid.split(":")[0].replace(/@.*/, "") + "@lid", jid);
    return jid;
  }
  if (!jid.endsWith("@lid")) return jid;
  let pnJid = toPnJid(pn);
  if (!pnJid && ids?.pnForLid) pnJid = toPnJid(await ids.pnForLid(jid).catch(() => null));
  if (!pnJid) return jid;
  await foldAlias(instanceId, jid, pnJid);
  return pnJid;
}

async function foldAlias(instanceId: string, lidJid: string, pnJid: string): Promise<void> {
  await db.transaction(async (trx) => {
    const [old] = await trx("chats").where({ instance_id: instanceId, jid: lidJid }).delete().returning("*");
    if (!old) return;
    await trx("chats")
      .insert({ ...old, jid: pnJid, phone: phoneOf(pnJid), updated_at: new Date() })
      .onConflict(["instance_id", "jid"])
      .merge({
        // the two rows counted different messages
        // same rule as combineUnread: add real counts, keep "marked unread" (-1) if neither has one
        unread_count: trx.raw("CASE WHEN GREATEST(chats.unread_count, 0) + GREATEST(excluded.unread_count, 0) = 0 THEN LEAST(chats.unread_count, excluded.unread_count) ELSE GREATEST(chats.unread_count, 0) + GREATEST(excluded.unread_count, 0) END"),
        unread_changed_at: trx.raw("GREATEST(chats.unread_changed_at, excluded.unread_changed_at)"),
        unread_version: trx.raw("GREATEST(chats.unread_version, excluded.unread_version) + 1"),
        // two rows' counters can't be compared: a fold counts as a reset
        unread_reset_version: trx.raw("GREATEST(chats.unread_version, excluded.unread_version) + 1"),
        last_read_at: trx.raw("GREATEST(chats.last_read_at, excluded.last_read_at)"),
        name: trx.raw("COALESCE(chats.name, excluded.name)"),
        last_message_text: trx.raw("CASE WHEN COALESCE(excluded.last_message_at, 0) > COALESCE(chats.last_message_at, 0) THEN excluded.last_message_text ELSE chats.last_message_text END"),
        last_message_from_me: trx.raw("CASE WHEN COALESCE(excluded.last_message_at, 0) > COALESCE(chats.last_message_at, 0) THEN excluded.last_message_from_me ELSE chats.last_message_from_me END"),
        last_message_id: trx.raw("CASE WHEN COALESCE(excluded.last_message_at, 0) > COALESCE(chats.last_message_at, 0) THEN excluded.last_message_id ELSE chats.last_message_id END"),
        last_message_key_jid: trx.raw("CASE WHEN COALESCE(excluded.last_message_at, 0) > COALESCE(chats.last_message_at, 0) THEN excluded.last_message_key_jid ELSE chats.last_message_key_jid END"),
        last_message_participant: trx.raw("CASE WHEN COALESCE(excluded.last_message_at, 0) > COALESCE(chats.last_message_at, 0) THEN excluded.last_message_participant ELSE chats.last_message_participant END"),
        last_message_key_at: trx.raw("CASE WHEN COALESCE(excluded.last_message_at, 0) > COALESCE(chats.last_message_at, 0) THEN excluded.last_message_key_at ELSE chats.last_message_key_at END"),
        last_message_at: trx.raw("GREATEST(chats.last_message_at, excluded.last_message_at)"),
        updated_at: trx.raw("excluded.updated_at"),
      });
  });
}

type SyncedChat = {
  id?: string | null;
  pnJid?: string | null;
  name?: string | null;
  unreadCount?: number | null;
  archived?: boolean | null;
  conversationTimestamp?: number | { toNumber(): number } | null;
};
const toSeconds = (t: SyncedChat["conversationTimestamp"]) =>
  t == null ? null : typeof t === "number" ? t : Number(t.toNumber());

/**
 * Chats from a history sync or chats.upsert. Only the fields a chat carries
 * are written (a partial upsert doesn't reset others). Its unread count is a
 * total from WhatsApp, but sync arrives in chunks, possibly minutes late: it
 * replaces our count only if the count never changed live, or the sync knows
 * of a newer message than we do.
 */
export async function upsertSyncedChats(
  instanceId: string,
  chats: SyncedChat[],
  ids?: IdResolver,
  source: "history" | "upsert" = "history"
): Promise<void> {
  // One row per chat (a person may appear under both IDs in one batch)
  const byJid = new Map<string, { jid: string; name: string | null; unread?: number; archived?: boolean; at: number | null }>();
  for (const c of chats) {
    if (!isListableChat(c.id)) continue;
    const jid = await canonicalChatId(instanceId, c.id, c.pnJid, ids);
    const at = toSeconds(c.conversationTimestamp);
    const prev = byJid.get(jid);
    byJid.set(jid, {
      jid,
      name: c.name ?? prev?.name ?? null,
      unread: typeof c.unreadCount === "number" ? combineUnread(prev?.unread, c.unreadCount) : prev?.unread,
      archived: typeof c.archived === "boolean" ? c.archived : prev?.archived,
      at: Math.max(at ?? 0, prev?.at ?? 0) || null,
    });
  }

  // Rows carrying the same fields share one INSERT … ON CONFLICT
  const groups = new Map<string, typeof byJid extends Map<string, infer V> ? V[] : never>();
  for (const c of byJid.values()) {
    const k = `${c.unread !== undefined}:${c.archived !== undefined}`;
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  for (const [k, list] of groups) {
    const [hasUnread, hasArchived] = k.split(":").map((v) => v === "true");
    // A sync that knows of a newer message than ours doesn't say which one:
    // forget the older message's key rather than pair it with the newer time
    // (the preview text stays: it's still the newest text we know)
    // (history only: chats.upsert also moves the time for reactions and the like,
    // which leave the last real message - and its key - unchanged)
    const newer = source === "history" ? "COALESCE(excluded.last_message_at, 0) > COALESCE(chats.last_message_at, 0)" : "FALSE";
    const merge: Record<string, unknown> = {
      name: db.raw("COALESCE(excluded.name, chats.name)"),
      phone: db.raw("COALESCE(chats.phone, excluded.phone)"),
      last_message_id: db.raw(`CASE WHEN ${newer} THEN NULL ELSE chats.last_message_id END`),
      last_message_key_jid: db.raw(`CASE WHEN ${newer} THEN NULL ELSE chats.last_message_key_jid END`),
      last_message_participant: db.raw(`CASE WHEN ${newer} THEN NULL ELSE chats.last_message_participant END`),
      last_message_key_at: db.raw(`CASE WHEN ${newer} THEN NULL ELSE chats.last_message_key_at END`),
      last_message_at: db.raw("GREATEST(chats.last_message_at, excluded.last_message_at)"),
      updated_at: db.raw("excluded.updated_at"),
    };
    if (hasUnread) {
      const replaces = "chats.unread_changed_at IS NULL OR COALESCE(excluded.last_message_at, 0) > COALESCE(chats.last_message_at, 0)";
      merge.unread_version = db.raw("chats.unread_version + 1");
      if (source === "history") {
        merge.unread_reset_version = db.raw(`CASE WHEN ${replaces} THEN chats.unread_version + 1 ELSE chats.unread_reset_version END`);
      }
      merge.unread_count = source === "history"
        // a total from WhatsApp, unless we changed it live since (and it knows of no newer message)
        ? db.raw("CASE WHEN chats.unread_changed_at IS NULL OR COALESCE(excluded.last_message_at, 0) > COALESCE(chats.last_message_at, 0) THEN excluded.unread_count ELSE chats.unread_count END")
        // chats.upsert outside history sync: Baileys' event buffer may have built
        // the count from new-message increments, so it can raise ours, never lower it
        : db.raw("CASE WHEN excluded.unread_count > 0 THEN GREATEST(chats.unread_count, excluded.unread_count) ELSE chats.unread_count END");
    }
    if (hasArchived) merge.archived = db.raw("excluded.archived");
    const rows = list.map((c) => ({
      instance_id: instanceId,
      jid: c.jid,
      phone: phoneOf(c.jid),
      name: c.name,
      is_group: c.jid.endsWith("@g.us"),
      unread_count: c.unread ?? 0,
      archived: c.archived ?? false,
      last_message_at: c.at,
      updated_at: new Date(),
    }));
    for (let i = 0; i < rows.length; i += 500) {
      await db("chats").insert(rows.slice(i, i + 500)).onConflict(["instance_id", "jid"]).merge(merge);
    }
  }
}

type ChatChange = { id?: string | null; unreadCount?: number | null; archived?: boolean | null; name?: string | null };

/** chats.update: unread count changes are applied atomically in SQL, so concurrent events add up. */
export async function applyChatUpdates(instanceId: string, updates: ChatChange[], ids?: IdResolver): Promise<void> {
  for (const u of updates) {
    if (!isListableChat(u.id)) continue;
    const jid = await canonicalChatId(instanceId, u.id, null, ids);
    const change = u.unreadCount;
    const counted = change !== null && change !== undefined;
    const merge: Record<string, unknown> = { updated_at: new Date() };
    if (counted) {
      const own = change === 0 ? takeOwnRead(instanceId, jid) : null;
      merge.unread_count =
        change > 0 ? db.raw("GREATEST(chats.unread_count, 0) + ?", [change])
        // the echo of our own read: only if nothing changed since that read
        : change === 0 && own !== null ? db.raw("CASE WHEN chats.unread_version = ? THEN 0 ELSE chats.unread_count END", [own])
        : change === 0 ? 0
        : db.raw("CASE WHEN chats.unread_count > 0 THEN chats.unread_count ELSE -1 END");
      merge.unread_changed_at = nowS();
      merge.unread_version = db.raw("chats.unread_version + 1");
      // read (0) or marked unread (-1) resets the count; n > 0 adds to it
      if (change <= 0) merge.unread_reset_version = db.raw("chats.unread_version + 1");
      if (change === 0) merge.last_read_at = nowS();
    }
    if (typeof u.archived === "boolean") merge.archived = u.archived;
    if (u.name) merge.name = u.name;
    await db("chats")
      .insert({
        instance_id: instanceId, jid, phone: phoneOf(jid), name: u.name ?? null, is_group: jid.endsWith("@g.us"),
        unread_count: applyUnreadChange(0, change), unread_changed_at: counted ? nowS() : null,
        unread_version: counted ? 1 : 0, unread_reset_version: counted && change <= 0 ? 1 : 0,
        last_read_at: change === 0 ? nowS() : null,
        archived: !!u.archived, updated_at: new Date(),
      })
      .onConflict(["instance_id", "jid"])
      .merge(merge);
  }
}

/** Every message: keeps the chat's last message, and its name/phone when we learn them. */
export async function recordMessage(
  instanceId: string,
  m: {
    chat: string; chatAlt?: string | null; isGroup: boolean; text: string | null; fromMe: boolean; timestamp: number | null;
    senderName?: string | null; senderPhone?: string | null;
    /** the message's WhatsApp key: id, and the sender in groups */
    id?: string | null; participant?: string | null;
  },
  ids?: IdResolver
): Promise<void> {
  if (!isListableChat(m.chat)) return;
  // the chat's phone-number JID: the message's alternate ID, or (from them) the sender's number
  const pn = m.isGroup ? null : m.chatAlt ?? (!m.fromMe ? m.senderPhone : null);
  const chat = m.isGroup ? m.chat : await canonicalChatId(instanceId, m.chat, pn, ids);
  const at = m.timestamp ?? nowS();
  // A direct chat is named after the other person: their pushName, only from their own messages
  const name = !m.isGroup && !m.fromMe ? m.senderName ?? null : null;
  await db("chats")
    .insert({
      instance_id: instanceId, jid: chat, phone: m.isGroup ? null : phoneOf(chat), name, is_group: m.isGroup, unread_count: 0,
      last_message_at: at, last_message_text: m.text, last_message_from_me: m.fromMe,
      // the key only with the message's own time (marking read sends both together)
      last_message_id: m.timestamp ? m.id ?? null : null,
      last_message_key_jid: m.timestamp ? m.chat : null,
      last_message_participant: m.timestamp && m.isGroup && !m.fromMe ? m.participant ?? null : null,
      last_message_key_at: m.timestamp && m.id ? m.timestamp : null,
      updated_at: new Date(),
    })
    .onConflict(["instance_id", "jid"])
    .merge({
      // only move forward: an older message (e.g. from offline delivery) doesn't replace a newer one.
      // WhatsApp times are whole seconds: within one second the later-arriving message counts as last.
      last_message_text: db.raw("CASE WHEN chats.last_message_at IS NULL OR excluded.last_message_at >= chats.last_message_at THEN excluded.last_message_text ELSE chats.last_message_text END"),
      last_message_from_me: db.raw("CASE WHEN chats.last_message_at IS NULL OR excluded.last_message_at >= chats.last_message_at THEN excluded.last_message_from_me ELSE chats.last_message_from_me END"),
      last_message_id: db.raw("CASE WHEN chats.last_message_at IS NULL OR excluded.last_message_at >= chats.last_message_at THEN excluded.last_message_id ELSE chats.last_message_id END"),
      last_message_key_jid: db.raw("CASE WHEN chats.last_message_at IS NULL OR excluded.last_message_at >= chats.last_message_at THEN excluded.last_message_key_jid ELSE chats.last_message_key_jid END"),
      last_message_participant: db.raw("CASE WHEN chats.last_message_at IS NULL OR excluded.last_message_at >= chats.last_message_at THEN excluded.last_message_participant ELSE chats.last_message_participant END"),
      last_message_key_at: db.raw("CASE WHEN chats.last_message_at IS NULL OR excluded.last_message_at >= chats.last_message_at THEN excluded.last_message_key_at ELSE chats.last_message_key_at END"),
      last_message_at: db.raw("GREATEST(chats.last_message_at, excluded.last_message_at)"),
      name: db.raw("COALESCE(chats.name, excluded.name)"),
      phone: db.raw("COALESCE(chats.phone, excluded.phone)"),
      updated_at: db.raw("excluded.updated_at"),
    });
}

/** Both forms of each chat's ID, so a read or delete reaches the row whichever form it is stored under. */
async function bothForms(instanceId: string, jids: string[], ids?: IdResolver): Promise<string[]> {
  const all = new Set<string>();
  for (const j of jids) {
    all.add(j);
    // LID -> its phone-number chat; phone number -> folds a row kept under its LID
    all.add(await canonicalChatId(instanceId, j, null, ids));
  }
  return [...all];
}

/**
 * Messages read through Botsab: each chat's count goes down by the number of
 * its messages read (a chat marked unread without a count becomes read).
 */
export async function markChatsRead(instanceId: string, readPerChat: Record<string, number>, ids?: IdResolver): Promise<void> {
  for (const [jid, n] of Object.entries(readPerChat)) {
    if (!isListableChat(jid) || n <= 0) continue;
    await db("chats").where({ instance_id: instanceId }).whereIn("jid", await bothForms(instanceId, [jid], ids))
      .update({
        unread_count: db.raw("CASE WHEN unread_count = -1 THEN 0 ELSE GREATEST(unread_count - ?, 0) END", [n]),
        unread_changed_at: nowS(),
        unread_version: db.raw("unread_version + 1"),
        unread_reset_version: db.raw("unread_version + 1"),
        // last_read_at stays: only a whole-chat read moves it
        updated_at: new Date(),
      });
  }
}

export async function deleteChats(instanceId: string, jids?: string[], ids?: IdResolver): Promise<void> {
  const q = db("chats").where({ instance_id: instanceId });
  if (jids) q.whereIn("jid", await bothForms(instanceId, jids, ids));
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
    // one contact row per number (older rows may store a device-suffixed JID for the same number)
    .joinRaw(`LEFT JOIN LATERAL (
      SELECT name, notify FROM whatsapp_contacts w
      WHERE w.instance_id = c.instance_id AND w.phone_number = c.phone
      ORDER BY (w.name IS NULL), w.updated_at DESC NULLS LAST
      LIMIT 1
    ) wc ON true`)
    .select("c.*", db.raw("wc.name AS contact_name"), db.raw("wc.notify AS contact_notify"))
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
        ? {
            id: r.last_message_id ?? null,
            text: r.last_message_text,
            fromMe: r.last_message_from_me,
            timestamp: Number(r.last_message_at),
            // ready for POST /messages/read (null until a message is seen after linking)
            // a group message from someone else needs its sender to be read
            key: r.last_message_id && (!r.is_group || r.last_message_from_me || r.last_message_participant)
              ? { remoteJid: r.last_message_key_jid ?? r.jid, id: r.last_message_id, fromMe: !!r.last_message_from_me, ...(r.last_message_participant ? { participant: r.last_message_participant } : {}) }
              : null,
          }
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

/** The chat's rows for this ID, under either of its forms, newest message first (empty if not in the list). */
export async function findChatRows(instanceId: string, jid: string, ids?: IdResolver): Promise<Record<string, any>[]> {
  const forms = await bothForms(instanceId, [jid], ids);
  return db("chats").where({ instance_id: instanceId }).whereIn("jid", forms).orderByRaw("last_message_at DESC NULLS LAST");
}

/**
 * The whole chat was read (POST /chats/:jid/read). Per row, against its
 * counters when the read started: no change since -> 0; only new messages
 * since -> just those stay unread; a reset since (e.g. WhatsApp echoing our
 * read, then a new message) -> the count is already current, left as is.
 */
export async function clearUnread(
  instanceId: string,
  rows: { jid: string; unread_count: number; unread_version: number | string }[]
): Promise<void> {
  for (const r of rows) {
    const before = Math.max(r.unread_count, 0);
    const v = Number(r.unread_version);
    const [after] = await db("chats").where({ instance_id: instanceId, jid: r.jid }).update({
      unread_count: db.raw(
        `CASE WHEN unread_version = ? THEN 0
              WHEN unread_reset_version > ? THEN unread_count
              ELSE GREATEST(unread_count - ?, 0) END`,
        [v, v, before]
      ),
      unread_changed_at: nowS(),
      unread_version: db.raw("unread_version + 1"),
      unread_reset_version: db.raw("unread_version + 1"),
      last_read_at: nowS(),
      updated_at: new Date(),
    }, ["jid", "unread_version"]);
    if (after) noteOwnRead(instanceId, after.jid, Number(after.unread_version));
  }
}
