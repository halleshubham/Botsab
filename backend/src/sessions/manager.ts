import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  WASocket,
  Browsers,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import type { Agent } from "https";
import { SocksProxyAgent } from "socks-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { db } from "../db/index.js";
import { enrichMessage, normalizeJid } from "../services/incoming.js";
import { messageBuffer, toContextMessage } from "../services/messageBuffer.js";
import { webhookDispatcher } from "../webhooks/dispatcher.js";
import { resolveWaVersion } from "./waVersion.js";
import { applyChatUpdates, deleteChats, isListableChat, recordMessage, setGroupNames, upsertSyncedChats } from "../services/chatStore.js";
import { saveHistory, saveMessages } from "../services/messageStore.js";
import { saveContacts as saveContactsFor, updateContacts, type ContactLike } from "../services/contacts.js";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";

// Keywords that indicate a recipient wants to opt out of messages
const OPT_OUT_PATTERNS = [
  /^\s*stop\b/i,
  /^\s*unsubscribe\b/i,
  /^\s*opt.?out\b/i,
  /^\s*remove\s+me\b/i,
  /^\s*do\s+not\s+(contact|message)\b/i,
  /^\s*please\s+(stop|don['']?t|do\s+not)\b/i,
];

export type InstanceId = string;

export interface SessionMeta {
  socket: WASocket;
  userId: string;
  instanceId: InstanceId;
  sessionsDir: string;
  qr?: string;
  status: "qr_pending" | "connected" | "disconnected";
  presenceActive: boolean; // controls the presence-cycling loop
}

// ── Presence simulation ───────────────────────────────────────────────────────
// Cycles the instance between "available" and "unavailable" to mimic a human
// opening/closing WhatsApp throughout the day.

const PRESENCE_ACTIVE_START = 8;  // hour (local server time) when account "wakes up"
const PRESENCE_ACTIVE_END   = 22; // hour when account "goes to sleep"

function randMs(minMin: number, maxMin: number): number {
  return (minMin + Math.random() * (maxMin - minMin)) * 60_000;
}

async function runPresenceCycle(meta: SessionMeta): Promise<void> {
  if (!meta.presenceActive) return;

  const hour = new Date().getHours();
  const isDay = hour >= PRESENCE_ACTIVE_START && hour < PRESENCE_ACTIVE_END;

  try {
    // During active hours: online ~60% of checks; always offline at night
    const goOnline = isDay && Math.random() < 0.6;
    await meta.socket.sendPresenceUpdate(goOnline ? "available" : "unavailable");
  } catch { /* socket may not be ready yet */ }

  // Re-schedule: every 20–50 minutes during the day, less often at night
  const delay = isDay ? randMs(20, 50) : randMs(40, 90);
  setTimeout(() => runPresenceCycle(meta), delay);
}

// Last received (non-fromMe) message key per instance per JID — used by bulk
// sender to fire a real readMessages() call that syncs across devices.
type WAMsgKey = { remoteJid: string; id: string; fromMe: boolean; participant?: string };

class SessionManager {
  private sessions = new Map<InstanceId, SessionMeta>();
  // Connects in progress: a second connect for the same instance (restore at
  // startup, the Connect button, the reconnect timer) waits for this one
  // instead of opening another socket with the same login
  private opening = new Map<InstanceId, Promise<void>>();
  private listeners = new Map<InstanceId, Set<(event: string, data: object) => void>>();
  private lastMsgKeys = new Map<InstanceId, Map<string, WAMsgKey>>();
  private groupMetaCache = new Map<InstanceId, Map<string, object>>();

  sessionDir(instanceId: InstanceId): string {
    return path.resolve(config.sessionsDir, instanceId);
  }

  async createSession(userId: string, instanceId: InstanceId): Promise<void> {
    if (this.sessions.has(instanceId)) return;
    const inProgress = this.opening.get(instanceId);
    if (inProgress) return inProgress;
    const opening = this.openSession(userId, instanceId).finally(() => this.opening.delete(instanceId));
    this.opening.set(instanceId, opening);
    return opening;
  }

