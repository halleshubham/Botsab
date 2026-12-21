import crypto from "crypto";
import { db } from "../db/index.js";
import { toPnJid } from "./chatStore.js";

export type ContactLike = { id: string; phoneNumber?: string; name?: string; notify?: string };

/**
 * Saves contacts (contacts.upsert, history sync) by phone number. A contact's
 * ID can be its LID with the phone-number JID alongside; WhatsApp may send one
 * person both ways in one batch, so rows are merged per number first (Postgres
 * rejects a batch that hits the same row twice). An entry without a name never
 * erases a saved one.
 */
export async function saveContacts(instanceId: string, contacts: ContactLike[]): Promise<void> {
  type Row = { id: string; instance_id: string; jid: string; phone_number: string; name: string | null; notify: string | null; updated_at: Date };
  const byJid = new Map<string, Row>();
  for (const c of contacts) {
    const pn = toPnJid(c.id.endsWith("@s.whatsapp.net") ? c.id : c.phoneNumber?.endsWith("@s.whatsapp.net") ? c.phoneNumber : null);
    if (!pn) continue;
    const prev = byJid.get(pn);
    byJid.set(pn, {
      id: prev?.id ?? crypto.randomUUID(),
      instance_id: instanceId,
      jid: pn,
      phone_number: pn.split("@")[0],
      name: c.name ?? prev?.name ?? null,
      notify: c.notify ?? prev?.notify ?? null,
      updated_at: new Date(),
    });
  }
  const rows = [...byJid.values()];
  for (let i = 0; i < rows.length; i += 500) {
    await db("whatsapp_contacts")
      .insert(rows.slice(i, i + 500))
      .onConflict(["instance_id", "jid"])
      .merge({
        name: db.raw("COALESCE(excluded.name, whatsapp_contacts.name)"),
        notify: db.raw("COALESCE(excluded.notify, whatsapp_contacts.notify)"),
        updated_at: db.raw("excluded.updated_at"),
      });
  }
}

/**
 * contacts.update: matched by phone number, so it reaches LID contacts (via
 * their phone number) and rows saved under a device-suffixed JID.
 */
export async function updateContacts(instanceId: string, updates: Partial<ContactLike>[]): Promise<void> {
  for (const u of updates) {
    if (!u.id) continue;
    const pn = toPnJid(u.id.endsWith("@s.whatsapp.net") ? u.id : u.phoneNumber?.endsWith("@s.whatsapp.net") ? u.phoneNumber : null);
    if (!pn) continue;
    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (u.name !== undefined) patch.name = u.name;
    if (u.notify !== undefined) patch.notify = u.notify;
    await db("whatsapp_contacts").where({ instance_id: instanceId, phone_number: pn.split("@")[0] }).update(patch);
  }
}
