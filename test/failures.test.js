import { test } from "node:test";
import assert from "node:assert/strict";
import { orderStatuses, settlePositions, flattenResult, cycleDue, nextDelay, expectOrders, dropSeen, dropReconciled, justClosed, holdOrders, overdue, recentOrders, flattenStale, LOST_MS } from "../src/orders.js";
import { sendOrders, loadMarkets } from "../src/hl.js";
import { detectStopFills, syncStops, keepStops, cancelAllStops } from "../src/stops.js";
import { stopAlerts, fillAlerts } from "../src/alerts.js";
import { attempt } from "../src/control.js";

const sleep = async () => {};
const markets = { BTC: { asset: 0, szDecimals: 5, dex: "" }, ETH: { asset: 1, szDecimals: 4, dex: "" } };
const sc = { enabled: true, stopLossPct: 0.12, stopSlippage: 0.1, trailArmPct: 0.08, trailPct: 0.08, reentryWeightChange: 0.25 };
// The error the SDK throws when some orders in a batch were rejected.
const partial = (statuses) => Object.assign(new Error("order 1: rejected"), { name: "ApiRequestError", response: { status: "ok", response: { type: "order", data: { statuses } } } });
const orders = [{ coin: "BTC", tag: "OPEN", wire: {} }, { coin: "ETH", tag: "OPEN", wire: {} }];

test("a partly rejected batch still gives one status per order", async () => {
  const st = [{ resting: { oid: 1 } }, { error: "no" }];
  assert.deepEqual(await orderStatuses({ order: async () => { throw partial(st); } }, {}), st);
  await assert.rejects(orderStatuses({ order: async () => { throw new Error("timed out"); } }, {}), /timed out/);
});

test("a send with no answer is marked unknown; a refusal by the exchange is not", async () => {
  const lost = await sendOrders({ order: async () => { throw new Error("timed out"); } }, orders, false);
  assert.deepEqual(lost.map((f) => f.unknown), [true, true]);
  const refused = await sendOrders({ order: async () => { throw Object.assign(new Error("bad key"), { name: "ApiRequestError", response: { status: "err", response: "bad key" } }); } }, orders, false);
  assert.deepEqual(refused.map((f) => [f.error, f.unknown]), [["bad key", undefined], ["bad key", undefined]]);
  const empty = await sendOrders({ order: async () => ({ status: "ok", response: { type: "default" } }) }, orders, false);
  assert.deepEqual(empty.map((f) => [f.coin, f.unknown]), [["BTC", true], ["ETH", true]]);
});

test("settlePositions rides out failed reads and never throws", async () => {
  let n = 0;
  const read = async () => { n++; if (n < 3) throw new Error("429"); return n < 4 ? {} : { BTC: { szi: 0.001 } }; };
  assert.deepEqual(await settlePositions({ read, before: {}, fills: [{ coin: "BTC", isBuy: true, filled: 0.001 }], sleep }), { positions: { BTC: { szi: 0.001 } }, settled: true, read: true });
  assert.equal(n, 4);
  const down = await settlePositions({ read: async () => { throw new Error("down"); }, before: { ETH: { szi: 1 } }, fills: [{ coin: "ETH", unknown: true }], sleep });
  assert.deepEqual(down, { positions: { ETH: { szi: 1 } }, settled: false, read: false });
});

test("settlePositions reads nothing when no order can have changed a position", async () => {
  const r = await settlePositions({ read: async () => assert.fail("read"), before: {}, fills: [{ coin: "BTC", error: "no" }], sleep });
  assert.equal(r.settled, true);
});

test("flatten reports what is still open, not sent, or unconfirmed", () => {
  const f = (o) => flattenResult({ skip: null, positions: {}, markets, settled: true, ...o });
  assert.deepEqual([f({}).ok, f({}).msg], [true, "flatten done; bot paused"]);
  assert.match(f({ positions: { BTC: { szi: -0.1 }, ETH: { szi: 0 } } }).msg, /incomplete: BTC still open/);
  assert.match(f({ skip: "dry-run (live is off)" }).msg, /not sent: dry-run/);
  assert.equal(f({ skip: "dry-run (live is off)" }).ok, false);
  assert.equal(f({ settled: false }).ok, false);
  assert.equal(f({ skip: "no orders needed" }).ok, true);
  assert.equal(f({ positions: { OTHER: { szi: 1 } } }).ok, true); // not a market the bot can trade
});

