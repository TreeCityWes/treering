import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { SIGNAL_URL, X1_BUILDER } from "./config.js";
import { orderStatuses } from "./orders.js";

/** Read-only client: public info calls need no key. */
export function makeInfo(network) {
  return new InfoClient({ transport: new HttpTransport({ isTestnet: network === "testnet", timeout: 15_000 }) });
}

export function makeClients({ owner, key, network }) {
  const account = privateKeyToAccount(key);
  if (account.address.toLowerCase() === owner.toLowerCase())
    throw new Error("X1_AGENT_PRIVATE_KEY is the owner key. Use a trading-only API wallet key.");
  const isTestnet = network === "testnet";
  const transport = new HttpTransport({ isTestnet, timeout: 15_000 });
  return { agent: account.address, info: new InfoClient({ transport }), exchange: new ExchangeClient({ transport, wallet: account, isTestnet }) };
}

/**
 * asset id + size decimals for each market (xyz = HIP-3 builder dex). A market that is missing or
 * delisted is an error if it is in `required`; otherwise it is left out and reported to onSkip.
 */
export async function loadMarkets(info, coins, { required = coins, onSkip = () => {} } = {}) {
  const dexes = [...new Set(coins.map((c) => (c.includes(":") ? c.split(":")[0] : "")))];
  const perpDexs = await info.perpDexs();
  const out = {};
  for (const dex of dexes) {
    const dexIdx = dex ? perpDexs.findIndex((d) => d?.name === dex) : 0;
    if (dex && dexIdx < 1) {
      if (required.some((c) => c.startsWith(`${dex}:`))) throw new Error(`Unknown perp dex ${dex}`);
      continue;
    }
    const meta = await info.meta(dex ? { dex } : undefined);
    meta.universe.forEach((u, i) => {
      if (!coins.includes(u.name)) return;
      if (u.isDelisted) {
        if (required.includes(u.name)) throw new Error(`${u.name} is delisted`);
        return;
      }
      out[u.name] = { asset: dex ? 100000 + dexIdx * 10000 + i : i, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage, dex };
    });
  }
  const missing = coins.filter((c) => !out[c]), needed = missing.filter((c) => required.includes(c));
  if (needed.length) throw new Error(`Markets not found on Hyperliquid: ${needed.join(", ")}`);
  if (missing.length) onSkip(missing);
  return out;
}

// Clock difference allowed between the feed and this machine before a reading counts as future-dated.
export const MAX_CLOCK_SKEW_MS = 120_000;
// Once a feed clock was refused, it has to come back within this before it is accepted again, so that a
// difference close to the limit does not switch trading on and off.
export const CLOCK_OK_MS = 30_000;
const validScore = (s) => Number.isFinite(s) && Math.abs(s) <= 100;
// A history entry is [time, score], with null for "no reading then". One that isn't is skipped; one with a number out of range
// makes the coin unusable, because the number may be wrong in more places than that one.
const isPoint = (h) => Array.isArray(h) && Number.isFinite(h[0]) && h[0] > 0 && (h[1] === null || typeof h[1] === "number");
const inRange = (h, now) => h[0] <= now + MAX_CLOCK_SKEW_MS && (h[1] === null || validScore(h[1]));

/**
 * Shape the signal payload. `timestamp` is when the scores were last computed: the newest point in
 * the per-coin history, which the API appends about every 3 minutes. The payload's `now` is only
 * the server clock at request time, so it would look fresh even if the feed had frozen; it is the
 * fallback (`timestampFrom: "server"`) when the payload carries no history.
 *
 * The score and every history point are checked, because decisions use the average of the history.
 * A coin with an invalid score, or a history value out of range, is left out and listed in `held`: its
 * position is held and its re-entry block stays, since nothing is known about it. History entries of the
 * wrong shape are skipped. A payload with no usable coin or no usable time throws, which the bot treats
 * as "signal unavailable".
 *
 * A server clock (`now`) more than maxSkew ahead of this machine's also throws, with `clock: true` on
 * the error. It is judged on that clock because the newest history point is anything from 0 to 3 minutes
 * old, and would be inside the limit in one cycle and outside it in the next.
 */
