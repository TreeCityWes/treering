#!/usr/bin/env node
// Runs from a systemd timer, separate from the bot. Alerts once when the bot stops cycling
// (process gone or no completed cycle for 2 intervals + 2 min), and once when it recovers.
import { readState, readJson, writeJson } from "./control.js";
import { statfsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, DATA_DIR, DEFAULT_CONFIG } from "./config.js";
import { alertOnce, money } from "./alerts.js";

// The watchdog keeps its own state file. It used to share alerts.json with the bot, which loads that
// file once and rewrites it every cycle: a flag set here just before a bot start was picked up by
// the bot and written back after every clear, so the "cycling again" message repeated every run.
const WD_STATE = join(DATA_DIR, "watchdog.json");
const A = readJson(WD_STATE, {});
// A full disk must not stop the alerts themselves; the worst case is a repeated message.
const save = (s) => { try { writeJson(WD_STATE, s); } catch (e) { console.error(`watchdog state not saved: ${e.message}`); } };
const once = (key, active, raise, clear) => alertOnce(A, key, active, { raise, clear, save, now });

const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const now = Date.now();
// The bot does not start with settings it cannot read, so that needs an alert of its own.
let cfg = DEFAULT_CONFIG, cfgError = null;
try { cfg = loadConfig(); } catch (e) { cfgError = e.message; }
const s = readState();
const limit = (cfg.intervalSec * 2 + 120) * 1000;
const age = s?.ts ? now - s.ts : Infinity;
const down = !s || !alive(s.pid) || age > limit;
const reason = !s ? "no state file" : !alive(s.pid) ? "bot process is not running" : `no completed cycle for ${Math.round(age / 60000)} min`;

const held = Object.entries(s?.positions ?? {}).filter(([, p]) => Math.abs(p.szi) > 0);
await once("watchdogDown", down, () => [
  `🚨 Treering bot is DOWN: ${reason}.`,
  held.length ? `${held.length} open position(s); their stop-losses stay on the exchange, but nothing is rebalancing.` : "No open positions.",
  s?.equity != null ? `Last equity ${money(s.equity)}.` : "",
  "Check the bot service with systemctl status and its journal.",
].filter(Boolean).join("\n"), (since) => `✅ Treering bot is cycling again (was down ~${Math.round((now - since) / 60000)} min).`);
await once("configBad", !!cfgError, () => `⚠️ Treering's settings cannot be used: ${cfgError}. The bot will not start with them.`, () => "✅ Treering's settings are readable again.");

// Disk space: a full disk stops state/history writes. Alert at 85% used, all-clear below 80%.
let disk = "";
try {
  const st = statfsSync(DATA_DIR);
  const used = 1 - st.bavail / st.blocks, freeGb = (st.bavail * st.bsize) / 1e9;
  disk = ` · disk ${(used * 100).toFixed(0)}% used`;
  // Between 80% and 85% nothing changes, so the alert does not flap.
  if (used >= 0.85 || used < 0.8) await once("diskHigh", used >= 0.85,
    () => `💾 Disk is ${(used * 100).toFixed(0)}% full (${freeGb.toFixed(1)} GB free). The bot stops saving state and history if it fills up.`,
    () => `✅ Disk back to ${(used * 100).toFixed(0)}% used (${freeGb.toFixed(1)} GB free).`);
} catch (e) { disk = ` · disk check failed: ${e.message}`; }

console.log((down ? `DOWN: ${reason}` : `ok: last cycle ${Math.round(age / 1000)}s ago`) + (cfgError ? ` · bad settings: ${cfgError}` : "") + disk);
