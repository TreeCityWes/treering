// Telegram alerts. Reads TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID from .env.alerts (or the environment).
// Every send is best-effort: it never throws and never blocks trading for more than a few seconds.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT, DATA_DIR } from "./config.js";
import { readJson, writeJson } from "./control.js";
import { LOST_MS } from "./orders.js";

const ENV_FILE = process.env.TREERING_ALERTS_FILE ?? process.env.MOODRING_ALERTS_FILE ?? join(ROOT, ".env.alerts");
export const ALERT_STATE = join(DATA_DIR, "alerts.json");

function creds() {
  const env = { ...process.env };
  if (existsSync(ENV_FILE)) for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*"?([^"\s]*)"?\s*$/);
    if (m && !env[m[1]]) env[m[1]] = m[2];
  }
  const token = env.TELEGRAM_BOT_TOKEN, chat = env.TELEGRAM_CHAT_ID;
  return token && chat ? { token, chat } : null;
}

export const muted = () => (process.env.TREERING_ALERTS ?? process.env.MOODRING_ALERTS) === "off";
export const alertsEnabled = () => !!creds() && !muted();

/** Send one message. Returns true on success. */
export async function notify(text) {
  const c = creds();
  if (!c || muted()) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${c.token}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: c.chat, text: text.slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json().catch(() => ({}));
    if (!body.ok) console.error(`alert not delivered: ${body.description ?? res.status}`);
    return !!body.ok;
  } catch (e) {
    console.error(`alert not delivered: ${e.message}`);
    return false;
  }
}

/**
 * Alert once when a condition starts and once when it ends. A[key] is set or cleared only after the
 * message was delivered, so an alert that could not be sent is tried again on the next run.
 */
export async function alertOnce(A, key, active, { raise, clear, send = notify, save, now = Date.now() }) {
  if (active === !!A[key]) return;
  if (!(await send(active ? raise() : clear(A[key])))) return;
  if (active) A[key] = now; else delete A[key];
  save(A);
}

/** Small persisted memory so alerts fire on transitions, not every cycle. */
export const alertState = () => readJson(ALERT_STATE, {});
export const saveAlertState = (s) => writeJson(ALERT_STATE, s);

/**
 * Alerts about missing stops. A position whose stop could not be placed is reported every cycle while it
 * lasts; the rest on changes only. When the stops could not be checked at all, it says so at once if
 * this cycle sent orders, otherwise on the second failure in a row, and then every cycle for as long as a
 * position opened since the last good check may be without a stop (A.unconfirmed). Mutates A.
 */
