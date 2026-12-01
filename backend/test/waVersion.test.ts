import { test } from "node:test";
import assert from "node:assert/strict";
import { newer, parseVersion } from "../src/sessions/waVersion.js";

test("parseVersion reads 2.3000.N (dots or commas) and rejects anything else", () => {
  assert.deepEqual(parseVersion("2.3000.1056643362"), [2, 3000, 1056643362]);
  assert.deepEqual(parseVersion(" 2,3000,1056643362 "), [2, 3000, 1056643362]);
  assert.equal(parseVersion(""), null);
  assert.equal(parseVersion(undefined), null);
  assert.equal(parseVersion("2.3000"), null);
});

test("newer picks the higher version, tolerating an unknown one", () => {
  const old: [number, number, number] = [2, 3000, 1043857760];
  const live: [number, number, number] = [2, 3000, 1056643362];
  assert.deepEqual(newer(old, live), live);
  assert.deepEqual(newer(live, old), live);
  assert.deepEqual(newer(null, old), old);
  assert.deepEqual(newer(live, null), live);
  assert.equal(newer(null, null), null);
});
