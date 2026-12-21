import { sessionManager } from "../sessions/manager.js";
import { findChatRows, isListableChat, toPnJid } from "./chatStore.js";
import { messageBuffer, MAX_MESSAGES_PER_CHAT, type ContextMessage } from "./messageBuffer.js";

/**
 * A chat's recent messages, oldest first. Botsab keeps no message history in
 * its database: these come from its in-memory buffer (the last 50 messages
 * per chat, received or sent, for 24 h; cleared when Botsab restarts).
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

  const n = Math.min(Math.max(limit, 1), MAX_MESSAGES_PER_CHAT);
  const all: (ContextMessage & { key: { remoteJid: string; id: string; fromMe: boolean; participant?: string } })[] = [];
  for (const form of forms) {
    for (const m of messageBuffer.recent(instanceId, form, n)) {
      all.push({
        ...m,
        key: { remoteJid: form, id: m.id, fromMe: m.fromMe, ...(isGroup && !m.fromMe && m.senderId ? { participant: m.senderId } : {}) },
      });
    }
  }
  const seen = new Set<string>();
  const messages = all
    .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
    .filter((m) => !seen.has(m.id) && !!seen.add(m.id))
    .slice(-n);

  const chat = rows[0];
  return {
    jid: chat?.jid ?? jid,
    unreadCount: chat ? Math.max(chat.unread_count, 0) : 0,
    messages,
    // where these come from, so callers know what may be missing
    source: "memory: last 50 messages per chat, 24 h, since Botsab last started",
  };
}
