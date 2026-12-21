import { Knex } from "knex";

// The last message's WhatsApp key, so a chat can be marked read (it needs the
// key) and API clients can pass it to POST /messages/read.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("chats", (t) => {
    t.text("last_message_id").nullable();
    t.text("last_message_key_jid").nullable();     // the chat ID WhatsApp used on that message (LID or number)
    t.text("last_message_participant").nullable(); // sender, in groups
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("chats", (t) => {
    t.dropColumn("last_message_id");
    t.dropColumn("last_message_key_jid");
    t.dropColumn("last_message_participant");
  });
}