  private async openSession(userId: string, instanceId: InstanceId): Promise<void> {
    if (this.sessions.has(instanceId)) return;

    const sessionsDir = this.sessionDir(instanceId);
    await fs.mkdir(sessionsDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sessionsDir);
    const { version, source: versionSource } = await resolveWaVersion();
    logger.info({ instanceId, waVersion: version.join("."), versionSource }, "Connecting instance");

    // Build a proxy agent if the instance has one configured
    const instanceRow = await db("instances").where({ id: instanceId }).select("proxy_url").first();
    let proxyAgent: Agent | undefined;
    if (instanceRow?.proxy_url) {
      const url = instanceRow.proxy_url as string;
      proxyAgent = url.startsWith("socks")
        ? (new SocksProxyAgent(url) as unknown as Agent)
        : (new HttpsProxyAgent(url) as unknown as Agent);
      logger.info({ instanceId, proxy: url.replace(/:[^@]+@/, ":***@") }, "Using proxy for instance");
    }

    if (!this.groupMetaCache.has(instanceId)) this.groupMetaCache.set(instanceId, new Map());
    const groupCache = this.groupMetaCache.get(instanceId)!;

    const socket = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" })),
      },
      printQRInTerminal: false,
      logger: pino({ level: "silent" }),
      browser: Browsers.ubuntu("Chrome"),
      syncFullHistory: false,
      // Large link-preview card (the page's image, uploaded to WhatsApp) instead of
      // a small thumbnail; costs an image upload per message with a link
      generateHighQualityLinkPreview: config.linkPreviewHighQuality,
      // Link previews: sites like Instagram answer a request with no user agent
      // with an "Update your browser" page (that title, no thumbnail). Identify
      // as WhatsApp, which they serve preview tags to.
      options: { headers: { "user-agent": config.linkPreviewUserAgent } },
      cachedGroupMetadata: async (jid) => groupCache.get(jid) as Awaited<ReturnType<typeof socket.groupMetadata>> | undefined,
      // Retry resends: when a recipient can't decrypt a message we sent,
      // Baileys sends it again from its in-memory cache of recent sends, kept
      // larger than the default (256) so bulk campaigns stay covered.
      recentMessageCache: { maxMessages: 1000 },
      // Botsab keeps no message store, so it answers "don't have it": an empty
      // placeholder would be resent as a blank message
      getMessage: async () => undefined,
      ...(proxyAgent ? { agent: proxyAgent, fetchAgent: proxyAgent } : {}),
    });

    const meta: SessionMeta = {
      socket,
      userId,
      instanceId,
      sessionsDir,
      status: "disconnected",
      presenceActive: false,
    };

    this.sessions.set(instanceId, meta);

    // Only the instance's current socket may change its state. An older one
    // (disconnected, logged out or replaced) must not delete or overwrite the
    // live session, or the dashboard shows "connected" while sends find no session.
    const isCurrent = () => this.sessions.get(instanceId) === meta;
    // Phone number <-> LID, from Baileys' mapping store (no network lookups)
    const ids = {
      pnForLid: (lid: string) => socket.signalRepository.lidMapping.getPNForLID(lid),
      lidForPn: (pn: string) => socket.signalRepository.lidMapping.getLIDForPN(pn, { useUSync: false }),
    };

    socket.ev.on("creds.update", saveCreds);

    socket.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (!isCurrent()) {
        if (connection === "open") {
          try { socket.end(undefined); } catch {}
        }
        if (connection === "close") meta.presenceActive = false;
        return;
      }

      if (qr) {
        meta.qr = qr;
        meta.status = "qr_pending";
        await this.syncStatus(instanceId, "qr_pending");
        this.emit(instanceId, "qr", { qr });
        await webhookDispatcher.send(instanceId, "qr", { qr });
      }

      if (connection === "open") {
        meta.status = "connected";
        meta.qr = undefined;
        const jid = socket.user?.id;
        const phone = jid ? jid.split(":")[0].split("@")[0] : null;
        await this.syncStatus(instanceId, "connected", phone ?? undefined);
        this.emit(instanceId, "connection.open", { phone });
        await webhookDispatcher.send(instanceId, "connection.open", { phone });
        logger.info({ instanceId, phone }, "Instance connected");

        // Group names for the chat list: chats only carry a group's id
        void socket.groupFetchAllParticipating()
          .then(async (groups) => {
            if (!isCurrent()) return;
            for (const g of Object.values(groups)) groupCache.set(g.id, g);
            await setGroupNames(instanceId, Object.values(groups));
          })
          .catch((err) => logger.warn({ instanceId, err }, "Could not fetch group names"));

        // Start human-like presence cycling (2–8 min initial delay to avoid
        // an immediate "available" burst right after connect)
        meta.presenceActive = true;
        setTimeout(() => runPresenceCycle(meta), randMs(2, 8));
      }

      if (connection === "close") {
        const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        meta.presenceActive = false; // stops the presence-cycling loop
        meta.status = "disconnected";
        this.sessions.delete(instanceId);
        await this.syncStatus(instanceId, "disconnected");
        this.emit(instanceId, "connection.close", { statusCode, shouldReconnect });
        await webhookDispatcher.send(instanceId, "connection.close", { statusCode, shouldReconnect });

        logger.info({ instanceId, statusCode, shouldReconnect }, "Instance disconnected");

        if (shouldReconnect) {
          // "Replaced" means another client took over this login (e.g. the
          // previous container during a deploy): back off so the two don't
          // keep kicking each other off
          const delay = statusCode === DisconnectReason.connectionReplaced ? 30_000 : 5_000;
          setTimeout(() => this.createSession(userId, instanceId).catch((err) => {
            logger.error({ instanceId, err }, "Reconnection failed");
          }), delay);
        } else {
          this.clearChatsAfterLogout(instanceId);
          await fs.rm(sessionsDir, { recursive: true, force: true });
        }
      }
    });

    socket.ev.on("messages.upsert", async ({ messages, type }) => {
      // Remember recent messages - received and sent, including our own
      // replies - so a tag can be handed over with the conversation around it
      const botIds = { jid: socket.user?.id ?? "", lid: socket.user?.lid };
      for (const msg of messages) {
        const chat = msg.key.remoteJid;
        if (!chat || chat === "status@broadcast") continue;
        const item = toContextMessage(msg, botIds);
        if (item) {
          messageBuffer.add(instanceId, chat, item);
          if (!isCurrent()) continue; // logged out / replaced: don't recreate its chat list
          // Stored history (capped per chat), for GET /chats/:jid/messages
          if (isListableChat(chat)) {
            saveMessages(instanceId, chat, [{ item, participant: msg.key.participant ?? null }])
              .catch((err) => logger.warn({ instanceId, err }, "Could not store message"));
          }
          // Chat list: last message, and the chat's name/phone when we learn them
          recordMessage(instanceId, {
            chat,
            chatAlt: (msg.key as typeof msg.key & { remoteJidAlt?: string }).remoteJidAlt ?? null,
            isGroup: chat.endsWith("@g.us"),
            text: item.text ?? (item.media ? `[${item.media.type}]` : null),
            fromMe: item.fromMe,
            timestamp: item.timestamp,
            senderName: item.senderName,
            senderPhone: item.senderPhone,
            id: item.id,
            participant: msg.key.participant ?? null,
            // sent from the phone (Botsab's own sends arrive as "append")
            readsChat: type === "notify" && !!msg.key.fromMe,
            groupName: chat.endsWith("@g.us") ? (groupCache.get(chat) as { subject?: string } | undefined)?.subject ?? null : null,
          }, ids).catch((err) => logger.warn({ instanceId, err }, "Could not record chat message"));
        }
      }

      if (type !== "notify") return;
      for (const msg of messages) {
        if (msg.key.fromMe) continue;

        const remoteJid = msg.key.remoteJid ?? "";

        // Track the latest real message key per JID so bulk sender can call readMessages()
        if (remoteJid && msg.key.id) {
          if (!this.lastMsgKeys.has(instanceId)) this.lastMsgKeys.set(instanceId, new Map());
          this.lastMsgKeys.get(instanceId)!.set(remoteJid, {
            remoteJid,
            id: msg.key.id,
            fromMe: false,
            ...(msg.key.participant ? { participant: msg.key.participant } : {}),
          });
        }
        const enriched: ReturnType<typeof enrichMessage> & { context?: { before: unknown[] } } = enrichMessage(msg, botIds);
        const { text, senderId } = enriched;
        // A tag usually refers to what was just said or shared: include the 5
        // messages before it (later ones: GET /instances/:id/messages/context)
        if (enriched.isMentioned && msg.key.id) {
          enriched.context = { before: messageBuffer.around(instanceId, remoteJid, msg.key.id, 5, 0)?.before ?? [] };
        }

        // Opt-out detection: record STOP/unsubscribe replies so bulk campaigns skip this contact
        if (text && OPT_OUT_PATTERNS.some((p) => p.test(text))) {
          const optOutJid = normalizeJid(senderId);
          db("opt_outs")
            .insert({ id: crypto.randomUUID(), instance_id: instanceId, jid: optOutJid })
            .onConflict(["instance_id", "jid"])
            .ignore()
            .catch(() => {});
          logger.info({ instanceId, jid: optOutJid }, "Opt-out recorded");
        }

        this.emit(instanceId, "message.received", { message: msg, enriched });
        await webhookDispatcher.send(instanceId, "message.received", {
          message: msg as unknown as Record<string, unknown>,
          enriched,
        });
      }
    });

    socket.ev.on("message-receipt.update", async (updates) => {
      this.emit(instanceId, "message.receipt", { updates });
      await webhookDispatcher.send(instanceId, "message.receipt", { updates: updates as unknown as Record<string, unknown>[] });
    });

    socket.ev.on("groups.upsert", async (groups) => {
      if (!isCurrent()) return;
      for (const g of groups) groupCache.set(g.id, g);
      await setGroupNames(instanceId, groups).catch((err) => logger.warn({ instanceId, err }, "Could not update group names"));
    });

    socket.ev.on("groups.update", async (updates) => {
      for (const event of updates) {
        if (event.id) {
          try {
            const meta = await socket.groupMetadata(event.id);
            groupCache.set(event.id, meta);
          } catch {}
        }
      }
      // renamed groups: keep the chat list's names current
      await setGroupNames(instanceId, updates.map((u) => ({ id: u.id, subject: u.subject ?? (groupCache.get(u.id ?? "") as { subject?: string } | undefined)?.subject })))
        .catch((err) => logger.warn({ instanceId, err }, "Could not update group names"));
      this.emit(instanceId, "group.update", { updates });
      await webhookDispatcher.send(instanceId, "group.update", { updates: updates as unknown as Record<string, unknown>[] });
    });

    socket.ev.on("group-participants.update", async (event) => {
      try {
        const meta = await socket.groupMetadata(event.id);
        groupCache.set(event.id, meta);
      } catch {}
    });

    // Persist contacts to DB so the UI can offer a "pick from phone contacts" picker.
    // Only store regular @s.whatsapp.net JIDs (not groups, broadcasts, or status).
    const saveContacts = (contacts: ContactLike[]) =>
      saveContactsFor(instanceId, contacts).catch((err) => logger.warn({ instanceId, err }, "Could not save contacts"));

    socket.ev.on("contacts.upsert", async (contacts) => {
      await saveContacts(contacts);
    });

    // Chat list with unread counts (see services/chatStore.ts). The full list
    // arrives with the history sync when a device is linked; after that,
    // chats.update keeps counts current.
    const logChatErr = (err: unknown) => logger.warn({ instanceId, err }, "Could not update chat list");
    // synced group chats carry no name when the sync has none: use the
    // subjects fetched on connect
    const nameGroups = (chats: { id?: string | null }[]) =>
      setGroupNames(instanceId, chats.filter((c) => c.id?.endsWith("@g.us")).map((c) => ({
        id: c.id, subject: (groupCache.get(c.id!) as { subject?: string } | undefined)?.subject,
      }))).catch(logChatErr);
    socket.ev.on("messaging-history.set", async ({ chats, contacts, messages }) => {
      await saveContacts(contacts ?? []);
      if (!isCurrent()) return;
      await upsertSyncedChats(instanceId, chats ?? [], ids, "history").catch(logChatErr);
      await nameGroups(chats ?? []);
      // messages from before Botsab connected: keep each chat's newest
      const botIds = { jid: socket.user?.id ?? "", lid: socket.user?.lid };
      const history = (messages ?? []).flatMap((msg) => {
        const chatJid = msg.key.remoteJid;
        if (!chatJid || !isListableChat(chatJid)) return [];
        const item = toContextMessage(msg, botIds);
        return item ? [{ chatJid, item, participant: msg.key.participant ?? null }] : [];
      });
      await saveHistory(instanceId, history).catch((err) => logger.warn({ instanceId, err }, "Could not store message history"));
    });
    socket.ev.on("chats.upsert", async (chats) => {
      if (!isCurrent()) return;
      await upsertSyncedChats(instanceId, chats, ids, "upsert").catch(logChatErr);
      await nameGroups(chats);
    });
    socket.ev.on("chats.update", async (updates) => {
      if (!isCurrent()) return;
      await applyChatUpdates(instanceId, updates, ids).catch(logChatErr);
    });
    socket.ev.on("chats.delete", async (jids) => {
      if (!isCurrent()) return;
      await deleteChats(instanceId, jids, ids).catch(logChatErr);
    });

    socket.ev.on("contacts.update", async (updates) => {
      await updateContacts(instanceId, updates as Partial<ContactLike>[])
        .catch((err) => logger.warn({ instanceId, err }, "Could not update contacts"));
      this.emit(instanceId, "contact.update", { updates });
      await webhookDispatcher.send(instanceId, "contact.update", { updates: updates as unknown as Record<string, unknown>[] });
    });
  }

  // Logout: clear the chat list now, and again shortly after for writes from
  // the closing socket already in flight - unless the instance is linked again
  // by then (its new chat list must stay)
  private clearChatsAfterLogout(instanceId: InstanceId) {
    deleteChats(instanceId).catch(() => {});
    setTimeout(() => {
      if (this.sessions.has(instanceId) || this.opening.has(instanceId)) return;
      deleteChats(instanceId).catch(() => {});
    }, 10_000).unref();
  }

  getSession(instanceId: InstanceId): SessionMeta | undefined {
    return this.sessions.get(instanceId);
  }

  getLastMsgKey(instanceId: InstanceId, jid: string): WAMsgKey | undefined {
    return this.lastMsgKeys.get(instanceId)?.get(jid);
  }

  async destroySession(instanceId: InstanceId, purge = false): Promise<void> {
    const meta = this.sessions.get(instanceId);
    if (!meta) return;
    meta.presenceActive = false;
    // Unregister first, so the socket's own close event doesn't reconnect it
    this.sessions.delete(instanceId);
    try {
      await meta.socket.logout();
    } catch {}
    this.lastMsgKeys.delete(instanceId);
    this.groupMetaCache.delete(instanceId);
    messageBuffer.clear(instanceId);
    await this.syncStatus(instanceId, "disconnected");
    if (purge) {
      this.clearChatsAfterLogout(instanceId);
      await fs.rm(meta.sessionsDir, { recursive: true, force: true });
    }
  }

  async disconnectSession(instanceId: InstanceId): Promise<void> {
    const meta = this.sessions.get(instanceId);
    if (!meta) return;
    meta.presenceActive = false;
    // Unregister first, so the socket's own close event doesn't reconnect it
    this.sessions.delete(instanceId);
    try {
      await meta.socket.end(undefined);
    } catch {}
    await this.syncStatus(instanceId, "disconnected");
  }

  subscribe(instanceId: InstanceId, fn: (event: string, data: object) => void): () => void {
    if (!this.listeners.has(instanceId)) this.listeners.set(instanceId, new Set());
    this.listeners.get(instanceId)!.add(fn);
    return () => this.listeners.get(instanceId)?.delete(fn);
  }

  private emit(instanceId: InstanceId, event: string, data: object) {
    this.listeners.get(instanceId)?.forEach((fn) => fn(event, data));
  }

  private async syncStatus(instanceId: InstanceId, status: string, phoneNumber?: string) {
    const update: Record<string, unknown> = { status };
    if (phoneNumber) update.phone_number = phoneNumber;
    await db("instances").where({ id: instanceId }).update(update);
  }
}

export const sessionManager = new SessionManager();
