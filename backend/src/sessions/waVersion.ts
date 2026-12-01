import { fetchLatestBaileysVersion, fetchLatestWaWebVersion, type WAVersion } from "@whiskeysockets/baileys";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";

// The WhatsApp Web version announced when connecting. WhatsApp refuses
// clients whose version is too old (the socket closes before any QR), and the
// version Baileys publishes is only updated with Baileys releases - so prefer
// the version WhatsApp Web itself currently serves.

const CACHE_MS = 6 * 60 * 60 * 1000;
let cached: { version: WAVersion; source: string; at: number } | null = null;

export function parseVersion(s: string | undefined): WAVersion | null {
  const m = String(s ?? "").trim().match(/^(\d+)[.,](\d+)[.,](\d+)$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** The newer of two versions (null = unknown). */
export function newer(a: WAVersion | null, b: WAVersion | null): WAVersion | null {
  if (!a) return b;
  if (!b) return a;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? a : b;
  return a;
}

async function attempt(name: string, fn: () => Promise<{ version: WAVersion; isLatest: boolean; error?: unknown }>) {
  try {
    const r = await fn();
    if (r.isLatest && !r.error) return r.version;
    logger.warn({ source: name, error: r.error }, "Could not fetch WhatsApp Web version");
  } catch (err) {
    logger.warn({ source: name, err }, "Could not fetch WhatsApp Web version");
  }
  return null;
}

export async function resolveWaVersion(): Promise<{ version: WAVersion; source: string }> {
  const override = parseVersion(config.waVersion);
  if (override) return { version: override, source: "WA_VERSION" };
  if (cached && Date.now() - cached.at < CACHE_MS) return cached;

  const [live, published] = await Promise.all([
    attempt("web.whatsapp.com", () => fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) })),
    attempt("baileys", () => fetchLatestBaileysVersion()),
  ]);
  const best = newer(live, published);
  if (!best) {
    // Both lookups failed: Baileys falls back to the version it was built with
    const { version } = await fetchLatestBaileysVersion();
    return { version, source: "bundled" };
  }
  cached = { version: best, source: best === live ? "web.whatsapp.com" : "baileys", at: Date.now() };
  logger.info({ version: best.join("."), source: cached.source }, "WhatsApp Web version");
  return cached;
}
