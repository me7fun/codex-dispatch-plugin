/**
 * 送審後關掉 worktree／子 repo 的常駐 broker（官方 companion 的 app-server-broker）。
 * 單元：shutdownBroker 只在確認端點關掉後才清官方紀錄；有官方 job 在跑不關；逾時放手不卡住；lease 判斷。
 * 整合：只在「對話所在目錄以外」送審時處理 broker。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { shutdownBroker } from "../scripts/lib/companion.mjs";

const DISPATCH = fileURLToPath(new URL("../scripts/dispatch.mjs", import.meta.url));
const TMP = [];
const tmpDir = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP.push(d);
  return d;
};
after(() => {
  for (const d of TMP) fs.rmSync(d, { recursive: true, force: true });
});
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", windowsHide: true });

// ---------- 單元（真的 unix socket 當 broker 端點）----------

import net from "node:net";
import { acquireLease, releaseLease, otherLeasesActive } from "../scripts/lib/companion.mjs";

const SCRIPT = path.join(os.tmpdir(), "x", "scripts", "codex-companion.mjs");

/** 假官方 lib：broker 紀錄指向 endpoint；jobs 給官方 state.mjs 用 */
function fakeLibs({ endpoint = null, jobs = [] } = {}) {
  const log = [];
  const mods = {
    "broker-lifecycle.mjs": {
      loadBrokerSession: (cwd) => (log.push(["load", cwd]), endpoint ? { endpoint, pid: 42 } : null),
      teardownBrokerSession: (s) => log.push(["teardown", s.pid, s.killProcess]),
      clearBrokerSession: (cwd) => log.push(["clear", cwd])
    },
    "state.mjs": { loadState: () => ({ jobs }) }
  };
  return { log, importModule: async (file) => mods[path.basename(file)] ?? null };
}

/** 起一個 unix socket 伺服器當 broker。mode：ok＝收到 shutdown 回覆並關掉；mute＝收連線但不回；ignore＝回覆但不關 */
function fakeBroker(mode) {
  const sock = path.join(tmpDir("cd-br-sock-"), "b.sock");
  const sockets = new Set();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("data", () => {
      if (mode === "mute") return;
      s.write(JSON.stringify({ id: 1, result: {} }) + "\n");
      if (mode === "ok") {
        s.end();
        server.close();
      }
    });
  });
  const ready = new Promise((r) => server.listen(sock, r));
  const close = () =>
    new Promise((r) => {
      for (const s of sockets) s.destroy();
      server.close(() => r());
    });
  return { endpoint: `unix:${sock}`, ready, close };
}

test("沒有 broker 紀錄：什麼都不做", async () => {
  const f = fakeLibs();
  const r = await shutdownBroker({ cwd: "/w", scriptPath: SCRIPT, importModule: f.importModule });
  assert.equal(r.reason, "no-broker");
  assert.deepEqual(f.log.map((x) => x[0]), ["load"]);
});

test("broker 收到關閉就結束：清掉官方紀錄，不殺 PID", async () => {
  const b = fakeBroker("ok");
  await b.ready;
  const f = fakeLibs({ endpoint: b.endpoint });
  const r = await shutdownBroker({ cwd: "/w", scriptPath: SCRIPT, importModule: f.importModule });
  assert.equal(r.stopped, true, JSON.stringify(r));
  assert.deepEqual(f.log, [["load", "/w"], ["teardown", null, null], ["clear", "/w"]]);
});

test("broker 回覆了但沒結束：保留官方紀錄", async () => {
  const b = fakeBroker("ignore");
  await b.ready;
  const f = fakeLibs({ endpoint: b.endpoint });
  const r = await shutdownBroker({ cwd: "/w", scriptPath: SCRIPT, importModule: f.importModule });
  await b.close();
  assert.equal(r.reason, "still-alive");
  assert.ok(!f.log.some((x) => x[0] === "clear"));
});

