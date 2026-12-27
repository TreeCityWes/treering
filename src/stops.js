// Protective stops, modelled on the X1 copybot's "stop sync" (whitepaper, Risk Management):
//  - Hard stop: a reduce-only stop-market trigger RESTING ON HYPERLIQUID at stopLossPct adverse
//    to entry, with a stopSlippage cap. Replaced when size changes, cancelled when flat. Because it
//    rests on the exchange it fires even if this bot is down.
//  - Trailing stop: once the best price is trailArmPct in favour, the stop moves to breakeven
//    +0.1%, then trails trailPct behind the best price. It only ever tightens.
//  - Re-entry block: after a stop fills, the coin is blocked from re-opening until the signal
//    flips direction, goes flat (|score| < deadband), leaves the signal, or its weight changes by
//    more than reentryWeightChange (relative).
import { orderStatuses, wait } from "./orders.js";
import { DEADBAND } from "./config.js";
import { formatPrice, formatSize, isHeld } from "./strategy.js";

const BREAKEVEN_BUFFER = 0.001;

// ── pure math ───────────────────────────────────────────────────────────────────────────────

/** Tighter of two stop prices for a side (long: higher; short: lower). */
export const tighter = (side, a, b) => (a == null ? b : b == null ? a : side > 0 ? Math.max(a, b) : Math.min(a, b));

/**
 * Next trail state + desired trigger price for one position.
 * pos: {side: ±1, entry}; mid: current price; prev: {best, armed, stopPx, entry, side} | undefined.
 */
export function stopPlan(pos, mid, prev, sc) {
  const { side, entry } = pos;
  const fresh = !prev || prev.side !== side;
  let best = fresh ? entry : prev.best;
  if (Number.isFinite(mid)) best = side > 0 ? Math.max(best, mid) : Math.min(best, mid);
  const favour = side > 0 ? best / entry - 1 : 1 - best / entry;
  const armed = (!fresh && prev.armed) || favour >= sc.trailArmPct;
  const hard = side > 0 ? entry * (1 - sc.stopLossPct) : entry * (1 + sc.stopLossPct);
  let stopPx = hard;
  if (armed) {
    const be = side > 0 ? entry * (1 + BREAKEVEN_BUFFER) : entry * (1 - BREAKEVEN_BUFFER);
    const trail = side > 0 ? best * (1 - sc.trailPct) : best * (1 + sc.trailPct);
    stopPx = tighter(side, be, trail);
  }
  // Only tightens while the same position is held. An add that moves the entry resets to the new hard stop.
  if (!fresh && prev.entry === entry) stopPx = tighter(side, stopPx, prev.stopPx);
  return { side, entry, best, armed, stopPx };
}

/** Should an existing re-entry block be lifted, given the coin's current score? Returns a reason or null. */
export function releaseReason(block, score, sc) {
  if (score == null) return "left the signal";
  if (Math.abs(score) < DEADBAND) return "signal went flat";
  if (Math.sign(score) !== block.side) return "signal flipped";
  const w = score / 100, w0 = block.weight;
  if (Math.abs(w0) > 0 && Math.abs(w - w0) / Math.abs(w0) > sc.reentryWeightChange) return `weight moved ${Math.round(((w - w0) / Math.abs(w0)) * 100)}%`;
  return null;
}

/** The wire order for a reduce-only stop-market trigger. */
export function stopOrder(m, side, size, stopPx, sc) {
  const isBuy = side < 0; // a short is stopped out by buying
  const triggerPx = formatPrice(stopPx, m.szDecimals);
  const limit = formatPrice(isBuy ? stopPx * (1 + sc.stopSlippage) : stopPx * (1 - sc.stopSlippage), m.szDecimals);
  return { a: m.asset, b: isBuy, p: limit, s: formatSize(size, m.szDecimals), r: true, t: { trigger: { isMarket: true, triggerPx, tpsl: "sl" } } };
}

// ── exchange sync ─────────────────────────────────────────────────────────────────────────

const isOurStop = (o) => o.isTrigger && o.reduceOnly && /Stop/.test(o.orderType ?? "");

/** The stops resting on the exchange. Throws when they cannot be read. */
export async function openStops({ info, owner, markets }) {
  const dexes = [...new Set(Object.values(markets).map((m) => m.dex))];
  return (await Promise.all(dexes.map((dex) => info.frontendOpenOrders(dex ? { user: owner, dex } : { user: owner })))).flat().filter(isOurStop);
}

