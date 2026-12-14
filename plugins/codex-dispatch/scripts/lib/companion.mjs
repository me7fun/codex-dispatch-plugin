/**
 * 官方 codex-plugin-cc（codex@openai-codex）定位與呼叫。
 * 官方 plugin 是執行期依賴：從 installed_plugins.json 找 installPath，直接執行其 scripts/codex-companion.mjs。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import net from "node:net";
import os from "node:os";
import crypto from "node:crypto";
import { claudeConfigDir } from "./paths.mjs";

export const OFFICIAL_PLUGIN_KEY = "codex@openai-codex";
const COMPANION_REL = path.join("scripts", "codex-companion.mjs");

function semverParts(v) {
  const m = String(v || "0").match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

export function compareSemver(a, b) {
  const pa = semverParts(a);
  const pb = semverParts(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/** @returns {{ok:boolean, installPath?:string, version?:string, scriptPath?:string, candidates:number, error?:string}} */
export function resolveCompanion() {
  const file = path.join(claudeConfigDir(), "plugins", "installed_plugins.json");
  if (!fs.existsSync(file)) {
    return { ok: false, candidates: 0, error: `找不到 ${file}；請先安裝官方 plugin：/plugin marketplace add openai/codex-plugin-cc → /plugin install codex@openai-codex` };
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return { ok: false, candidates: 0, error: `無法解析 ${file}：${err.message}` };
  }
  const entries = Array.isArray(data?.plugins?.[OFFICIAL_PLUGIN_KEY]) ? data.plugins[OFFICIAL_PLUGIN_KEY] : [];
  const valid = entries
    .filter((e) => e && typeof e.installPath === "string")
    .map((e) => ({ ...e, scriptPath: path.join(e.installPath, COMPANION_REL) }))
    .filter((e) => fs.existsSync(e.scriptPath))
    .sort((a, b) => compareSemver(b.version, a.version));
  if (valid.length === 0) {
    return {
      ok: false,
      candidates: entries.length,
      error: entries.length
        ? `installed_plugins.json 有 ${entries.length} 筆 ${OFFICIAL_PLUGIN_KEY}，但 installPath 下都找不到 ${COMPANION_REL}；請重新安裝官方 plugin`
        : `尚未安裝官方 plugin ${OFFICIAL_PLUGIN_KEY}：/plugin marketplace add openai/codex-plugin-cc → /plugin install codex@openai-codex`
    };
  }
  const pick = valid[0];
  return { ok: true, installPath: pick.installPath, version: pick.version, scriptPath: pick.scriptPath, candidates: entries.length };
}

/**
 * 前景執行 companion。回 {status, stdout, stderr, timedOut, error}。
 * 一律前景：--wait/--background 對直接呼叫無意義。
 */
export function runCompanion(args, { cwd, timeoutMs = 15 * 60 * 1000, scriptPath } = {}) {
  const resolved = scriptPath ? { ok: true, scriptPath } : resolveCompanion();
  if (!resolved.ok) return { status: null, stdout: "", stderr: "", timedOut: false, error: resolved.error };
  const r = spawnSync(process.execPath, [resolved.scriptPath, ...args], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, "--no-deprecation"].filter(Boolean).join(" ") }
  });
  const timedOut = Boolean(r.error && r.error.code === "ETIMEDOUT");
  return {
    status: r.status,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    timedOut,
    error: r.error ? (timedOut ? `companion 逾時（${Math.round(timeoutMs / 1000)}s）` : r.error.message) : null
  };
}

/** 寬鬆 JSON：先整段 parse，失敗則取第一個 { 到最後一個 } 再試。 */
export function parseJsonLoose(text) {
  if (typeof text !== "string") return null;
  const t = text.trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    /* fallthrough */
  }
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      /* fallthrough */
    }
  }
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try {
      return JSON.parse(t.slice(a, b + 1));
    } catch {
      return null;
    }
  }
  return null;
}

export function tailLines(text, n = 8) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/DeprecationWarning|trace-deprecation/.test(l))
    .slice(-n)
    .join("\n");
}

/**
 * 關掉官方 plugin 為 cwd 開的常駐 broker（scripts/app-server-broker.mjs）。
 *
 * 背景：官方 companion 第一次在某個目錄執行時，會為那個目錄起一個 detached 的 broker 行程留著重用，
 * 只在 Claude Code 對話結束時（SessionEnd hook）關掉「對話所在目錄」那一個。我們在 worktree／子 repo
 * 送審時 cwd 是那個目錄，broker 就沒人關：每個 worktree 留一個 node 行程，worktree 刪了資料夾也刪不掉。
 *
 * 只用官方 lib 的介面讀寫紀錄（broker-lifecycle.mjs、broker-endpoint.mjs、state.mjs）；連線自己做、每一步都有逾時，
 * 不會讓 dispatch 卡住。下列情況不關：官方有排隊中／執行中的 job 在用這個目錄（關了會把它的回合切掉）、
 * 還有別的 dispatch 在同一個目錄送審（lease）、找不到官方介面。
 * 送出關閉後確認端點真的不再接受連線，才清掉官方的紀錄檔；沒關成就保留紀錄。不按 PID 殺行程。
 * fail-soft：任何錯誤都回結果物件，不丟例外。
 *
 * @returns {Promise<{stopped:boolean, reason?:string, pid?:number|null, error?:string}>}
 */
