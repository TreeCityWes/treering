#!/usr/bin/env node
// Mood Ring bot: every cycle, read the public Mood Ring scores, size targets, and
// trade the owner account through a trading-only API wallet. Dry-run until `live` is on.
import { ALL_MARKETS, PATHS, loadConfig, loadCredentials, ensureDataDir } from "./config.js";
import { makeClients, loadMarkets, fetchSignal, snapshot, sendOrders, minuteCandles } from "./hl.js";
import { targetRows, buildOrders, drawdownCheck, formatSize, formatPrice, smoothSignal, isHeld, holdStale, holdNoHistory, lastScores, withLastScores } from "./strategy.js";
import { readControl, updateControl, readState, readJson, writeJson, logEvent } from "./control.js";
import { updateFlatten, dispatchAllowed, acknowledgeRun } from "./control.js";
import { detectStopFills, cancelAllStops } from "./stops.js";
import { X1_BUILDER } from "./config.js";
import { notify, alertsEnabled, alertState, saveAlertState, errorAlerts, heldAlerts, money } from "./alerts.js";
import { initPaper, stepPaper, paperSummary, scoresFor, paperCoins, candleRange, paperHours, PAPER_VERSION } from "./paper.js";
import { fetchPnl } from "./ledger.js";
import { recordCycle } from "./history.js";
import { settlePositions, flattenResult, heldCoins, cycleDue, nextDelay, expectOrders, dropSeen, dropReconciled, justClosed, holdOrders, overdue, recentOrders, flattenStale } from "./orders.js";
import { attempt } from "./control.js";
import { stopAlerts, fillAlerts, droppedRequest, savedDrop, laterRequest, droppedText } from "./alerts.js";
import { keepStops, unprotected, openStops } from "./stops.js";

const once = process.argv.includes("--once");
const MIN_EQUITY = 15;
const say = (msg, extra = {}) => { const e = logEvent({ msg, ...extra }); console.log(`${new Date(e.ts).toISOString()} ${msg}`); };

ensureDataDir();
const cfg = loadConfig();
const creds = loadCredentials();
const network = creds.network ?? cfg.network;
const { info, exchange, agent } = makeClients({ ...creds, network });
let refused = false; // an old flatten request was reported, but could not be cleared yet
let dropped = savedDrop(readControl().flattenDropped); // a dropped flatten request that Telegram has not accepted the report on
let telling = null, tellAt = 0, untold = 0; // the report being sent, when to try again, failures in a row
dropFlatten(readControl(), Date.now());
tell();
// Without the exchange the bot cannot start; the report still gets its chance.
const markets = await loadMarkets(info, ALL_MARKETS, { required: cfg.markets, onSkip: (coins) => say(`not on Hyperliquid any more, ignored because they are not traded: ${coins.join(", ")}`, { kind: "control" }) }).catch(async (e) => { await telling; throw e; });
let state = readState() ?? {};
// Stop book: trail state, resting stop oids, re-entry blocks, orders the account has to show. Persisted across restarts.
const book = { trail: {}, oids: {}, blocks: {}, ...readJson(PATHS.stops, {}) };
// Orders that filled, or got no answer, until reconciled (expectOrders).
const expecting = book.expecting = recentOrders(book.expecting, Date.now());
const saveBook = () => attempt("saving stops", () => writeJson(PATHS.stops, book));
// False while state cannot be written. The bot then holds, because a restart would lose what it did.
let stored = saveBook();
// Paper scoreboard (paper.js): alternative rule sets tracked alongside live trading.
let paper = readJson(PATHS.paper, null);
// A scoreboard from an older set of variants is kept aside and a new one starts from the live account.
if (paper && paper.v !== PAPER_VERSION) { writeJson(PATHS.paper.replace(/\.json$/, `-v${paper.v}.json`), paper); paper = null; }
const A = alertState();
// Keys that belonged to the watchdog when it shared this file; it has its own state file now.
delete A.watchdogDown; delete A.diskHigh;

