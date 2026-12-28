// What happens around sending orders: reading the results, waiting for the account to catch up, and
// reporting a flatten. Kept apart from bot.js so that failures can be tested without the exchange.

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Send a batch and return one status per order. The SDK throws when any order in the batch is
 * rejected although Hyperliquid still processes the others; the error carries every status. Throws
 * only when there are no per-order results.
 */
export async function orderStatuses(exchange, req) {
  try { return (await exchange.order(req)).response?.data?.statuses ?? []; }
  catch (e) {
    const statuses = e?.response?.response?.data?.statuses;
    if (Array.isArray(statuses)) return statuses;
    throw e;
  }
}

// Compare signed sizes with allowance for floating-point addition, never a fixed fraction of a lot.
const sameSize = (a, b, base) => Number.isFinite(a) && Number.isFinite(b) &&
  Math.abs(a - b) <= 4 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b), Math.abs(base));
const sizeAt = (positions, coin) => Object.hasOwn(positions, coin) ? positions[coin]?.szi : 0;
// Closing orders only, none answered, and the coin is flat now: nothing is left for them to close.
const closedUnanswered = (x, positions, coin) => x.own && !x.filled && !!x.szi && sizeAt(positions, coin) === 0;
const confirmed = (x, positions, coin) => closedUnanswered(x, positions, coin) || x.filled && x.unknownAt == null && Number.isFinite(x.target) &&
  sameSize(sizeAt(positions, coin), x.target, x.szi);

// Retry lagging account reads. The last good snapshot can still be used for stop upkeep.
export async function settlePositions({ read, before, fills, tries = 6, delayMs = 1000, sleep = wait }) {
  const watch = Object.entries(expectOrders({}, fills, before, Date.now()));
  let positions = before, settled = !watch.length, seen = settled;
  for (let i = 0; !settled && i < tries; i++) {
    await sleep(delayMs);
    try {
      const snapshot = await read();
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) continue;
      positions = snapshot;
      seen = true;
    } catch { continue; }
    settled = watch.every(([coin, x]) => confirmed(x, positions, coin));
  }
  return { positions, settled, read: seen };
}

/** After this long an order that got no answer, and that the account does not show, counts as lost. */
export const LOST_MS = 300_000;

/** Is a flatten request too old to carry out, or of unknown age? What is open by now may not be what it was meant for. */
export const flattenStale = (ctl, now) => !!ctl.flatten && !(typeof ctl.flattenAt === "number" && Math.abs(now - ctl.flattenAt) < LOST_MS);

// Only unanswered requests age out. A legacy confirmed record without a target stays held.
export const recentOrders = (saved, now) => Object.fromEntries(Object.entries(saved ?? {}).filter(([, x]) =>
  x?.filled || Math.abs(now - (x?.unknownAt ?? x?.at)) < LOST_MS));

export function expectOrders(expecting, fills, before, now) {
  for (const f of fills) {
    if (f.tag === "FLATTEN" && !f.unknown && expecting[f.coin]) expecting[f.coin].closing = now;
    if (!(f.filled > 0 || f.unknown)) continue;
    const szi = before[f.coin]?.szi ?? 0;
    const x = expecting[f.coin] ??= { szi, target: szi, filled: false, own: true, closing: false, at: now };
    if (f.tag !== "FLATTEN") x.own = false;
    if (f.unknown) x.unknownAt = now;
    if (!(f.filled > 0)) continue;
    // Only unanswered orders so far. If the account moved, they are in `before` already: count from there.
    if (!x.filled && !sameSize(szi, x.szi, x.szi)) x.szi = x.target = szi;
    x.filled = true;
    if (f.tag === "FLATTEN") x.closing = now;
    if (typeof f.isBuy === "boolean" && Number.isFinite(x.target) && Number.isFinite(f.filled))
      x.target += f.isBuy ? f.filled : -f.filled;
    else delete x.target;
    if (f.oid) (x.oids ??= []).push(f.oid);
    else x.missingOid = true;
  }
  return expecting;
}

// A block, an unrelated change or a flip's intermediate flat is not evidence of settlement.
export function dropSeen(expecting, positions, { now = 0 } = {}) {
  for (const [coin, x] of Object.entries(expecting)) {
    if (now - (x.unknownAt ?? x.at) >= LOST_MS) {
      if (!x.filled) { delete expecting[coin]; continue; }
      delete x.unknownAt;
    }
    if (confirmed(x, positions, coin)) delete expecting[coin];
  }
}

/** Filled orders that the account has not shown for LOST_MS. */
export const overdue = (expecting, now) => Object.keys(expecting).filter((c) => expecting[c].filled && now - expecting[c].at >= LOST_MS);

/**
 * Forget overdue orders once the exchange's own record explains the account. `fills` must hold the coin's
 * fills since the first of them. When all of the bot's orders are in it and the last fill leaves exactly the
 * size the account shows, that reading is right, whatever else traded: an order that got no answer, a trade
 * by hand, a stop.
 */
