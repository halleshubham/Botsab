import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { sessionManager } from "../sessions/manager.js";
import { clearUnread, findChatRows, isListableChat, toPnJid } from "./chatStore.js";
import { messageBuffer } from "./messageBuffer.js";

export type ChatReadResult = {
  jid: string;
  unreadBefore: number;
  syncedToPhone: boolean;
  syncMode?: "message" | "timeRange";
  receiptsSent: number;
  receiptsMissing: number;
  syncError?: string;
  receiptError?: string;
};

/**
 * Marks a whole chat read, like opening it on the phone:
 * - marks it read on WhatsApp, so it shows read on the phone and linked devices
 * - sends read receipts (blue ticks) for its unread messages Botsab still has
 *   in memory (recent messages, 24 h)
 * - sets its unread count to 0
 * If neither WhatsApp step works, it throws and the count stays as it was.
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

  const rows = await findChatRows(instanceId, jid, ids);
  if (rows.length === 0) throw new AppError(404, "Chat not in the chat list (see GET /chats)");
  const chat = rows[0]; // the one with the newest message (a person may still have a LID row and a number row)

  const isGroup = chat.jid.endsWith("@g.us");
  // the chat ID WhatsApp itself used (a person's chat may be addressed by LID)
  const waJid: string = chat.last_message_key_jid ?? chat.jid;
  const want = rows.reduce((n, r) => n + Math.max(r.unread_count, 0), 0);

  // Read receipts for the newest unread messages still in memory. The buffer
  // is keyed by the chat ID WhatsApp used, which may be either form.
  const forms = new Set<string>([waJid, jid, ...rows.flatMap((r) => [r.jid, r.last_message_key_jid].filter(Boolean))]);
  const candidates = new Map<string, { at: number; key: { remoteJid: string; id: string; fromMe: false; participant?: string } }>();
  for (const form of forms) {
    for (const m of messageBuffer.latestIncoming(instanceId, form, want)) {
      if (isGroup && !m.senderId) continue; // a group receipt needs the sender
      candidates.set(m.id, { at: m.timestamp ?? 0, key: { remoteJid: form, id: m.id, fromMe: false, ...(isGroup ? { participant: m.senderId } : {}) } });
    }
  }
  const receiptKeys = [...candidates.values()].sort((a, b) => b.at - a.at).slice(0, want).map((c) => c.key);
  let receiptsSent = 0;
  let receiptError: string | undefined;
  if (receiptKeys.length) {
    try {
      await meta.socket.readMessages(receiptKeys);
      receiptsSent = receiptKeys.length;
    } catch (err) {
      receiptError = err instanceof Error ? err.message : String(err);
    }
  }

  // Chat read on WhatsApp itself: the last message's key, or else its time.
  // A group message from someone else needs its sender in the key.
  let syncedToPhone = false;
  let syncMode: "message" | "timeRange" | undefined;
  let syncError: string | undefined;
  if (chat.last_message_at) {
    const keyUsable = chat.last_message_id && (!isGroup || chat.last_message_from_me || chat.last_message_participant);
    const lastMessages = keyUsable
      ? [{
          key: {
            remoteJid: waJid, id: chat.last_message_id, fromMe: !!chat.last_message_from_me,
            ...(chat.last_message_participant ? { participant: chat.last_message_participant } : {}),
          },
          messageTimestamp: Number(chat.last_message_at),
        }]
      : { lastMessageTimestamp: Number(chat.last_message_at), messages: [] };
    try {
      await meta.socket.chatModify({ markRead: true, lastMessages }, waJid);
      syncedToPhone = true;
      syncMode = Array.isArray(lastMessages) ? "message" : "timeRange";
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err);
      logger.warn({ instanceId, chat: waJid, err }, "Could not mark chat read on WhatsApp");
    }
  } else {
    syncError = "no message known for this chat yet";
  }

  // WhatsApp refused everything we sent: leave the count. (With nothing to
  // send - no known message, none in memory - the chat is only cleared here.)
  const attempted = !!chat.last_message_at || receiptKeys.length > 0;
  if (attempted && !syncedToPhone && receiptsSent === 0) {
    throw new AppError(502, `WhatsApp did not accept the read: ${syncError ?? receiptError}`);
  }

  await clearUnread(instanceId, rows.map((r) => ({ jid: r.jid, unread_count: r.unread_count })));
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
    ...(receiptError ? { receiptError } : {}),
  };
}
