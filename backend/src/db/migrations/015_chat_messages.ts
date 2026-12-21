import { Knex } from "knex";

// Recent message history per chat, so GET /chats/:jid/messages survives a
// restart and covers messages from before Botsab connected (history sync).
// Capped: the newest MESSAGE_HISTORY_PER_CHAT messages per chat, and nothing
// older than MESSAGE_RETENTION_DAYS. Text and media details only - no files.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("chat_messages", (t) => {
    t.string("instance_id", 150).notNullable().references("id").inTable("instances").onDelete("CASCADE");
    t.text("chat_jid").notNullable(); // the chat ID WhatsApp used on the message (LID or number)
    t.text("msg_id").notNullable();
    t.boolean("from_me").notNullable().defaultTo(false);
    t.text("participant").nullable(); // sender's key in groups
    t.bigInteger("ts").nullable();    // the message's own time (unix s)
    t.jsonb("data").notNullable();    // the message as the API returns it
    t.timestamp("created_at", { useTz: true }).defaultTo(knex.fn.now());
    t.primary(["instance_id", "chat_jid", "msg_id"]);
    t.index(["instance_id", "chat_jid", "ts"]);
    t.index(["ts"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("chat_messages");
}
