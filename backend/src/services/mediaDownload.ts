import { downloadMediaMessage } from "@whiskeysockets/baileys";
import pino from "pino";
import { sessionManager } from "../sessions/manager.js";
import { assertDownloadableMedia, describeMedia, type DownloadableMessage, type MediaInfo } from "./incoming.js";
import { messageBuffer } from "./messageBuffer.js";
import { storedMedia } from "./messageStore.js";

export const MAX_MEDIA_DOWNLOAD_BYTES = 100 * 1024 * 1024;

export class MediaError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** A received message's media by its id: from memory, else from the stored history. */
export async function findMedia(instanceId: string, messageId: string): Promise<DownloadableMessage | null> {
  return messageBuffer.find(instanceId, messageId)?.message ?? (await storedMedia(instanceId, messageId));
}

/** Download and decrypt a message's file. Old media is re-requested from the sender's phone. */
export async function downloadMedia(instanceId: string, message: DownloadableMessage): Promise<{ buffer: Buffer; info: MediaInfo }> {
  const meta = sessionManager.getSession(instanceId);
  if (!meta || meta.status !== "connected") throw new MediaError(400, "Instance not connected");
  try {
    assertDownloadableMedia(message.message);
  } catch (err: unknown) {
    throw new MediaError(400, err instanceof Error ? err.message : "Not a media message");
  }
  const info = describeMedia(message.message)!;
  if (info.size && info.size > MAX_MEDIA_DOWNLOAD_BYTES) throw new MediaError(413, "File is larger than 100 MB");
  try {
    const buffer = await downloadMediaMessage(
      message as Parameters<typeof downloadMediaMessage>[0],
      "buffer",
      {},
      { logger: pino({ level: "silent" }), reuploadRequest: meta.socket.updateMediaMessage }
    );
    return { buffer: buffer as Buffer, info };
  } catch (err: unknown) {
    throw new MediaError(502,
      `Could not download media: ${err instanceof Error ? err.message : "unknown error"}. It may have expired on WhatsApp's servers.`);
  }
}