export async function shutdownBroker({ cwd, scriptPath, timeoutMs = 2000, importModule, connect } = {}) {
  try {
    if (!cwd || !scriptPath) return { stopped: false, reason: "no-target" };
    const libDir = path.join(path.dirname(scriptPath), "lib");
    const load = async (name) => {
      const file = path.join(libDir, name);
      if (importModule) return importModule(file);
      if (!fs.existsSync(file)) return null;
      return import(pathToFileURL(file).href);
    };
    const life = await load("broker-lifecycle.mjs");
    if (!life) return { stopped: false, reason: "no-lifecycle-lib" };
    if (typeof life.loadBrokerSession !== "function" || typeof life.clearBrokerSession !== "function") {
      return { stopped: false, reason: "api-mismatch" };
    }
    const session = life.loadBrokerSession(cwd);
    if (!session || !session.endpoint) return { stopped: false, reason: "no-broker" };

    // 官方的 job 還在排隊或執行：不關
    const state = await load("state.mjs").catch(() => null);
    if (state && typeof state.loadState === "function") {
      const jobs = state.loadState(cwd)?.jobs ?? [];
      if (jobs.some((j) => j && (j.status === "queued" || j.status === "running"))) {
        return { stopped: false, reason: "jobs-active", pid: session.pid ?? null };
      }
    }

    const endpointLib = await load("broker-endpoint.mjs").catch(() => null);
    const target = parseEndpoint(session.endpoint, endpointLib);
    if (!target) return { stopped: false, reason: "api-mismatch" };
    const open = connect ?? ((t) => net.createConnection({ path: t.path }));

    const sent = await sendShutdown(open, target, timeoutMs);
    if (sent === "refused") {
      // 端點已經不在（broker 早就結束）：只是紀錄沒清
      clearRecord(life, session, cwd);
      return { stopped: false, reason: "stale-record", pid: session.pid ?? null };
    }
    if (sent === "timeout") return { stopped: false, reason: "timeout", pid: session.pid ?? null };

    // 關閉是非同步的：給它一點時間，確認端點已不接受連線
    const deadline = Date.now() + 1500;
    let alive = true;
    while (Date.now() < deadline) {
      alive = await probe(open, target, 200);
      if (!alive) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (alive) return { stopped: false, reason: "still-alive", pid: session.pid ?? null };
    clearRecord(life, session, cwd);
    return { stopped: true, pid: session.pid ?? null };
  } catch (err) {
    return { stopped: false, reason: "error", error: String(err && err.message ? err.message : err) };
  }
}

function parseEndpoint(endpoint, endpointLib) {
  try {
    if (endpointLib && typeof endpointLib.parseBrokerEndpoint === "function") return endpointLib.parseBrokerEndpoint(endpoint);
  } catch {
    return null;
  }
  const m = /^(pipe|unix):(.+)$/.exec(String(endpoint));
  return m ? { kind: m[1], path: m[2] } : null;
}

function clearRecord(life, session, cwd) {
  try {
    if (typeof life.teardownBrokerSession === "function") {
      life.teardownBrokerSession({
        endpoint: session.endpoint ?? null,
        pidFile: session.pidFile ?? null,
        logFile: session.logFile ?? null,
        sessionDir: session.sessionDir ?? null,
        pid: null,
        killProcess: null
      });
    }
  } catch {
    /* ignore */
  }
  try {
    life.clearBrokerSession(cwd);
  } catch {
    /* ignore */
  }
}

/** 送 broker/shutdown；回 "sent"／"refused"（連不上）／"timeout"。逾時會 destroy socket，不留連線拖住行程 */
function sendShutdown(open, target, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let socket;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket?.destroy();
      } catch {
        /* ignore */
      }
      resolve(v);
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    timer.unref?.();
    let connected = false;
    try {
      socket = open(target);
    } catch {
      return finish("refused");
    }
    socket.setEncoding?.("utf8");
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`);
    });
    socket.on("data", () => finish("sent"));
    socket.on("close", () => finish(connected ? "sent" : "refused"));
    socket.on("error", () => finish(connected ? "sent" : "refused"));
  });
}

/** 端點還接不接受連線；逾時當成還活著（保守：不清紀錄） */
function probe(open, target, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let socket;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket?.destroy();
      } catch {
        /* ignore */
      }
      resolve(v);
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    timer.unref?.();
    try {
      socket = open(target);
    } catch {
      return finish(false);
    }
    socket.on("connect", () => finish(true));
    socket.on("error", () => finish(false));
  });
}

// ---------- 同一個目錄的 dispatch 送審 lease ----------
// 兩個 dispatch 同時在同一個 worktree 送審時，先做完的不能把 broker 關掉（後者的回合會被切斷）。
// 每次送審在暫存目錄放一個 lease 檔（檔名含 PID），做完拿掉；關 broker 前看還有沒有別人的活 lease。

function leaseDir(root) {
  const key = crypto.createHash("sha256").update(String(root).replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), "codex-dispatch-leases", key);
}

export function acquireLease(root) {
  try {
    const dir = leaseDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
    fs.writeFileSync(file, String(Date.now()));
    return file;
  } catch {
    return null;
  }
}

export function releaseLease(file) {
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch {
    /* ignore */
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

/** 除了自己之外，還有沒有活著的 dispatch 在這個目錄送審（死掉的 lease 順手清掉） */
export function otherLeasesActive(root, mine) {
  try {
    const dir = leaseDir(root);
    if (!fs.existsSync(dir)) return false;
    let active = false;
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (mine && path.resolve(file) === path.resolve(mine)) continue;
      const pid = Number(name.split("-")[0]);
      if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) active = true;
      else releaseLease(file);
    }
    return active;
  } catch {
    return true; // 判斷不了就當有人在用（保守：不關）
  }
}
