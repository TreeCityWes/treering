import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const dir = mkdtempSync(join(tmpdir(), "treering-controls-"));
process.env.TREERING_DATA_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));
const { updateControl, readControl, requestFlatten, updateFlatten, acknowledgeRun, dispatchAllowed } =
  await import("../src/control.js");

test("pending cycle cannot send after a pause, live-off, or new flatten", () => {
  const seen = updateControl({ live: true, paused: false });
  assert.ok(dispatchAllowed(seen));
  updateControl({ paused: true });
  assert.ok(!dispatchAllowed(seen));
  updateControl({ paused: false, live: false });
  assert.ok(!dispatchAllowed(seen));
  updateControl({ live: true });
  requestFlatten();
  assert.ok(!dispatchAllowed(seen));
});

test("acknowledgements only consume the observed command, even at the same timestamp", () => {
  const first = updateControl({ flatten: true, flattenAt: 10, runNow: true });
  const second = updateControl({ flatten: true, flattenAt: 10, runNow: true });
  assert.ok(!dispatchAllowed(first));
  acknowledgeRun(first);
  updateFlatten(first, { flatten: false, flattenAt: null });
  assert.deepEqual(readControl(), second);
  acknowledgeRun(second);
  updateFlatten(second, { flatten: false, flattenAt: null });
  assert.equal(readControl().flatten, false);
  assert.equal(readControl().runNow, false);
});

test("independent control writers preserve each other's updates", async () => {
  const url = new URL("../src/control.js", import.meta.url).href;
  await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e",
      `import {updateControl} from "${url}"; updateControl({field${i}:true})`]);
    p.on("error", reject);
    p.on("close", code => code === 0 ? resolve() : reject(new Error("writer failed")));
  })));
  const ctl = readControl();
  for (let i = 0; i < 6; i++) assert.equal(ctl["field" + i], true);
});

test("a stalled writer or corrupt controls inhibit dispatch", () => {
  const seen = updateControl({ live: true, paused: false });
  const path = join(dir, "control.json");
  mkdirSync(path + ".lock");
  assert.ok(!dispatchAllowed(seen));
  rmdirSync(path + ".lock");
  writeFileSync(path, "{");
  assert.ok(!dispatchAllowed(seen));
  assert.throws(() => updateControl({ paused: false }), SyntaxError);
});
