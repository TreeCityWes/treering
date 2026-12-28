// Loaded with --import before src/bot.js by bot.test.js: a small exchange, signal feed, Telegram and
// clock, all in this process. Every real network call ends the process. Time is virtual, so waits and
// whole cycles pass at once. The scenario comes from FAKE_DIR/scenario.json:
//   until: virtual ms to run (the loop is then asked to stop); px: [[ms, coin, price], ...];
//   hand: [[ms, coin, size], ...], trades by the account's owner (size 0 closes the position);
//   score: signal score of every coin, or [[ms, score], ...]; control: [[ms, patch of control.json], ...]; disk: [from, to] ms in which the data directory is full;
//   lag: ms by which the account view trails; faults: [{ on, nth, times, act }]
//   or [{ on, from, to, act }] in ms.
// `on` is an info request type, or ORDER, PLACE (stops), CANCEL, SIGNAL, TELEGRAM. `nth` counts from 1. `act`:
//   lost (never arrives), unanswered (arrives, no reply), http500, crash (arrives, bot dies), or
//   { reject: message, coin }, or { partial: share } (that part of each order fills). TELEGRAM takes no message with any of these, nor when it crashes; `only` limits
//   the fault to messages with that text.
// The world is kept in FAKE_DIR/world.json, so a second run continues it like a restart.
import fs from "node:fs";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const realFs = { ...fs }, DIR = process.env.FAKE_DIR, WORLD = join(DIR, "world.json");
const scenario = JSON.parse(realFs.readFileSync(join(DIR, "scenario.json"), "utf8"));
const block = (what) => () => { realFs.writeFileSync(join(DIR, "blocked"), what); process.exit(99); };
net.connect = net.createConnection = net.Socket.prototype.connect = block("net");
tls.connect = block("tls"); dns.lookup = block("dns");
http.request = http.get = https.request = https.get = block("http");

// Exercise SDK request construction without deriving an account or signing anything.
registerHooks({
  resolve(name, context, next) {
    if (name !== "viem/accounts" || !context.parentURL?.endsWith("/src/hl.js")) return next(name, context);
    const stub = `export const privateKeyToAccount = () => ({
      address: process.env.FAKE_AGENT, signTypedData: async (_request) => "0x" + "00".repeat(64) + "1b"
    });`;
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stub) };
  },
});

const COINS = ["BTC", "ETH", "SOL", "HYPE", "ZEC", "NEAR"], XYZ = ["GOOGL", "NVDA", "BRENTOIL", "GOLD", "MU", "INTC"].map((c) => `xyz:${c}`);
const START = Date.parse("2026-11-10T06:00:00Z");
const w = realFs.existsSync(WORLD) ? JSON.parse(realFs.readFileSync(WORLD, "utf8")) : { now: START, cash: 500, pos: {}, views: [], open: [], fills: [], oid: 100, sent: [], telegram: [], cycles: [], most: 0 };
const begin = w.now, seen = {};
const save = () => realFs.writeFileSync(WORLD, JSON.stringify(w));
process.on("exit", save);

// ── disk ──
const full = () => { const d = scenario.disk; return d && w.now - START >= d[0] && w.now - START < d[1]; };
for (const name of ["writeFileSync", "appendFileSync"]) fs[name] = (...a) => { if (full()) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); return realFs[name](...a); };
syncBuiltinESMExports();

