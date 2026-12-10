/**
 * CLI 層額度測試：PATH 最前面放假 codex（Windows codex.cmd／Unix sh），讓 readQuota 的 `codex app-server` 走 stdio JSON-RPC 拿到假快照。
 * 快照：primary 97% 重置已過（1 小時前）、secondary 重置未到（FAKE_CODEX_SECONDARY 指定用量）。
 * 執行：node --test plugins/codex-dispatch/test/*.test.mjs
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const DISPATCH = fileURLToPath(new URL("../scripts/dispatch.mjs", import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "cd-quota-cli-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const FAKE_CODEX_JS = `const now = Math.floor(Date.now() / 1000);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.id === 0) out({ id: 0, result: {} });
  if (m.id === 1) out({ id: 1, result: { rateLimits: { planType: "plus", rateLimitReachedType: null, spendControlReached: null,
    primary: { usedPercent: 97, windowDurationMins: 300, resetsAt: now - 3600 },
    secondary: { usedPercent: Number(process.env.FAKE_CODEX_SECONDARY), windowDurationMins: 10080, resetsAt: now + 86400 } } } });
});`;

const bin = path.join(TMP, "bin");
fs.mkdirSync(bin);
fs.writeFileSync(path.join(TMP, "fake-codex.js"), FAKE_CODEX_JS);
if (process.platform === "win32") {
  fs.writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "${path.join(TMP, "fake-codex.js")}" %*\r\n`);
} else {
  fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(TMP, "fake-codex.js")}" "$@"\n`);
  fs.chmodSync(path.join(bin, "codex"), 0o755);
}
// 假官方 plugin：companion 一律失敗（給 rescue 走 runWithPolicy 的失敗後 re-check）
const install = path.join(TMP, "codex-plugin");
fs.mkdirSync(path.join(install, "scripts"), { recursive: true });
fs.writeFileSync(path.join(install, "scripts", "codex-companion.mjs"), `process.stderr.write("fake companion boom\\n"); process.exit(1);\n`);
fs.mkdirSync(path.join(TMP, "claude-config", "plugins"), { recursive: true });
fs.writeFileSync(path.join(TMP, "claude-config", "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "codex@openai-codex": [{ installPath: install, version: "9.9.9" }] } }));
const proj = path.join(TMP, "proj");
fs.mkdirSync(proj);
spawnSync("git", ["init", "-q"], { cwd: proj, windowsHide: true });

function dispatch(args, secondary) {
  const PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  const env = { ...process.env, PATH, Path: PATH, CLAUDE_PROJECT_DIR: "", CLAUDE_CONFIG_DIR: path.join(TMP, "claude-config"), FAKE_CODEX_SECONDARY: String(secondary) };
  const r = spawnSync(process.execPath, [DISPATCH, ...args, "--json"], { cwd: proj, encoding: "utf8", windowsHide: true, env, timeout: 60_000 });
  return { ...r, json: JSON.parse(r.stdout) };
}

test("quota --json：primary 過期、secondary live 96% → exhausted，quota 帶 staleWindows 與 blockedBy（secondary）", () => {
  const r = dispatch(["quota"], 96);
  assert.equal(r.json.quota.status, "exhausted", r.stdout);
  assert.deepEqual(r.json.quota.staleWindows, ["primary"]);
  assert.equal(r.json.quota.blockedBy.window, "secondary");
  assert.equal(r.json.quota.blockedBy.usedPercent, 96);
  assert.equal(r.json.quota.blockedBy.resetsAt, r.json.quota.secondary.resetsAt);
});

test("rescue：閘門因 primary 過期放行；送失敗後 re-check 不套用過期豁免 → reason=quota、blockedBy primary", () => {
  const r = dispatch(["rescue", "--retries", "0", "do thing"], 10);
  assert.equal(r.json.ok, false, r.stdout);
  assert.equal(r.json.reason, "quota", r.stdout);
  assert.match(r.json.error, /原始錯誤：.*fake companion boom/); // 有真的送出（閘門沒擋）
  assert.equal(r.json.quota.blockedBy.window, "primary");
  assert.deepEqual(r.json.quota.staleWindows, ["primary"]);
});
