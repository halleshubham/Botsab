import { Knex } from "knex";

// What downloading a stored message's file needs (url, directPath, mediaKey,
// hashes - no thumbnail, no file), so media stays downloadable after a restart.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("chat_messages", (t) => {
    t.text("media").nullable();
    t.index(["instance_id", "msg_id"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("chat_messages", (t) => {
    t.dropIndex(["instance_id", "msg_id"]);
    t.dropColumn("media");
  });
}
