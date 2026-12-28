// Tiny file-based control channel between the bot service, the TUI and `node src/ctl.js`.
import { readFileSync, writeFileSync, renameSync, chmodSync, existsSync, appendFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { PATHS, FILE_MODE, ensureDataDir } from "./config.js";
import { mkdirSync, rmdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const DEFAULT_CONTROL = { paused: false, live: false, flatten: false, runNow: false };

export function writeJson(path, value) {
  ensureDataDir();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: FILE_MODE });
  // The create mode is cut by the umask; a shared data dir needs the group bits whatever the writer's umask is.
  if (FILE_MODE !== 0o600) chmodSync(tmp, FILE_MODE);
  renameSync(tmp, path);
}

export function readJson(path, fallback) {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback; } catch { return fallback; }
}

/** Run a write that must not stop the bot. Returns false (and logs to the console) when it fails. */
export function attempt(what, fn) {
  try { fn(); return true; } catch (e) { console.error(`${what} failed: ${e.message}`); return false; }
}

export const readControl = () => ({ ...DEFAULT_CONTROL, ...readJson(PATHS.control, {}) });
const lock = PATHS.control + ".lock";
const waitCell = new Int32Array(new SharedArrayBuffer(4));

// Serialize the read as well as the rename across the bot, CLI and dashboard.
// Never steal a lock from a stalled writer. A crash leaves trading inhibited.
export function updateControl(patch) {
  ensureDataDir();
  for (let i = 0; ; i++) {
    try { mkdirSync(lock); break; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (i >= 50) throw new Error("Control busy. Command not saved. Check control.json.lock.");
      Atomics.wait(waitCell, 0, 0, 5);
    }
  }
  try {
    const current = { ...DEFAULT_CONTROL };
    try { Object.assign(current, JSON.parse(readFileSync(PATHS.control, "utf8"))); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
    const change = typeof patch === "function" ? patch(current) : patch;
    if (!change) return current;
    const next = { ...current, ...change };
    if (change.runNow === true) next.runId = randomUUID();
    if (change.flatten === true && !change.flattenId) next.flattenId = randomUUID();
    if (change.flatten === false) next.flattenId = null;
    writeJson(PATHS.control, next);
    return next;
  } finally { rmdirSync(lock); }
}

const sameFlatten = (a, b) => a.flatten === b.flatten &&
  a.flattenId === b.flattenId && isDeepStrictEqual(a.flattenAt, b.flattenAt);
export const updateFlatten = (seen, patch) =>
  updateControl(current => sameFlatten(current, seen) ? patch : null);
export const acknowledgeRun = seen => updateControl(current =>
  current.runNow && current.runId === seen.runId ? { runNow: false } : null);

// Revalidate immediately before dispatch, after all awaited planning work.
export function dispatchAllowed(seen) {
  const current = readControl();
  return !existsSync(lock) && current.live === true && sameFlatten(current, seen) &&
    (current.flatten || !current.paused);
}
/** Ask the bot to flatten. The time goes with it: a request is only good for a few minutes (flattenStale). */
export const requestFlatten = () => updateControl({ flatten: true, flattenAt: Date.now() });
export const readState = () => readJson(PATHS.state, null);

export function logEvent(event) {
  const line = { ts: Date.now(), ...event };
  // Called between sending orders and placing stops, so it must never throw (a full disk, say).
  attempt("event log", () => { ensureDataDir(); appendFileSync(PATHS.log, JSON.stringify(line) + "\n", { mode: FILE_MODE }); });
  return line;
}

/** Last n events without reading the whole log. */
export function tailEvents(n = 30) {
  if (!existsSync(PATHS.log)) return [];
  const size = statSync(PATHS.log).size, len = Math.min(size, 64 * 1024);
  const buf = Buffer.alloc(len), fd = openSync(PATHS.log, "r");
  try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
  return buf.toString("utf8").split("\n").filter(Boolean).slice(-n).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}
