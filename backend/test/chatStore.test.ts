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
