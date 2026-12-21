import { sessionManager } from "../sessions/manager.js";
import { withTimeout } from "../utils/timeout.js";
import { clearUnread, findChatRows } from "./chatStore.js";

const WA_TIMEOUT_MS = 10_000;

/** The message replied to; remoteJid: the chat ID it was received under (LID or number), if known. */
export type QuotedKey = { id: string; participant?: string; fromMe?: boolean; remoteJid?: string };
/** The reply that was just sent: its key and time, as WhatsApp returned them. */
export type SentMessage = { remoteJid: string; id: string; timestamp: number | null };
export type MarkReadResult = { ok: boolean; error?: string };

/**
 * After replying in a chat (POST /messages/send with markRead): marks the chat
 * read on WhatsApp up to the reply just sent - the newest message, so
 * everything before it counts as read and it shows read on the phone - sends a
 * read receipt for the message replied to, and sets the chat's unread count
 * to 0. Never throws: the reply was already sent.
 */
export async function markReadAfterReply(instanceId: string, to: string, sent: SentMessage, quoted?: QuotedKey): Promise<MarkReadResult> {
  try {
    const meta = sessionManager.getSession(instanceId);
    if (!meta || meta.status !== "connected") return { ok: false, error: "Instance not connected" };
    const isGroup = to.endsWith("@g.us");

    // Blue tick for the message replied to (only someone else's), under the chat ID it came in on
    if (quoted && !quoted.fromMe && (!isGroup || quoted.participant)) {
      await withTimeout(
        meta.socket.readMessages([{
          remoteJid: quoted.remoteJid ?? to, id: quoted.id, fromMe: false,
          ...(quoted.participant ? { participant: quoted.participant } : {}),
        }]),
        WA_TIMEOUT_MS, "readMessages"
      ).catch(() => {}); // the chat-level read below is what clears the chat
    }

    // Chat read on WhatsApp up to our reply
    const lastMessages = sent.timestamp
      ? [{ key: { remoteJid: sent.remoteJid, id: sent.id, fromMe: true }, messageTimestamp: sent.timestamp }]
      : { lastMessageTimestamp: Math.floor(Date.now() / 1000), messages: [] };
    try {
      await withTimeout(meta.socket.chatModify({ markRead: true, lastMessages }, sent.remoteJid), WA_TIMEOUT_MS, "chatModify");
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    // Chat list: both of the person's rows (LID / number), if they're listed yet
    const lidMap = meta.socket.signalRepository.lidMapping;
    const rows = await findChatRows(instanceId, to, {
      pnForLid: (lid: string) => lidMap.getPNForLID(lid),
      lidForPn: (pn: string) => lidMap.getLIDForPN(pn, { useUSync: false }),
    });
    await clearUnread(instanceId, rows.map((r) => r.jid));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