export function parseSignal(data, now = Date.now(), maxSkew = MAX_CLOCK_SKEW_MS) {
  if (!Array.isArray(data?.coins) || !data.coins.length) throw new Error("Signal API returned no coins");
  const clock = data.ts ?? data.timestamp ?? data.now, server = Number.isFinite(data.now) ? data.now : clock;
  const clockError = (ms) => Object.assign(new Error(`the feed's clock is ${Math.round(ms / 60_000)} min ahead of this server's; check the server's time`), { clock: true });
  if (Number.isFinite(server) && server - now > maxSkew) throw clockError(server - now);
  let dataTs = 0, ahead = 0;
  const held = [], points = (c) => (Array.isArray(c.history) ? c.history.filter(isPoint) : []);
  const coins = data.coins
    .filter((c) => {
      if (!c || typeof c.coin !== "string") return false;
      const ok = (c.score === null || validScore(c.score)) && points(c).every((h) => inRange(h, now));
      if (!ok) held.push(c.coin);
      return ok;
    })
    .map((c) => {
      const hist = points(c);
      const ts = hist.reduce((n, h) => Math.max(n, h[0]), 0);
      if (ts > dataTs) dataTs = ts;
      return { coin: c.coin, score: c.score, label: c.label, tradersLong: c.tradersLong, tradersShort: c.tradersShort,
        posScore: c.posScore, flowScore: c.flowScore, pctLong: c.pctLong, net: c.net, flow1h: c.flow1h, flow24h: c.flow24h, vol24h: c.vol24h, dominantShare: c.dominant?.share,
        ...(ts ? { ts } : {}), // newest history time of this coin
        history: hist.map((h) => h[1]).filter(Number.isFinite),
        // [timestamp, score] pairs over the last ~24h, for smoothing (see smoothSignal).
        points: hist.filter((h) => Number.isFinite(h[0]) && Number.isFinite(h[1])) };
    });
  // Nothing usable because of the time alone: most likely one of the two clocks is wrong.
  for (const t of [clock, ...data.coins.flatMap((c) => (c ? points(c).map((h) => h[0]) : []))]) if (Number.isFinite(t)) ahead = Math.max(ahead, t - now);
  const clockWrong = () => { if (ahead > MAX_CLOCK_SKEW_MS) throw clockError(ahead); };
  if (!coins.length) { clockWrong(); throw new Error("Signal API returned no usable coins"); }
  const serverNow = Number.isFinite(clock) && clock > 0 && clock <= now + MAX_CLOCK_SKEW_MS ? clock : null;
  if (!dataTs && !serverNow) { clockWrong(); throw new Error("Signal API returned no usable timestamp"); }
  return { coins, held, timestamp: dataTs || serverNow, serverNow, timestampFrom: dataTs ? "history" : "server" };
}