test("orders are remembered until the account shows them; an unanswered one only for a while", () => {
  const x = expectOrders({}, [{ coin: "BTC", tag: "OPEN", isBuy: true, filled: 1 }, { coin: "ETH", tag: "OPEN", unknown: true }, { coin: "SOL", tag: "OPEN", error: "no" }], {}, 1000);
  dropSeen(x, {}, { now: 2000 });
  assert.deepEqual(Object.keys(x), ["BTC", "ETH"]);
  dropSeen(x, {}, { now: 1000 + LOST_MS });
  assert.deepEqual(Object.keys(x), ["BTC"]);
  expectOrders(x, [{ coin: "BTC", tag: "FLATTEN", unknown: true }], {}, 9000);
  assert.equal(x.BTC.at, 1000);
  dropSeen(x, { BTC: { szi: 1 } });
  assert.ok(x.BTC);
  dropSeen(x, { BTC: { szi: 1 } }, { now: 9000 + LOST_MS });
  assert.deepEqual(x, {});
});

test("a filled order the account never showed is forgotten only when the fills explain the account", () => {
  const fill = (oid, side, sz, time, startPosition, coin = "BTC") => ({ coin, oid, side, sz: String(sz), time, startPosition: String(startPosition) });
  const left = (fills, { now = LOST_MS, szi = 0, ...extra } = {}) => {
    const e = expectOrders({}, [{ coin: "BTC", tag: "OPEN", isBuy: true, filled: 1.5, oid: 7 }], {}, 0);
    Object.assign(e.BTC, extra);
    dropReconciled(e, fills, now, szi ? { BTC: { szi } } : {});
    return Object.keys(e).length;
  };
  const open = fill(7, "B", 1.5, 100, 0), close = [fill(8, "A", 1, 200, 1.5), fill(9, "A", 0.5, 300, 0.5)];
  assert.equal(left([open, ...close]), 0);
  assert.equal(left([open, ...close], { now: LOST_MS - 1 }), 1);
  assert.equal(left([open, close[0]], { szi: 0.5 }), 0); // reduced by hand
  assert.equal(left([open, fill(8, "A", 1.41, 200, 1.5)], { szi: 0.09 }), 0); // 1.5 - 1.41 is not exactly 0.09
  assert.equal(left([open, fill(8, "B", 1, 200, 1.5)], { szi: 2.5 }), 0); // increased by hand
  assert.equal(left([fill(6, "B", 1, 50, 0), fill(7, "B", 1.5, 100, 1)], { szi: 2.5 }), 0); // after an order that got no answer
  // Not at another size, not without the order itself, not by another coin, not on incomplete records.
  for (const fills of [[], [open], [open, close[0]], close, [open, fill(8, "A", 1.5, 200, 1.5, "ETH")], [open, { ...close[0], sz: "1.5", startPosition: undefined }], [open, { ...close[0], sz: "1.5", side: "?" }]]) assert.equal(left(fills), 1);
  assert.equal(left([open, ...close], { missingOid: true }), 1);
  assert.equal(left([open, ...close], { unknownAt: 0 }), 1);
  // One order in several fills of the same millisecond, in any order: only the size after all of them counts.
  const parts = [fill(8, "A", 0.5, 200, 1.5), fill(8, "A", 0.4, 200, 1), fill(8, "A", 0.6, 200, 0.6)];
  for (const list of [parts, parts.toReversed()]) assert.deepEqual([left([open, ...list]), left([open, ...list], { szi: 0.6 }), left([open, ...list], { szi: 1 })], [0, 1, 1]);
  const x = expectOrders({}, [{ coin: "BTC", tag: "OPEN", isBuy: true, filled: 1.5, oid: 7 }], {}, 0);
  assert.deepEqual([overdue(x, LOST_MS - 1), overdue(x, LOST_MS)], [[], ["BTC"]]);
});

