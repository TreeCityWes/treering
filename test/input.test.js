import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSignal, fetchSignal, MAX_CLOCK_SKEW_MS } from "../src/hl.js";
import { smoothSignal, targetRows, buildOrders, isHeld, holdStale, holdNoHistory, lastScores, withLastScores } from "../src/strategy.js";
import { detectStopFills } from "../src/stops.js";
import { heldAlerts } from "../src/alerts.js";
import { initPaper, stepPaper } from "../src/paper.js";

const now = 1_794_000_600_000, MIN = 60_000;
const cfg = { leverage: 2, minOrderUsd: 10, markets: ["BTC", "ETH"], flipMinScore: 25, rebalance: { resize: false } };
const markets = { BTC: { asset: 0, szDecimals: 5 }, ETH: { asset: 1, szDecimals: 4 } }, mids = { BTC: 80000, ETH: 2400 };
const points = (score, n = 240) => Array.from({ length: n }, (_, i) => [now - (n - i) * 3 * MIN, score]);
const coin = (name, score, history = points(score)) => ({ coin: name, score, history });
/** What the bot would do with a payload: the plan and the orders. */
const decide = (coins, current = {}, positions = {}) => {
  const signal = smoothSignal(parseSignal({ now, coins }, now), 12);
  const rows = targetRows({ equity: 100, cfg, signal, current });
  return { signal, rows, orders: buildOrders(rows, { markets, mids, positions, slippage: 0.01, minOrderUsd: 10 }) };
};
const withPoint = (score, p, at = 100) => coin("BTC", score, points(score).map((x, i) => (i === at ? p : x)));

test("valid data: every coin is used and none is held", () => {
  const d = decide([coin("BTC", 60), coin("ETH", -40)]);
  assert.deepEqual(d.signal.held, []);
  assert.deepEqual(d.orders.map((o) => `${o.tag} ${o.coin}`), ["OPEN BTC", "OPEN ETH"]);
});

test("history entries of the wrong shape are skipped, and the coin trades on the rest", () => {
  const t = now - 300 * MIN, clean = decide([coin("BTC", 60, points(60).filter((_, i) => i !== 100)), coin("ETH", -40)]);
  for (const p of [[t, "50"], [t, "n/a"], [t], [null, 50], ["x", 50], [0, 50], null, "x", {}]) {
    const d = decide([withPoint(60, p), coin("ETH", -40)]);
    assert.deepEqual([d.signal, d.orders], [clean.signal, clean.orders], JSON.stringify(p));
  }
  // An exit is not delayed by one.
  const flip = decide([withPoint(60, [t, "n/a"])], { BTC: -30 }, { BTC: { szi: -0.000375 } });
  assert.deepEqual(flip.rows[0].actions, ["FLIP-CLOSE", "FLIP-OPEN"]);
});

test("a coin with a history value out of range is held: no open, flip or close, and other coins carry on", () => {
  const t = now - 300 * MIN;
  for (const p of [[t, 1e6], [t, -1e6], [t, 100.01], [t, -100.01], [t, Infinity], [now + MAX_CLOCK_SKEW_MS + 1, 50]]) {
    const what = JSON.stringify(p), eth = coin("ETH", -40);
    const flat = decide([withPoint(60, p), eth]);
    assert.deepEqual(flat.signal.held, ["BTC"], what);
    assert.deepEqual(flat.orders.map((o) => o.coin), ["ETH"], what);
    // Holding a short while the valid points say long, strongly enough to flip: still held.
    const short = decide([withPoint(60, p), eth], { BTC: -30 }, { BTC: { szi: -0.000375 } });
    assert.deepEqual(short.rows[0].actions, ["HOLD"], what);
    assert.equal(short.rows[0].target, -30, what);
    assert.deepEqual(short.orders.map((o) => o.coin), ["ETH"], what);
  }
});

test("boundary values are valid: ±100, a null reading, and a time at the skew limit", () => {
  const t = now - 300 * MIN;
  for (const p of [[t, 100], [t, -100], [t, 0], [t, null], [now + MAX_CLOCK_SKEW_MS, 50]]) assert.deepEqual(decide([withPoint(60, p)]).signal.held, [], JSON.stringify(p));
  assert.equal(decide([coin("BTC", 100)]).rows[0].target, 100); // 100 × 2 ÷ 2 markets: the most one coin can get
  assert.equal(decide([coin("BTC", -100)]).rows[0].target, -100);
});