function dailySummary(prev, out) {
  const pnl = (prev.equity ?? 0) - (prev.dayStart ?? prev.equity ?? 0), pct = prev.dayStart ? (pnl / prev.dayStart) * 100 : 0;
  const pos = Object.entries(out.positions ?? {}).filter(([, p]) => Math.abs(p.szi) > 0)
    .map(([c, p]) => `${c} ${p.szi > 0 ? "long" : "short"} ${money(Math.abs(p.value ?? 0))} (uPnL ${money(p.upnl, true)})`);
  const stops = (out.stops ?? []).filter((x) => x.status === "resting").length;
  const p = out.pnl ?? prev.pnl;
  const since = p ? `Since ${new Date(p.since).toISOString().slice(0, 10)}: ${money(p.total, true)}${p.totalPct != null ? ` (${p.totalPct >= 0 ? "+" : ""}${p.totalPct.toFixed(2)}%)` : ""} · realized ${money(p.realized, true)} · fees ${money(-p.fees, true)} (X1 ${money(-p.builderFees, true)}) · funding ${money(p.funding, true)} · open ${money(p.upnl, true)} · ${p.trades} fills` : null;
  return [`📊 Treering daily summary for ${prev.day} (UTC)`, `Equity ${money(prev.dayStart)} → ${money(prev.equity)}  (${money(pnl, true)}, ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)`,
    `Mode: ${out.live ? "LIVE" : "dry-run"}${out.paused ? ", paused" : ""}`, pos.length ? `Positions:\n${pos.join("\n")}` : "No open positions", `Stops resting: ${stops}/${pos.length}`, since,
    out.paper && paper ? `Paper scoreboard since ${new Date(paper.startTs).toISOString().slice(0, 10)} (actual account ${money(out.equity - paper.startEquity, true)}):\n${out.paper.map((x) => `${x.label}: ${money(x.change, true)}`).join("\n")}` : null].filter(Boolean).join("\n");
}

/** Drop a flatten request that is too old. Returns the result to show, or null if there is nothing (new) to say. */
function dropFlatten(ctl, now) {
  if (!flattenStale(ctl, now)) { refused = false; return null; }
  const d = refused ? null : droppedRequest(ctl.flattenAt, now, dropped);
  // Without Telegram there is nobody to report to later: the log has it.
  if (d && alertsOn()) dropped = d;
  // One write, so that the request never disappears without the report being kept.
  attempt("clearing the request", () => updateFlatten(ctl, { flatten: false, flattenAt: null, paused: true, ...(dropped || ctl.flattenDropped ? { flattenDropped: dropped } : {}) }));
  refused = true;
  if (!d) return null;
  const msg = droppedText(d, { paused: true });
  say(msg, { kind: "error" });
  return { ok: false, dropped: true, msg };
}

function alertsOn() { try { return alertsEnabled(); } catch { return true; } }

/** Report the dropped flatten request until Telegram accepts it: after 15s, 30s and so on up to every 5 minutes. Never waited for. */
function tell() {
  const wait = tellAt - Date.now();
  if (!dropped || telling || (wait > 0 && wait <= 300_000) || !alertsOn()) return;
  const d = dropped, ctl = readControl(), stale = flattenStale(ctl, Date.now());
  telling = notify(`⚠️ ${droppedText(d, { paused: ctl.paused || stale, waiting: ctl.flatten && !stale })}`).catch(() => false).then((ok) => {
    telling = null;
    untold = ok ? 0 : untold + 1;
    tellAt = ok ? 0 : Date.now() + nextDelay(300_000, untold);
    if (!ok) return;
    if (dropped === d) dropped = null; else dropped.earlier = []; // another one was dropped meanwhile
    attempt("clearing the report", () => updateControl({ flattenDropped: dropped }));
  });
}