test("a fill after an order that got no answer counts from what the account shows by then", () => {
  const open = () => expectOrders({}, [{ coin: "BTC", tag: "OPEN", isBuy: true, unknown: true }], {}, 0);
  const flatten = { coin: "BTC", tag: "FLATTEN", isBuy: false, filled: 0.6, oid: 5 };
  const seen = expectOrders(open(), [flatten], { BTC: { szi: 1.5 } }, 1000);
  assert.ok(Math.abs(seen.BTC.target - 0.9) < 1e-12);
  dropSeen(seen, { BTC: { szi: 0.9 } }, { now: 2000 });
  assert.ok(seen.BTC); // something may still arrive
  dropSeen(seen, { BTC: { szi: 0.9 } }, { now: LOST_MS });
  assert.deepEqual(seen, {});
  // Once an order filled, a reading that lags does not move the starting point.
  const lag = expectOrders({}, [{ coin: "BTC", tag: "OPEN", isBuy: true, filled: 1, oid: 1 }], {}, 0);
  assert.equal(expectOrders(lag, [{ coin: "BTC", tag: "ADD", isBuy: true, filled: 1, oid: 2 }], { BTC: { szi: 0.5 } }, 1).BTC.target, 2);
});

test("an answered close is not repeated for a minute, an unanswered one is", () => {
  const x = (o, now = 1000) => justClosed(expectOrders({}, [{ coin: "BTC", tag: "FLATTEN", isBuy: false, ...o }], { BTC: { szi: 1 } }, 1000).BTC, now);
  assert.deepEqual([x({ filled: 1 }), x({ filled: 1 }, 60_999), x({ filled: 1 }, 61_000), x({ unknown: true }), justClosed({ closing: true }, 0), justClosed(undefined, 0)], [true, true, false, false, false, false]);
});

test("a refused close also waits a minute; unanswered closes are settled once the coin is flat", () => {
  const x = expectOrders({}, [{ coin: "BTC", tag: "OPEN", isBuy: true, filled: 1, oid: 1 }], {}, 0);
  expectOrders(x, [{ coin: "BTC", tag: "FLATTEN", isBuy: false, error: "no" }], {}, 5000);
  assert.deepEqual([justClosed(x.BTC, 6000), x.BTC.target], [true, 1]);
  const pending = (tag) => expectOrders({}, [{ coin: "BTC", tag, isBuy: false, unknown: true }], { BTC: { szi: 1 } }, 0);
  const left = (tag, positions) => { const e = pending(tag); dropSeen(e, positions, { now: 1 }); return Object.keys(e).length; };
  assert.deepEqual([left("FLATTEN", {}), left("FLATTEN", { BTC: { szi: 0.5 } }), left("FLIP-CLOSE", {})], [0, 1, 1]);
});

test("a request or a noted order is only good for five minutes", () => {
  const stale = (flattenAt, flatten = true) => flattenStale({ flatten, flattenAt }, 1e9);
  assert.deepEqual([stale(1e9), stale(1e9 - LOST_MS + 1), stale(1e9 - LOST_MS), stale(1e9 + LOST_MS), stale(null), stale(undefined), stale("x"), stale(null, false)], [false, false, true, true, true, true, true, false]);
  assert.deepEqual(Object.keys(recentOrders({ BTC: { at: 1e9 - 1 }, ETH: { at: 1e9 - LOST_MS }, SOL: null, HYPE: {} }, 1e9)), ["BTC"]);
  assert.deepEqual(recentOrders(undefined, 1e9), {});
});

test("held back: what opens or increases a position; closing goes on", () => {
  const o = (coin, tag) => ({ coin, tag, reduceOnly: /CLOSE|REDUCE/.test(tag) }), all = [o("BTC", "FLIP-CLOSE"), o("ETH", "REDUCE"), o("BTC", "FLIP-OPEN"), o("SOL", "OPEN"), o("SOL", "ADD")];
  const tags = (x) => holdOrders(all, x).orders.map((y) => y.tag);
  assert.equal(tags({}).length, 5);
  assert.deepEqual(tags({ reason: "x" }), ["FLIP-CLOSE", "REDUCE"]);
  // A coin whose last order is not visible yet: a partial reduction waits, for a while.
  assert.deepEqual(tags({ expecting: { BTC: { at: 0 }, ETH: { at: 0 } }, now: 1000 }), ["FLIP-CLOSE"]);
  assert.deepEqual(tags({ expecting: { ETH: { at: 0 } }, now: LOST_MS }), ["FLIP-CLOSE", "REDUCE"]);
});

