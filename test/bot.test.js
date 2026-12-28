// Runs the real src/bot.js, in its own process, against the fake exchange in support/exchange.js.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BOT = fileURLToPath(new URL("../src/bot.js", import.meta.url)), FAKE = new URL("./support/exchange.js", import.meta.url).href;
const KEY = `0x${"7a".repeat(32)}`, MIN = 60_000, COINS = ["BTC", "ETH"]; // a made-up key
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** Run the bot for scenario.until ms of virtual time. Pass the last result as `prev` to restart on it, `down` ms later. */
async function run(scenario, prev, down = 0) {
  const dir = prev?.dir ?? mkdtempSync(join(tmpdir(), "treering-test-"));
  if (!prev) dirs.push(dir);
  const at = (n) => join(dir, n), json = (n) => JSON.parse(readFileSync(at(n), "utf8"));
  writeFileSync(at("scenario.json"), JSON.stringify(scenario));
  writeFileSync(at("config.json"), JSON.stringify({ markets: COINS, smoothHours: 0, leverage: 1 }));
  if (!prev) writeFileSync(at("control.json"), JSON.stringify({ paused: false, live: true, flatten: false, runNow: false }));
  // Nothing of the caller's environment or of the repo's own settings files gets through.
  const env = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR", "HOME"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  Object.assign(env, { FAKE_DIR: dir, FAKE_AGENT: "0x" + "11".repeat(20), TREERING_DATA_DIR: dir, TREERING_CONFIG_FILE: at("config.json"), TREERING_ENV_FILE: at("none"), TREERING_ALERTS_FILE: at("none"),
    X1_ACCOUNT_ADDRESS: `0x${"22".repeat(20)}`, X1_AGENT_PRIVATE_KEY: KEY, X1_NETWORK: "mainnet", ...(scenario.noTelegram ? {} : { TELEGRAM_BOT_TOKEN: "test", TELEGRAM_CHAT_ID: "test" }) });
  if (down) { const w = json("world.json"); w.now += down; writeFileSync(at("world.json"), JSON.stringify(w)); }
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
  test("operator commands during planning supersede the pending batch", async () => {
    for (const change of [{ paused: true }, { live: false }, { flatten: true }]) {
      const r = await run({ until: 20_000, duringSignal: change });
      assert.equal(r.orders.length, 0, JSON.stringify(change));
      assert.match(r.log, /controls changed/);
    }
  });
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

  const DOWN = { from: 0, to: 1e9, act: "http500" };

  test("stops cannot be checked: nothing is opened until they can, also when that starts with the cycle", async () => {
    for (const from of [4 * MIN, 9.8 * MIN]) {
      const r = await run({ until: 22 * MIN, score: [[0, 5], [9 * MIN, 60]], faults: [{ on: "frontendOpenOrders", from, to: 13 * MIN, act: "http500" }] });
      assert.ok(r.orders.length === 1 && r.orders[0].at > 13 * MIN, JSON.stringify(r.orders));
      assert.deepEqual([Object.keys(r.pos), stopped(r)], [COINS, COINS]);
      assert.equal(r.says(/opens nothing new until it can/).length, 1);
    }
  });

  test("stops cannot be checked any more after an order: every cycle names the new positions", async () => {
    const r = await run({ until: 11 * MIN, faults: [{ on: "frontendOpenOrders", from: 200, to: 1e9, act: "http500" }] });
    const told = r.says(/may have no stop yet: BTC, ETH/);
    assert.ok(told[0] < 15_000 && told.length >= 5 && told.at(-1) > 5 * MIN, String(told));
    assert.equal(r.orders.length, 1);
  });

  test("stops cannot be checked: a flip closes, and opens the other side only later", async () => {
    const r = await run({ until: 22 * MIN, score: [[0, 60], [4 * MIN, -60]], faults: [{ on: "frontendOpenOrders", from: 2 * MIN, to: 7 * MIN, act: "http500" }] });
    assert.deepEqual(r.orders.map((s) => s.orders.map((o) => o.reduce)), [[false, false], [true, true], [false, false]]);
    assert.ok(r.orders[1].at < 6 * MIN && r.orders[2].at > 7 * MIN);
    assert.deepEqual([r.pos.BTC.szi < 0, stopped(r)], [true, COINS]);
  });

  test("no stop on one coin: no order for another", async () => {
    // ETH is refused twice; BTC loses its stop in the second of those cycles.
    const r = await run({ until: 16 * MIN, px: [[4 * MIN, "BTC", 112]], faults: [{ on: "ORDER", nth: 1, times: 2, act: { reject: "no", coin: "ETH" } }, { on: "PLACE", from: 3 * MIN, to: 1e9, act: "http500" }] });
    assert.ok(r.says(/NO STOP-LOSS on BTC/).length > 3);
    assert.deepEqual([r.orders.length, opens(r, "ETH"), Object.keys(r.pos)], [2, 2, ["BTC"]]);
  });

  test("flatten while the account does not show the last order: waits for it, then closes", async () => {
    const r = await run({ until: 9 * MIN, lag: 20_000, control: [[8000, { flatten: true }]] });
    assert.deepEqual([r.pos, r.open, r.orders.length], [{}, [], 2]);
    assert.ok(r.orders[1].orders.every((o) => o.reduce) && r.orders[1].at < MIN);
    assert.deepEqual([r.says(/trying again until it does/).length, r.says(/flatten done/).length], [1, 1]);
    const c = JSON.parse(readFileSync(join(r.dir, "control.json"), "utf8"));
    assert.deepEqual([c.flatten, c.paused], [false, true]);
  });

  test("flatten gives up, and says so, when the account never shows the order", async () => {
    const r = await run({ until: 9 * MIN, lag: 1e9, control: [[8000, { flatten: true }]] });
    assert.equal(r.says(/flatten not confirmed: .* BTC, ETH; bot paused/).length, 1);
    assert.equal(r.orders.length, 1);
  });

  test("a waiting flatten keeps its age over a restart: carried out while recent, dropped when old", async () => {
    const wait = { until: 3 * MIN, control: [[70_000, { flatten: true }]], faults: [{ on: "ORDER", nth: 1, act: "lost" }] }, hand = [[3.5 * MIN, "SOL", 2]];
    const ctl = (r) => { const c = JSON.parse(readFileSync(join(r.dir, "control.json"), "utf8")); return [c.flatten, c.flattenAt, c.paused]; };
    const a = await run(wait);
    assert.equal(ctl(a)[0], true);
    const old = await run({ until: 8 * MIN, hand }, a, 240 * MIN);
    assert.deepEqual([old.pos.SOL.szi, stopped(old), old.says(/flatten request dropped.*2026-11-10 06:01 UTC/).length, old.says(/flatten done/), ctl(old)], [2, ["SOL"], 1, [], [false, null, true]]);
    const recent = await run({ until: 8 * MIN }, await run(wait), MIN);
    assert.deepEqual([recent.pos, recent.says(/flatten done/).length, recent.says(/dropped/), ctl(recent)], [{}, 1, [], [false, null, true]]);
  });

  test("a flatten that keeps failing is dropped after five minutes, and says so once", async () => {
    const r = await run({ until: 16 * MIN, control: [[2 * MIN, { flatten: true }]], faults: [{ on: "clearinghouseState", from: MIN, to: 9 * MIN, act: "http500" }] });
    const at = r.says(/flatten request dropped/);
    assert.ok(at.length === 1 && at[0] > 7 * MIN && at[0] < 7.5 * MIN, String(at));
    assert.deepEqual([Object.keys(r.pos), stopped(r), r.orders.length], [COINS, COINS, 1]);
  });

  // The report on a dropped flatten request, with Telegram away when it is dropped.
  const AWAY = { ...DOWN, on: "TELEGRAM", act: "lost" }, NO_ACCOUNT = { ...DOWN, on: "clearinghouseState" };
  const control = (r) => JSON.parse(readFileSync(join(r.dir, "control.json"), "utf8"));
  const setControl = (r, patch) => writeFileSync(join(r.dir, "control.json"), JSON.stringify({ ...control(r), ...patch }));
  const texts = (r, re) => r.telegram.map(([, m]) => m).filter((m) => re.test(m)), DROPPED = /flatten request dropped/;
  const tried = (r) => (r.tries ?? []).filter(([, m]) => DROPPED.test(m)).map(([t]) => t);
  const asked = { control: [[2 * MIN, { flatten: true }]] };

  test("dropped while neither the exchange nor Telegram answers: told once Telegram is back, with the exchange still away", async () => {
    const r = await run({ until: 40 * MIN, ...asked, faults: [{ ...NO_ACCOUNT, from: MIN, to: 35 * MIN }, { ...AWAY, from: MIN, to: 20 * MIN }] });
    const at = r.says(DROPPED);
    assert.ok(at.length === 1 && at[0] >= 20 * MIN && at[0] < 25.5 * MIN, String(at));
    assert.match(texts(r, DROPPED)[0], /made at 2026-11-10 06:02 UTC.*positions may still be open\. The bot is paused\./);
    assert.ok(tried(r).length > 4 && tried(r).length < 12, String(tried(r)));
    assert.deepEqual([control(r).flattenDropped, control(r).paused, Object.keys(r.pos), stopped(r), r.orders.length], [null, true, COINS, COINS, 1]);
  });

  test("dropped after a restart: the report outlives more restarts, and is told once", async () => {
    let r = await run({ until: 3 * MIN, ...asked, faults: [{ ...NO_ACCOUNT, from: MIN }] });
    for (const until of [2 * MIN, 2000, MIN]) {
      r = await run({ until, faults: [AWAY] }, r, 10 * MIN);
      assert.deepEqual([control(r).flatten, control(r).paused, r.says(DROPPED)], [false, true, []]);
    }
    for (let i = 0; i < 2; i++) r = await run({ until: 6 * MIN }, r, MIN);
    assert.equal(r.says(DROPPED).length, 1);
    assert.deepEqual([Object.keys(r.pos), stopped(r), r.orders.length], [COINS, COINS, 1]);
  });

  test("the bot cannot start without the exchange: a request that is too old is still reported, once", async () => {
    let r = await run({ until: 3 * MIN, ...asked, faults: [{ ...NO_ACCOUNT, from: MIN }] });
    const gone = { ...DOWN, on: "perpDexs" };
    r = await run({ until: MIN, crash: true, faults: [gone, AWAY] }, r, 10 * MIN);
    assert.deepEqual([r.says(DROPPED), control(r).flatten], [[], false]);
    for (let i = 0; i < 2; i++) r = await run({ until: MIN, crash: true, faults: [gone] }, r, MIN);
    assert.equal(r.says(DROPPED).length, 1);
  });

  test("the bot dies while reporting: the report is still there", async () => {
    let r = await run({ until: 3 * MIN, ...asked, faults: [{ ...NO_ACCOUNT, from: MIN }] });
    r = await run({ until: MIN, crash: true, faults: [{ ...AWAY, act: "crash", only: "dropped" }] }, r, 10 * MIN);
    r = await run({ until: MIN }, r, MIN);
    assert.equal(r.says(DROPPED).length, 1);
  });

  test("a missing stop does not wait for the report", async () => {
    const a = await run({ until: 3 * MIN, ...asked, faults: [{ ...NO_ACCOUNT, from: MIN }] });
    const world = JSON.parse(readFileSync(join(a.dir, "world.json"), "utf8"));
    writeFileSync(join(a.dir, "world.json"), JSON.stringify({ ...world, open: [] }));
    const r = await run({ until: MIN, faults: [{ ...AWAY, only: "dropped" }] }, a, 10 * MIN);
    assert.ok(tried(r).length > 1 && r.sent.at(-1).on === "PLACE" && r.sent.at(-1).at - tried(r)[0] < 3000, JSON.stringify(r.sent));
    assert.deepEqual([stopped(r), r.says(DROPPED)], [COINS, []]);
  });

  test("resumed, or flatten asked for again, before the report arrives: it says so", async () => {
    const faults = [{ ...NO_ACCOUNT, from: MIN, to: 8 * MIN }, { ...AWAY, from: MIN, to: 20 * MIN }];
    const a = await run({ until: 26 * MIN, control: [...asked.control, [12 * MIN, { paused: false }]], faults });
    assert.match(texts(a, DROPPED)[0], /The bot paused then, and has been resumed since/);
    const b = await run({ until: 26 * MIN, control: [...asked.control, [12 * MIN, { flatten: true }]], faults });
    assert.match(texts(b, DROPPED)[0], /made at 2026-11-10 06:02 UTC.*may have stayed open\. A newer request ended at 2026-11-10 06:12 UTC: flatten done/);
    assert.deepEqual([b.pos, texts(a, DROPPED).length, texts(b, DROPPED).length], [{}, 1, 1]);
    // The second one gets too old as well: one report names both.
    const c = await run({ until: 26 * MIN, control: [...asked.control, [9 * MIN, { flatten: true }]], faults: [{ ...faults[0], to: 1e9 }, faults[1]] });
    assert.equal(texts(c, DROPPED).length, 1);
    assert.match(texts(c, DROPPED)[0], /made at 2026-11-10 06:09 UTC.*Dropped before that: 2026-11-10 06:02 UTC/);
  });

  test("the disk is full while a request is dropped: told once, and the request is cleared later", async () => {
    const r = await run({ until: 30 * MIN, ...asked, disk: [3 * MIN, 14 * MIN], faults: [{ ...NO_ACCOUNT, from: MIN, to: 8 * MIN }, { ...AWAY, from: MIN, to: 10 * MIN }] });
    assert.equal(r.says(DROPPED).length, 1);
    assert.deepEqual([control(r).flatten, control(r).flattenDropped ?? null, control(r).paused, Object.keys(r.pos)], [false, null, true, COINS]);
  });

  test("without Telegram nothing is kept or tried", async () => {
    const r = await run({ until: 16 * MIN, noTelegram: true, ...asked, faults: [{ ...NO_ACCOUNT, from: MIN, to: 9 * MIN }] });
    assert.deepEqual([r.tries, control(r).flattenDropped, control(r).flatten, control(r).paused], [undefined, undefined, false, true]);
    assert.match(r.log, DROPPED);
  });

  test("odd values in the control file do not stop the bot", async () => {
    let r = await run({ until: 3000 });
    for (const flattenAt of [1e300, 9e15, -1, "x", [], {}, { toString: 1 }]) {
      setControl(r, { flatten: true, flattenAt, paused: false });
      const n = r.says(DROPPED).length;
      r = await run({ until: 3000 }, r, MIN);
      assert.equal(r.says(DROPPED).length, n + 1);
      assert.match(texts(r, DROPPED).at(-1), /not known when it was made/);
    }
    for (const flattenDropped of ["x", 5, [], [1]]) {
      setControl(r, { flattenDropped });
      const n = r.telegram.filter(([, m]) => DROPPED.test(m)).length;
      r = await run({ until: 3000 }, r, MIN);
      assert.deepEqual([texts(r, DROPPED).length, control(r).flattenDropped], [n, null]);
    }
    setControl(r, { flattenDropped: { asked: 1e300, at: { toString: 1 }, earlier: "x", later: 7 } });
    r = await run({ until: 3000 }, r, MIN);
    assert.match(texts(r, DROPPED).at(-1), /flatten request dropped: it is not known when it was made\. Nothing more/);
  });

  test("restarted, or dead and restarted, before the account shows an order: it is not sent again", async () => {
    const lag = 60_000;
    for (const [first, down] of [[{ until: 3000 }, 15_000], [{ until: MIN, crash: true, faults: [{ on: "ORDER", nth: 1, act: "crash" }] }, 5000]]) {
      const r = await run({ until: 12 * MIN, lag }, await run({ ...first, lag }), down);
      assert.deepEqual([r.orders.length, r.pos.BTC.szi, stopped(r), r.most], [1, 1.5, COINS, 1]);
      assert.ok(r.sent.find((s) => s.on === "PLACE").at < 2 * MIN);
    }
  });

  test("a flatten waiting for an order, then a restart: done only once the positions are closed", async () => {
    const lag = 60_000, r = await run({ until: 9 * MIN, lag }, await run({ until: 12_000, lag, control: [[3000, { flatten: true }]] }), 15_000);
    assert.deepEqual([r.pos, r.open, r.says(/flatten done/).length], [{}, [], 1]);
    assert.ok(r.says(/flatten done/)[0] > lag);
  });

  test("an open that got no answer but filled, then a flatten that fills partly: nothing is left open or stuck", async () => {
    const unanswered = { on: "ORDER", nth: 1, act: "unanswered" }, flat = (t) => [t, { flatten: true, flattenAt: Date.parse("2026-11-10T06:00:00Z") + t, flattenId: String(t) }];
    const once = await run({ until: 9 * MIN, control: [flat(MIN)], faults: [unanswered, { on: "ORDER", nth: 2, act: { partial: 0.4 } }] });
    assert.deepEqual([once.pos, once.open, once.book.expecting], [{}, [], {}]);
    assert.ok(once.orders.at(-1).at < 3 * MIN, "the rest is closed soon");
    // Filled in full: no stops left behind, a position opened by hand later can be flattened, and trading resumes.
    const r = await run({ until: 24 * MIN, control: [flat(MIN), flat(10 * MIN), [12 * MIN, { paused: false }]], hand: [[8 * MIN, "BTC", 1]], faults: [unanswered] });
    assert.deepEqual([r.orders.filter((o) => o.at > 9 * MIN && o.at < 12 * MIN).length, opens(r, "BTC"), stopped(r), r.book.expecting], [1, 2, COINS, {}]);
    assert.ok(r.open.every((o) => +o.sz === r.pos[o.coin].szi));
  });

  test("a flatten that got no answer but went through is reported as done", async () => {
    const r = await run({ until: 13 * MIN, control: [[340_000, { flatten: true }]], faults: [{ on: "ORDER", nth: 2, act: "unanswered" }] });
    assert.deepEqual([r.pos, r.open, r.book.expecting, r.says(/dropped/), r.log.match(/flatten[^\n]*done|no open positions to close/g)?.length], [{}, [], {}, [], 1], r.log);
  });

  test("traded by hand before the account showed the order: the bot carries on by itself", async () => {
    const r = await run({ until: 11 * MIN, hand: [[4 * MIN, "BTC", -1.41]], faults: [{ on: "clearinghouseState", from: 300, to: 7 * MIN, act: "http500" }] });
    assert.deepEqual([r.pos.BTC.szi, r.open.find((o) => o.coin === "BTC").sz, stopped(r), r.book.expecting], [0.09, "0.09", COINS, {}]);
  });

  test("a new position closed by hand before the account showed it: the bot carries on by itself", async () => {
    const r = await run({ until: 22 * MIN, score: [[0, 60], [12 * MIN, -60]], hand: [[4 * MIN, "BTC", 0]], faults: [{ on: "clearinghouseState", from: 300, to: 7 * MIN, act: "http500" }] });
    assert.deepEqual([r.pos.BTC.szi < 0, r.pos.ETH.szi < 0, stopped(r)], [true, true, COINS]);
    assert.ok(r.most <= 2); // replacement can rest briefly alongside the previous stop
    assert.ok(r.open.every((o) => o.side === "B" && +o.sz === -r.pos[o.coin].szi));
  });

  test("a position opened again after one closed by hand gets its own stop", async () => {
    const r = await run({ until: 11 * MIN, px: [[3 * MIN, "BTC", 90]], hand: [[4 * MIN, "BTC", 0]] });
    assert.deepEqual([r.pos.BTC.entry, stopped(r), r.says(/NO STOP/)], [90, COINS, []]);
    assert.equal(+r.open.find((o) => o.coin === "BTC").triggerPx, 79.2);
  });

  test("run now while the account does not show the last order: nothing is ordered twice", async () => {
    const r = await run({ until: 9 * MIN, lag: 40_000, control: [[12_000, { runNow: true }]] });
    assert.deepEqual([r.orders.length, r.pos.BTC.szi, stopped(r), r.most], [1, 1.5, COINS, 1]);
  });

  test("an order never shown by the account is not repeated by later cycles", async () => {
    const r = await run({ until: 21 * MIN, lag: 1e9 });
    assert.equal(r.orders.length, 1);
    assert.ok(r.says(/does not show the new order on BTC, ETH/).at(-1) > 10 * MIN);
  });

  test("the short retry delays start again for a new order", async () => {
    const r = await run({ until: 14 * MIN, lag: 20_000, faults: [{ on: "ORDER", nth: 1, act: "lost" }] });
    assert.equal(r.orders.length, 1); // the first never arrived
    assert.ok(r.sent.find((s) => s.on === "PLACE").at - r.orders[0].at < 45_000, JSON.stringify(r.sent));
  });

  test("stop fills cannot be looked up: flatten and stops carry on, and nothing is opened", async () => {
    const r = await run({ until: 4 * MIN, control: [[2 * MIN, { flatten: true }]], faults: [{ ...DOWN, on: "userFillsByTime", from: MIN }] });
    assert.deepEqual([r.pos, r.open], [{}, []]);
    assert.ok(r.orders[1].at < 2.1 * MIN);
    // BTC is stopped out unseen while the signal changes; its stop fill is found once that works again.
    const s = await run({ until: 21 * MIN, px: [[2 * MIN, "BTC", 80], [4 * MIN, "ETH", 109]], faults: [{ ...DOWN, on: "userFillsByTime", from: MIN, to: 12 * MIN }] });
    assert.deepEqual([opens(s, "BTC"), Object.keys(s.book.blocks), Object.keys(s.pos)], [1, ["BTC"], ["ETH"]]);
    assert.equal(+s.open[0].triggerPx > 88, true);
    assert.deepEqual([s.says(/whether a stop-loss has filled/).length, s.says(/fills can be checked again/).length], [1, 1]);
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