async function alertsFor(prev, out, stopEvents) {
  if (!alertsEnabled()) return;
  const msgs = [];
  for (const e of stopEvents) msgs.push(`🛑 ${e.msg}`);
  if (prev.live !== undefined && prev.live !== out.live) msgs.push(out.live ? "🔴 LIVE trading turned ON" : "⚪ Live trading turned OFF (dry-run). Open positions keep their stops.");
  if (out.drawdownStop) msgs.push(`🛑 Drawdown stop: equity ${money(out.drawdownStop.equity)} is ${(out.drawdownStop.pct * 100).toFixed(1)}% below its peak ${money(out.drawdownStop.peak)}. The bot is PAUSED; open positions keep their stop-losses. Resume from the dashboard (p) when you have looked. A withdrawal can also trigger this.`);
  else if (prev.paused !== undefined && prev.paused !== out.paused) msgs.push(out.paused ? "⏸ Bot paused" : "▶ Bot resumed");
  if (out.fills?.length) msgs.push(`${out.fills.some((f) => f.error) ? "⚠️ Some orders were rejected" : "✅ Sent"} ${out.fills.length} order(s) · equity ${money(out.equity)}\n` + out.fills.map((f) => `${f.tag} ${f.coin}: ${f.error ? `ERROR ${f.error}` : f.filled ? `filled ${f.filled} @ ${f.avgPx}` : "not filled"}`).join("\n"));
  msgs.push(...errorAlerts(A, out));
  if (out.killed && !prev.killed) msgs.push(`🛑 Daily loss stop hit: equity ${money(out.equity)} (${money(out.dayPnl, true)} today). Only reductions until UTC midnight.`);
  const stale = /signal (stale|unavailable)/.test(out.skip ?? "");
  if (stale && !A.stale) { A.stale = true; msgs.push(`⚠️ Mood Ring signal problem, so the bot is not trading (${out.skip}). Stop-losses stay in place.`); }
  else if (!stale && A.stale && !out.error) { A.stale = false; msgs.push("✅ Signal is fresh again; trading resumed"); }
  if (out.signalHeld && !stale) msgs.push(...heldAlerts(A, out.signalHeld, out.ts));
  const today = new Date().toISOString().slice(0, 10);
  if (out.agentValidUntil) {
    const d = (out.agentValidUntil - Date.now()) / 864e5;
    if (d < 7 && A.expiryWarned !== today) { A.expiryWarned = today; msgs.push(`⏳ API wallet expires in ${Math.max(0, d).toFixed(1)} days. Authorize a new one on X1 Terminal's /API page and update .env.agent, or trading stops.`); }
  }
  msgs.push(...stopAlerts(A, out, cfg.stops.enabled), ...fillAlerts(A, out));
  const fr = out.flattenResult;
  if (fr && !fr.ok && !fr.dropped && !(fr.waiting && out.flattenRepeat)) msgs.push(`⚠️ ${fr.msg}`);
  else if (fr?.ok && (out.flattenRepeat || out.fills.some((f) => f.unknown))) msgs.push(`✅ ${fr.msg}`);
  if (!stored && !A.storage) { A.storage = true; msgs.push("⚠️ The bot cannot save its state (is the disk full?). It sends no new orders until it can; stop-losses are still kept up to date."); }
  else if (stored && A.storage) { delete A.storage; msgs.push("✅ State is being saved again"); }
  if (prev.day && out.day && prev.day !== out.day) msgs.push(dailySummary(prev, out));
  // P&L that doesn't reconcile means an untracked flow (a spot sale, a transfer type we don't parse) or a bug.
  const p = out.pnl;
  if (p && !out.pnlError && Math.abs(p.residual) > Math.max(1, 0.01 * p.equity) && A.pnlWarned !== today) {
    A.pnlWarned = today;
    msgs.push(`⚠️ P&L doesn't reconcile: equity change ${money(p.total, true)} vs fills/fees/funding/open ${money(p.explained, true)} (gap ${money(p.residual, true)}).${p.unknownLedgerTypes.length ? ` Unparsed ledger types: ${p.unknownLedgerTypes.join(", ")}.` : ""} Check for transfers or spot trades.`);
  }
  attempt("saving alert state", () => saveAlertState(A));
  for (const m of msgs) await notify(m);
}
let stopping = false;
let unsure = 0; // cycles in a row that could not confirm every stop
let troubled = []; // coins those cycles were unsure about
let unverified = state.unverified ?? null; // why the last stop check cannot be relied on; new positions wait for a good one
let tradeAt = 0; // when orders are next due; an earlier cycle on the schedule only checks the stops
let warnedNoHistory = false;