/** A small account: positions, resting stops, and an exchange that records what it is sent. */
function account({ positions, open = [], statuses }) {
  const sent = [];
  return { sent, positions, info: { frontendOpenOrders: async () => open }, exchange: {
    cancel: async (r) => { sent.push(["cancel", r.cancels.map((c) => c.o)]); },
    order: async (r) => { sent.push(["place", r.orders.map((o) => o.a)]); if (statuses?.some((s) => s.error)) throw partial(statuses); return { response: { data: { statuses: statuses ?? r.orders.map((_, i) => ({ resting: { oid: 900 + i } })) } } }; },
  } };
}
const stop = (coin, oid) => ({ coin, oid, isTrigger: true, reduceOnly: true, orderType: "Stop Market", side: "A", sz: "0.001", triggerPx: "44000" });
const sync = (a, book, over = {}) => syncStops({ info: a.info, exchange: a.exchange, owner: "0x0", markets, book, positions: a.positions, mids: { BTC: 50000, ETH: 2000 }, sc, send: true, builder: null, ...over });

test("after a flatten that closed only ETH, the BTC stop stays and the ETH stop goes", async () => {
  const a = account({ positions: { BTC: { szi: 0.001, entryPx: 50000 } }, open: [stop("BTC", 1), stop("ETH", 2)] });
  const res = await sync(a, { trail: { ETH: { side: 1 } }, oids: { BTC: 1, ETH: 2 }, blocks: {} });
  assert.deepEqual(a.sent, [["cancel", [2]]]);
  assert.deepEqual(res.rows.map((r) => [r.coin, r.status]), [["BTC", "resting"]]);
  // With stop upkeep off, flatten cancels directly and skips what is still open.
  const b = account({ positions: {}, open: [stop("BTC", 1), stop("ETH", 2)] });
  assert.equal(await cancelAllStops({ info: b.info, exchange: b.exchange, owner: "0x0", markets, keep: ["BTC"] }), 1);
  assert.deepEqual(b.sent, [["cancel", [2]]]);
});

test("one rejected stop does not hide the one that was accepted", async () => {
  const a = account({ positions: { BTC: { szi: 0.001, entryPx: 50000 }, ETH: { szi: 0.01, entryPx: 2000 } }, statuses: [{ resting: { oid: 501 } }, { error: "would trigger" }] });
  const book = { trail: {}, oids: {}, blocks: {} }, res = await sync(a, book);
  assert.deepEqual(res.rows.map((r) => r.status), ["resting", "placing"]);
  assert.deepEqual(book.oids, { BTC: 501 });
  assert.match(res.events[1].msg, /stop ETH: would trigger/);
});

const one = { BTC: { szi: 0.001, entryPx: 50000 } };

test("a reversed stale snapshot cannot cause both duplicate stops to be cancelled", async () => {
  const open = [stop("BTC", 7), stop("BTC", 8)];
  const a = account({ positions: one, open });
  const book = { trail: {}, oids: {} };
  a.exchange.cancel = async ({ cancels }) => {
    a.sent.push(cancels.map(c => c.o));
    open.reverse();
    throw Error("lost response");
  };
  const result = await keep(a, book);
  assert.deepEqual(a.sent, [[8], [8], [8], [8]]);
  assert.equal(result.error, "stop cleanup unconfirmed");
  assert.equal(book.oids.BTC, 7);
});

test("a flat snapshot invalidates cached protection before reopening", async () => {
  const placed = {}, book = { trail: {}, oids: {} }, open = [];
  const a = account({ positions: one, open });
  await sync(a, book, { placed });
  open.push(stop("BTC", 900));
  await sync(a, book, { placed, positions: {} });
  open.length = 0;
  await sync(a, book, { placed });
  assert.deepEqual(a.sent, [["place", [0]], ["cancel", [900]], ["place", [0]]]);
});

test("stop permissions are checked after reads and again after placement", async () => {
  const a = account({ positions: one, open: [stop("ETH", 6)] });
  const book = { trail: {}, oids: {} };
  await sync(a, book, { send: () => false });
  assert.deepEqual(a.sent, []);
  await sync(a, book, { send: () => !a.sent.length });
  assert.deepEqual(a.sent, [["place", [0]]]);
  assert.equal(await cancelAllStops({ ...a, markets, canCancel: () => false }), 0);
});
const keep = (a, book, over = {}) => keepStops({ info: a.info, exchange: a.exchange, owner: "0x0", markets, book, positions: a.positions, readPositions: async () => a.positions, mids: { BTC: 50000 }, sc, send: true, builder: null, sleep, ...over });

test("a stop placed without an answer is found on the next look, not placed again", async () => {
  const open = [], a = account({ positions: one, open }), book = { trail: {}, oids: {}, blocks: {} };
  a.exchange.order = async () => { a.sent.push("place"); open.push(stop("BTC", 7)); throw new Error("timed out"); };
  const res = await keep(a, book);
  assert.deepEqual([a.sent, res.rows[0].status, res.error, book.oids], [["place"], "resting", null, { BTC: 7 }]);
});

