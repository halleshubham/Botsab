import { Knex } from "knex";

// The last message's WhatsApp key, so a chat can be marked read (it needs the
// key) and API clients can pass it to POST /messages/read; and change
// counters so marking read doesn't lose messages that arrive meanwhile.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("chats", (t) => {
    t.text("last_message_id").nullable();
    t.text("last_message_key_jid").nullable();     // the chat ID WhatsApp used on that message (LID or number)
    t.text("last_message_participant").nullable(); // sender, in groups
    t.bigInteger("last_message_key_at").nullable();  // that message's own time (unix s), sent with its key
    // Change counters for the unread count: unread_version goes up on every
    // change, unread_reset_version is the version of the last reset (read,
    // marked unread, or a total from sync). Marking a chat read compares them
    // with their values when it started.
    t.bigInteger("unread_version").notNullable().defaultTo(0);
    t.bigInteger("unread_reset_version").notNullable().defaultTo(0);
    t.bigInteger("last_read_at").nullable(); // when the chat was last read (unix s)
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("chats", (t) => {
    t.dropColumn("last_message_id");
    t.dropColumn("last_message_key_jid");
    t.dropColumn("last_message_participant");
    t.dropColumn("last_message_key_at");
    t.dropColumn("unread_version");
    t.dropColumn("unread_reset_version");
    t.dropColumn("last_read_at");
  });
}
