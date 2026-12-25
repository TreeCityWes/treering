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

/**
 * Positions after orders were sent. Hyperliquid's account view can lag by a moment, so re-read until
 * every coin that filled, or whose result is unknown, has a different size than before (up to ~6s).
 * A failed read is retried, never thrown: the caller must still get to the stop sync. `settled` is
 * false when some expected change was not seen; `positions` is then the last good reading. `read` is
 * false when there was no good reading at all: `positions` is then from before the orders, and must not
 * be used to place stops.
 */
export async function settlePositions({ read, before, fills, tries = 6, delayMs = 1000, sleep = wait }) {
  const watch = fills.filter((f) => f.filled > 0 || f.unknown).map((f) => f.coin);
  let positions = before, settled = !watch.length, seen = settled;
  for (let i = 0; !settled && i < tries; i++) {
    await sleep(delayMs);
    try { positions = await read(); seen = true; } catch { continue; }
    settled = watch.every((c) => (positions[c]?.szi ?? 0) !== (before[c]?.szi ?? 0));
  }
  return { positions, settled, read: seen };
}

/** After this long an order that got no answer, and that the account does not show, counts as lost. */
export const LOST_MS = 300_000;

/**
 * Remember the orders whose effect the account has to show before the bot can rely on its view.
 * `expecting`: coin -> { szi: size before, filled, own: only flatten orders, closing: a flatten filled, at }.
 * An entry that is still there keeps its size and time. Mutates and returns `expecting`.
 */
export function expectOrders(expecting, fills, before, now) {
  for (const f of fills) {
    if (!(f.filled > 0 || f.unknown)) continue;
    const x = expecting[f.coin] ??= { szi: before[f.coin]?.szi ?? 0, filled: false, own: true, closing: false, at: now }, flatten = f.tag === "FLATTEN";
    if (f.filled > 0) x.filled = true;
    if (!flatten) x.own = false; else if (f.filled > 0) x.closing = true;
  }
  return expecting;
}

/**
 * Forget what the account shows by now. An unanswered order is dropped after LOST_MS, a filled one only
 * once it is seen, except with `forget` (stop upkeep off), where nothing depends on it for longer.
 */
export function dropSeen(expecting, positions, { blocks = {}, now = 0, forget = false } = {}) {
  for (const [coin, x] of Object.entries(expecting))
    if (blocks[coin] || (positions[coin]?.szi ?? 0) !== x.szi || (now - x.at >= LOST_MS && (forget || !x.filled))) delete expecting[coin];
}

/**
 * What may be sent now. Orders that open or increase a position are held while `reason` says why the stops
 * cannot be relied on, or while the account does not show an earlier order. Closes always go: being
 * reduce-only they are harmless when sent twice. A partial reduction waits up to LOST_MS for the
 * coin's earlier order to show, or it could be done twice.
 */
export function holdOrders(orders, { reason = null, expecting = {}, now = 0 } = {}) {
  const late = Object.keys(expecting), why = reason ?? (late.length ? `the account does not show the last order on ${late.join(", ")} yet` : null);
  const ok = (o) => { const x = expecting[o.coin]; return o.reduceOnly ? !x || o.tag !== "REDUCE" || now - x.at >= LOST_MS : !why; };
  return { orders: orders.filter(ok), held: orders.filter((o) => !ok(o)), why };
}

export const heldCoins = (positions, markets) => Object.keys(positions ?? {}).filter((c) => (!markets || markets[c]) && Math.abs(positions[c].szi) > 0);

/**
 * What a flatten achieved. `positions` is the reading taken after the closing orders. With `waiting` the
 * request stays: an order from before it, or one of its own that filled, is not in the account view yet,
 * so there may be more to close. After LOST_MS it is given up and reported.
 */
export function flattenResult({ skip, positions, markets, settled, expecting = {}, now = 0, repeat = false }) {
  const late = Object.entries(expecting).filter(([, x]) => x.filled || !x.own);
  if (late.length && (!skip || skip === "no orders needed")) {
    const coins = late.map(([c]) => c).join(", ");
    if (late.some(([, x]) => now - x.at < LOST_MS)) return { ok: false, waiting: true, msg: `flatten: the account does not show the last order on ${coins} yet; bot paused, trying again until it does` };
    return { ok: false, msg: `flatten not confirmed: the account still does not show the last order on ${coins}; bot paused. Check the account, then request flatten again` };
  }
  if (skip === "no orders needed") return { ok: true, msg: repeat ? "flatten done; bot paused" : "flatten: no open positions to close; bot paused" };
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