test("an invalid current score holds the coin", () => {
  for (const s of [100.01, -101, "60", undefined, NaN]) {
    const d = decide([coin("BTC", s, points(60)), coin("ETH", -40)]);
    assert.deepEqual(d.signal.held, ["BTC"], String(s));
    assert.deepEqual(d.rows[0].actions, ["SKIP"]);
  }
});

test("a held coin does not make the reading look fresh", () => {
  const old = coin("ETH", 40, [[now - 60 * MIN, 40]]);
  assert.equal(parseSignal({ now, coins: [withPoint(60, [now, 999]), old] }, now).timestamp, now - 60 * MIN);
});

test("a payload with nothing usable throws, so the bot treats the signal as unavailable", () => {
  assert.throws(() => parseSignal({ now, coins: [] }, now), /no coins/);
  assert.throws(() => parseSignal({ now, coins: [null, {}] }, now), /no usable coins/);
  assert.throws(() => parseSignal({ now, coins: [coin("BTC", 500)] }, now), /no usable coins/);
  assert.throws(() => parseSignal({ coins: [{ coin: "BTC", score: 5 }] }, now), /no usable timestamp/);
});

test("a feed clock that is ahead gets its own message", () => {
  const shifted = (by) => ({ now: now + by, coins: [coin("BTC", 60, points(60).map(([t, s]) => [t + by, s])), coin("ETH", -40, points(-40).map(([t, s]) => [t + by, s]))] });
  assert.throws(() => parseSignal(shifted(10 * MIN), now), /feed's clock is 10 min ahead of this server's/);
  assert.throws(() => parseSignal({ now: now + 10 * MIN, coins: [{ coin: "BTC", score: 5 }] }, now), /feed's clock is 10 min ahead/);
  assert.deepEqual(parseSignal(shifted(MAX_CLOCK_SKEW_MS), now).held, []);
});

test("sizing treats an out-of-range score as unknown wherever it came from", () => {
  for (const score of [100.01, -4000, NaN, Infinity]) {
    const [r] = targetRows({ equity: 100, cfg, signal: { coins: [{ coin: "BTC", score }] }, current: { BTC: 20 }, killed: false });
    assert.deepEqual([r.actions[0], r.target], ["HOLD", 20]);
  }
});

const sc = { reentryWeightChange: 0.25 };
test("a held coin keeps its re-entry block, and its stop is recorded against the last valid score", async () => {
  const good = smoothSignal(parseSignal({ now, coins: [coin("BTC", 60), coin("ETH", 5)] }, now), 12);
  const last = lastScores({}, good);
  const bad = parseSignal({ now, coins: [withPoint(60, [now, 999]), coin("ETH", 5)] }, now);
  const book = { trail: { BTC: { side: 1 } }, oids: { BTC: 7 }, blocks: {}, lastCheck: 0 };
  const info = { userFillsByTime: async () => [{ oid: 7, time: 1, px: "1", sz: "1", closedPnl: "0" }] };
  const run = (signal) => detectStopFills({ info, owner: "0x0", book, positions: {}, signal, sc, now });
  await run(withLastScores(bad, bad.held, last));
  assert.equal(book.blocks.BTC.weight, 0.6);
  await run(bad);
  assert.ok(book.blocks.BTC);
  // Valid again at the same score: still blocked, so nothing reopens because of the bad reading.
  await run(good);
  assert.ok(book.blocks.BTC);
});

test("the paper scoreboard keeps blocks on held coins too", () => {
  const V = [{ id: "live", label: "live" }], c = { ...cfg, smoothHours: 0, stops: { enabled: true, stopLossPct: 0.1, trailArmPct: 0.1, trailPct: 0.1, reentryWeightChange: 0.25 } };
  const p = initPaper({ ts: 0, equity: 100, positions: {}, mids, trail: {}, scores: { BTC: 60, ETH: 0 }, variants: V });
  p.variants.live.blocks.BTC = { side: 1, weight: 0.6 };
  stepPaper(p, { ts: 1, mids, scores: { BTC: null, ETH: 0 }, held: ["BTC"], cfg: c, variants: V });
  assert.ok(p.variants.live.blocks.BTC);
  assert.equal(p.variants.live.last.BTC, 60);
});

test("isHeld matches a dex market by its bare name; alerts fire on changes only", () => {
  assert.ok(isHeld({ held: ["GOLD"] }, "xyz:GOLD"));
  assert.ok(!isHeld({ held: ["GOLD"] }, "BTC"));
  assert.ok(!isHeld({ coins: [] }, "BTC"));
  const A = {};
  assert.deepEqual(heldAlerts(A, [], now), []);
  assert.match(heldAlerts(A, ["ETH", "BTC"], now)[0], /BTC, ETH/);
  assert.deepEqual(heldAlerts(A, ["BTC", "ETH"], now), []);
  // BTC switches every 15 minutes for a day: nothing more is sent about it, and ETH clears once.
  const sent = [];
  for (let i = 1; i <= 96; i++) sent.push(...heldAlerts(A, i % 2 ? [] : ["BTC"], now + i * 15 * MIN));
  assert.deepEqual([sent.length, /ETH is valid again/.test(sent[0])], [1, true]);
  assert.deepEqual(heldAlerts(A, ["SOL"], now + 24.5 * 60 * MIN).map((m) => /for SOL\./.test(m)), [true]);
  assert.match(heldAlerts(A, [], now + 40 * 60 * MIN)[0], /BTC, SOL is valid again/);
});

test("network: known names in any capitalisation, unset means the default, anything else is refused", async () => {
  const { parseNetwork } = await import("../src/config.js");
  for (const v of ["mainnet", "Mainnet", "MAINNET", " mainnet "]) assert.equal(parseNetwork(v), "mainnet");
  for (const v of ["testnet", "Testnet", "TESTNET"]) assert.equal(parseNetwork(v), "testnet");
  for (const v of [undefined, null, ""]) assert.equal(parseNetwork(v), null);
  for (const v of ["test", "main", "testnet # comment", "mainnet,testnet", " "]) assert.throws(() => parseNetwork(v), /X1_NETWORK must be "mainnet" or "testnet"/);
});

test("a coin whose own reading is old is held while current coins trade", () => {
  const old = coin("BTC", 60, points(60).map(([t, s]) => [t - 5 * 60 * MIN, s]));
  const plan = (sig) => { const signal = smoothSignal(holdStale(sig, 600, now), 12); return targetRows({ equity: 100, cfg, signal, current: { BTC: -30 } }).map((r) => r.actions[0]); };
  assert.deepEqual(plan(parseSignal({ now, coins: [old, coin("ETH", -40)] }, now)), ["HOLD", "OPEN"]);
  assert.deepEqual(plan(parseSignal({ now, coins: [coin("BTC", 60), coin("ETH", -40)] }, now)), ["FLIP-CLOSE", "OPEN"]);
  // Exactly at the limit is still current; without history times there is nothing to check.
  const at = (age) => holdStale(parseSignal({ now, coins: [coin("BTC", 60, [[now - age, 60]])] }, now), 600, now).held;
  assert.deepEqual([at(600_000), at(600_001)], [[], ["BTC"]]);
  assert.deepEqual(holdStale(parseSignal({ now, coins: [{ coin: "BTC", score: 60 }] }, now), 600, now).held, []);
  assert.equal(holdStale(null, 600, now), null);
});

/** The signal as a cycle prepares it, and the plan made from it. */
const prepare = (coins, hours = 12) => smoothSignal(holdNoHistory(holdStale(parseSignal({ now, coins }, now), 600, now), hours), hours);
const actions = (signal, current = {}) => targetRows({ equity: 100, cfg, signal, current }).map((r) => r.actions[0]);

test("null observations cannot refresh an old numeric score or unlock a reversal", () => {
  const btc = (age) => coin("BTC", 42, [[now, null], [now - age, -80]]);
  const eth = coin("ETH", -40);
  for (const age of [11 * 60 * MIN, 10 * MIN + 1]) {
    const signal = prepare([btc(age), eth]);
    assert.deepEqual(signal.held, ["BTC"]);
    assert.deepEqual(actions(signal, { BTC: 30 }), ["HOLD", "OPEN"]);
  }
  assert.deepEqual(prepare([btc(10 * MIN), eth]).held, []);
  assert.deepEqual(prepare([coin("BTC", 42, [[now, null]]), eth], 0).held, ["BTC"]);
});

test("a coin with no usable history is held, with its re-entry block, while the others trade", async () => {
  const t = now - 60 * MIN, eth = coin("ETH", -40);
  const isoTimes = points(60).map(([x, s]) => [new Date(x).toISOString(), s]);
  for (const h of [[], isoTimes, points(60).map(([x]) => [x, "60"]), [null, {}, "x"], "n/a", null, undefined, points(null), [[t - 13 * 60 * MIN, 60], [now, null]]]) {
    const what = JSON.stringify(h)?.slice(0, 60), signal = prepare([{ coin: "BTC", score: 60, history: h }, eth]);
    assert.deepEqual(signal.held, ["BTC"], what);
    assert.deepEqual(actions(signal), ["SKIP", "OPEN"], what);
    assert.deepEqual(actions(signal, { BTC: -30 }), ["HOLD", "OPEN"], what); // 60 would flip it
    const book = { trail: {}, oids: {}, blocks: { BTC: { side: -1, weight: -0.6 } }, lastCheck: 0 };
    await detectStopFills({ info: {}, owner: "0x0", book, positions: {}, signal, sc, now });
    assert.ok(book.blocks.BTC, what);
  }
  assert.deepEqual(prepare([{ coin: "BTC", score: null, history: [] }, eth]).held, ["BTC"]);
});

test("a coin new to the feed is held until its first reading, then trades on the readings it has", () => {
  const eth = coin("ETH", -40);
  assert.deepEqual(prepare([coin("BTC", 60, []), eth]).held, ["BTC"]);
  const signal = prepare([coin("BTC", 60, [[now - MIN, 60]]), eth]);
  assert.deepEqual([signal.held, actions(signal)], [[], ["OPEN", "OPEN"]]);
});

test("a feed without any history holds every coin, unless the raw score is what is traded on", () => {
  const bare = [{ coin: "BTC", score: 60 }, { coin: "ETH", score: -40 }];
  assert.deepEqual([prepare(bare).held, actions(prepare(bare), { BTC: -30 })], [["BTC", "ETH"], ["HOLD", "SKIP"]]);
  assert.deepEqual([prepare(bare, 0).held, actions(prepare(bare, 0))], [[], ["OPEN", "OPEN"]]);
  // Raw score, but only one coin lacks history: its age is unknown.
  assert.deepEqual(prepare([bare[0], coin("ETH", -40)], 0).held, ["BTC"]);
  assert.equal(holdNoHistory(null, 12), null);
});

/** fetchSignal every intervalSec for an hour, from a feed that adds a point every 3 minutes. skewAt: ms the feed is ahead. */
async function hour(intervalSec, skewAt) {
  const real = { fetch: globalThis.fetch, now: Date.now }, got = [];
  let t = now;
  try {
    Date.now = () => t;
    globalThis.fetch = async () => {
      const feed = t + skewAt(t - now), last = Math.floor(feed / (3 * MIN)) * 3 * MIN;
      return { ok: true, json: async () => ({ now: feed, coins: [{ coin: "BTC", score: 60, history: [[last - 3 * MIN, 60], [last, 60]] }] }) };
    };
    for (; t <= now + 60 * MIN; t += intervalSec * 1000) got.push(await fetchSignal().then((s) => (s.held.length ? "held" : "ok"), (e) => (/feed's clock is/.test(e.message) ? "clock" : e.message)));
  } finally { globalThis.fetch = real.fetch; Date.now = real.now; }
  return got.filter((x, i) => x !== got[i - 1]);
}

test("a feed clock that is ahead gives one steady answer, and one change when it is put right", async () => {
  for (const every of [60, 240, 300]) {
    for (const min of [0, 1, 1.9]) assert.deepEqual(await hour(every, () => min * MIN), ["ok"], `${min} min, every ${every}s`);
    for (const min of [2.1, 3, 4, 5, 10]) {
      assert.deepEqual(await hour(every, () => min * MIN), ["clock"], `${min} min, every ${every}s`);
      assert.deepEqual(await hour(every, (at) => (at < 30 * MIN ? min * MIN : 0)), ["clock", "ok"], `${min} min, then right`);
    }
    // Close to the limit, the time a request takes moves the difference to either side of it.
    assert.deepEqual(await hour(every, (at) => 2 * MIN + (Math.round(at / 1000 / every) % 2 ? 5000 : -5000)), ["ok", "clock"]);
    await hour(every, () => 0);
  }
});