test("broker 收了連線卻不回：逾時就放手，不讓行程卡住", async () => {
  const b = fakeBroker("mute");
  await b.ready;
  const f = fakeLibs({ endpoint: b.endpoint });
  const t0 = Date.now();
  const r = await shutdownBroker({ cwd: "/w", scriptPath: SCRIPT, importModule: f.importModule, timeoutMs: 300 });
  assert.equal(r.reason, "timeout");
  assert.ok(Date.now() - t0 < 2000);
  assert.ok(!f.log.some((x) => x[0] === "clear"));
  await b.close(); // 我們的連線已 destroy，伺服器才關得掉
});

test("端點已經不在（broker 早就結束）：只清紀錄，回 stale-record", async () => {
  const f = fakeLibs({ endpoint: `unix:${path.join(tmpDir("cd-br-gone-"), "none.sock")}` });
  const r = await shutdownBroker({ cwd: "/w", scriptPath: SCRIPT, importModule: f.importModule });
  assert.equal(r.reason, "stale-record");
  assert.ok(f.log.some((x) => x[0] === "clear"));
});

test("官方有排隊中／執行中的 job：不關", async () => {
  for (const status of ["queued", "running"]) {
    const f = fakeLibs({ endpoint: "unix:/nonexistent", jobs: [{ id: "j", status }] });
    const r = await shutdownBroker({ cwd: "/w", scriptPath: SCRIPT, importModule: f.importModule });
    assert.equal(r.reason, "jobs-active");
    assert.ok(!f.log.some((x) => x[0] === "clear"));
  }
});

test("介面不符、官方版本沒有 lib：回結果物件、不丟例外", async () => {
  const r1 = await shutdownBroker({ cwd: "/w", scriptPath: SCRIPT, importModule: async () => ({}) });
  assert.equal(r1.reason, "api-mismatch");
  const r2 = await shutdownBroker({ cwd: "/w", scriptPath: path.join(tmpDir("cd-br-none-"), "scripts", "codex-companion.mjs") });
  assert.equal(r2.reason, "no-lifecycle-lib");
});

test("lease：只有自己時沒有別人；別的活行程的 lease 算有人；死掉的 lease 被清掉", () => {
  const root = tmpDir("cd-br-lease-");
  const mine = acquireLease(root);
  assert.equal(otherLeasesActive(root, mine), false);
  const dir = path.dirname(mine);
  const alive = path.join(dir, `${process.ppid}-aaaa`);
  fs.writeFileSync(alive, "x");
  assert.equal(otherLeasesActive(root, mine), true);
  fs.unlinkSync(alive);
  const dead = path.join(dir, "999999999-bbbb");
  fs.writeFileSync(dead, "x");
  assert.equal(otherLeasesActive(root, mine), false);
  assert.equal(fs.existsSync(dead), false);
  releaseLease(mine);
  assert.equal(fs.existsSync(mine), false);
});

// ---------- 整合：dispatch review ----------

const FAKE_COMPANION = `
import fs from "node:fs";
const body = { verdict: "approve", summary: "fake", findings: [], next_steps: [] };
process.stdout.write(JSON.stringify({ target: { mode: "working-tree", label: "wt" }, codex: { status: 0, stdout: "", stderr: "" }, result: body }));
`;
// 假官方 lib：每個 cwd 都「有」一個 broker 紀錄（端點不存在＝早就結束）；呼叫寫進 $FAKE_BROKER_LOG
const FAKE_LIFECYCLE = `
import fs from "node:fs";
const log = (x) => fs.appendFileSync(process.env.FAKE_BROKER_LOG, JSON.stringify(x) + "\\n");
export function loadBrokerSession(cwd) { log(["load", cwd]); return { endpoint: "unix:" + process.env.FAKE_BROKER_LOG + ".nosock", pid: 1 }; }
export function teardownBrokerSession() { log(["teardown"]); }
export function clearBrokerSession(cwd) { log(["clear", cwd]); }
`;