// A stop can fill while a cycle is running, after the positions were read. Fills are therefore looked
// up from a little before the last check, and the earlier order ids of a coin are kept in book.past
// for one more check when its stop is replaced or its position is gone. Fills are matched by order id,
// so looking at the same ones twice is harmless.
const CHECK_OVERLAP_MS = 120_000;
function setOid(book, coin, oid) {
  const old = book.oids[coin];
  if (old && old !== oid) (book.past ??= {})[coin] = [...(book.past[coin] ?? []), old];
  if (oid) book.oids[coin] = oid; else delete book.oids[coin];
}

// A placement whose answer never arrived may still have reached the exchange, under an order id we do not
// know. It is noted in book.pending before it is sent, and kept for two checks. If the position is gone
// by then, the fill that closed it is looked up: was it a stop?
async function pendingFill({ info, owner, fills, pending, coin }) {
  const closes = fills.filter((f) => f.coin === coin && f.time >= pending.at - CHECK_OVERLAP_MS && f.dir === (pending.side > 0 ? "Close Long" : "Close Short")).sort((a, b) => b.time - a.time);
  for (const oid of [...new Set(closes.map((f) => f.oid))].slice(0, 5)) {
    let type;
    try { type = (await info.orderStatus({ user: owner, oid })).order?.order?.orderType; } catch { /* unknown: assume a stop, which only keeps the coin closed */ }
    if (type === undefined || /Stop/.test(type)) return closes.find((f) => f.oid === oid);
  }
  return null;
}

/**
 * Detect stops that filled since the last check and update blocks.
 * book: persisted {trail, oids, past, pending, blocks, lastCheck}. Returns events for logging.
 * `signal` may be the last known reading when the live fetch failed; pass canRelease: false then.
 */
export async function detectStopFills({ info, owner, book, positions, signal, sc, now, canRelease = true }) {
  const events = [];
  const pending = Object.entries(book.pending ?? {});
  const since = Math.min(book.lastCheck == null ? now - 3600_000 : book.lastCheck - CHECK_OVERLAP_MS, ...pending.map(([, p]) => p.at - CHECK_OVERLAP_MS));
  const watched = [...Object.entries(book.oids ?? {}), ...Object.entries(book.past ?? {}).flatMap(([coin, oids]) => oids.map((oid) => [coin, oid]))];
  const flat = (coin) => !(Math.abs(positions[coin]?.szi ?? 0) > 0);
  if (watched.length || pending.length) {
    const fills = await info.userFillsByTime({ user: owner, startTime: since });
    const checks = watched.map(([coin, oid]) => [coin, oid, fills.find((f) => f.oid === oid)]);
    for (const [coin, p] of pending) {
      const hit = flat(coin) && !checks.some(([c, , h]) => c === coin && h) ? await pendingFill({ info, owner, fills, pending: p, coin }) : null;
      if (hit) checks.push([coin, hit.oid, hit]);
      if (p.checked) delete book.pending[coin]; else p.checked = true;
    }
    // Checked once, unless the fill is known but the account still shows the position.
    book.past = {};
    for (const [coin, oid, hit] of checks) {
      if (hit && !flat(coin) && oid !== book.oids[coin]) (book.past[coin] ??= []).push(oid);
      if (hit && flat(coin)) {
        const score = signal.coins.find((c) => c.coin === coin || c.coin === coin.split(":").at(-1))?.score ?? null;
        const side = book.trail?.[coin]?.side ?? (hit.dir?.includes("Long") ? 1 : -1);
        book.blocks[coin] = { side, weight: (score ?? side * DEADBAND) / 100, at: hit.time, px: Number(hit.px), pnl: Number(hit.closedPnl) };
        delete book.trail[coin]; delete book.oids[coin]; delete book.pending?.[coin];
        events.push({ kind: "fill", msg: `STOP ${coin}: filled ${hit.sz} @ ${hit.px} (pnl ${Number(hit.closedPnl).toFixed(2)}); re-entry blocked`, coin, stop: true });
      }
    }
  }
  // Blocks are only lifted on a fresh reading: when the signal could not be fetched (canRelease
  // false) a missing score means "unknown", not "left the signal".
  if (canRelease) for (const [coin, block] of Object.entries(book.blocks)) {
    if (isHeld(signal, coin)) continue;
    const score = signal.coins.find((c) => c.coin === coin || c.coin === coin.split(":").at(-1))?.score ?? null;
    const why = releaseReason(block, score, sc);
    if (why) { delete book.blocks[coin]; events.push({ kind: "control", msg: `re-entry block lifted on ${coin}: ${why}` }); }
  }
  book.lastCheck = now;
  return events;
}

