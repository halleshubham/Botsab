import { sessionManager } from "../sessions/manager.js";
import { withTimeout } from "../utils/timeout.js";
import { clearUnread, findChatRows } from "./chatStore.js";

const WA_TIMEOUT_MS = 10_000;

export type QuotedKey = { id: string; participant?: string; fromMe?: boolean };
export type MarkReadResult = { markedRead: boolean; error?: string };

/**
 * After replying in a chat (POST /messages/send with markRead): marks the chat
 * read on WhatsApp - it shows read on the phone - sends a read receipt for the
 * message replied to, and sets the chat's unread count to 0. Never throws: the
 * reply was already sent.
 */
export async function markReadAfterReply(instanceId: string, to: string, quoted?: QuotedKey): Promise<MarkReadResult> {
  try {
    const meta = sessionManager.getSession(instanceId);
    if (!meta || meta.status !== "connected") return { markedRead: false, error: "Instance not connected" };
    const lidMap = meta.socket.signalRepository.lidMapping;
    const ids = {
      pnForLid: (lid: string) => lidMap.getPNForLID(lid),
      lidForPn: (pn: string) => lidMap.getLIDForPN(pn, { useUSync: false }),
    };
    const isGroup = to.endsWith("@g.us");

    // Blue tick for the message replied to (only someone else's message)
    if (quoted && !quoted.fromMe && (!isGroup || quoted.participant)) {
      await withTimeout(
        meta.socket.readMessages([{ remoteJid: to, id: quoted.id, fromMe: false, ...(quoted.participant ? { participant: quoted.participant } : {}) }]),
        WA_TIMEOUT_MS, "readMessages"
      ).catch(() => {}); // the chat-level read below is what clears the chat
    }

    // Chat read on WhatsApp, up to its last message (often our reply itself)
    const rows = await findChatRows(instanceId, to, ids);
    if (rows.length === 0) return { markedRead: false, error: "Chat not in the chat list yet" };
    const done: string[] = [];
    let error: string | undefined;
    for (const r of rows) {
      if (!r.last_message_at) { done.push(r.jid); continue; }
      const chatJid: string = r.last_message_key_jid ?? r.jid;
      const keyUsable = r.last_message_id && r.last_message_key_at && (!isGroup || r.last_message_from_me || r.last_message_participant);
      const lastMessages = keyUsable
        ? [{
            key: { remoteJid: chatJid, id: r.last_message_id, fromMe: !!r.last_message_from_me, ...(r.last_message_participant ? { participant: r.last_message_participant } : {}) },
            messageTimestamp: Number(r.last_message_key_at),
          }]
        : { lastMessageTimestamp: Number(r.last_message_at), messages: [] };
      try {
        await withTimeout(meta.socket.chatModify({ markRead: true, lastMessages }, chatJid), WA_TIMEOUT_MS, "chatModify");
        done.push(r.jid);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    await clearUnread(instanceId, done);
    return done.length === rows.length ? { markedRead: true } : { markedRead: false, error };
  } catch (err) {
    return { markedRead: false, error: err instanceof Error ? err.message : String(err) };
  }
}