function flattenOrders(snap) {
  return Object.entries(snap.positions).filter(([coin, p]) => markets[coin] && p.szi !== 0).map(([coin, p]) => {
    const m = markets[coin], mid = snap.mids[coin] || Math.abs(p.value / p.szi), isBuy = p.szi < 0;
    const px = formatPrice(isBuy ? mid * (1 + cfg.slippage) : mid * (1 - cfg.slippage), m.szDecimals), sz = formatSize(Math.abs(p.szi), m.szDecimals);
    return { coin, tag: "FLATTEN", isBuy, sz, px, ntl: Math.abs(p.szi) * mid, reduceOnly: true, wire: { a: m.asset, b: isBuy, p: px, s: sz, r: true, t: { limit: { tif: "Ioc" } } } };
  });
}

async function cycle(reason) {
  const ctl = readControl();
  const started = Date.now();
  const stopEvents = [];
  const out = { ts: started, pid: process.pid, network, owner: creds.owner, agent, live: ctl.live, paused: ctl.paused, reason, cfg, skip: null, error: null, pnl: null, pnlError: null, stopSyncError: null, stopFillsError: null, unprotected: [], unsettled: [], flattenResult: null, flattenRepeat: ctl.flatten && !!state.flattenResult?.waiting, heldOrders: [], rows: [], orders: [], fills: [] };
  // A flatten counts from when it was asked for. Without a time it has just been seen, except when starting.
  if (ctl.flatten && !ctl.flattenAt && !["startup", "once"].includes(reason)) {
    attempt("saving the request time", () => updateFlatten(ctl, { flattenAt: started }));
    ctl.flattenAt = started;
  }
  if (!dropped && ctl.flattenDropped) attempt("clearing the report", () => updateControl({ flattenDropped: null }));
  out.flattenResult = dropFlatten(ctl, started);
  if (flattenStale(ctl, started)) { ctl.flatten = out.flattenRepeat = false; ctl.paused = out.paused = true; }
  const trading = ctl.live && !ctl.flatten && !ctl.paused && reason !== "recheck";
  try {
    // Can the stops be read? Asked alongside the account, so that it is known before a position is opened.
    const stopsReadable = cfg.stops.enabled && trading ? openStops({ info, owner: creds.owner, markets }).then(() => null, (e) => e?.message ?? String(e)) : null;
    // A failed signal fetch must not fail the cycle: stop upkeep, flatten and P&L do not need it.
    const [snap, sig] = await Promise.all([snapshot(info, creds.owner, markets), fetchSignal().then((s) => ({ s }), (e) => ({ err: e?.message ?? String(e) }))]);
    // Decisions use each coin's score averaged over cfg.smoothHours (rawScore keeps the reading's own).
    const rawSignal = holdNoHistory(holdStale(sig.s ?? null, cfg.maxSignalAgeSec), cfg.smoothHours);
    const signal = smoothSignal(rawSignal, cfg.smoothHours);
    const reading = smoothSignal(sig.s ?? null, cfg.smoothHours); // everything received, for the dashboard and history
    const snapAt = Date.now();
    const me = snap.agents.find((a) => a.address.toLowerCase() === agent.toLowerCase());
    const day = new Date().toISOString().slice(0, 10);
    const dayStart = state.day === day && state.dayStart > 0 ? state.dayStart : snap.equity;
    const dayPnl = snap.equity - dayStart;
    const killed = dayStart > 0 && dayPnl <= -cfg.killPct * dayStart;
    // Drawdown stop: pause once equity is maxDrawdownPct below its high-water mark, then re-base the
    // mark so that resuming does not trip it again at once.
    const dd = drawdownCheck(state.peakEquity, snap.equity, cfg.maxDrawdownPct);
    let peakEquity = dd.peak;
    if (dd.hit && !ctl.paused && !ctl.flatten) {
      ctl.paused = true; out.paused = true;
      const saved = attempt("saving the pause", () => updateControl({ paused: true }));
      out.drawdownStop = { peak: dd.peak, equity: snap.equity, pct: dd.dd };
      if (saved) peakEquity = snap.equity; // not saved: keep the mark, so the next cycle pauses again
      say(`drawdown stop: equity $${snap.equity.toFixed(2)} is ${(dd.dd * 100).toFixed(1)}% below its peak $${dd.peak.toFixed(2)}; bot paused`, { kind: "control" });
    }
    // Prices for every coin in the signal, traded or not, so history can be used to test other markets.
    const signalMids = Object.fromEntries((signal?.coins ?? []).map((c) => [c.coin, Number(snap.allMids[c.coin])]).filter(([, v]) => v > 0));
    Object.assign(out, {
      mode: snap.mode, equity: snap.equity, day, dayStart, dayPnl, killed, peakEquity, drawdown: dd.dd, spot: snap.spot, positions: snap.positions, mids: snap.mids, signalMids,
      agentValidUntil: me?.validUntil ?? null, builderFeeOk: snap.builderFeeUnits >= 50, signalError: sig.err ?? null,
      // Left unset when the fetch failed, so the saved state keeps the last good reading.
      ...(signal ? { signal: { timestamp: signal.timestamp, timestampFrom: signal.timestampFrom, coins: reading.coins.map(({ history, points, rawScore, ts, ...c }) => (rawScore === undefined ? c : { ...c, score: rawScore, smoothScore: c.score })) } } : {}),
    });
    // Traded coins whose data is invalid, out of date or without history. Left unset when there is no signal at all.
    if (signal) { out.signalHeld = cfg.markets.filter((c) => isHeld(signal, c)); out.lastScores = lastScores(state.lastScores, signal); }
    if (out.signalHeld?.length) say(`unusable signal data for ${out.signalHeld.join(", ")}: holding`, { kind: "control" });
    if (signal?.timestampFrom === "server" && !warnedNoHistory) { warnedNoHistory = true; say("signal carries no history timestamps; the freshness check falls back to the server clock", { kind: "control" }); }
    const signalAge = signal?.timestamp ? (Date.now() - signal.timestamp) / 1000 : Infinity;
    const sc = cfg.stops;
    dropSeen(expecting, snap.positions, { now: Date.now() });
    // A failure here must not keep a flatten or the stop sync from running; what filled is found next time.
    try {
    // Without a fresh signal, stop fills are still detected (scored with the last known reading) but no block is lifted.
    if (sc.enabled) for (const e of await detectStopFills({ info, owner: creds.owner, book, positions: snap.positions, signal: withLastScores(signal ?? (state.signal ? { ...state.signal, coins: state.signal.coins.map((c) => ({ ...c, score: c.smoothScore ?? c.score })) } : { coins: [] }), out.signalHeld ?? state.signalHeld, state.lastScores), sc, now: Date.now(), canRelease: !!signal })) { say(e.msg, e); if (e.stop) stopEvents.push(e); }
    out.stopEvents = stopEvents;
    if (overdue(expecting, Date.now()).length) dropReconciled(expecting, await info.userFillsByTime({ user: creds.owner, startTime: Math.min(...overdue(expecting, Date.now()).map((c) => expecting[c].at)) - 120_000 }), Date.now(), snap.positions);
    } catch (e) { out.stopFillsError = e?.message ?? String(e); out.stopEvents = stopEvents; say(`checking stop fills failed: ${out.stopFillsError}`, { kind: "error" }); }
    // A position that is gone takes its trailing stop with it, before the coin can be opened again.
    for (const coin of Object.keys(book.trail)) if (!snap.positions[coin]?.szi && !expecting[coin]) delete book.trail[coin];
    // No signal: every score is unknown, so every row holds.
    out.rows = targetRows({ equity: snap.equity, cfg, signal: signal ?? { coins: [] }, current: snap.current, killed });
    // Re-entry block: a coin whose stop fired is not re-opened until its signal changes.
    for (const r of out.rows) if (book.blocks[r.coin]) Object.assign(r, { target: r.current, gap: 0, actions: ["BLOCKED"], blocked: book.blocks[r.coin] });

    if (ctl.flatten) out.orders = flattenOrders(snap).filter((o) => !justClosed(expecting[o.coin], started));
    else out.orders = buildOrders(out.rows, { markets, mids: snap.mids, positions: snap.positions, slippage: cfg.slippage, minOrderUsd: cfg.minOrderUsd });

    // Nothing may open or increase a position unless its stop can be looked after.
    let holding = null;
    if (trading) {
      let doubt = null;
      if (sc.enabled && out.orders.some((o) => !o.reduceOnly)) {
        const unread = await stopsReadable;
        doubt = unread ? `the stop-losses cannot be checked (${unread})` : unverified ?? (out.stopFillsError ? `stop fills cannot be checked (${out.stopFillsError})` : null);
      }
      const { orders, held, why } = holdOrders(out.orders, { reason: doubt, expecting, now: Date.now() });
      if (held.length) {
        Object.assign(out, { orders, heldOrders: held });
        holding = `on hold, ${why}`;
        say(`not sent: ${held.map((o) => `${o.tag} ${o.coin}`).join(", ")}; ${why}`, { kind: "control" });
      }
    }

    if (!me || me.validUntil <= Date.now()) out.skip = "API wallet not authorized or expired";
    else if (cfg.builderFee && !out.builderFeeOk) out.skip = "builder fee not approved";
    else if (!ctl.flatten && !signal) out.skip = `signal unavailable (${sig.err})`;
    else if (!ctl.flatten && signalAge > cfg.maxSignalAgeSec) out.skip = `signal stale (${Math.round(signalAge)}s old)`;
    else if (!ctl.flatten && snap.equity < MIN_EQUITY) out.skip = `equity $${snap.equity.toFixed(2)} below $${MIN_EQUITY}`;
    else if (ctl.paused && !ctl.flatten) out.skip = "paused";
    else if (!stored && !ctl.flatten) out.skip = "state cannot be saved";
    else if (reason === "recheck" && !ctl.flatten) out.skip = "only checking the stops";
    else if (!out.orders.length) out.skip = holding ?? "no orders needed";

    if (!out.skip && !ctl.live) out.skip = "dry-run (live is off)";
    if (!out.skip) {
      // Saved before sending, as if they got no answer, in case the bot dies before it knows more.
      book.expecting = expectOrders(structuredClone(expecting), out.orders.map((o) => ({ coin: o.coin, tag: o.tag, unknown: true })), snap.positions, Date.now());
      stored = saveBook();
      book.expecting = expecting;
      if (!stored && !ctl.flatten) out.skip = "state cannot be saved";
    }
    if (!out.skip) {
      // Planning awaited remote snapshots. A newer operator command takes priority.
      if (!dispatchAllowed(ctl) || flattenStale(ctl, Date.now())) {
        out.skip = "controls changed, unavailable or expired during planning";
        saveBook(); // discard the pre-send marker for orders never dispatched
      }
    }
    if (!out.skip) {
      out.fills = await sendOrders(exchange, out.orders, cfg.builderFee);
      // Orders that the account does not show yet: their stops may be missing. Remembered until it does.
      expectOrders(expecting, out.fills, snap.positions, Date.now());
      saveBook();
      for (const f of out.fills) say(`${f.tag} ${f.coin}: ${f.error ? `ERROR ${f.error}` : f.filled ? `filled ${f.filled} @ ${f.avgPx}` : "not filled"}`, { kind: "fill", ...f });
    }
    // Stop sync: every open position gets one resting stop on the exchange (after this cycle's fills).
    // Nothing between the orders and this point may throw, or a new position would wait for its stop.
    // A flatten takes the same path: stops are removed only from coins that are seen to be flat.
    const approved = me && me.validUntil > Date.now();
    const readPositions = async () => (await snapshot(info, creds.owner, markets)).positions;
    let positions = snap.positions, settled = true, read = true;
    if (out.fills.length && (sc.enabled || ctl.flatten)) {
      ({ positions, settled, read } = await settlePositions({ read: readPositions, before: snap.positions, fills: out.fills }));
      if (!settled) say(read ? "the account does not show every order yet; using its last reading" : "the account could not be read after the orders", { kind: "error" });
    }
    dropSeen(expecting, positions);
    if (sc.enabled && approved) {
      const send = () => sc.whenNotLive || (ctl.live && readControl().live === true);
      const res = await keepStops({ positions: read ? positions : null, readPositions, onEvent: (e) => say(e.msg, e), save: saveBook,
        info, exchange, owner: creds.owner, markets, book, mids: snap.mids, sc, send, builder: cfg.builderFee ? X1_BUILDER : null });
      if (res.positions) positions = res.positions;
      if (res.rows) out.stops = res.rows;
      out.held = heldCoins(positions).length;
      out.unprotected = unprotected(res.rows, snap.mids);
      dropSeen(expecting, positions);
      unverified = res.error ? `the last check of the stop-losses failed (${res.error})` : out.unprotected.length ? `no stop-loss on ${out.unprotected.map((b) => b.coin).join(", ")}` : null;
      out.unsettled = res.error ? [] : Object.keys(expecting).filter((c) => expecting[c].filled);
      out.overdue = overdue(expecting, Date.now());
      if (res.error) { out.stopSyncError = res.error; say(`stop check failed: ${res.error}`, { kind: "error" }); }
      if (out.unprotected.length) say(`no stop on ${out.unprotected.map((b) => b.coin).join(", ")}`, { kind: "error" });
    } else if (ctl.flatten && !out.skip && approved) {
      try {
        const n = await cancelAllStops({ info, exchange, owner: creds.owner, markets, keep: [...heldCoins(positions), ...Object.keys(expecting)], canCancel: () => readControl().live === true });
        if (n) say(`flatten: cancelled ${n} resting stop(s)`, { kind: "control" });
      } catch (e) { say(`flatten: cancelling stops failed: ${e.message}`, { kind: "error" }); }
    }
    out.blocks = book.blocks;
    saveBook();
    // Paper scoreboard. Decides only on a fresh signal, like the live bot. A failure never fails the cycle.
    try {
      const fresh = rawSignal && signalAge <= cfg.maxSignalAgeSec;
      const scores = fresh ? scoresFor(rawSignal, cfg.markets) : null;
      // Each smoothing length a variant uses, averaged the same way as the live decision.
      const scoreSets = fresh ? Object.fromEntries(paperHours(cfg).map((h) => [h, scoresFor(smoothSignal(rawSignal, h), cfg.markets)])) : null;
      // Trade-price range since the previous cycle, so a paper stop fires on a spike between cycles
      // as a real one does. Without it (first cycle, or the request failed) stops check the mid.
      let ranges = null;
      if (paper && snapAt - paper.lastTs < 3600e3) {
        const coins = paperCoins(paper).filter((c) => markets[c]);
        const candles = coins.length ? await minuteCandles(info, coins, paper.lastTs, snapAt) : {};
        ranges = Object.fromEntries(coins.map((c) => [c, candleRange(candles[c], paper.lastTs)]).filter(([, r]) => r));
      }
      const ctx = { ts: snapAt, mids: snap.mids, scores, cfg, equity: snap.equity, positions: snap.positions, trail: book.trail, markets, ranges, scoreSets, held: out.signalHeld };
      paper = paper ? stepPaper(paper, ctx) : initPaper(ctx);
      writeJson(PATHS.paper, paper);
      out.paper = paperSummary(paper);
    } catch (e) { out.paperError = e.message ?? String(e); console.error(`paper: ${out.paperError}`); }
    // Running P&L since the start point in data/pnl.json. A failure here never fails the cycle.
    try {
      const upnl = Object.values(snap.positions).reduce((n, p) => n + (p.upnl || 0), 0);
      out.pnl = await fetchPnl(info, creds.owner, { equity: snap.equity, upnl, unified: snap.mode === "unifiedAccount", asOf: snapAt });
    } catch (e) { out.pnlError = e.message ?? String(e); out.pnl = state.pnl ? { ...state.pnl, stale: true } : null; }
    if (ctl.flatten) {
      out.flattenResult = flattenResult({ skip: out.skip, positions, markets, settled, expecting, now: Date.now(), repeat: out.flattenRepeat });
      if (dropped && !out.flattenResult.waiting) dropped.later = laterRequest(out.flattenResult.msg, Date.now());
      attempt("saving the pause", () => updateFlatten(ctl, { paused: true, ...(out.flattenResult.waiting ? {} : { flatten: false, flattenAt: null }), ...(dropped ? { flattenDropped: dropped } : {}) })); out.paused = true;
      say(out.flattenResult.msg, { kind: out.flattenResult.ok ? "control" : "error" });
    }
    say(`cycle: equity $${snap.equity.toFixed(2)}, ${out.orders.length} order(s)${out.skip ? `, not sent: ${out.skip}` : ", sent"}`, { kind: "cycle", equity: snap.equity, orders: out.orders.length, skip: out.skip, live: ctl.live });
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
    if (creds.key) out.error = out.error.replaceAll(creds.key, "[REDACTED]");
    say(`cycle error: ${out.error}`, { kind: "error" });
  }
  out.durationMs = Date.now() - started;
  // Doubt about orders just sent, or about another coin, is a new problem: the short delays start again.
  const coins = cfg.stops.enabled ? [...new Set([...out.unprotected.map((b) => b.coin), ...Object.keys(expecting)])] : [];
  const doubt = out.stopSyncError || coins.length;
  const isNew = out.fills.some((f) => f.filled > 0 || f.unknown) || coins.some((c) => !troubled.includes(c));
  unsure = doubt ? (isNew ? 1 : unsure + 1) : out.error && unsure ? unsure + 1 : 0;
  if (doubt) troubled = [...new Set([...troubled, ...coins])]; else if (!unsure) troubled = [];
  out.unverified = unverified;
  if (reason !== "recheck") tradeAt = Date.now() + cfg.intervalSec * 1000;
  out.nextCycleAt = once ? null : Math.min(tradeAt, Date.now() + nextDelay(cfg.intervalSec * 1000, unsure));
  const prev = state;
  state = { ...state, ...out, day: out.day ?? state.day, dayStart: out.dayStart ?? state.dayStart, pnl: out.pnl ?? state.pnl ?? null };
  stored = attempt("saving state", () => writeJson(PATHS.state, state)) && saveBook();
  try { recordCycle(out); } catch (e) { console.error(`history: ${e.message}`); }
  tell();
  await alertsFor(prev, out, stopEvents).catch((e) => console.error(`alerts: ${e.message}`));
}

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { stopping = true; });