/**
 * Place / replace / cancel resting stops so every open position has exactly one, at the plan's price.
 * Returns {rows, events, failed, unknown}. When send is false it only plans. `failed`: some request did
 * not succeed, so run it again on a new reading; `unknown`: a placement got no answer and may be resting.
 * `placed` remembers what earlier rounds of the same cycle placed, in case the open orders lag behind.
 */
export async function syncStops({ info, exchange, owner, markets, book, positions, mids, sc, send, builder, save = () => {}, placed = {}, cancelled = new Set() }) {
  const events = [], rows = [];
  let failed = false, unknown = false;
  // A retry may read a lagging snapshot in a different order. Never rely on
  // a stop we already asked to cancel, even if its cancellation timed out.
  const open = await openStops({ info, owner, markets });
  const cancels = [], places = [];
  const permitted = typeof send === "function" ? send : () => send;
  const enabled = permitted();
  for (const coin of Object.keys(placed)) if (!positions[coin]?.szi) delete placed[coin];

  for (const [coin, p] of Object.entries(positions)) {
    const m = markets[coin];
    if (!m || !(Math.abs(p.szi) > 0)) continue;
    const side = Math.sign(p.szi), size = Math.abs(p.szi);
    const plan = stopPlan({ side, entry: p.entryPx }, mids[coin], book.trail[coin], sc);
    const want = stopOrder(m, side, size, plan.stopPx, sc);
    const mine = open.filter((o) => o.coin === coin);
    // A stale snapshot can still show the old side while a reversal is pending.
    const removable = mine.filter((o) => !book.expecting?.[coin] || o.side === (want.b ? "B" : "A"));
    const reliable = mine.filter(o => !cancelled.has(o.oid));
    const match = [...reliable, ...(placed[coin] ? [placed[coin]] : [])].find((o) => Number(o.sz) === Number(want.s) && Number(o.triggerPx) === Number(want.t.trigger.triggerPx) && o.side === (want.b ? "B" : "A"));
    // A cached acknowledgement avoids another placement on a lagging read. Only a
    // visible match or a fresh resting acknowledgement authorizes removal of backups.
    if (match && mine.includes(match)) {
      for (const o of removable) if (o.oid !== match.oid) cancels.push({ coin, a: m.asset, o: o.oid });
    }
    if (!match) {
      const backup = reliable.find((o) => o.side === (want.b ? "B" : "A"));
      if (backup) setOid(book, coin, backup.oid);
      places.push({ coin, wire: want, plan, mine: removable });
    }
    else setOid(book, coin, match.oid);
    book.trail[coin] = { ...plan, stopPx: Number(want.t.trigger.triggerPx) };
    const dist = mids[coin] > 0 ? Math.abs(plan.stopPx / mids[coin] - 1) : null;
    rows.push({ coin, side, size, entry: p.entryPx, stopPx: Number(want.t.trigger.triggerPx), armed: plan.armed, best: plan.best, distPct: dist, status: match ? "resting" : enabled ? "placing" : "planned" });
  }
  // Stops left on coins we no longer hold.
  for (const o of open) if (!book.expecting?.[o.coin] && (positions[o.coin]?.szi ?? 0) === 0 && markets[o.coin]) cancels.push({ coin: o.coin, a: markets[o.coin].asset, o: o.oid });
  for (const coin of Object.keys(book.trail)) if (!book.expecting?.[coin] && (positions[coin]?.szi ?? 0) === 0) { delete book.trail[coin]; setOid(book, coin, null); }

  if (!enabled) return { rows, events, cancels: cancels.length, places: places.length };
  if (places.length) {
    const before = { ...book.pending }, at = Date.now();
    book.pending ??= {};
    for (const { coin, plan } of places) book.pending[coin] = { side: plan.side, at: before[coin]?.side === plan.side ? before[coin].at : at };
    save();
    const answered = (coin) => { if (before[coin]) book.pending[coin] = before[coin]; else delete book.pending[coin]; };
    try {
      const req = { orders: places.map((x) => x.wire), grouping: "na" };
      if (builder) req.builder = builder;
      const st = await orderStatuses(exchange, req);
      places.forEach((x, i) => {
        const s = st[i] ?? {};
        const oid = s.resting?.oid;
        const r = rows.find((rr) => rr.coin === x.coin);
        if (Number.isSafeInteger(oid) && oid > 0 && !s.error && !s.filled) {
          setOid(book, x.coin, oid);
          r.status = "resting";
          placed[x.coin] = { oid, sz: x.wire.s, triggerPx: x.wire.t.trigger.triggerPx, side: x.wire.b ? "B" : "A" };
          for (const old of x.mine) if (old.oid !== oid) cancels.push({ coin: x.coin, a: x.wire.a, o: old.oid });
          answered(x.coin);
        } else {
          failed = true;
          r.error = s.error || "resting stop unconfirmed";
          if (s.error) answered(x.coin); else unknown = true;
        }
        events.push(r.error ? { kind: "error", msg: `stop ${x.coin}: ${r.error}` } : { kind: "control", msg: `stop ${x.coin} ${x.plan.side > 0 ? "sell" : "buy"} ${x.wire.s} @ trigger ${x.wire.t.trigger.triggerPx}${x.plan.armed ? " (trailing)" : ""}` });
      });
    } catch (e) {
      failed = true;
      if (e?.name === "ApiRequestError" && e.response?.status === "err") places.forEach((x) => answered(x.coin)); else unknown = true;
      for (const x of places) rows.find((r) => r.coin === x.coin).error = e.message;
      events.push({ kind: "error", msg: `stop placement failed: ${e.message}` });
    }
  }
  if (cancels.length && permitted()) {
    // Even a timed-out cancellation may have reached the exchange.
    for (const { coin, o } of cancels) {
      cancelled.add(o);
      if (placed[coin]?.oid === o) delete placed[coin];
    }
    try {
      const result = await exchange.cancel({ cancels: cancels.map(({ a, o }) => ({ a, o })) });
      const statuses = result?.response?.data?.statuses;
      if (statuses && (statuses.length !== cancels.length || statuses.some((s) => s !== "success")))
        throw new Error("not all cancellations confirmed");
    }
    catch (e) { failed = true; events.push({ kind: "error", msg: `stop cancel failed: ${e.message}` }); }
  }
  return { rows, events, cancels: cancels.length, places: places.length, failed, unknown };
}

