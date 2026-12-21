import { Knex } from "knex";

// The chat list of each instance with unread counts, kept from WhatsApp's
// sync and chat events (see services/chatStore.ts).
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("chats", (t) => {
    t.string("instance_id").notNullable().references("id").inTable("instances").onDelete("CASCADE");
    t.text("jid").notNullable();
    t.text("phone").nullable();              // for direct chats, when known
    t.text("name").nullable();
    t.boolean("is_group").notNullable().defaultTo(false);
    // > 0: unread messages; 0: read; -1: marked unread on the phone without a count
    t.integer("unread_count").notNullable().defaultTo(0);
    t.boolean("archived").notNullable().defaultTo(false);
    // when the unread count last changed live (a new message, read on the
    // phone, marked unread): a history sync may only overwrite the count if it
    // knows of a newer message than we have
    t.bigInteger("unread_changed_at").nullable();
    t.bigInteger("last_message_at").nullable(); // unix seconds
    t.text("last_message_text").nullable();
    t.boolean("last_message_from_me").nullable();
    t.timestamp("updated_at").notNullable().defaultTo(knex.fn.now());
    t.primary(["instance_id", "jid"]);
    t.index(["instance_id", "unread_count"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("chats");
}
