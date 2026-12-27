import { test } from "node:test";
import assert from "node:assert/strict";
import { alertOnce } from "../src/alerts.js";

test("alertOnce retries until delivered, then stays quiet until the condition ends", async () => {
  const A = {}, sent = []; let up = false, saves = 0;
  const run = (active, now) => alertOnce(A, "down", active, { raise: () => "DOWN", clear: (since) => `back after ${now - since}`, send: async (m) => { if (up) sent.push(m); return up; }, save: () => { saves++; }, now });
  await run(true, 100);
  assert.deepEqual([A, saves], [{}, 0]);      // not delivered: nothing is remembered
  up = true;
  await run(true, 400);
  await run(true, 700);
  assert.deepEqual([sent, A.down], [["DOWN"], 400]);
  up = false;
  await run(false, 1000);
  assert.equal(A.down, 400);                  // the all-clear is retried too
  up = true;
  await run(false, 1300);
  await run(false, 1600);
  assert.deepEqual([sent, A], [["DOWN", "back after 900"], {}]);
});