export function dropReconciled(expecting, fills, now, positions) {
  for (const coin of overdue(expecting, now)) {
    const x = expecting[coin], oids = x.oids ?? [], history = fills.filter((f) => f.coin === coin);
    if (x.missingOid || x.unknownAt != null || !oids.length || !oids.every((oid) => history.some((f) => f.oid === oid))) continue;
    if (lastFills(history).some((f) => sameSize(sizeAt(positions, coin), f.to, f.from))) delete expecting[coin];
  }
}

// The last fill, with the size before and after it. Fills of the same millisecond may come in any order: the last is one that no other starts from.
function lastFills(history) {
  const time = Math.max(...history.map((f) => f.time)), last = history.filter((f) => f.time === time).map((f) => {
    const from = f.startPosition == null ? NaN : Number(f.startPosition), sz = Number(f.sz);
    return { from, sz, to: from + (f.side === "B" ? sz : f.side === "A" ? -sz : NaN) };
  });
  if (last.some((f) => !Number.isFinite(f.to) || !(f.sz > 0))) return [];
  return last.filter(({ to, sz }) => !last.some((f) => sameSize(f.from, to, sz)));
}

/** A closing order that was answered is not repeated for this long; after that, what is still open is closed again. */
const CLOSING_MS = 60_000;
export const justClosed = (x, now) => typeof x?.closing === "number" && Math.abs(now - x.closing) < CLOSING_MS;

/**
 * What may be sent now. Orders that open or increase a position are held while `reason` says why the stops
 * cannot be relied on, or while the account does not show an earlier order. Closes always go: being
 * reduce-only they are harmless when sent twice. A partial reduction waits for the
 * coin's earlier order to show, or it could be done twice.
 */
export function holdOrders(orders, { reason = null, expecting = {}, now = 0 } = {}) {
  const late = Object.keys(expecting), why = reason ?? (late.length ? `the account does not show the last order on ${late.join(", ")} yet` : null);
  const ok = (o) => { const x = expecting[o.coin]; return o.reduceOnly ? !x || o.tag !== "REDUCE" || (!x.filled && now - (x.unknownAt ?? x.at) >= LOST_MS) : !why; };
  return { orders: orders.filter(ok), held: orders.filter((o) => !ok(o)), why };
}

export const heldCoins = (positions, markets) => Object.keys(positions ?? {}).filter((c) => (!markets || markets[c]) && Math.abs(positions[c].szi) > 0);

/**
 * What a flatten achieved. `positions` is the reading taken after the closing orders. With `waiting` the
 * request stays: an order from before it, or one of its own that filled, is not in the account view yet,
 * so there may be more to close. After LOST_MS it is given up and reported.
 */
export function flattenResult({ skip, positions, markets, settled, expecting = {}, now = 0, repeat = false }) {
  const late = Object.entries(expecting);
  if (late.length && (!skip || skip === "no orders needed")) {
    const coins = late.map(([c]) => c).join(", ");
    if (late.some(([, x]) => now - x.at < LOST_MS)) return { ok: false, waiting: true, msg: `flatten: the account does not show the last order on ${coins} yet; bot paused, trying again until it does` };
    return { ok: false, msg: `flatten not confirmed: the account still does not show the last order on ${coins}; bot paused. Check the account, then request flatten again` };
  }
  if (skip === "no orders needed" && settled && !heldCoins(positions, markets).length) return { ok: true, msg: repeat ? "flatten done; bot paused" : "flatten: no open positions to close; bot paused" };
  if (skip) return { ok: false, msg: `flatten requested but not sent: ${skip}. Positions are unchanged; bot paused` };
  const open = heldCoins(positions, markets);
  if (open.length) return { ok: false, open, msg: `flatten incomplete: ${open.join(", ")} still open; bot paused. Check, then request flatten again` };
  if (!settled) return { ok: false, open, msg: "flatten sent but not confirmed; bot paused. Check the account" };
  return { ok: true, open, msg: "flatten done; bot paused" };
}

/**
 * Delay until the next cycle. After a cycle that could not confirm every stop the next one comes sooner:
 * 15s, then 30s, 60s and so on up to the normal interval. `unsure` counts such cycles in a row. The
 * early ones only check the stops (see cycleDue); orders keep to the normal interval.
 */
export const nextDelay = (intervalMs, unsure) => (unsure > 0 ? Math.min(intervalMs, 15_000 * 2 ** (unsure - 1)) : intervalMs);

/**
 * Why a cycle should start now, or null. Requests from the dashboard or ctl run at once, except until
 * `holdUntil`, which spaces out repeats of a request that could not be completed. "recheck" is a cycle
 * before `tradeAt`: it looks after the stops and sends no other orders.
 */
export function cycleDue({ ctl, now, nextCycleAt, tradeAt = 0, holdUntil = 0 }) {
  if ((ctl.flatten || ctl.runNow) && now >= holdUntil) return ctl.flatten ? "flatten" : "manual";
  return now < nextCycleAt ? null : now < tradeAt ? "recheck" : "schedule";
}
