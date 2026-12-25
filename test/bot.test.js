// Runs the real src/bot.js, in its own process, against the fake exchange in support/exchange.js.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";

const BOT = fileURLToPath(new URL("../src/bot.js", import.meta.url)), FAKE = new URL("./support/exchange.js", import.meta.url).href;
const KEY = `0x${"7a".repeat(32)}`, MIN = 60_000, COINS = ["BTC", "ETH"]; // a made-up key
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** Run the bot for scenario.until ms of virtual time. Pass the last result as `prev` to restart on it. */
async function run(scenario, prev) {
  const dir = prev?.dir ?? mkdtempSync(join(tmpdir(), "treering-test-"));
  if (!prev) dirs.push(dir);
  const at = (n) => join(dir, n), json = (n) => JSON.parse(readFileSync(at(n), "utf8"));
  writeFileSync(at("scenario.json"), JSON.stringify(scenario));
  writeFileSync(at("config.json"), JSON.stringify({ markets: COINS, smoothHours: 0, leverage: 1 }));
  if (!prev) writeFileSync(at("control.json"), JSON.stringify({ paused: false, live: true, flatten: false, runNow: false }));
  // Nothing of the caller's environment or of the repo's own settings files gets through.
  const env = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR", "HOME"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  Object.assign(env, { FAKE_DIR: dir, FAKE_AGENT: privateKeyToAccount(KEY).address, TREERING_DATA_DIR: dir, TREERING_CONFIG_FILE: at("config.json"), TREERING_ENV_FILE: at("none"), TREERING_ALERTS_FILE: at("none"),
    X1_ACCOUNT_ADDRESS: `0x${"22".repeat(20)}`, X1_AGENT_PRIVATE_KEY: KEY, X1_NETWORK: "mainnet", TELEGRAM_BOT_TOKEN: "test", TELEGRAM_CHAT_ID: "test" });
  let log = "";
  const child = spawn(process.execPath, ["--import", FAKE, BOT], { env, cwd: dir, timeout: 60_000 });
  child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; });
  const code = await new Promise((r) => child.on("close", r));
  assert.ok(!existsSync(at("blocked")), "tried to use the network");
  assert.equal(code, scenario.crash ? 1 : 0, log);
  const w = json("world.json");
  return { dir, log, ...w, book: json("stops.json"), state: existsSync(at("state.json")) ? json("state.json") : null,
    orders: w.sent.filter((s) => s.on === "ORDER"), says: (re) => w.telegram.filter(([, m]) => re.test(m)).map(([t]) => t) };
}
const stopped = (r) => r.open.map((o) => o.coin).sort();
const opens = (r, coin) => r.orders.flatMap((s) => s.orders).filter((o) => o.coin === coin && !o.reduce).length;

describe("the real cycle", { concurrency: 3 }, () => {
  test("opens, places one stop per position, then leaves both alone", async () => {
    const r = await run({ until: 11 * MIN });
    assert.deepEqual([Object.keys(r.pos), stopped(r), r.orders.length, r.sent.length, r.most], [COINS, COINS, 1, 2, 1]);
    assert.deepEqual(r.says(/STOP|⚠️/), []);
  });

  test("account unreadable after the orders: says so, and the stops follow within a minute", async () => {
    const r = await run({ until: 4 * MIN, faults: [{ on: "clearinghouseState", nth: 3, times: 22, act: "http500" }] });
    assert.ok(r.says(/new position may have no stop/)[0] < 30_000);
    assert.deepEqual([stopped(r), r.orders.length], [COINS, 1]);
    assert.ok(r.sent.find((s) => s.on === "PLACE").at < 60_000);
  });

  test("account slow to show the orders: the stops follow, and nothing is ordered twice", async () => {
    const r = await run({ until: 4 * MIN, lag: 40_000 });
    assert.deepEqual([stopped(r), r.orders.length, r.most], [COINS, 1, 1]);
    assert.equal(r.says(/does not show the new order on BTC, ETH/).length > 0, true);
  });

  test("a stop request that is lost, or refused once, is repeated in the same cycle", async () => {
    for (const act of ["lost", "http500", { reject: "try again", coin: "ETH" }]) {
      const r = await run({ until: MIN, faults: [{ on: "PLACE", nth: 1, act }] });
      assert.deepEqual([stopped(r), r.most, r.says(/NO STOP/)], [COINS, 1, []]);
      assert.ok(r.sent.at(-1).at < 30_000);
    }
  });

  test("a stop that was placed but never confirmed is not placed twice", async () => {
    const r = await run({ until: 6 * MIN, faults: [{ on: "PLACE", nth: 1, act: "unanswered" }] });
    assert.deepEqual([stopped(r), r.most, r.sent.length], [COINS, 1, 2]);
  });

  test("a stop that was never confirmed and then filled does not lead to a new position", async () => {
    const r = await run({ until: 11 * MIN, px: [[5000, "BTC", 80]], faults: [{ on: "PLACE", nth: 1, act: "unanswered" }] });
    assert.deepEqual([Object.keys(r.pos), opens(r, "BTC"), Object.keys(r.book.blocks)], [["ETH"], 1, ["BTC"]]);
  });

  test("the same after the bot died while placing it", async () => {
    const a = await run({ until: MIN, crash: true, faults: [{ on: "PLACE", nth: 1, act: "crash" }] });
    const r = await run({ until: 11 * MIN, px: [[0, "BTC", 80]] }, a);
    assert.deepEqual([Object.keys(r.pos), opens(r, "BTC"), Object.keys(r.book.blocks), stopped(r)], [["ETH"], 1, ["BTC"], ["ETH"]]);
  });

  test("price already past the stop: an alert every cycle, by name, and no closing order", async () => {
    const r = await run({ until: 16 * MIN, px: [[60, "BTC", 100], [900, "BTC", 80]], faults: [{ on: "PLACE", nth: 1, act: "http500" }] });
    const at = r.says(/NO STOP-LOSS on BTC\. BTC: the price is already past/);
    assert.ok(at.length >= 4 && at.at(-1) > 10 * MIN, String(at));
    assert.deepEqual([Object.keys(r.pos), stopped(r), r.orders.length], [COINS, ["ETH"], 1]);
  });

  test("state cannot be saved: no new orders, stops still kept, and both changes are reported", async () => {
    const start = await run({ until: MIN });
    // The signal turns around while the disk is full, and one stop has gone missing.
    const world = JSON.parse(readFileSync(join(start.dir, "world.json"), "utf8"));
    world.open = world.open.filter((o) => o.coin !== "ETH");
    writeFileSync(join(start.dir, "world.json"), JSON.stringify(world));
    const r = await run({ until: 17 * MIN, score: -60, disk: [MIN, 8 * MIN] }, start);
    assert.equal(r.says(/cannot save its state/).length, 1);
    assert.equal(r.says(/being saved again/).length, 1);
    assert.ok(r.sent.some((s) => s.on === "PLACE" && s.at > MIN && s.at < 2 * MIN && s.orders[0].coin === "ETH"));
    assert.ok(r.orders.slice(1).every((s) => s.at > 8 * MIN), JSON.stringify(r.orders));
    assert.ok(r.orders.length > 1);
    assert.deepEqual(stopped(r), COINS);
  });
});
