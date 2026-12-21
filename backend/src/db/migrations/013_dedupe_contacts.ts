import { Knex } from "knex";

// Contacts were saved under their raw JID, sometimes with a device suffix
// ("9198…:3@s.whatsapp.net"); they are now saved under the plain number JID.
// Keep one row per number (the named one, else the newest) and normalise it.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    DELETE FROM whatsapp_contacts w
    USING (
      SELECT id, ROW_NUMBER() OVER (
        PARTITION BY instance_id, phone_number
        ORDER BY (name IS NULL), updated_at DESC NULLS LAST
      ) AS rn
      FROM whatsapp_contacts
    ) d
    WHERE w.id = d.id AND d.rn > 1
  `);
  await knex.raw(`
    UPDATE whatsapp_contacts SET jid = phone_number || '@s.whatsapp.net'
    WHERE jid <> phone_number || '@s.whatsapp.net'
  `);
}

export async function down(): Promise<void> {
  // nothing to undo: the removed rows were duplicates
}
