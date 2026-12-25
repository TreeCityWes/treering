// What happens around sending orders: reading the results, waiting for the account to catch up, and
// reporting a flatten. Kept apart from bot.js so that failures can be tested without the exchange.

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** Run fn until it succeeds, at most `tries` times. Only for calls that are safe to repeat. */
export async function retry(fn, { tries = 3, delayMs = 2000, sleep = wait } = {}) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) { if (i >= tries) throw e; }
    await sleep(delayMs);
  }
}

/**
 * Positions after orders were sent. Hyperliquid's account view can lag by a moment, so re-read until
 * every coin that filled, or whose result is unknown, has a different size than before (up to ~6s).
 * A failed read is retried, never thrown: the caller must still get to the stop sync. `settled` is
 * false when some expected change was not seen; `positions` is then the last good reading.
 */
export async function settlePositions({ read, before, fills, tries = 6, delayMs = 1000, sleep = wait }) {
  const watch = fills.filter((f) => f.filled > 0 || f.unknown).map((f) => f.coin);
  let positions = before, settled = !watch.length;
  for (let i = 0; !settled && i < tries; i++) {
    await sleep(delayMs);
    try { positions = await read(); } catch { continue; }
    settled = watch.every((c) => (positions[c]?.szi ?? 0) !== (before[c]?.szi ?? 0));
  }
  return { positions, settled };
}

export const heldCoins = (positions, markets) => Object.keys(positions ?? {}).filter((c) => (!markets || markets[c]) && Math.abs(positions[c].szi) > 0);

/** What a flatten achieved. `positions` is the reading taken after the closing orders. */
export function flattenResult({ skip, positions, markets, settled }) {
  if (skip === "no orders needed") return { ok: true, msg: "flatten: no open positions to close; bot paused" };
  if (skip) return { ok: false, msg: `flatten requested but not sent: ${skip}. Positions are unchanged; bot paused` };
  const open = heldCoins(positions, markets);
  if (open.length) return { ok: false, open, msg: `flatten incomplete: ${open.join(", ")} still open; bot paused. Check, then request flatten again` };
  if (!settled) return { ok: false, open, msg: "flatten sent but not confirmed; bot paused. Check the account" };
  return { ok: true, open, msg: "flatten done; bot paused" };
}

/**
 * Why a cycle should start now, or null. Requests from the dashboard or ctl run at once, except until
 * `holdUntil`, which spaces out repeats of a request that could not be completed.
 */
export function cycleDue({ ctl, now, nextCycleAt, holdUntil = 0 }) {
  if ((ctl.flatten || ctl.runNow) && now >= holdUntil) return ctl.flatten ? "flatten" : "manual";
  return now >= nextCycleAt ? "schedule" : null;
}