/**
 * Sync the stops, and when something failed read the account and the open orders again and repeat, at
 * most `tries` times. Each round places a stop only where the exchange shows none, so one that got
 * through without an answer is found, not doubled. If a second one was placed after an unanswered
 * request, one more round checks that only one is left.
 * `positions` null means the account could not be read yet. Never throws; `error` says why the last
 * round did not complete, and `rows` is then from the round before it, or null.
 */
export async function keepStops({ positions, readPositions, onEvent = () => {}, tries = 4, delayMs = 2000, sleep = wait, ...args }) {
  let rows = null, error = null, unknown = false;
  const placed = {}, cancelled = new Set();
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(delayMs);
    try {
      if (i || !positions) positions = await readPositions();
      const res = await syncStops({ ...args, positions, placed, cancelled });
      rows = res.rows; error = null;
      res.events.forEach(onEvent);
      if (!res.failed && !(unknown && res.places)) break;
      if (!res.failed || !rows.some((r) => r.status === "placing")) error = "stop cleanup unconfirmed";
      unknown ||= res.unknown;
    } catch (e) { error = e.message ?? String(e); }
  }
  return { rows, error, positions };
}

/** Positions with no stop confirmed on the exchange, and why. `past`: the price is already beyond the stop. */
export const unprotected = (rows, mids) => (rows ?? []).filter((r) => r.status === "placing")
  .map((r) => ({ coin: r.coin, error: r.error ?? null, past: mids[r.coin] > 0 && (r.side > 0 ? mids[r.coin] <= r.stopPx : mids[r.coin] >= r.stopPx) }));

/** Cancel the stops we manage, except on the coins in `keep`. For a flatten when stop upkeep is off. */
export async function cancelAllStops({ info, exchange, owner, markets, keep = [], canCancel = () => true }) {
  const open = (await openStops({ info, owner, markets })).filter((o) => markets[o.coin] && !keep.includes(o.coin));
  if (!canCancel()) return 0;
  if (open.length) await exchange.cancel({ cancels: open.map((o) => ({ a: markets[o.coin].asset, o: o.oid })) });
  return open.length;
}
