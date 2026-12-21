import { Knex } from "knex";

// The last message's WhatsApp key (with its own time), so a chat can be
// marked read - WhatsApp needs a message key for that - and API clients can
// reply to it or pass it to POST /messages/read.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("chats", (t) => {
    t.text("last_message_id").nullable();
    t.text("last_message_key_jid").nullable();     // the chat ID WhatsApp used on that message (LID or number)
    t.text("last_message_participant").nullable(); // sender, in groups
    t.bigInteger("last_message_key_at").nullable();  // that message's own time (unix s)
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("chats", (t) => {
    t.dropColumn("last_message_id");
    t.dropColumn("last_message_key_jid");
    t.dropColumn("last_message_participant");
    t.dropColumn("last_message_key_at");
  });
}
