import dotenv from "dotenv";
dotenv.config();

export const config = {
  port: parseInt(process.env.PORT ?? "3000"),
  nodeEnv: process.env.NODE_ENV ?? "development",
  databaseUrl: process.env.DATABASE_URL!,
  bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS ?? "12"),
  sessionsDir: process.env.SESSIONS_DIR ?? "./sessions",
  uploadsDir: process.env.UPLOADS_DIR ?? "./uploads",
  // Uploaded media older than this is deleted hourly (0 disables cleanup)
  uploadsRetentionDays: parseInt(process.env.UPLOADS_RETENTION_DAYS ?? "7"),
  // Chat list: chats with nothing unread and no activity for this many days are
  // removed hourly (they come back with their next message). 0 = keep all
  chatRetentionDays: parseInt(process.env.CHAT_RETENTION_DAYS ?? "90"),
  // Message history per chat (GET /instances/:id/chats/:jid/messages): the
  // newest N messages per chat, none older than the given days. 0 = don't store
  messageHistoryPerChat: parseInt(process.env.MESSAGE_HISTORY_PER_CHAT ?? "50"),
  messageRetentionDays: parseInt(process.env.MESSAGE_RETENTION_DAYS ?? "30"),
  // User agent for fetching link previews of URLs in sent messages
  linkPreviewUserAgent: process.env.LINK_PREVIEW_USER_AGENT || "WhatsApp/2.24.25.78 A",
  // Large link-preview cards (uploads the page's image with each message); "false" for small thumbnails
  linkPreviewHighQuality: process.env.LINK_PREVIEW_HIGH_QUALITY !== "false",
  rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS ?? "60000"),
  rateLimitMax: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS ?? "100"),
  webhookTimeoutMs: parseInt(process.env.WEBHOOK_TIMEOUT_MS ?? "10000"),
  webhookMaxRetries: parseInt(process.env.WEBHOOK_MAX_RETRIES ?? "3"),
  superadminEmail: process.env.SUPERADMIN_EMAIL ?? "",
  // SMTP (optional — emails silently skipped when not configured)
  smtpHost: process.env.SMTP_HOST ?? "smtp.gmail.com",
  smtpPort: parseInt(process.env.SMTP_PORT ?? "465"),
  smtpSecure: (process.env.SMTP_SECURE ?? "true") !== "false",
  smtpUser: process.env.SMTP_USER ?? "",
  smtpPass: process.env.SMTP_PASS ?? "",
  smtpFrom: process.env.SMTP_FROM ?? "",
  appUrl: process.env.APP_URL ?? "http://localhost:5173",
  // IANA timezone for campaign send-hour windows and daily limits
  timezone: process.env.TIMEZONE || "Asia/Kolkata",
  // Pin the WhatsApp Web version announced on connect, e.g. "2.3000.1056643362".
  // Empty = use the version WhatsApp Web currently serves.
  waVersion: process.env.WA_VERSION ?? "",
};
