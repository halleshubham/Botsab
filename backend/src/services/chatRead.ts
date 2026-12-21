import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { sessionManager } from "../sessions/manager.js";
import { clearUnread, findChatRows, isListableChat, toPnJid, withChatLock } from "./chatStore.js";
import { messageBuffer } from "./messageBuffer.js";
import { withTimeout } from "../utils/timeout.js";

const WA_TIMEOUT_MS = 10_000;

export type ChatReadResult = {
  jid: string;
  unreadBefore: number;
  syncedToPhone: boolean;
  syncMode?: "message" | "timeRange";
  receiptsSent: number;
  receiptsMissing: number;
  syncError?: string;
  /** the person's other chat row (LID or number), if marking it read failed */
  otherSyncErrors?: string[];
  receiptError?: string;
};

/**
 * Marks a whole chat read, like opening it on the phone:
 * - marks it read on WhatsApp, so it shows read on the phone and linked devices
 * - sends read receipts (blue ticks) for its unread messages Botsab still has
 *   in memory (recent messages, 24 h)
 * - sets its unread count to 0
 * If WhatsApp refuses, it throws 502 and nothing changes; if it doesn't answer
 * within 10 s, 504 (the read may still go through). With no known message there is
 * nothing to tell WhatsApp, and the chat is only cleared in Botsab.
 */
