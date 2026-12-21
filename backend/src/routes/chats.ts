import { Router, Request, Response } from "express";
import { z } from "zod";
import { requireApiKey, requireInstanceOwner } from "../auth/middleware.js";
import { listChats } from "../services/chatStore.js";
import { chatMessages } from "../services/chatMessages.js";

const router = Router({ mergeParams: true });
router.use(requireApiKey);
router.use(requireInstanceOwner);

// The instance's chats, newest first, with unread counts.
// ?unread=true  only chats with unread messages (or marked unread)
// ?type=direct  personal chats only (group | all)
router.get("/", async (req: Request, res: Response) => {
  const q = z.object({
    unread: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
    type: z.enum(["all", "direct", "group"]).default("all"),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    archived: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  }).parse(req.query);
  res.json(await listChats(req.params.instanceId, { unread: q.unread, type: q.type, limit: q.limit, includeArchived: q.archived }));
});

// A chat's recent messages, oldest first (?limit=1..50, default 20): stored
// history (MESSAGE_HISTORY_PER_CHAT per chat, MESSAGE_RETENTION_DAYS) plus memory.
router.get("/:jid/messages", async (req: Request, res: Response) => {
  const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }).parse(req.query);
  const result = await chatMessages(req.params.instanceId, z.string().min(3).max(200).parse(req.params.jid), limit);
  if (!result) return res.status(400).json({ error: "Not a chat ID (…@s.whatsapp.net, …@lid or …@g.us)" });
  res.json(result);
});

export default router;