say(`treering bot started (${network}, owner ${creds.owner}, agent ${agent}, markets ${cfg.markets.join(" ")})`, { kind: "start" });
if (readControl().live) say("LIVE trading is ON", { kind: "control" });
// Announce starts, but at most once per 10 minutes so a crash loop doesn't flood Telegram.
if (alertsEnabled() && !once && Date.now() - (A.lastStart ?? 0) > 600_000) {
  A.lastStart = Date.now(); attempt("saving alert state", () => saveAlertState(A));
  await notify(`▶ Treering bot started (${network}, ${readControl().live ? "LIVE" : "dry-run"}, markets ${cfg.markets.join(" ")})`);
}
await cycle(once ? "once" : "startup");

let holdUntil = 0;
while (!once && !stopping) {
  await new Promise((r) => setTimeout(r, 1000));
  tell();
  const requested = readControl();
  const reason = cycleDue({ ctl: requested, now: Date.now(), nextCycleAt: state.nextCycleAt, tradeAt, holdUntil });
  if (!reason) continue;
  if (requested.runNow && (reason === "flatten" || reason === "manual")) attempt("clearing the request", () => acknowledgeRun(requested));
  await cycle(reason);
  // A request that is still pending (the cycle failed, or the flag could not be cleared) waits 10s.
  const left = readControl();
  holdUntil = left.flatten || left.runNow ? Date.now() + 10_000 : 0;
}
say("treering bot stopped", { kind: "stop" });
await telling;
if (!once) await notify("■ Treering bot stopped. Open positions keep their resting stop-losses.");
attempt("saving state", () => writeJson(PATHS.state, { ...state, pid: null, nextCycleAt: null }));