let clockRefused = false; // the last reading was refused because of its clock
export async function fetchSignal() {
  const res = await fetch(SIGNAL_URL, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Signal API HTTP ${res.status}`);
  const data = await res.json();
  try {
    const signal = parseSignal(data, Date.now(), clockRefused ? CLOCK_OK_MS : MAX_CLOCK_SKEW_MS);
    clockRefused = false;
    return signal;
  } catch (e) {
    if (e.clock) clockRefused = true;
    throw e;
  }
}

/** Everything a cycle needs about the owner account, read with public info calls. */
export async function snapshot(info, owner, markets) {
  // Main and xyz clearinghouses are always read: equity spans both, like the hosted executor.
  const dexes = [...new Set(["", "xyz", ...Object.values(markets).map((m) => m.dex)])];
  const [mode, spot, agents, maxFee, ...rest] = await Promise.all([
    info.userAbstraction({ user: owner }),
    info.spotClearinghouseState({ user: owner }),
    info.extraAgents({ user: owner }),
    info.maxBuilderFee({ user: owner, builder: X1_BUILDER.b }),
    ...dexes.map((dex) => info.clearinghouseState(dex ? { user: owner, dex } : { user: owner })),
    ...dexes.map((dex) => info.allMids(dex ? { dex } : undefined)),
  ]);
  const states = Object.fromEntries(dexes.map((d, i) => [d, rest[i]]));
  const mids = {};
  dexes.forEach((d, i) => Object.assign(mids, rest[dexes.length + i]));
  const main = states[""], xyz = states.xyz;
  const allPositions = Object.values(states).flatMap((s) => s.assetPositions.map((p) => p.position));
  const positions = {};
  for (const p of allPositions) positions[p.coin] = { szi: Number(p.szi), entryPx: Number(p.entryPx), upnl: Number(p.unrealizedPnl), value: Number(p.positionValue) };
  const current = {};
  for (const [coin, p] of Object.entries(positions)) current[coin] = p.szi * (Number(mids[coin]) || p.value / Math.abs(p.szi) || 0);
  const usdcSpot = Number(spot.balances.find((b) => b.coin === "USDC")?.total ?? 0);
  let equity;
  // Unified account: the spot USDC total is already marked to market (it includes open perp P&L,
  // realized P&L, fees and funding) and equals the account value Hyperliquid's portfolio reports.
  // Adding unrealized P&L on top would count it twice.
  if (mode === "unifiedAccount") {
    // Never size off a silently-missing balance: a zero here would trip the daily loss stop.
    if (!spot.balances.some((b) => b.coin === "USDC")) throw new Error("unified account has no spot USDC balance; refusing to compute equity");
    equity = usdcSpot;
  }
  else equity = Number(main.marginSummary.accountValue) + Number(xyz?.marginSummary.accountValue ?? 0);
  return {
    mode, equity, positions, current,
    allMids: mids, // every market on the dexes read (raw strings), for recording prices of untraded signal coins
    mids: Object.fromEntries(Object.keys(markets).map((c) => [c, Number(mids[c])])),
    spot: spot.balances.map((b) => ({ coin: b.coin, total: Number(b.total) })).filter((b) => b.total > 0),
    agents: agents.map((a) => ({ name: a.name, address: a.address, validUntil: a.validUntil })),
    builderFeeUnits: maxFee,
  };
}

/**
 * 1-minute candles per coin since `from` (public; empty for a coin whose request failed), for the
 * paper scoreboard's stop check between cycles.
 */
export async function minuteCandles(info, coins, from, to) {
  const res = await Promise.all(coins.map((coin) => info.candleSnapshot({ coin, interval: "1m", startTime: Math.floor(from), endTime: Math.ceil(to) }).catch(() => [])));
  return Object.fromEntries(coins.map((c, i) => [c, res[i]]));
}

export async function sendOrders(exchange, orders, builderFee) {
  const req = { orders: orders.map((o) => o.wire), grouping: "na" };
  if (builderFee) req.builder = X1_BUILDER;
  // Never throws, so one rejection cannot abort the cycle (or the stop sync). `unknown` marks a request
  // that got no answer from the exchange, such as a timeout: the orders may still have gone through.
  let statuses;
  try { statuses = await orderStatuses(exchange, req); }
  catch (e) {
    const refused = e?.name === "ApiRequestError" && e.response?.status === "err";
    return orders.map((o) => ({ coin: o.coin, tag: o.tag, isBuy: o.wire.b, error: e.message ?? String(e), ...(refused ? {} : { unknown: true }) }));
  }
  return orders.map((o, i) => {
    const result = { coin: o.coin, tag: o.tag, isBuy: o.wire.b };
    const s = statuses[i], filled = Number(s?.filled?.totalSz);
    if (s?.error && !s.filled && !s.resting) return { ...result, error: s.error };
    if (Number.isFinite(filled) && filled > 0 && !s.error && !s.resting)
      return { ...result, filled, avgPx: Number(s.filled.avgPx), oid: s.filled.oid };
    return { ...result, unknown: true, error: "no definitive IOC result", ...(s?.resting ? { resting: s.resting.oid } : {}) };
  });
}
