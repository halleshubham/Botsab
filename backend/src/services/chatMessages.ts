import { sessionManager } from "../sessions/manager.js";
import { findChatRows, isListableChat, toPnJid } from "./chatStore.js";
import { messageBuffer, MAX_MESSAGES_PER_CHAT, type ContextMessage } from "./messageBuffer.js";
import { storedMessages, type StoredMessage } from "./messageStore.js";
import { config } from "../config.js";

/**
 * A chat's recent messages, oldest first: the stored history (newest
 * MESSAGE_HISTORY_PER_CHAT per chat, MESSAGE_RETENTION_DAYS, including
 * messages synced from the phone on linking) merged with the in-memory buffer.
 * Each message carries a key ready to quote in a reply or pass to
 * POST /messages/read.
 */
export async function chatMessages(instanceId: string, rawJid: string, limit: number) {
  const jid = rawJid.endsWith("@s.whatsapp.net") ? toPnJid(rawJid) ?? rawJid : rawJid;
  if (!isListableChat(jid)) return null;
  const isGroup = jid.endsWith("@g.us");

  // a person's messages may be held under their LID or their number
  const meta = sessionManager.getSession(instanceId);
  const lidMap = meta?.socket.signalRepository.lidMapping;
  const ids = lidMap
    ? { pnForLid: (lid: string) => lidMap.getPNForLID(lid), lidForPn: (pn: string) => lidMap.getLIDForPN(pn, { useUSync: false }) }
    : undefined;
  const rows = await findChatRows(instanceId, jid, ids);
  const forms = new Set<string>([jid, ...rows.flatMap((r) => [r.jid, r.last_message_key_jid].filter(Boolean) as string[])]);
  if (!isGroup && ids) {
    const other = jid.endsWith("@lid") ? await ids.pnForLid(jid).catch(() => null) : await ids.lidForPn(jid).catch(() => null);
    if (other) forms.add(other.endsWith("@lid") ? other.split(":")[0].replace(/@.*/, "") + "@lid" : toPnJid(other) ?? other);
  }

  const n = Math.min(Math.max(limit, 1), Math.max(MAX_MESSAGES_PER_CHAT, config.messageHistoryPerChat));
  // media: `mediaAvailable` says the file can be fetched (get_media / POST /messages/media with messageId)
  type Out = StoredMessage & { mediaAvailable?: boolean; key: { remoteJid: string; id: string; fromMe: boolean; participant?: string } };
  const keyOf = (form: string, m: StoredMessage, participant?: string | null) => ({
    remoteJid: form, id: m.id, fromMe: m.fromMe,
    ...(isGroup && !m.fromMe && (participant || m.senderId) ? { participant: participant || m.senderId } : {}),
  });
  // in-memory messages first (newest details)
  const all: Out[] = [];
  for (const form of forms) {
    for (const { message, ...m } of messageBuffer.recent(instanceId, form, n)) {
      all.push({ ...m, ...(m.media ? { mediaAvailable: !!message } : {}), key: keyOf(form, m) });
    }
  }
  // then the stored history (survives restarts, includes synced history)
  for (const s of await storedMessages(instanceId, [...forms], n)) {
    all.push({ ...s.item, ...(s.item.media ? { mediaAvailable: s.hasMedia } : {}), key: keyOf(s.chatJid, s.item, s.participant) });
  }
  const seen = new Set<string>();
  const messages = all
    .filter((m) => !seen.has(m.id) && !!seen.add(m.id))
    .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
    .slice(-n);

  const chat = rows[0];
  return {
    jid: chat?.jid ?? jid,
    unreadCount: chat ? Math.max(chat.unread_count, 0) : 0,
    messages,
    // where these come from, so callers know what may be missing
    source: `stored: up to ${config.messageHistoryPerChat} messages per chat, ${config.messageRetentionDays} days`,
  };
}