test("if the unanswered stop turns up after a second was placed, one of them is cancelled", async () => {
  const open = [], a = account({ positions: one, open }), book = { trail: {}, oids: {}, blocks: {} };
  let n = 0;
  a.exchange.order = async () => { if (++n === 1) throw new Error("timed out"); open.push(stop("BTC", 7), stop("BTC", 8)); return { response: { data: { statuses: [{ resting: { oid: 8 } }] } } }; };
  await keep(a, book);
  assert.deepEqual([n, a.sent], [2, [["cancel", [8]]]]);
});

test("a stop the exchange confirmed is not placed again when the open orders lag behind", async () => {
  const a = account({ positions: { ...one, ETH: { szi: 0.01, entryPx: 2000 } } });
  a.exchange.order = async (r) => { a.sent.push(["place", r.orders.map((o) => o.a)]); throw partial(r.orders.map((o) => (o.a ? { error: "no" } : { resting: { oid: 501 } }))); };
  const res = await keep(a, { trail: {}, oids: {}, blocks: {} });
  assert.deepEqual(a.sent, [["place", [0, 1]], ["place", [1]], ["place", [1]], ["place", [1]]]);
  assert.deepEqual(res.rows.map((r) => r.status), ["resting", "placing"]);
});

test("keepStops never places on positions it could not read", async () => {
  const a = account({ positions: one });
  const res = await keep(a, { trail: {}, oids: {}, blocks: {} }, { positions: null, readPositions: async () => { throw new Error("down"); } });
  assert.deepEqual([res.rows, res.error, a.sent], [null, "down", []]);
});

const signal = { coins: [{ coin: "BTC", score: 40 }] };

test("an unanswered stop that filled blocks the coin; another kind of closing order does not", async () => {
  const run = async (orderStatus) => {
    const book = { trail: {}, oids: {}, blocks: {}, pending: { BTC: { side: 1, at: 1_290_000 } }, lastCheck: 1_290_000 };
    await detectStopFills({ info: { userFillsByTime: async () => [{ coin: "BTC", oid: 9, time: 1_299_000, px: "44000", sz: "0.001", closedPnl: "-6", dir: "Close Long" }], orderStatus }, owner: "0x0", book, positions: {}, signal, sc, now: 1_600_000 });
    return Object.keys(book.blocks);
  };
  const type = (orderType) => async () => ({ status: "order", order: { order: { orderType } } });
  assert.deepEqual(await run(type("Stop Market")), ["BTC"]);
  assert.deepEqual(await run(type("Limit")), []);
  assert.deepEqual(await run(async () => { throw new Error("down"); }), ["BTC"]); // not known: stay out
});

const fillsAt = (time, oid) => ({ userFillsByTime: async ({ startTime }) => [{ oid, time, px: "44000", sz: "0.001", closedPnl: "-6", dir: "Close Long" }].filter((f) => f.time >= startTime) });

test("a stop that fills after the positions were read is found on the next check", async () => {
  const book = { trail: { BTC: { side: 1 } }, oids: { BTC: 77 }, blocks: {}, lastCheck: 1_000_000 }, info = fillsAt(1_299_000, 77);
  await detectStopFills({ info, owner: "0x0", book, positions: { BTC: { szi: 0.001 } }, signal, sc, now: 1_300_000 }); // still shown as open
  assert.deepEqual(book.blocks, {});
  const ev = await detectStopFills({ info, owner: "0x0", book, positions: {}, signal, sc, now: 1_600_000 });
  assert.equal(ev.filter((e) => e.stop).length, 1);
  assert.equal(book.blocks.BTC.weight, 0.4);
  // Found once: the same fill is not reported again.
  assert.deepEqual(await detectStopFills({ info, owner: "0x0", book, positions: {}, signal, sc, now: 1_610_000 }), []);
});

