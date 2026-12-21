import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { sessionManager } from "../sessions/manager.js";
import { clearUnread, findChat, isListableChat, toPnJid } from "./chatStore.js";
import { messageBuffer } from "./messageBuffer.js";

export type ChatReadResult = {
  jid: string;
  unreadBefore: number;
  syncedToPhone: boolean;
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

  const chat = await findChat(instanceId, jid, ids);
  if (!chat) throw new AppError(404, "Chat not in the chat list (see GET /chats)");

  const isGroup = chat.jid.endsWith("@g.us");
  // the chat ID WhatsApp itself used (a person's chat may be addressed by LID)
  const waJid: string = chat.last_message_key_jid ?? chat.jid;

  // Read receipts for the unread messages still in memory (the buffer is keyed
  // by the chat ID WhatsApp used, which may be either form)
  const want = Math.max(chat.unread_count, 0);
  const buffered = new Map<string, { remoteJid: string; id: string; fromMe: false; participant?: string }>();
  for (const form of new Set([waJid, chat.jid, jid])) {
    for (const m of messageBuffer.latestIncoming(instanceId, form, want)) {
      buffered.set(m.id, { remoteJid: form, id: m.id, fromMe: false, ...(isGroup ? { participant: m.senderId } : {}) });
    }
  }
  const receiptKeys = [...buffered.values()].slice(0, want);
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

  // Chat read on WhatsApp itself (needs the last message: its key, or at least its time)
  let syncedToPhone = false;
  let syncError: string | undefined;
  if (chat.last_message_at) {
    const lastMessages = chat.last_message_id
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
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err);
      logger.warn({ instanceId, chat: waJid, err }, "Could not mark chat read on WhatsApp");
    }
  } else {
    syncError = "no message known for this chat yet";
  }

  if (!syncedToPhone && receiptsSent === 0 && (syncError || receiptError)) {
    throw new AppError(502, `WhatsApp did not accept the read: ${syncError ?? receiptError}`);
  }

  await clearUnread(instanceId, chat.jid);
  return {
    jid: chat.jid,
    unreadBefore: Math.max(chat.unread_count, 0),
    syncedToPhone,
    receiptsSent,
    // unread messages older than Botsab's memory get no blue tick, but the chat still reads as read
    receiptsMissing: Math.max(want - receiptsSent, 0),
    ...(syncError ? { syncError } : {}),
    ...(receiptError ? { receiptError } : {}),
  };
}
