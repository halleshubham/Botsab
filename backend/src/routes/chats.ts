import { Router, Request, Response } from "express";
import { z } from "zod";
import { requireApiKey, requireInstanceOwner } from "../auth/middleware.js";
import { listChats } from "../services/chatStore.js";
import { markChatRead } from "../services/chatRead.js";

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

// Mark a whole chat read, like opening it on the phone (see services/chatRead.ts)
router.post("/:jid/read", async (req: Request, res: Response) => {
  res.json(await markChatRead(req.params.instanceId, z.string().min(3).max(200).parse(req.params.jid)));
});

export default router;
