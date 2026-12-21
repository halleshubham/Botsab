import { test } from "node:test";
import assert from "node:assert/strict";
import { applyUnreadChange, isListableChat } from "../src/services/chatStore.js";

test("chats.update unread changes: n>0 adds, 0 reads, -1 marks unread, null keeps", () => {
  assert.equal(applyUnreadChange(0, 1), 1);
  assert.equal(applyUnreadChange(3, 2), 5);
  assert.equal(applyUnreadChange(-1, 1), 1);      // marked unread, then a message arrives
  assert.equal(applyUnreadChange(4, 0), 0);       // read on the phone
  assert.equal(applyUnreadChange(0, -1), -1);     // marked unread without a count
  assert.equal(applyUnreadChange(3, -1), 3);      // keep a real count
  assert.equal(applyUnreadChange(2, null), 2);
  assert.equal(applyUnreadChange(2, undefined), 2);
});

test("only direct chats and groups are listed", () => {
  assert.equal(isListableChat("919876543210@s.whatsapp.net"), true);
  assert.equal(isListableChat("193428214259744@lid"), true);
  assert.equal(isListableChat("120363000000000001@g.us"), true);
  assert.equal(isListableChat("status@broadcast"), false);
  assert.equal(isListableChat("120363111@newsletter"), false);
  assert.equal(isListableChat(""), false);
  assert.equal(isListableChat(null), false);
});

test("toPnJid normalises a phone number or phone-number JID (any device suffix)", async () => {
  const { toPnJid } = await import("../src/services/chatStore.js");
  assert.equal(toPnJid("919822222222"), "919822222222@s.whatsapp.net");
  assert.equal(toPnJid("919822222222:3@s.whatsapp.net"), "919822222222@s.whatsapp.net");
  assert.equal(toPnJid("+91 98222 22222"), "919822222222@s.whatsapp.net");
  assert.equal(toPnJid(""), null);
  assert.equal(toPnJid(null), null);
});

test("combineUnread adds the counts of one person's two chats", async () => {
  const { combineUnread } = await import("../src/services/chatStore.js");
  assert.equal(combineUnread(undefined, 2), 2);
  assert.equal(combineUnread(2, 3), 5);
  assert.equal(combineUnread(0, 0), 0);
  assert.equal(combineUnread(0, -1), -1);
  assert.equal(combineUnread(-1, 4), 4);
});