function setup({ sessionDir } = {}) {
  const side = tmpDir("cd-br-side-");
  const plugin = path.join(side, "fake-plugin");
  fs.mkdirSync(path.join(plugin, "scripts", "lib"), { recursive: true });
  fs.writeFileSync(path.join(plugin, "scripts", "codex-companion.mjs"), FAKE_COMPANION);
  fs.writeFileSync(path.join(plugin, "scripts", "lib", "broker-lifecycle.mjs"), FAKE_LIFECYCLE);
  fs.mkdirSync(path.join(side, "claude-config", "plugins"), { recursive: true });
  fs.writeFileSync(
    path.join(side, "claude-config", "plugins", "installed_plugins.json"),
    JSON.stringify({ plugins: { "codex@openai-codex": [{ installPath: plugin, version: "9.9.9" }] } })
  );
  fs.mkdirSync(path.join(side, "codex-home"));
  fs.mkdirSync(path.join(side, "bin"));
  fs.writeFileSync(path.join(side, "bin", "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(side, "bin", "codex.cmd"), "@exit /b 1\r\n");

  const main = tmpDir("cd-br-main-");
  assert.equal(git(main, "-c", "init.defaultBranch=main", "init", "-q").status, 0);
  fs.mkdirSync(path.join(main, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(main, ".claude", "codex-dispatch.config.json"), "{}");
  fs.writeFileSync(path.join(main, ".gitignore"), ".claude/state/\n.claude/worktrees/\n");
  fs.writeFileSync(path.join(main, "a.txt"), "v1\n");
  assert.equal(git(main, "add", "-A").status, 0);
  assert.equal(git(main, "commit", "-qm", "init").status, 0);
  const wt = path.join(main, ".claude", "worktrees", "w1");
  assert.equal(git(main, "worktree", "add", "-q", "-b", "w1", wt).status, 0);
  const brokerLog = path.join(side, "broker.jsonl");
  const PATH = [path.join(side, "bin"), process.env.PATH].join(path.delimiter);
  const env = {
    ...process.env,
    PATH,
    Path: PATH,
    CLAUDE_PROJECT_DIR: sessionDir === "wt" ? wt : main,
    CLAUDE_CONFIG_DIR: path.join(side, "claude-config"),
    CODEX_HOME: path.join(side, "codex-home"),
    FAKE_BROKER_LOG: brokerLog
  };
  const review = (cwd) => {
    fs.appendFileSync(path.join(cwd, "a.txt"), "change\n");
    const r = spawnSync(process.execPath, [DISPATCH, "review", "--json"], { cwd, encoding: "utf8", windowsHide: true, env });
    let json = null;
    try {
      json = JSON.parse(r.stdout);
    } catch {
      json = null;
    }
    return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
  };
  const log = () => (fs.existsSync(brokerLog) ? fs.readFileSync(brokerLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { main, wt, review, log };
}

const canon = (p) => fs.realpathSync.native(p).replace(/\\/g, "/").toLowerCase();

test("對話開在主 checkout、在主 checkout 送審：不動 broker（留給官方對話結束時關）", () => {
  const s = setup();
  const r = s.review(s.main);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  assert.deepEqual(s.log(), []);
  assert.equal(r.json.broker, undefined);
});

test("對話開在主 checkout、在 worktree 送審：送完就處理那個 worktree 的 broker 紀錄", () => {
  const s = setup();
  const r = s.review(s.wt);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  const log = s.log();
  assert.deepEqual(log.map((x) => x[0]), ["load", "teardown", "clear"]);
  assert.equal(canon(log[0][1]), canon(s.wt));
  assert.equal(r.json.broker.reason, "stale-record");
});

test("對話本身開在 worktree、在同一個 worktree 送審：不動（那是官方會關的）", () => {
  const s = setup({ sessionDir: "wt" });
  const r = s.review(s.wt);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(s.log(), []);
});