// ── clock ──
const RealDate = Date, queue = [];
globalThis.Date = class extends RealDate { constructor(...a) { a.length ? super(...a) : super(w.now); } static now() { return w.now; } };
let pumping = false, order = 0;
function pump() {
  if (!queue.length) { pumping = false; return; }
  const next = queue.reduce((a, b) => (b.at < a.at || (b.at === a.at && b.n < a.n) ? b : a));
  queue.splice(queue.indexOf(next), 1);
  if (!next.dead) { w.now = Math.max(w.now, next.at); if (w.now - begin >= scenario.until) process.emit("SIGTERM"); next.run(); }
  setImmediate(() => setImmediate(pump));
}
globalThis.setTimeout = (f, ms = 0, ...a) => {
  const h = { at: w.now + Math.max(0, ms), n: ++order, run: () => f(...a), ref: () => h, unref: () => h };
  queue.push(h);
  if (!pumping) { pumping = true; setImmediate(() => setImmediate(pump)); }
  return h;
};
globalThis.clearTimeout = (h) => { if (h) h.dead = true; };
AbortSignal.timeout = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(new DOMException("timed out", "TimeoutError")), ms); return c.signal; };
for (const [t, patch] of scenario.control ?? []) if (START + t >= w.now) setTimeout(() => { const p = join(DIR, "control.json"); realFs.writeFileSync(p, JSON.stringify({ ...JSON.parse(realFs.readFileSync(p, "utf8")), ...patch })); }, START + t - w.now);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── market ──
const score = () => (Array.isArray(scenario.score) ? scenario.score.filter(([t]) => w.now - START >= t).at(-1)?.[1] : scenario.score) ?? 60;
const price = (coin) => (scenario.px ?? []).filter(([t, c]) => c === coin && w.now - START >= t).at(-1)?.[2] ?? 100;
const upnl = () => Object.entries(w.pos).reduce((n, [c, p]) => n + p.szi * (price(c) - p.entry), 0);
function fill(coin, d, px, oid) {
  const p = w.pos[coin], szi = +((p?.szi ?? 0) + d).toFixed(6), closing = p && Math.sign(d) !== Math.sign(p.szi);
  const pnl = closing ? -d * (px - p.entry) : 0;
  w.cash += pnl;
  if (szi) w.pos[coin] = { szi, entry: closing ? p.entry : px }; else delete w.pos[coin];
  w.fills.push({ coin, oid, tid: w.fills.length + 1, time: w.now, px: String(px), sz: String(Math.abs(d)), side: d > 0 ? "B" : "A", startPosition: String(p?.szi ?? 0), closedPnl: String(pnl), fee: "0", builderFee: "0", dir: `${closing ? "Close" : "Open"} ${(closing ? p.szi : d) > 0 ? "Long" : "Short"}` });
  w.views.push({ t: w.now, pos: structuredClone(w.pos) });
}
function trigger() {
  for (const [t, coin, sz] of (scenario.hand ?? []).slice(w.hands ?? 0)) if (w.now - START >= t) {
    w.hands = (w.hands ?? 0) + 1;
    fill(coin, sz || -w.pos[coin].szi, price(coin), ++w.oid);
    if (!sz) w.open = w.open.filter((o) => o.coin !== coin);
  }
  for (const o of [...w.open]) {
    if (!(o.side === "A" ? price(o.coin) <= +o.triggerPx : price(o.coin) >= +o.triggerPx)) continue;
    w.open = w.open.filter((x) => x !== o);
    const p = w.pos[o.coin];
    if (p && (p.szi > 0) === (o.side === "A")) fill(o.coin, -Math.sign(p.szi) * Math.min(Math.abs(p.szi), +o.sz), +o.triggerPx, o.oid);
  }
  const bare = Object.keys(w.pos).filter((c) => !w.open.some((o) => o.coin === c));
  for (const c of COINS) w.most = Math.max(w.most, w.open.filter((o) => o.coin === c).length);
  w.bare = bare;
}
const view = () => (scenario.lag ? w.views.filter((v) => v.t <= w.now - scenario.lag).at(-1)?.pos ?? {} : w.pos);
const info = {
  perpDexs: () => [null, { name: "xyz" }],
  meta: ({ dex }) => ({ universe: (dex ? XYZ : COINS).map((name) => ({ name, szDecimals: 3, maxLeverage: 20 })) }),
  userAbstraction: () => "unifiedAccount",
  spotClearinghouseState: () => ({ balances: [{ coin: "USDC", total: String(w.cash + upnl()) }] }),
  extraAgents: () => [{ name: "test", address: process.env.FAKE_AGENT, validUntil: w.now + 30 * 864e5 }],
  maxBuilderFee: () => 50,
  clearinghouseState: ({ dex }) => ({ marginSummary: { accountValue: "0" }, assetPositions: dex ? [] : Object.entries(view()).map(([coin, p]) => ({ position: { coin, szi: String(p.szi), entryPx: String(p.entry), unrealizedPnl: String(p.szi * (price(coin) - p.entry)), positionValue: String(Math.abs(p.szi) * price(coin)) } })) }),
  allMids: ({ dex }) => Object.fromEntries((dex ? XYZ : COINS).map((c) => [c, String(price(c))])),
  frontendOpenOrders: ({ dex }) => (dex ? [] : w.open),
  userFillsByTime: ({ startTime, endTime = Infinity }) => w.fills.filter((f) => f.time >= startTime && f.time <= endTime),
  orderStatus: ({ oid }) => ({ status: "order", order: { order: { oid, orderType: w.stops?.includes(oid) ? "Stop Market" : "Limit" }, status: "filled" } }),
  candleSnapshot: () => [], userFunding: () => [], userNonFundingLedgerUpdates: () => [],
};
function exchange(action, reject) {
  if (action.type === "cancel") return { type: "cancel", data: { statuses: action.cancels.map(({ o }) => { const n = w.open.length; w.open = w.open.filter((x) => x.oid !== o); return w.open.length < n ? "success" : { error: "already canceled or filled" }; }) } };
  return { type: "order", data: { statuses: action.orders.map((o) => {
    const coin = COINS[o.a], px = price(coin), p = w.pos[coin], d = o.b ? +o.s : -o.s;
    if (reject?.reject && (!reject.coin || reject.coin === coin)) return { error: reject.reject };
    if (o.r && !(p && Math.sign(p.szi) !== Math.sign(d))) return { error: "Reduce only order would increase position." };
    const oid = ++w.oid;
    if (!o.t.trigger) { const part = +(d * (reject?.partial ?? 1)).toFixed(3); fill(coin, part, px, oid); return { filled: { oid, totalSz: String(Math.abs(part)), avgPx: String(px) } }; }
    const t = +o.t.trigger.triggerPx;
    if (o.b ? px >= t : px <= t) return { error: "Invalid TP/SL price." };
    (w.stops ??= []).push(oid);
    w.open.push({ coin, oid, sz: o.s, triggerPx: String(t), side: o.b ? "B" : "A", isTrigger: true, reduceOnly: true, orderType: "Stop Market" });
    return { resting: { oid } };
  }) } };
}