export function stopAlerts(A, out, enabled) {
  const bare = out.unprotected ?? [], failed = out.error ?? out.stopSyncError;
  const opened = (out.fills ?? []).filter((f) => f.coin && (f.filled > 0 || f.unknown) && !/CLOSE|REDUCE|FLATTEN/.test(f.tag)).map((f) => f.coin);
  const unsure = failed ? [...new Set([...(A.unconfirmed ?? []), ...opened])] : out.unsettled ?? [];
  if (unsure.length) A.unconfirmed = unsure; else delete A.unconfirmed;
  const also = (named) => { const rest = unsure.filter((c) => !named.includes(c)); return rest.length ? ` A new position may have no stop either: ${rest.join(", ")}.` : ""; };
  if (!bare.length && A.bare && failed) return [`🛑 NO STOP-LOSS on ${A.bare} at the last check, and this check failed (${failed}).${also(A.bare.split(", "))} The bot keeps trying. Please check it.`];
  delete A.bare;
  if (out.error && !unsure.length) return [];
  if (bare.length) {
    A.stopsMissing = true; A.bare = bare.map((b) => b.coin).join(", ");
    return [`🛑 NO STOP-LOSS on ${bare.map((b) => b.coin).join(", ")}. ${bare.map((b) => `${b.coin}: ${b.past ? "the price is already past the stop level" : "could not be placed"}${b.error ? ` (${b.error})` : ""}`).join("; ")}.${also(bare.map((b) => b.coin))} The bot keeps trying and does not close the position itself. Please check it.`];
  }
  if (failed) {
    A.stopSyncFails = (A.stopSyncFails ?? 0) + 1;
    if (!out.fills?.length && !unsure.length && (A.stopSyncAlerted || A.stopSyncFails < 2)) return [];
    A.stopSyncAlerted = true;
    return [`${unsure.length ? "🛑" : "⚠️"} Could not check the stop-losses (${failed})${out.fills?.length ? " after sending orders" : ""}.${unsure.length ? ` A new position may have no stop yet: ${unsure.join(", ")}.` : ""} The bot keeps trying and opens nothing new until it can. ${unsure.length ? "Please check it." : ""}`.trim()];
  }
  const msgs = A.stopSyncAlerted ? ["✅ Stop-losses can be checked again"] : [];
  delete A.stopSyncFails; delete A.stopSyncAlerted;
  const held = out.held ?? Object.values(out.positions ?? {}).filter((p) => Math.abs(p.szi) > 0).length;
  const resting = (out.stops ?? []).filter((x) => x.status === "resting").length;
  const missing = held > 0 && enabled && resting < held;
  if (out.unsettled?.length && !out.flattenRepeat) msgs.push(`⚠️ The account does not show the new order on ${out.unsettled.join(", ")} yet, so its stop-loss may be missing or the wrong size. Nothing new is opened until it does; the bot keeps checking.${out.overdue?.length ? ` This has lasted over 5 minutes for ${out.overdue.join(", ")}. Please check the account. The bot carries on once the exchange's list of fills explains what the account shows; a restart does not change that (see "No new positions" in the README).` : ""}`);
  if (missing && !A.stopsMissing) { A.stopsMissing = true; msgs.push(`⚠️ Only ${resting}/${held} positions have a stop-loss resting on the exchange`); }
  else if (!missing && A.stopsMissing) { A.stopsMissing = false; msgs.push(`✅ All ${held} positions have resting stops again`); }
  return msgs;
}

/** Stop fills that could not be looked up: reported on the second failure in a row, then once when it works. */
export function fillAlerts(A, out) {
  if (out.error) return [];
  if (out.stopFillsError) {
    A.fillFails = (A.fillFails ?? 0) + 1;
    return A.fillFails === 2 ? [`⚠️ Could not check whether a stop-loss has filled (${out.stopFillsError}). The bot opens nothing new until it can; closing orders and stop-losses carry on.`] : [];
  }
  const told = A.fillFails >= 2;
  delete A.fillFails;
  return told ? ["✅ Stop-loss fills can be checked again"] : [];
}

/** A time as "2026-11-10 06:01 UTC", or null when it is missing or not a usable time. */
const utc = (t) => (typeof t === "number" && t > 0 && Number.isFinite(+new Date(t)) ? `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC` : null);

/**
 * A dropped flatten request that still has to be reported, kept in control.json as `flattenDropped`:
 * { asked, at: when it was dropped, earlier: `asked` of older ones not reported yet, later: what became of a newer request }.
 */
export const droppedRequest = (asked, at, before) => ({ asked: asked ?? null, at, earlier: before ? [...before.earlier, before.asked].slice(-5) : [] });

/** The saved notice, or null when there is none or it is not usable. */
export function savedDrop(x) {
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  return { asked: x.asked ?? null, at: x.at ?? null, earlier: Array.isArray(x.earlier) ? x.earlier.slice(-5) : [], ...(typeof x.later === "string" ? { later: x.later } : {}) };
}

export const laterRequest = (msg, now) => `A newer request ended at ${utc(now)}: ${msg}.`;

/** The report on it. It may go out much later, so it carries the times and says how things stand now. */
export function droppedText(d, { paused, waiting = false }) {
  const at = utc(d.at), asked = utc(d.asked);
  return [
    `flatten request dropped${at ? ` at ${at}` : ""}: ${asked ? `it was made at ${asked}, over ${LOST_MS / 60_000} minutes before` : "it is not known when it was made"}.`,
    d.earlier.length ? `Dropped before that: ${d.earlier.map((t) => utc(t) ?? "one made at an unknown time").join(", ")}.` : "",
    `Nothing more was closed for it, so positions may ${d.later ? "have stayed open" : "still be open"}.`,
    d.later ?? "",
    waiting ? "Another flatten request is waiting now." : `${paused ? "The bot is paused." : "The bot paused then, and has been resumed since."} Check the account, and request flatten again if you still want it.`,
  ].filter(Boolean).join(" ");
}

/**
 * Cycle-error alerts. One failed cycle (usually a single API timeout) is not reported: the first
 * alert goes out on the second failure in a row, another at six (~30 min), and "recovered" only
 * follows an alert that was sent. Mutates the alert state A; returns the messages to send.
 */
export function errorAlerts(A, out) {
  const msgs = [];
  if (out.error) {
    A.errorSince ??= out.ts;
    A.errorCount = (A.errorCount ?? 0) + 1;
    if (A.errorCount === 2) msgs.push(`⚠️ Cycle error, 2 cycles in a row: ${out.error}`);
    else if (A.errorCount === 6) msgs.push(`⚠️ Still failing after 6 cycles (~${Math.round((out.ts - A.errorSince) / 60_000)} min): ${out.error}`);
  } else if (A.errorSince) {
    if (A.errorCount >= 2) msgs.push(`✅ Recovered after ${A.errorCount} failed cycles`);
    delete A.errorSince; delete A.errorCount;
  }
  return msgs;
}

const HELD_CLEAR_MS = 6 * 3600_000;
/**
 * One message when a coin starts being held for unusable signal data, and one once it has not been held
 * for six hours. A coin that keeps switching is therefore reported once. Mutates A.
 */
export function heldAlerts(A, held, now = Date.now()) {
  const seen = { ...A.heldSeen }, fresh = held.filter((c) => !seen[c]).sort(), msgs = [];
  for (const c of held) seen[c] = now;
  if (fresh.length) msgs.push(`⚠️ Unusable signal data for ${fresh.join(", ")}. Positions there are held and keep their stop-losses until the data is valid again.`);
  const clear = Object.keys(seen).filter((c) => now - seen[c] >= HELD_CLEAR_MS).sort();
  for (const c of clear) delete seen[c];
  if (clear.length) msgs.push(`✅ Signal data for ${clear.join(", ")} is valid again`);
  A.heldSeen = seen;
  return msgs;
}

export const money = (n, sign = false) => (n == null || !Number.isFinite(n) ? "—" : `${n < 0 ? "-" : sign && n > 0 ? "+" : ""}$${Math.abs(n).toFixed(2)}`);