test("a stop that fills just before it is replaced, or before the position is seen as closed, still counts", async () => {
  const check = (book, now) => detectStopFills({ info: fillsAt(1_299_000, 77), owner: "0x0", book, positions: {}, signal, sc, now });
  // The account still shows the position, so a new stop (900) takes the place of the filled one (77).
  const a = { trail: { BTC: { side: 1, entry: 50000, best: 50000, stopPx: 44000 } }, oids: { BTC: 77 }, blocks: {}, lastCheck: 1_300_000 };
  await sync(account({ positions: { BTC: { szi: 0.001, entryPx: 50000 } } }), a);
  assert.deepEqual([a.oids.BTC, a.past.BTC], [900, [77]]);
  await check(a, 1_600_000);
  assert.equal(a.blocks.BTC.side, 1);
  assert.deepEqual([a.oids, a.past], [{}, {}]);
  // The position is already gone when the stops are synced.
  const b = { trail: { BTC: { side: 1 } }, oids: { BTC: 77 }, blocks: {}, lastCheck: 1_300_000 };
  await sync(account({ positions: {} }), b);
  await check(b, 1_600_000);
  assert.equal(b.blocks.BTC.side, 1);
});

test("a stop that could not be cancelled and fills after its replacement was placed still counts", async () => {
  const book = { trail: { BTC: { side: 1 } }, oids: { BTC: 78 }, past: { BTC: [77] }, blocks: {}, lastCheck: 1_300_000 };
  await sync(account({ positions: {} }), book);
  await assert.rejects(detectStopFills({ info: { userFillsByTime: async () => { throw new Error("busy"); } }, owner: "0x0", book, positions: {}, signal, sc, now: 1_500_000 }), /busy/);
  await detectStopFills({ info: fillsAt(1_299_000, 77), owner: "0x0", book, positions: {}, signal, sc, now: 1_600_000 });
  assert.deepEqual([book.blocks.BTC.side, book.past], [1, {}]);
});

test("replacing a stop that did not fill leaves nothing behind", async () => {
  const book = { trail: {}, oids: { BTC: 5 }, blocks: {}, lastCheck: 1_300_000 };
  await sync(account({ positions: { BTC: { szi: 0.001, entryPx: 50000 } } }), book);
  assert.deepEqual(book.past, { BTC: [5] });
  await detectStopFills({ info: { userFillsByTime: async () => [] }, owner: "0x0", book, positions: { BTC: { szi: 0.001 } }, signal, sc, now: 1_600_000 });
  assert.deepEqual([book.past, book.oids, book.blocks], [{}, { BTC: 900 }, {}]);
});

test("a delisted market matters only if it is traded", async () => {
  const info = { perpDexs: async () => [null, { name: "xyz" }], meta: async (a) => ({ universe: a?.dex ? [{ name: "xyz:OLD", szDecimals: 2, isDelisted: true }] : [{ name: "BTC", szDecimals: 5 }] }) };
  const skipped = [];
  const m = await loadMarkets(info, ["BTC", "xyz:OLD"], { required: ["BTC"], onSkip: (c) => skipped.push(...c) });
  assert.deepEqual([Object.keys(m), m.BTC.asset, skipped], [["BTC"], 0, ["xyz:OLD"]]);
  await assert.rejects(loadMarkets(info, ["BTC", "xyz:OLD"], { required: ["BTC", "xyz:OLD"] }), /delisted/);
  await assert.rejects(loadMarkets(info, ["BTC", "xyz:OLD"]), /delisted/);
  await assert.rejects(loadMarkets(info, ["BTC", "ETH"], { required: ["BTC", "ETH"] }), /not found on Hyperliquid: ETH/);
  await assert.rejects(loadMarkets(info, ["abc:X"]), /Unknown perp dex abc/);
  assert.deepEqual(await loadMarkets(info, ["abc:X"], { required: [] }), {});
});

