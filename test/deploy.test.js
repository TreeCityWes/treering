// Runs deploy/system/treering-deploy in a throwaway directory, with npm, node, id and systemctl replaced by
// stubs. Needs Linux's flock. Skipped as root, so it never runs inside a real deploy.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const skip = process.platform !== "linux" || process.getuid() === 0 || spawnSync("flock", ["--version"]).status !== 0 ? "needs Linux with flock, not as root" : false;
const dirs = [], running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const until = async (ok, what) => { for (let i = 0; i < 200; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 25)); } assert.fail(`timed out: ${what}`); };

/** /opt/treering on v1 with its packages, and an origin with tags v1 to v3. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "treering-deploy-")), at = (...p) => join(dir, ...p);
  dirs.push(dir);
  const env = { PATH: `${at("bin")}:${process.env.PATH}`, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, env, stdio: "pipe" }).toString().trim();
  mkdirSync(at("bin")); mkdirSync(at("origin"));
  git(at("origin"), "init", "-q", "-b", "main");
  writeFileSync(at("origin", ".gitignore"), "node_modules\n");
  for (const v of ["v1", "v2", "v3"]) { writeFileSync(at("origin", "version"), v); git(at("origin"), "add", "."); git(at("origin"), "commit", "-qm", v); git(at("origin"), "tag", v); }
  git(dir, "clone", "-q", at("origin"), at("app"));
  git(at("app"), "checkout", "-q", "--detach", "v1");
  mkdirSync(at("app", "node_modules")); writeFileSync(at("app", "node_modules", "version"), "v1");

  // While hold-npm or hold-tests exists, that step waits.
  const hold = (step) => `touch "${at(`in-${step}`)}"; while [ -e "${at(`hold-${step}`)}" ]; do sleep 0.05; done; rm -f "${at(`in-${step}`)}"`;
  const stub = (name, body) => writeFileSync(at("bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub("id", "echo 0");
  stub("npm", `v="$(cat version)"; mkdir -p node_modules; ${hold("npm")}; echo "$v" >node_modules/version; [ ! -e "${at("fail-npm")}" ]`);
  stub("node", `[ "$1" = --test ] || { echo 0; exit 0; }\n${hold("tests")}; [ ! -e "${at("fail-tests")}" ]`);
  stub("systemctl", `echo "$1" >>"${at("systemctl.log")}"; [ "$1" != is-active ] || { cat "${at("state")}"; grep -qx active "${at("state")}"; }`);
  writeFileSync(at("state"), "active\n");

  const script = readFileSync(new URL("../deploy/system/treering-deploy", import.meta.url), "utf8").replaceAll("\r\n", "\n")
    .replaceAll("/opt/treering", at("app")).replaceAll("/var/log/treering-deploy", at("log")).replaceAll("/var/lib/treering", at("data")).replaceAll("/usr/bin/", `${at("bin")}/`);
  assert.doesNotMatch(script.replace(/^\s*#.*$/gm, "").replaceAll(dir, ""), /\/(opt|var|usr|etc|run)\//);
  writeFileSync(at("deploy"), script);
  const start = (ref) => {
    const p = spawn("/bin/sh", [at("deploy"), ref], { env, stdio: ["ignore", "pipe", "pipe"] });
    p.out = ""; running.push(p);
    for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { p.out += d; });
    p.done = new Promise((r) => p.on("exit", (code, sig) => setTimeout(() => r(sig ?? code), 50)));
    return p;
  };
  const read = (...p) => readFileSync(at(...p), "utf8").trim();
  return { start, fail: (step, on) => (on ? writeFileSync(at(`fail-${step}`), "") : rmSync(at(`fail-${step}`))), block: (step) => writeFileSync(at(`hold-${step}`), ""), release: (step) => rmSync(at(`hold-${step}`), { force: true }),
    reached: (step) => until(() => existsSync(at(`in-${step}`)), step), state: (s) => writeFileSync(at("state"), `${s}\n`),
    installed: () => [read("app", "version"), read("app", "node_modules", "version")],
    restarts: () => (existsSync(at("systemctl.log")) ? read("systemctl.log").split("\n").filter((x) => !x.startsWith("is-")) : []) };
}

test("a second deploy exits without changing anything, and the first one finishes", { skip, timeout: 20_000 }, async () => {
  for (const step of ["npm", "tests"]) {
    const d = setup();
    d.block(step);
    const a = d.start("v2");
    await d.reached(step);
    const b = d.start("v3");
    assert.equal(await b.done, 1);
    assert.match(b.out, /another treering-deploy is still running/);
    d.release(step);
    assert.equal(await a.done, 0, a.out);
    assert.deepEqual([d.installed(), d.restarts()], [["v2", "v2"], ["try-restart"]]);
  }
});

test("a deploy ended by kill -9 does not keep the lock", { skip, timeout: 20_000 }, async () => {
  const d = setup();
  d.block("tests");
  const a = d.start("v2");
  await d.reached("tests");
  a.kill("SIGKILL");
  assert.equal(await a.done, "SIGKILL");
  d.release("tests"); // so that the next deploy's own tests end
  const b = d.start("v3");
  assert.equal(await b.done, 0, b.out);
  assert.deepEqual(d.installed(), ["v3", "v3"]);
});

test("if npm outlives a killed deploy, the next one waits for it to end", { skip, timeout: 20_000 }, async () => {
  const d = setup();
  d.block("npm");
  const a = d.start("v2");
  await d.reached("npm");
  a.kill("SIGKILL");
  await a.done;
  const b = d.start("v3");
  assert.equal(await b.done, 1);
  assert.match(b.out, /or the npm of one that was killed/);
  d.release("npm");
  let c;
  for (let i = 0; i < 40; i++) { c = d.start("v3"); if ((await c.done) === 0) break; }
  assert.equal(await c.done, 0, c.out);
  assert.deepEqual(d.installed(), ["v3", "v3"]);
});

test("a step that fails goes back to the version before, without a restart, and frees the lock", { skip, timeout: 20_000 }, async () => {
  for (const step of ["npm", "tests"]) {
    const d = setup();
    d.fail(step, true);
    const a = d.start("v2");
    assert.equal(await a.done, 1);
    assert.match(a.out, /went back to/);
    assert.deepEqual([d.installed(), d.restarts()], [["v1", "v1"], []]);
    d.fail(step, false);
    assert.equal(await d.start("v3").done, 0);
    assert.deepEqual(d.installed(), ["v3", "v3"]);
  }
});

test("only a bot that is running is restarted", { skip, timeout: 20_000 }, async () => {
  for (const [state, restarts] of [["active", ["try-restart"]], ["activating", ["try-restart"]], ["inactive", []], ["failed", []], ["deactivating", []]]) {
    const d = setup();
    d.state(state);
    const p = d.start("v2");
    assert.equal(await p.done, 0, p.out);
    assert.deepEqual([d.installed(), d.restarts()], [["v2", "v2"], restarts], state);
    assert.match(p.out, restarts.length ? /restarted treering\.service/ : new RegExp(`is not running \\(${state}\\); not started`));
  }
});