const reply = (body, status = 200) => ({ ok: status < 400, status, statusText: "", headers: { get: () => "application/json" }, text: async () => JSON.stringify(body), json: async () => JSON.parse(JSON.stringify(body)), clone() { return this; } });
globalThis.fetch = async (url, { body, signal } = {}) => {
  const u = String(url), q = body ? JSON.parse(body) : {}, at = () => w.now - START;
  const on = u.startsWith("https://api.telegram.org/") ? "TELEGRAM" : u === "https://api.hyperliquid.xyz/info" ? q.type : u === "https://api.hyperliquid.xyz/exchange" ? (q.action.type === "cancel" ? "CANCEL" : q.action.orders[0].t.trigger ? "PLACE" : "ORDER") : u.includes("/api/daytraders") ? "SIGNAL" : block(u)();
  const n = seen[on] = (seen[on] ?? 0) + 1;
  if (on === "SIGNAL" && n === 1 && scenario.duringSignal) {
    const path = join(DIR, "control.json");
    realFs.writeFileSync(path, JSON.stringify({ ...JSON.parse(realFs.readFileSync(path, "utf8")), ...scenario.duringSignal }));
  }
  const act = (scenario.faults ?? []).find((f) => f.on === on && (!f.only || q.text.includes(f.only)) && (f.from === undefined ? n >= f.nth && n < f.nth + (f.times ?? 1) : at() >= f.from && at() < f.to))?.act;
  const noAnswer = () => new Promise((_, no) => signal?.addEventListener("abort", () => no(signal.reason)));
  if (on === "TELEGRAM") {
    (w.tries ??= []).push([at(), q.text]);
    if (act === "lost") return noAnswer();
    if (act === "crash") process.exit(1);
    if (act) return reply({ ok: false, description: "refused" }, 500);
    w.telegram.push([at(), q.text]);
    return reply({ ok: true });
  }
  await sleep(50);
  trigger();
  if (act === "lost") return noAnswer();
  if (act === "http500") return reply("busy", 500);
  if (on === "SIGNAL") return reply({ now: w.now, coins: COINS.map((coin) => ({ coin, score: score(), history: [[w.now - 60_000, score()]] })) });
  if (!q.action) return reply(info[on](q));
  if (on !== "CANCEL") w.sent.push({ at: at(), on, orders: q.action.orders.map((o) => ({ coin: COINS[o.a], buy: o.b, reduce: o.r })) });
  const response = exchange(q.action, (act?.reject || act?.partial) && act);
  trigger();
  if (act === "crash") process.exit(1);
  return act === "unanswered" ? noAnswer() : reply({ status: "ok", response });
};