test("stop alerts: at once after orders, on the second failure otherwise, then one recovery", () => {
  const A = {}, bad = { stopSyncError: "429", fills: [] }, ok = { positions: {}, stops: [] };
  assert.deepEqual(stopAlerts(A, bad, true), []);
  assert.match(stopAlerts(A, bad, true)[0], /Could not check/);
  assert.deepEqual(stopAlerts(A, bad, true), []);
  assert.match(stopAlerts(A, ok, true)[0], /can be checked again/);
  assert.deepEqual(stopAlerts(A, ok, true), []);
  assert.match(stopAlerts({}, { ...bad, fills: [{}] }, true)[0], /after sending orders/);
  // A position without a stop is reported every cycle, by name.
  const none = { stops: [{ status: "placing" }], held: 1, unprotected: [{ coin: "BTC", past: true, error: "Invalid TP/SL price" }] };
  for (let i = 0; i < 3; i++) assert.match(stopAlerts(A, none, true)[0], /NO STOP-LOSS on BTC.*already past the stop level \(Invalid/);
  assert.match(stopAlerts(A, { error: "timed out" }, true)[0], /NO STOP-LOSS on BTC at the last check/);
  assert.match(stopAlerts(A, { held: 1, stops: [{ status: "resting" }] }, true)[0], /resting stops again/);
  assert.deepEqual(stopAlerts(A, { error: "timed out" }, true), []);
  // A position opened this cycle counts, although the cycle began without it.
  assert.match(stopAlerts({}, { positions: {}, held: 1, stops: [{ status: "placing" }] }, true)[0], /Only 0\/1/);
});

test("stop alerts: a position opened since the last good check is named until a check succeeds", () => {
  const A = {}, bad = { stopSyncError: "429", fills: [] };
  stopAlerts(A, bad, true); stopAlerts(A, bad, true); // reported once already
  assert.deepEqual(stopAlerts(A, bad, true), []);
  assert.match(stopAlerts(A, { ...bad, fills: [{ coin: "BTC", tag: "OPEN", isBuy: true, filled: 1 }, { coin: "ETH", tag: "CLOSE", filled: 1 }] }, true)[0], /after sending orders.*no stop yet: BTC\./);
  for (const o of [bad, { error: "timed out" }, bad]) assert.match(stopAlerts(A, o, true)[0], /no stop yet: BTC\./);
  // Named next to a coin that is known to have no stop, too.
  assert.match(stopAlerts(A, { ...bad, unprotected: [{ coin: "ETH" }] }, true)[0], /NO STOP-LOSS on ETH.*either: BTC\./);
  const [, seen] = stopAlerts(A, { held: 0, stops: [], unsettled: ["BTC"] }, true);
  assert.match(seen, /new order on BTC/);
  assert.match(stopAlerts(A, { error: "timed out" }, true)[0], /no stop yet: BTC\./);
  stopAlerts(A, { held: 1, stops: [{ status: "resting" }] }, true);
  assert.deepEqual(stopAlerts(A, { error: "timed out" }, true), []);
});

test("stop fill alerts: once on the second failure in a row, then one recovery", () => {
  const A = {}, bad = { stopFillsError: "429" };
  assert.deepEqual([bad, {}, bad, bad, bad, {}, {}].map((o) => fillAlerts(A, o).length), [0, 0, 0, 1, 0, 1, 0]);
});

test("requests run at once, but an unfinished one waits; the schedule carries on", () => {
  const due = (ctl, now, holdUntil) => cycleDue({ ctl, now, nextCycleAt: 1000, holdUntil });
  assert.equal(due({ flatten: true }, 10), "flatten");
  assert.equal(due({ runNow: true }, 10), "manual");
  assert.equal(due({ flatten: true }, 10, 50), null);
  assert.equal(due({ flatten: true }, 50, 50), "flatten");
  assert.equal(due({ flatten: true }, 1000, 2000), "schedule");
  assert.equal(due({}, 999), null);
  // Before orders are due again, a scheduled cycle only checks the stops.
  assert.equal(cycleDue({ ctl: {}, now: 1000, nextCycleAt: 1000, tradeAt: 2000 }), "recheck");
  assert.deepEqual([0, 1, 2, 3, 9].map((n) => nextDelay(300_000, n) / 1000), [300, 15, 30, 60, 300]);
});

test("attempt reports a failed write instead of throwing", (t) => {
  t.mock.method(console, "error", () => {});
  assert.equal(attempt("x", () => { throw new Error("ENOSPC"); }), false);
  assert.equal(attempt("x", () => {}), true);
});

test("partial reversal reconciles signed executions, including across a long restart", async () => {
  for (const side of [1, -1]) {
    const before = { BTC: { szi: side * 0.3 } };
    const orders = ["FLIP-CLOSE", "FLIP-OPEN"].map((tag) => ({ coin: "BTC", tag, wire: { b: side < 0, s: "0.3" } }));
    const statuses = ["0.3", "0.1"].map((totalSz, i) => ({ filled: { oid: i + 10, totalSz, avgPx: "50000" } }));
    const fills = await sendOrders({ order: async () => ({ response: { data: { statuses } } }) }, orders, false);
    const final = { BTC: { szi: -side * 0.1 } };
    const readings = [{}, { BTC: { szi: side * 0.1 } }, final];
    const result = await settlePositions({ before, fills, sleep, read: async () => readings.shift() });
    assert.equal(result.settled, true);
    assert.equal(result.positions, final);
    const saved = JSON.parse(JSON.stringify(expectOrders({}, fills, before, 1)));
    const pending = recentOrders(saved, LOST_MS * 2);
    dropSeen(pending, {}, { blocks: { BTC: {} }, now: LOST_MS * 2 });
    assert.ok(pending.BTC);
    assert.equal(holdOrders(orders, { expecting: pending }).orders.length, 0);
    dropSeen(pending, final);
    assert.deepEqual(pending, {});
  }
});

test("missing or malformed flip leg cannot confirm at the close or on unrelated movement", async () => {
  const before = { BTC: { szi: 1 } };
  for (const status of [undefined, {}, { filled: { totalSz: "bad" } }, { resting: { oid: 123 } }]) {
    const statuses = [{ filled: { totalSz: "1", oid: 10 } }, status];
    const orders = ["FLIP-CLOSE", "FLIP-OPEN"].map((tag) => ({ coin: "BTC", tag, wire: { b: false } }));
    const fills = await sendOrders({ order: async () => ({ response: { data: { statuses } } }) }, orders, false);
    assert.equal(fills[1].unknown, true);
    for (const positions of [{}, { BTC: { szi: 2 } }]) {
      assert.equal((await settlePositions({ before, fills, sleep, read: async () => positions })).settled, false);
      const x = expectOrders({}, fills, before, 0);
      dropSeen(x, positions);
      assert.ok(x.BTC);
    }
  }
});

test("a pending reversal keeps protection during a transient flat reading", async () => {
  const a = account({ positions: {}, open: [stop("BTC", 7)] });
  const book = { trail: { BTC: { side: 1 } }, oids: { BTC: 7 }, expecting: { BTC: { target: -1 } } };
  await sync(a, book);
  assert.deepEqual(a.sent, []);
  assert.equal(book.oids.BTC, 7);
});

test("replacement removes only backups whose successors are confirmed resting", async () => {
  const open = [stop("BTC", 7), stop("ETH", 8)];
  const positions = { BTC: { szi: 0.002, entryPx: 50000 }, ETH: { szi: 1, entryPx: 2000 } };
  for (const status of [{ error: "refused" }, { filled: { oid: 42 } }, {}]) {
    const a = account({ positions, open, statuses: [{ resting: { oid: 41 } }, status] });
    const book = { trail: {}, oids: { BTC: 7, ETH: 8 } };
    const res = await sync(a, book);
    assert.equal(res.failed, true);
    assert.deepEqual(a.sent, [["place", [0, 1]], ["cancel", [7]]]);
    assert.deepEqual(book.oids, { BTC: 41, ETH: 8 });
    assert.deepEqual(book.past.BTC, [7]);
    assert.equal(res.rows[1].status, "placing");
  }
});

test("a timed out replacement keeps its backup until the new stop appears", async () => {
  const open = [{ ...stop("BTC", 7), sz: "0.0005" }];
  const a = account({ positions: one, open });
  a.exchange.order = async () => { a.sent.push("place"); open.push(stop("BTC", 8)); throw new Error("timeout"); };
  const book = { trail: {}, oids: { BTC: 7 } };
  const res = await keep(a, book);
  assert.equal(res.error, null);
  assert.deepEqual(a.sent, ["place", ["cancel", [7]]]);
  assert.equal(book.oids.BTC, 8);
});

test("a partial close requires the exact remaining size, even with stops disabled", () => {
  const pending = expectOrders({}, [{ coin: "BTC", isBuy: true, filled: 0.1, oid: 4 }], { BTC: { szi: -0.3 } }, 0);
  for (const positions of [{}, { BTC: { szi: -0.25 } }, { BTC: { szi: 0.2 } }]) {
    dropSeen(pending, positions, { now: LOST_MS, forget: true });
    assert.ok(pending.BTC);
  }
  dropSeen(pending, { BTC: { szi: -0.2 } });
  assert.deepEqual(pending, {});
});

test("an unanswered flatten cannot report success on a later empty plan", () => {
  const expecting = expectOrders({}, [{ coin: "BTC", tag: "FLATTEN", unknown: true }], one, 0);
  const result = flattenResult({ skip: "no orders needed", positions: {}, markets, settled: true, expecting, now: 500 });
  assert.equal(result.waiting, true);
  assert.equal(result.ok, false);
});