export async function markChatRead(instanceId: string, raw: string): Promise<ChatReadResult> {
  const jid = raw.endsWith("@s.whatsapp.net") ? toPnJid(raw) ?? raw : raw;
  if (!isListableChat(jid)) throw new AppError(400, "Not a chat ID (…@s.whatsapp.net, …@lid or …@g.us)");

  const meta = sessionManager.getSession(instanceId);
  if (!meta || meta.status !== "connected") throw new AppError(400, "Instance not connected");
  const lidMap = meta.socket.signalRepository.lidMapping;
  const ids = {
    pnForLid: (lid: string) => lidMap.getPNForLID(lid),
    lidForPn: (pn: string) => lidMap.getLIDForPN(pn, { useUSync: false }),
  };

  // inside the chat lock: the lookup may fold a LID row into the number row
  const rows = await withChatLock(instanceId, () => findChatRows(instanceId, jid, ids));
  if (rows.length === 0) throw new AppError(404, "Chat not in the chat list (see GET /chats)");
  const chat = rows[0]; // the one with the newest message (a person may still have a LID row and a number row)

  const isGroup = chat.jid.endsWith("@g.us");
  // the chat ID WhatsApp itself used (a person's chat may be addressed by LID)
  const waJid: string = chat.last_message_key_jid ?? chat.jid;
  const want = rows.reduce((n, r) => n + Math.max(r.unread_count, 0), 0);

  // Read receipts for the newest unread messages still in memory. The buffer
  // is keyed by the chat ID WhatsApp used, which may be either form.
  const forms = new Set<string>([waJid, jid, ...rows.flatMap((r) => [r.jid, r.last_message_key_jid].filter(Boolean))]);
  if (!isGroup) {
    // their messages may be addressed by either form, whatever the last one used
    const other = chat.jid.endsWith("@lid") ? await ids.pnForLid(chat.jid).catch(() => null) : await ids.lidForPn(chat.jid).catch(() => null);
    if (other) forms.add(other.endsWith("@lid") ? other.split(":")[0].replace(/@.*/, "") + "@lid" : toPnJid(other) ?? other);
  }
  const candidates = new Map<string, { at: number; key: { remoteJid: string; id: string; fromMe: false; participant?: string } }>();
  // only messages that reached Botsab after the chat was last read as a whole
  // (the buffer also holds read ones; arrival time, so late-delivered older messages count)
  const readUpToMs = Math.max(0, ...rows.map((r) => Number(r.last_read_at ?? 0))) * 1000;
  for (const form of forms) {
    for (const { item: m, receivedAt } of messageBuffer.latestIncoming(instanceId, form, want)) {
      if (isGroup && !m.senderId) continue; // a group receipt needs the sender
      if (receivedAt <= readUpToMs) continue;
      candidates.set(m.id, { at: m.timestamp ?? 0, key: { remoteJid: form, id: m.id, fromMe: false, ...(isGroup ? { participant: m.senderId } : {}) } });
    }
  }
  // Chat read on WhatsApp itself, for each of the person's rows (normally one):
  // the last message's key, or else its time. A group message from someone
  // else needs its sender in the key.
  let syncedToPhone = false;
  let syncMode: "message" | "timeRange" | undefined;
  let syncError: string | undefined;
  let syncTimedOut = false;
  const otherSyncErrors: string[] = [];
  const cleared: typeof rows = [];
  // the main chat first: if WhatsApp doesn't mark it read, nothing else is touched
  for (const r of [chat, ...rows.filter((x) => x !== chat)]) {
    if (r !== chat && !syncedToPhone && chat.last_message_at) break;
    if (!r.last_message_at) {
      cleared.push(r); // nothing WhatsApp could be told for this row
      continue;
    }
    const rowJid: string = r.last_message_key_jid ?? r.jid;
    const keyUsable = r.last_message_id && r.last_message_key_at && (!isGroup || r.last_message_from_me || r.last_message_participant);
    const lastMessages = keyUsable
      ? [{
          key: {
            remoteJid: rowJid, id: r.last_message_id, fromMe: !!r.last_message_from_me,
            ...(r.last_message_participant ? { participant: r.last_message_participant } : {}),
          },
          messageTimestamp: Number(r.last_message_key_at), // the key's own message time
        }]
      : { lastMessageTimestamp: Number(r.last_message_at), messages: [] };
    try {
      await withTimeout(meta.socket.chatModify({ markRead: true, lastMessages }, rowJid), WA_TIMEOUT_MS, "chatModify");
      cleared.push(r);
      if (r === chat) {
        syncedToPhone = true;
        syncMode = Array.isArray(lastMessages) ? "message" : "timeRange";
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      // a timed-out request may still reach WhatsApp: its outcome is unknown
      const message = /timed out/.test(raw) ? `${raw} (WhatsApp may still apply it; check before retrying)` : raw;
      if (r === chat) {
        syncError = message;
        syncTimedOut = /timed out/.test(raw);
      }
      else otherSyncErrors.push(`${r.jid}: ${message}`);
      logger.warn({ instanceId, chat: rowJid, err }, "Could not mark chat read on WhatsApp");
    }
  }
  if (!chat.last_message_at && !syncError) syncError = "no message known for this chat yet";

  const receiptKeys = [...candidates.values()].sort((a, b) => b.at - a.at).slice(0, want).map((c) => c.key);
  let receiptsSent = 0;
  let receiptError: string | undefined;
  // only once WhatsApp marked the chat read: no blue ticks for a read that
  // failed, and none sent twice when the client retries
  if (receiptKeys.length && syncedToPhone) {
    try {
      await withTimeout(meta.socket.readMessages(receiptKeys), WA_TIMEOUT_MS, "readMessages");
      receiptsSent = receiptKeys.length;
    } catch (err) {
      receiptError = err instanceof Error ? err.message : String(err);
    }
  }


  // The chat counts as read only once WhatsApp marked it read (receipts alone
  // don't make the phone show it read). With no known message there is nothing
  // to tell WhatsApp, and the chat is only cleared here.
  // The main chat wasn't marked read: change nothing in Botsab (a 502 means
  // nothing was cleared; a retry starts from the same state)
  if (chat.last_message_at && !syncedToPhone) {
    // 504: no answer in time, outcome unknown; 502: WhatsApp refused, nothing changed
    throw syncTimedOut
      ? new AppError(504, `WhatsApp did not answer in time; it may still mark the chat read: ${syncError}`)
      : new AppError(502, `WhatsApp did not mark the chat read: ${syncError}`);
  }
  // During chatModify, Baileys echoes our read as a chats.update (unreadCount 0,
  // emitOwnEvents), which zeroes the row through the normal event path; the
  // reset it records makes clearUnread below keep any message that arrived since.
  await withChatLock(instanceId, () =>
    clearUnread(instanceId, cleared.map((r) => ({ jid: r.jid, unread_count: r.unread_count, unread_version: r.unread_version }))));

  return {
    jid: chat.jid,
    unreadBefore: want,
    syncedToPhone,
    // "message": synced with the last message's key; "timeRange": only its time
    // was known, which WhatsApp may apply less reliably
    ...(syncMode ? { syncMode } : {}),
    receiptsSent,
    // unread messages older than Botsab's memory get no blue tick, but the chat still reads as read
    receiptsMissing: Math.max(want - receiptsSent, 0),
    ...(syncError ? { syncError } : {}),
    ...(otherSyncErrors.length ? { otherSyncErrors } : {}),
    ...(receiptError ? { receiptError } : {}),
  };
}
