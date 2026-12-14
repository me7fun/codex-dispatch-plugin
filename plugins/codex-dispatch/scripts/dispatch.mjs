#!/usr/bin/env node
/**
 * codex-dispatch CLI：包裝官方 codex-plugin-cc 的 codex-companion.mjs，加上額度預檢、失敗分類、重試上限、未審清單。
 *
 * 子指令（全部支援 --json）：
 *   resolve                       官方 plugin 路徑與版本
 *   quota                         Codex 額度快照（available / exhausted / unknown）
 *   preflight [--write-windows-sandbox]
 *                                 綜合檢查：官方 plugin、codex 登入、git repo、Windows 沙箱設定、額度
 *   review [--adversarial|--native|--strict] [--base <ref>] [--scope auto|working-tree|branch] [--retries N] [--allow-secrets] [--reset-rounds] [--skip-checks] [focus...]
 *                                 送審 diff（預設模式依設定 reviewMode）。adversarial 模式自動附嚴重度校準（HIGH 限單人正常操作、
 *                                 confidence 門檻、沒有 HIGH 即 approve）；--strict 為全對抗不校準，只給「嚴格審查」用且只跑一次。
 *                                 機密檔閘門；同一批改動（repo+HEAD+目標）整份只審 1 次，之後只能 --verify；總送審次數最多 maxRounds。
 *   review --verify [--fixed 1,3] [--base <ref>] [--scope ...] [--retries N] [--allow-secrets] [--skip-checks]
 *                                 驗收修正：只把「上次送審之後才改的部分」（working tree 快照之間的 delta）與對應 findings 送 Codex，
 *                                 只問修好了沒、修正有沒有弄壞別的。--fixed＝這次宣稱已修的 finding 編號（上次結果的 index；省略＝全部）。
 *                                 --base／--scope 必須與整份審相同。沒有先前的整份審 → local-error（nextAction=full）。
 *                                 回來的 finding 不屬於這次驗收範圍的 → outOfScope（只呈現）。不支援 --strict／--native、不收 focus 文字。
 *                                 機械檢查（ground truth）：<規則根>/.claude/codex-dispatch.local.json 的 checks 先跑，失敗 → reason=checks-failed（exit 2）不送 Codex
 *   plan-review <file> [--model m] [--effort e] [--allow-secrets]
 *                                 請 Codex 唯讀審計畫檔，要求回 JSON
 *   rescue [--write] [--model m] [--effort e] [--prompt-file f] [--allow-secrets] [prompt...]
 *                                 救援：預設唯讀（診斷＋建議 patch）；--write 才讓 Codex 改碼
 *   plan-architect <prompt> [--output <file>] [--model m] [--effort low|medium|high] [--timeout sec] [--force] [--allow-secrets]
 *                                 Antigravity CLI（agy）規劃層（選配）：`--mode plan` 唯讀讀取審查根、把規劃草案寫到 <規則根>/<planDir>/<slug>.md。
 *                                 agy 讀整個工作區（含 .gitignore 忽略的檔），所以工作區有疑似機密檔就拒絕；設定 plannerAllowSecrets=true
 *                                 （或 --allow-secrets）＝強制讀取：不再拒絕，機密檔內容可能送到 Google。
 *                                 不碰 Codex（不查額度、不佔輪次、不記未審清單）。agy 不在 PATH → agy-not-installed；執行失敗／逾時／status≠SUCCESS／
 *                                 工作區被改 → agy-error；回應空／讀檔被拒／沒有標題 → invalid-output（以上 exit 1，呼叫端降級為 Claude 自己寫計畫）。
 *                                 機密閘門掃整個工作區（含 .gitignore 忽略的檔、submodule、巢狀 repo——agy 都讀得到）。
 *   state [--list] | --add-unreviewed <desc> [--reason r] [--kind k] [--scope s] [--error msg] [--self-reviewed] | --clear [--id x]
 *                                 未審清單（--self-reviewed：已由 Claude subagent 自審，仍未經 Codex）
 *   snippet [--write] [--target claude|local | --local]
 *                                 印出（或寫入）codex-dispatch 段。目標：CLAUDE.md（進 git）或 CLAUDE.local.md（只在本機）；
 *                                 未指定時沿用已接線的那個檔，都沒有則 CLAUDE.md；兩檔都有或另一檔已接線 → 拒絕
 *   unwire [--yes] [--purge-config] [--purge-state] [--root <dir>]
 *                                 反接線：從 CLAUDE.md / CLAUDE.local.md 移除 codex-dispatch 段（預設 dry-run）。
 *                                 config / state 是使用者設定與工作流狀態，預設保留，要加旗標才刪；永不碰 plans/。
 *                                 plugin 本體另外用 claude plugin uninstall。
 *
 * 開關（設定檔）：reviewer=claude → review / plan-review / rescue 不碰 Codex（不查額度、不佔輪次、不外送；review 仍跑 checks），
 *                 回 reason=reviewer-claude 並附 target／reviewRoot 交 Skill 走 Claude 自審 subagent；planner=off → plan-architect 回 planner-off。
 *                 這兩個是使用者的決定，不記未審清單、Stop hook 放行。
 *
 * exit code：0 成功；1 Codex／agy 端失敗或開關短路（quota / codex-error / agy-not-installed / agy-error / invalid-output / reviewer-claude / planner-off）；
 *            2 本地錯誤（local-error / checks-failed）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { projectRoot, resolveRoots, findConfigRoot, gitTopLevel, gitHeadSha, gitChangedPathsForGate, gitDiffPathsForGate, gitSubmodulePaths, gitWorkspaceFiles, gitSnapshotTree, gitTreeDelta, canonicalPath, codexHomeDir } from "./lib/paths.mjs";
import { resolveCompanion, runCompanion, shutdownBroker, acquireLease, releaseLease, otherLeasesActive, parseJsonLoose, tailLines } from "./lib/companion.mjs";
import { readQuota, quotaMessage } from "./lib/quota.mjs";
import { loadConfig, CONFIG_REL, LOCAL_CONFIG_REL, DEFAULTS } from "./lib/config.mjs";
import { loadState, loadAllStates, addUnreviewed, clearUnreviewed, reserveRound, releaseRound, resetRounds, completeRound, getSnapshot, saveSnapshot, roundsUsed, purgeAllStates, stateFile, withLock, lockStillOwned } from "./lib/state.mjs";

/**
 * 雙根解析：reviewRoot（改動所在 repo）＋ configRoot（規則所在，往上找到的已接線目錄）。
 * 未初始化 submodule → 回 error。所有會碰 diff／state／設定的指令都從這裡拿 root。
 */
function rootsOrFail(kind, options, render) {
  const roots = resolveRoots(options.cwd);
  if (roots.error) {
    emit(localError(kind, roots.error, { reviewRoot: roots.reviewRoot, configRoot: roots.configRoot }), options.json, render);
    return null;
  }
  return roots;
}

/** 檔案引數：相對呼叫者的 cwd 解析（不是 --cwd），且必須落在 reviewRoot 或 configRoot 內的一般檔案 */
function resolveInputFile(arg, roots) {
  const abs = path.resolve(process.cwd(), arg);
  if (!fs.existsSync(abs)) return { error: `找不到檔案：${abs}` };
  if (!fs.statSync(abs).isFile()) return { error: `不是一般檔案：${abs}` };
  const owner = [roots.reviewRoot, roots.configRoot].find((r) => insideRoot(r, abs));
  if (!owner) return { error: `檔案必須在審查根（${roots.reviewRoot}）或規則根（${roots.configRoot}）內：${abs}` };
  // rel 保留目錄成分：機密閘門的 .aws/ .ssh/ .gnupg/ 規則靠目錄判斷
  return { abs, owner, rel: path.relative(owner, abs).split(path.sep).join("/") };
}

const SEVERITIES = ["critical", "high", "medium", "low"];
const VERDICTS = ["approve", "needs-attention"];
const SNIPPET_START = "<!-- codex-dispatch:start -->";
const SNIPPET_END = "<!-- codex-dispatch:end -->";

// ---------- 參數 ----------
function parseArgv(argv, { valueOptions = [], booleanOptions = [] } = {}) {
  const options = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const key = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      if (booleanOptions.includes(key)) {
        options[key] = true;
        continue;
      }
      if (valueOptions.includes(key)) {
        if (eq >= 0) options[key] = tok.slice(eq + 1);
        else {
          options[key] = argv[i + 1] ?? "";
          i += 1;
        }
        continue;
      }
      positionals.push(tok);
      continue;
    }
    positionals.push(tok);
  }
  return { options, positionals };
}

// ---------- 結果 ----------
function base(kind, extra = {}) {
  return {
    ok: false,
    kind,
    reason: null, // quota | codex-error | invalid-output | local-error
    quota: null,
    verdict: null,
    summary: null,
    findings: null,
    nextSteps: null,
    raw: null,
    error: null,
    attempts: 0,
    target: null,
    ...extra
  };
}

function localError(kind, error, extra = {}) {
  return { ...base(kind, extra), reason: "local-error", error };
}

function exitCodeFor(r) {
  if (r.ok) return 0;
  return r.reason === "local-error" || r.reason === "checks-failed" ? 2 : 1;
}

function emit(result, json, render) {
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(render(result));
  process.exitCode = exitCodeFor(result);
}

const MAX_RETRIES = 3;
/** --retries 只接受 0..MAX_RETRIES 的整數；其他值（含 Infinity、NaN、負數）→ null 表示不合法 */
function parseRetries(v, def = 1) {
  if (v === undefined) return def;
  if (!/^\d+$/.test(String(v))) return null;
  const n = Number(v);
  return n > MAX_RETRIES ? null : n;
}

/** 路徑必須落在專案根內（realpath 後比對，擋 ../ 與 symlink 逃逸） */
function insideRoot(root, abs) {
  let realRoot;
  let realAbs;
  try {
    realRoot = fs.realpathSync.native(root);
    realAbs = fs.realpathSync.native(abs);
  } catch {
    return false;
  }
  const rel = path.relative(realRoot, realAbs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 寫入目標必須不是 symlink（避免經 repo 內 symlink 覆寫任意檔） */
function refuseSymlink(file) {
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return `${file} 是 symlink，拒絕寫入`;
  } catch {
    /* 不存在 → 可新建 */
  }
  return null;
}

/** 疑似機密檔案（送 Codex 前擋下；Codex review 會把 diff 內容送到 OpenAI） */
const SECRET_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.env$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/i,
  /(^|\/)(auth|credentials?|secrets?|service-account[^/]*)\.(json|ya?ml|toml)$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.(aws|ssh|gnupg)\//i
];

function secretPaths(paths) {
  return paths.filter((p) => SECRET_PATTERNS.some((re) => re.test(p.replace(/\\/g, "/"))));
}

/**
 * 依 review 目標列出會被送出的路徑：working tree 變更 ∪（有 base 或 branch scope 時）base...HEAD 的 diff 檔。
 * branch 目標找不到 base（預設分支不是 main/master）→ resolved=false，呼叫端必須 fail-closed。
 */
function reviewPaths(root, { base, scope }) {
  const set = new Set(gitChangedPathsForGate(root));
  const wantBranch = Boolean(base) || scope === "branch";
  let resolved = true;
  let ref = base || null;
  if (wantBranch) {
    if (!ref) {
      for (const cand of ["main", "master", "origin/main", "origin/master"]) {
        const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", cand], { cwd: root, encoding: "utf8", windowsHide: true });
        if (r.status === 0) {
          ref = cand;
          break;
        }
      }
    }
    const diffPaths = ref ? gitDiffPathsForGate(root, ref) : null;
    if (diffPaths) diffPaths.forEach((p) => set.add(p));
    else resolved = false; // 沒有候選 base、ref 無效、或沒有 merge base → 無法列舉，fail-closed
  }
  return { paths: [...set], resolved, ref: wantBranch ? ref ?? null : null, mode: wantBranch ? "branch" : "working-tree" };
}

/** 統一的機密閘門：所有會把內容送到外部模型（Codex／Antigravity）的指令都必須先過。回 null 表示可送。 */
function secretGate(paths, allow, sink = "送 Codex（內容會送到 OpenAI）") {
  if (allow) return null;
  const hits = secretPaths(paths);
  if (!hits.length) return null;
  return `疑似機密檔案，拒絕${sink}：${hits.join(", ")}。請先移除/加入 .gitignore，或確認無機密後加 --allow-secrets`;
}

/** 審查迴圈身分：同一 repo、同一 HEAD、同一目標 → 同一個 cycle；commit 後自動開新 cycle */
function reviewCycleKey(root, { mode, base, scope }) {
  const raw = [root, gitHeadSha(root) || "no-head", mode, base || "", scope || "auto"].join("|");
  return `review:${crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12)}`;
}

function quotaView(q) {
  return {
    status: q.status,
    usedPercent: q.usedPercent,
    resetsAt: q.resetsAt,
    planType: q.planType,
    reached: q.reached,
    secondary: q.secondary,
    staleWindows: q.staleWindows ?? [],
    blockedBy: q.blockedBy ?? null,
    error: q.error
  };
}

/** staleAsLive：過期窗口照樣當成有效（只給送失敗後的 re-check 用）。 */
async function quotaFor(cfg, { staleAsLive = false } = {}) {
  return quotaView(await readQuota({ threshold: cfg.quotaThreshold, staleAsLive }));
}

// ---------- findings 正規化 ----------
function normalizeFindings(list, { verify = false } = {}) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const f of list) {
    if (!f || typeof f !== "object") return null;
    const severity = String(f.severity || "").toLowerCase();
    if (!SEVERITIES.includes(severity) || typeof f.title !== "string" || !f.title.trim()) return null;
    out.push({
      severity,
      title: f.title.trim(),
      body: typeof f.body === "string" ? f.body : "",
      file: typeof f.file === "string" ? f.file : null,
      line_start: Number.isInteger(f.line_start) ? f.line_start : null,
      line_end: Number.isInteger(f.line_end) ? f.line_end : null,
      confidence: typeof f.confidence === "number" ? f.confidence : null,
      recommendation: typeof f.recommendation === "string" ? f.recommendation : "",
      // 驗收專用：ref＝指哪一條「宣稱已修」的 finding 沒修好；caused_by_file＝造成這個新缺陷的 delta 檔
      ...(verify ? { ref: Number.isInteger(f.ref) ? f.ref : null, caused_by_file: typeof f.caused_by_file === "string" && f.caused_by_file.trim() ? f.caused_by_file.trim() : null } : {})
    });
  }
  out.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  return out;
}

function validateStructured(obj, opts = {}) {
  if (!obj || typeof obj !== "object") return { ok: false, error: "輸出不是 JSON 物件" };
  const verdict = String(obj.verdict || "").toLowerCase();
  if (!VERDICTS.includes(verdict)) return { ok: false, error: `verdict 不合法：${JSON.stringify(obj.verdict)}` };
  const findings = normalizeFindings(obj.findings ?? [], opts);
  if (!findings) return { ok: false, error: "findings 欄位格式不合法（severity/title）" };
  return {
    ok: true,
    verdict,
    findings,
    summary: typeof obj.summary === "string" ? obj.summary : "",
    nextSteps: Array.isArray(obj.next_steps) ? obj.next_steps.filter((s) => typeof s === "string") : []
  };
}

// ---------- 通用執行（含重試、失敗分類、失敗後二次查額度） ----------
async function runWithPolicy({ kind, cfg, root, build, interpret, retries, precheck = true }) {
  const result = base(kind);
  const comp = resolveCompanion();
  if (!comp.ok) return localError(kind, comp.error);
  result.companion = { version: comp.version, installPath: comp.installPath };

  if (precheck) {
    result.quota = await quotaFor(cfg);
    if (result.quota.status === "exhausted") {
      result.reason = "quota";
      result.error = quotaMessage(result.quota);
      return result;
    }
  }

  const maxAttempts = 1 + Math.max(0, retries);
  let last = null;
  const lease = acquireLease(root);
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      result.attempts = attempt;
      const args = build(attempt);
      const r = runCompanion(args, { cwd: root, scriptPath: comp.scriptPath });
      last = interpret(r, parseJsonLoose(r.stdout));
      if (last.ok) break;
      if (!last.retryable) break;
    }
  } finally {
    // 對話所在目錄以外（worktree、子 repo）送審完，關掉官方替那個目錄開的常駐 broker；
    // 對話所在目錄的那個留給官方在對話結束時關。同一個目錄還有別的 dispatch 在送審就不關。
    try {
      if (outsideSession(root) && !otherLeasesActive(root, lease)) {
        const b = await shutdownBroker({ cwd: root, scriptPath: comp.scriptPath });
        if (b.reason !== "no-broker" && b.reason !== "no-lifecycle-lib") result.broker = b;
      }
    } finally {
      releaseLease(lease);
    }
  }
  Object.assign(result, last);
  delete result.retryable;

  if (!result.ok && result.reason !== "quota") {
    // 失敗後再查一次額度：判斷是否其實是額度用完。不套用過期豁免：重置邊界／本機時鐘誤差放行的那次失敗仍判成 quota（輪次會釋放）
    const q2 = await quotaFor(cfg, { staleAsLive: true });
    result.quota = q2;
    if (q2.status === "exhausted") {
      result.reason = "quota";
      result.error = `${quotaMessage(q2)}；原始錯誤：${result.error ?? "(無)"}`;
    }
  }
  return result;
}

/**
 * 這個審查根的 broker 會不會被官方 SessionEnd 關掉——不會（在對話所在目錄以外）才由我們關。
 * 官方 SessionEnd 只關「對話 cwd 的 git 根」那一個，所以有 CLAUDE_PROJECT_DIR 時比兩邊的 git 根（不是 repo 就比目錄本身）。
 * 沒有 CLAUDE_PROJECT_DIR 時退回判斷：linked worktree，或規則根底下另一個 repo。判斷失敗一律當成不是（不動 broker）。
 */
function outsideSession(root) {
  const workspace = (dir) => canonicalPath(gitTopLevel(dir) || dir);
  const session = process.env.CLAUDE_PROJECT_DIR;
  if (session && fs.existsSync(session)) {
    try {
      return workspace(root) !== workspace(session);
    } catch {
      return false;
    }
  }
  try {
    if (canonicalPath(findConfigRoot(root)) !== canonicalPath(root)) return true;
  } catch {
    /* ignore */
  }
  const r = spawnSync("git", ["rev-parse", "--git-dir", "--git-common-dir"], { cwd: root, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return false;
  const [gitDir, commonDir] = String(r.stdout).trim().split(/\r?\n/);
  if (!gitDir || !commonDir) return false;
  return canonicalPath(path.resolve(root, gitDir)) !== canonicalPath(path.resolve(root, commonDir));
}

function interpretSpawn(r) {
  if (r.error) return { ok: false, reason: "codex-error", error: r.error, retryable: true };
  return null;
}

// ---------- ground truth checks ----------
/**
 * 機械檢查（test / lint / typecheck）：在審查根執行本機設定的 checks。
 * 任一失敗 → 不送 Codex（確定的失敗不需要 AI 判斷，也省額度）。全過 → 摘要附進 prompt 當根據。
 * 輸出有界：maxBuffer 8MB，回傳最後 30 行、每行 400 字；逾時／訊號／spawn 錯誤分開標示。
 */
function runChecks(reviewRoot, cfg) {
  const results = [];
  for (const cmd of cfg.checks) {
    const started = Date.now();
    const r = spawnSync(cmd, { cwd: reviewRoot, shell: true, encoding: "utf8", windowsHide: true, timeout: cfg.checksTimeoutSec * 1000, maxBuffer: 8 * 1024 * 1024 });
    const durationMs = Date.now() - started;
    const timedOut = Boolean(r.error && r.error.code === "ETIMEDOUT");
    const overflow = Boolean(r.error && r.error.code === "ENOBUFS");
    const out = `${r.stdout || ""}\n${r.stderr || ""}`;
    const tail = out
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .slice(-30)
      .map((l) => (l.length > 400 ? `${l.slice(0, 400)}…` : l))
      .join("\n");
    const ok = r.status === 0 && !r.error && !r.signal;
    results.push({
      cmd,
      ok,
      status: r.status,
      signal: r.signal ?? null,
      timedOut,
      error: r.error ? (timedOut ? `逾時（${cfg.checksTimeoutSec}s）` : overflow ? "輸出超過 8MB" : r.error.message) : null,
      durationMs,
      tail
    });
    if (!ok) break; // 第一個失敗就停，後面不跑
  }
  return results;
}

function checksSummaryForPrompt(results) {
  if (!results.length) return "";
  return `Ground truth (mechanical checks already run by the harness; treat as facts):\n${results.map((c) => `- ${c.cmd} → exit ${c.status} (${Math.round(c.durationMs / 1000)}s)`).join("\n")}\n`;
}

function renderChecks(results) {
  return results
    .map((c) => `  ${c.ok ? "✓" : "✗"} ${c.cmd}  (${Math.round(c.durationMs / 1000)}s${c.error ? `, ${c.error}` : c.signal ? `, signal ${c.signal}` : `, exit ${c.status}`})${c.ok ? "" : `\n${c.tail.split("\n").map((l) => `      ${l}`).join("\n")}`}`)
    .join("\n");
}

// ---------- review ----------
/**
 * 自動迴圈用的嚴重度校準（附在 adversarial focus 前面）。
 * 官方 adversarial prompt 被設計成「只要有任何實質風險就 needs-attention」，幾乎不會 approve，
 * 拿來跑迴圈會每批都撞上限、而且越修越偏極端情境。這段把 HIGH 限縮在單人正常操作就會碰到的缺陷。
 * --strict 時不加（全對抗，只跑一次當最終稽核）。
 */
function calibrationText(threshold) {
  return [
    "Severity calibration (mandatory, overrides any default rubric):",
    "- CRITICAL/HIGH only for defects a single user hits in normal operation with default configuration.",
    "- Scenarios that require multiple concurrent sessions, races between separate processes, an external editor modifying files mid-operation, clock changes, or multi-hour suspensions are MEDIUM at most.",
    `- Report every defect you can substantiate with a concrete failure scenario, and give each one its confidence value. Do NOT omit a finding merely because its confidence is below ${threshold} — it will be triaged downstream, not auto-applied.`,
    "- Verdict rule: 'approve' when no CRITICAL or HIGH finding remains; 'needs-attention' only when at least one CRITICAL or HIGH remains.",
    "Review focus:"
  ].join("\n");
}

/** 依 confidence 門檻把 findings 分成正式 findings 與 lowConfidence（後者只呈現、不自動修） */
function splitByConfidence(findings, threshold) {
  const keep = [];
  const low = [];
  for (const f of findings ?? []) {
    // 沒給 confidence、不是數字、或超出 0..1 → 一律當低信心（不能讓缺欄位的 finding 繞過門檻）
    const c = f.confidence;
    const valid = typeof c === "number" && Number.isFinite(c) && c >= 0 && c <= 1;
    if (!valid || c < threshold) low.push({ ...f, confidence: valid ? c : null });
    else keep.push(f);
  }
  return { findings: keep, lowConfidence: low };
}

function interpretReview(mode) {
  return (r, payload) => {
    const spawnErr = interpretSpawn(r);
    if (spawnErr) return spawnErr;
    if (!payload) {
      return {
        ok: false,
        reason: r.status === 0 ? "invalid-output" : "codex-error",
        error: tailLines(r.stderr || r.stdout) || `companion exit ${r.status}`,
        retryable: true
      };
    }
    const target = payload.target ?? null;
    const codexStatus = payload.codex?.status;
    if (codexStatus !== 0) {
      return {
        ok: false,
        reason: "codex-error",
        error: tailLines(payload.codex?.stderr) || `codex status ${codexStatus ?? "?"}`,
        target,
        raw: payload.codex?.stdout ?? null,
        retryable: true
      };
    }
    if (mode === "native") {
      const raw = payload.codex?.stdout ?? "";
      if (!raw.trim()) return { ok: false, reason: "invalid-output", error: "Codex 原生審查沒有輸出", target, retryable: true };
      return { ok: true, reason: null, raw, target, context: payload.context ?? null };
    }
    if (payload.parseError || !payload.result) {
      return {
        ok: false,
        reason: "invalid-output",
        error: `結構化輸出解析失敗：${payload.parseError ?? "result 為空"}`,
        target,
        raw: payload.rawOutput ?? payload.codex?.stdout ?? null,
        retryable: true
      };
    }
    const v = validateStructured(payload.result);
    if (!v.ok) return { ok: false, reason: "invalid-output", error: v.error, target, raw: payload.rawOutput ?? null, retryable: true };
    return {
      ok: true,
      reason: null,
      verdict: v.verdict,
      summary: v.summary,
      findings: v.findings,
      nextSteps: v.nextSteps,
      raw: payload.codex?.stdout ?? payload.rawOutput ?? null,
      target,
      context: payload.context ?? null
    };
  };
}

async function cmdReview(argv) {
  const { options, positionals } = parseArgv(argv, {
    valueOptions: ["base", "scope", "cwd", "retries", "fixed"],
    booleanOptions: ["json", "adversarial", "native", "strict", "allow-secrets", "reset-rounds", "skip-checks", "verify"]
  });
  const roots = rootsOrFail("review", options, renderReview);
  if (!roots) return;
  const root = roots.reviewRoot;
  const { config: cfg, checksWarnings } = loadConfig(root);
  const mode = options.adversarial || options.strict ? "adversarial" : options.native ? "native" : cfg.reviewMode;
  const strict = Boolean(options.strict); // 全對抗、不校準：只給「嚴格審查」用，且只跑一次
  let result_note_subs = null; // 這次 diff 裡混有 submodule 指標變更（其內容不會被審）
  const userFocus = positionals.join(" ").trim();
  if (options.verify) return cmdVerify({ options, userFocus, roots, cfg, checksWarnings, mode, strict });
  if (options.fixed !== undefined) return emit(localError("review", "--fixed 只能搭配 --verify"), options.json, renderReview);
  // 只有預設的校準 adversarial 審查會進「查證 → 修 → 驗收」流程；native（純文字）與 --strict（只跑一次、不自動修）不留快照
  const verifiable = mode === "adversarial" && !strict;
  let checksResults = []; // 稍後（所有閘門通過、佔輪次之前）執行
  const buildFocus = () =>
    mode === "adversarial" && !strict
      ? `${calibrationText(cfg.confidenceThreshold)}\n${checksSummaryForPrompt(checksResults)}${userFocus || "Implementation defects and correctness of the change."}`
      : mode === "adversarial"
        ? `${checksSummaryForPrompt(checksResults)}${userFocus}`.trim()
        : userFocus; // native 模式吃不到 focus：checks 只當閘門，結果只在輸出裡
  if (!gitTopLevel(root)) return emit(localError("review", `${root} 不是 git repo；Codex review 依賴 git diff，請先 git init`), options.json, renderReview);
  const retries = parseRetries(options.retries);
  if (retries === null) return emit(localError("review", `--retries 必須是 0..${MAX_RETRIES} 的整數`), options.json, renderReview);
  const target = reviewPaths(root, { base: options.base, scope: options.scope });
  // submodule 佈局：在上層 repo 送審時 git 只看到「子模組指標變了」，Codex 看不到裡面的檔案 → 拒絕並提示 --cwd
  const subs = gitSubmodulePaths(root);
  if (subs.length) {
    const norm = (p) => p.replace(/\\/g, "/").replace(/\/$/, "");
    const touchedSubs = target.paths.map(norm).filter((p) => subs.map(norm).includes(p));
    const onlySubs = target.paths.length > 0 && touchedSubs.length === target.paths.length;
    if (onlySubs) {
      return emit(
        localError("review", `改動都在 submodule 內（${touchedSubs.join(", ")}），從上層 repo 只看得到指標變更；請改用 --cwd <submodule 目錄> 在該 repo 內送審`, { submodules: touchedSubs }),
        options.json,
        renderReview
      );
    }
    if (touchedSubs.length) result_note_subs = touchedSubs;
  }
  if (!target.resolved) {
    const why = options.base
      ? `--base ${options.base} 無法取得 diff（ref 不存在或與 HEAD 沒有共同祖先）`
      : "--scope branch 找不到基準分支（只認 main/master/origin/main/origin/master）";
    return emit(localError("review", `${why}；機密閘門無法列舉 diff，拒絕送審。請確認 ref 或明確指定 --base <ref>`), options.json, renderReview);
  }
  const cycleKey = reviewCycleKey(root, { mode, base: options.base, scope: options.scope });
  // 機械檢查（ground truth）：任一失敗 → 不送 Codex、不佔輪次。exit 2（本地分類，不是 Codex 問題）
  const runGroundTruth = () => {
    if (!cfg.checks.length || options["skip-checks"]) return null;
    checksResults = runChecks(root, cfg);
    const failed = checksResults.find((c) => !c.ok);
    if (!failed) return null;
    return { ...localError("review", `機械檢查失敗：${failed.cmd}${failed.error ? `（${failed.error}）` : `（exit ${failed.status}）`}；先修到通過再送審`), reason: "checks-failed", checks: checksResults, checksWarnings, mode, reviewRoot: roots.reviewRoot, configRoot: roots.configRoot };
  };
  if (cfg.reviewer === "claude") {
    // 使用者選擇不用 Codex：不外送（免機密閘門）、不查額度、不佔輪次；只跑 ground truth，把目標交回 Skill 開自審 subagent
    const gt = runGroundTruth();
    if (gt) return emit(gt, options.json, renderReview);
    // 自審路徑每次整份審都重新定基準（findings 在 Claude 的對話裡，CLI 不存）；之後 `review --verify` 以它算修正 delta
    const snapC = verifiable ? gitSnapshotTree(root) : null;
    if (snapC?.tree) saveSnapshot(root, cycleKey, { tree: snapC.tree, findings: null, stage: "full" });
    return emit(
      {
        ...base("review", { reason: "reviewer-claude", error: "reviewer=claude：Codex 已停用，請依 Skill 用 Claude 唯讀 subagent 自審（self-review.md A 變體）" }),
        reviewer: "claude",
        stage: "full",
        snapshotTree: snapC?.tree ?? null,
        target: { mode: target.mode, label: target.mode === "branch" ? `branch diff vs ${target.ref}` : "working tree diff", base: target.ref, scope: options.scope ?? "auto" },
        checks: checksResults,
        checksWarnings,
        mode,
        reviewRoot: roots.reviewRoot,
        configRoot: roots.configRoot
      },
      options.json,
      renderReview
    );
  }
  const gate = secretGate(target.paths, options["allow-secrets"]);
  if (gate) return emit(localError("review", gate), options.json, renderReview);
  // 整份審只准一次：這個 cycle 已有快照＝整份審過了。再整份送＝讓審查者對沒改的地方重新挑一輪，修完只能 --verify
  if (verifiable && !options["reset-rounds"] && getSnapshot(root, cycleKey)) {
    return emit(
      localError("review", "此批改動已整份審過；修完請用 review --verify 只驗收修正的部分。要重新整份審請 commit 後開新一輪，或由使用者明說後加 --reset-rounds", { nextAction: "verify", cycleKey }),
      options.json,
      renderReview
    );
  }

  // 順序：引數／根／diff／機密閘門 → 額度預檢（便宜） → 機械檢查（可能很貴） → 快照 → 佔輪次 → Codex
  const quotaEarly = await quotaFor(cfg);
  if (quotaEarly.status === "exhausted") {
    const r = base("review");
    r.reason = "quota";
    r.quota = quotaEarly;
    r.error = quotaMessage(quotaEarly);
    r.mode = mode;
    r.reviewRoot = roots.reviewRoot;
    r.configRoot = roots.configRoot;
    return emit(r, options.json, renderReview);
  }
  const gt = runGroundTruth();
  if (gt) return emit(gt, options.json, renderReview);
  const focus = buildFocus();
  // 快照取在機械檢查之後（checks 可能是 formatter／generator，會改檔）、送 Codex 之前
  const snap0 = verifiable ? gitSnapshotTree(root) : null;

  // maxRounds 由 CLI 強制：同一 cycle（repo+HEAD+目標）送審次數達上限就拒絕，交使用者裁決
  if (options["reset-rounds"]) resetRounds(root, cycleKey);
  const reserved = reserveRound(root, cycleKey, cfg.maxRounds); // 檢查＋佔用在同一把鎖內
  if (!reserved.ok) {
    return emit(
      localError("review", `此批改動已送審 ${reserved.used} 次（maxRounds=${cfg.maxRounds}），不再送審；請用交還格式交使用者裁決。使用者明說要再審才加 --reset-rounds，或 commit 後開新一輪`, { nextAction: "handoff", round: reserved.used, maxRounds: cfg.maxRounds, cycleKey }),
      options.json,
      renderReview
    );
  }
  const round = reserved.round;

  const build = () => {
    const args = mode === "adversarial" ? ["adversarial-review", "--json"] : ["review", "--json"];
    if (options.base) args.push("--base", options.base);
    if (options.scope) args.push("--scope", options.scope);
    if (focus && mode === "adversarial") args.push(focus);
    return args;
  };
  const result = await runWithPolicy({
    kind: "review",
    cfg,
    root,
    build,
    interpret: interpretReview(mode),
    retries
  });
  result.mode = mode;
  result.strict = strict;
  result.stage = "full";
  result.reviewRoot = roots.reviewRoot;
  result.configRoot = roots.configRoot;
  result.checks = checksResults;
  if (checksWarnings.length) result.checksWarnings = checksWarnings;
  if (options["skip-checks"] && cfg.checks.length) result.checksSkipped = true;
  result.round = round;
  result.maxRounds = cfg.maxRounds;
  result.cycleKey = cycleKey;
  if (result.ok && Array.isArray(result.findings)) {
    const split = splitByConfidence(result.findings, cfg.confidenceThreshold);
    result.findings = split.findings;
    result.lowConfidence = split.lowConfidence;
    result.confidenceThreshold = cfg.confidenceThreshold;
    // 編號（findings 在前、lowConfidence 在後）：`review --verify --fixed <編號>` 用它指出修了哪幾條
    [...result.findings, ...result.lowConfidence].forEach((f, i) => {
      f.index = i + 1;
    });
    if (!strict) {
      // 校準模式：verdict 依過濾後的 findings 重算（沒有 critical/high 就 approve），否則會出現「沒有可修項目卻 needs-attention」
      result.modelVerdict = result.verdict;
      result.verdict = result.findings.some((f) => f.severity === "critical" || f.severity === "high") ? "needs-attention" : "approve";
    }
  }
  if (!result.ok && (result.reason === "quota" || result.reason === "local-error")) {
    // Codex 根本沒跑（額度不足／本地錯誤）→ 退回自己這一次佔用，額度恢復後不會被 maxRounds 擋住
    releaseRound(root, cycleKey, reserved.reservationId);
    result.round = round - 1;
    result.roundReleased = true;
  } else {
    // 完成：解除自己的登記；這次沒留下任何要處理的 finding 且沒有其他 session 進行中才清整個 cycle（沒 commit 的專案靠這條開新輪）。
    // 校準審查不看 verdict：verdict 只反映 critical/high，還有 medium 要修時不能把 cycle（與快照）清掉。
    const open = result.ok && Array.isArray(result.findings) ? [...result.findings, ...(result.lowConfidence ?? [])] : null;
    const approve = verifiable ? Boolean(open) && open.length === 0 : result.ok && result.verdict === "approve";
    result.cycleReset = completeRound(root, cycleKey, reserved.reservationId, { approve });
    if (verifiable && open?.length) {
      if (snap0?.tree) {
        saveSnapshot(root, cycleKey, { tree: snap0.tree, findings: open, stage: "full" });
        result.snapshotTree = snap0.tree;
        // 官方 companion 審的是活的 working tree，不是 T0：審查期間有人改檔就提醒（基準仍用 T0，只會讓下次 delta 變多，不會漏）
        const after = gitSnapshotTree(root);
        if (after.tree && after.tree !== snap0.tree) result.treeChangedDuringReview = true;
      } else {
        result.snapshotError = snap0?.error ?? "無法建立 working tree 快照";
      }
    }
  }
  if (userFocus && mode === "native") result.note = "native review 不支援 focus 文字，已忽略；要帶 focus 請用 --adversarial";
  if (result_note_subs) result.submodulesSkipped = result_note_subs; // 提醒：這些 submodule 內的改動沒被審，要另外 --cwd 進去審
  emit(result, options.json, renderReview);
}

// ---------- review --verify ----------
/** 修正 delta 的大小上限：超過就不是「修 finding」的量了，該 commit 後開新一輪整份審 */
const VERIFY_DELTA_MAX_BYTES = 200 * 1024;

/** finding 的 file 正規化成「相對審查根、/ 分隔」，供與 delta 路徑比對 */
function relFindingPath(root, file) {
  if (typeof file !== "string" || !file.trim()) return null;
  let f = file.trim();
  if (path.isAbsolute(f)) f = path.relative(root, f);
  return f.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** --fixed "1,3" → 快照 findings 裡對應的條目；省略＝全部。回 {claimed, declined} 或 {error}。 */
function pickFixed(value, findings) {
  if (value === undefined) return { claimed: findings, declined: [] };
  const tokens = String(value)
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (!tokens.length || tokens.some((t) => !/^\d+$/.test(t))) return { error: `--fixed 必須是逗號分隔的 finding 編號（例如 --fixed 1,3），收到：${JSON.stringify(value)}` };
  const want = new Set(tokens.map(Number));
  const known = new Set(findings.map((f) => f.index));
  const unknown = [...want].filter((n) => !known.has(n));
  if (unknown.length) return { error: `--fixed 的編號 ${unknown.join(", ")} 不在上次送審的結果裡（可用：${[...known].join(", ")}）` };
  return { claimed: findings.filter((f) => want.has(f.index)), declined: findings.filter((f) => !want.has(f.index)) };
}

function findingLoc(f) {
  return f.file ? `${f.file}${f.line_start ? `:${f.line_start}` : ""}` : "(no location)";
}

function buildVerifyPrompt({ claimed, declined, patch, checks }) {
  return [
    "You are verifying fixes to previously reported findings. This is NOT a new review. Do not modify any files.",
    "You may read the repository (read-only) to see how the changed code is used.",
    "",
    "Scope: the delta below — the changes made since the previous review round. Code that the delta does not touch was reviewed in the previous round and is not under review here.",
    "",
    "Answer exactly two questions:",
    '1. For each finding under CLAIMED FIXED: is the defect actually resolved? If it is not, report it and set "ref" to that finding\'s number.',
    '2. Does the delta introduce a new defect — in the lines it changes, or in unchanged code that the delta directly breaks (for example a caller of a function it changed)? If so, report it, set "caused_by_file" to the delta file that causes it, and point "file"/"line_start" at where the failure occurs.',
    "",
    checksSummaryForPrompt(checks).trimEnd(),
    "CLAIMED FIXED:",
    ...(claimed.length ? claimed.map((f) => `#${f.index} [${f.severity}] ${f.title}\n  location: ${findingLoc(f)}\n  ${f.body}`) : ["(none)"]),
    "",
    "DECLINED BY THE AUTHOR as not reproducible (listed for context; not in question):",
    ...(declined.length ? declined.map((f) => `#${f.index} ${f.title} — ${findingLoc(f)}`) : ["(none)"]),
    "",
    "Output ONLY a single JSON object, no markdown fences, no prose before or after, with exactly this shape:",
    '{"verdict":"approve"|"needs-attention","summary":"one paragraph","findings":[{"severity":"critical"|"high"|"medium"|"low","title":"...","body":"concrete failure scenario: inputs/state -> wrong outcome","file":"repo-relative path","line_start":<int>,"line_end":<int>,"confidence":<0..1>,"recommendation":"...","ref":<number of the CLAIMED FIXED finding that is still unresolved, or null>,"caused_by_file":<delta file that introduces this defect, or null>}],"next_steps":["..."]}',
    'Use "approve" with an empty findings array when every claimed fix is resolved and the delta introduces no defect.',
    "",
    "----- DELTA BEGIN -----",
    patch,
    "----- DELTA END -----"
  ].join("\n");
}

/**
 * 驗收修正：只送「上次送審之後才改的部分」。
 * 順序：快照存在 → 額度預檢 → 機械檢查（可能改檔）→ 取現在的 tree 與 delta → 機密閘門 →（reviewer=claude 在此交回）→ 佔輪次 → Codex。
 */
async function cmdVerify({ options, userFocus, roots, cfg, checksWarnings, mode, strict }) {
  const root = roots.reviewRoot;
  const common = { stage: "verify", mode, reviewRoot: roots.reviewRoot, configRoot: roots.configRoot };
  const fail = (msg, extra = {}) => emit(localError("review", msg, { ...common, ...extra }), options.json, renderReview);
  if (strict || mode !== "adversarial") return fail("--verify 只支援預設的 adversarial 審查（--strict／native 的結果只呈現、不進驗收）");
  if (userFocus) return fail("--verify 不收 focus 文字：只用 --fixed <編號> 指出這次修了哪幾條");
  if (options["reset-rounds"]) return fail("--verify 不可搭配 --reset-rounds");
  if (!gitTopLevel(root)) return fail(`${root} 不是 git repo`);
  const retries = parseRetries(options.retries);
  if (retries === null) return fail(`--retries 必須是 0..${MAX_RETRIES} 的整數`);
  const claudeOnly = cfg.reviewer === "claude";
  const cycleKey = reviewCycleKey(root, { mode, base: options.base, scope: options.scope });
  const snap = getSnapshot(root, cycleKey);
  if (!snap) {
    return fail("找不到先前的整份審查（這批改動還沒審過，或已 commit／重置）；請先跑 review 整份送審。整份審若帶了 --base／--scope，--verify 也要帶相同的值", { nextAction: "full", cycleKey });
  }

  let claimed = [];
  let declined = [];
  if (claudeOnly) {
    if (options.fixed !== undefined) return fail("reviewer=claude 時 --fixed 不適用：findings 在自審 subagent 的回覆裡，請直接填進 self-review.md 的 D 變體");
  } else {
    if (!Array.isArray(snap.findings) || snap.findings.length === 0) {
      return fail("快照裡沒有待驗收的 findings，Codex 無從驗收；請 commit 後開新一輪，或由使用者明說後 review --reset-rounds 重新整份審", { nextAction: "handoff", cycleKey });
    }
    const picked = pickFixed(options.fixed, snap.findings);
    if (picked.error) return fail(picked.error);
    ({ claimed, declined } = picked);
    const used = roundsUsed(root, cycleKey);
    if (used >= cfg.maxRounds) {
      return fail(`此批改動已送審 ${used} 次（maxRounds=${cfg.maxRounds}），不再送審；請用交還格式交使用者裁決，或 commit 後開新一輪`, { nextAction: "handoff", round: used, maxRounds: cfg.maxRounds, cycleKey });
    }
    const quotaEarly = await quotaFor(cfg);
    if (quotaEarly.status === "exhausted") {
      return emit({ ...base("review", common), reason: "quota", quota: quotaEarly, error: quotaMessage(quotaEarly), cycleKey }, options.json, renderReview);
    }
  }

  let checksResults = [];
  if (cfg.checks.length && !options["skip-checks"]) {
    checksResults = runChecks(root, cfg);
    const failed = checksResults.find((c) => !c.ok);
    if (failed) {
      return emit(
        { ...localError("review", `機械檢查失敗：${failed.cmd}${failed.error ? `（${failed.error}）` : `（exit ${failed.status}）`}；先修到通過再驗收`, common), reason: "checks-failed", checks: checksResults, checksWarnings },
        options.json,
        renderReview
      );
    }
  }

  // 機械檢查跑完才取：會改檔的 check（formatter／generator）改出來的東西也算這次的 delta，快照也以檢查後為準
  const now = gitSnapshotTree(root);
  if (now.error) return fail(`無法建立 working tree 快照：${now.error}`);
  const delta = gitTreeDelta(root, snap.tree, now.tree);
  if (delta.missing) return fail("上次送審的快照已失效（git 物件已被清除）；請 commit 後開新一輪，或由使用者明說後 review --reset-rounds 重新整份審", { nextAction: "handoff", cycleKey });
  if (delta.error) return fail(delta.error);
  if (!delta.paths.length) return fail("上次送審之後沒有任何改動，無需驗收", { nextAction: "none", cycleKey });
  if (delta.bytes > VERIFY_DELTA_MAX_BYTES) {
    return fail(`修正 delta 有 ${Math.round(delta.bytes / 1024)} KB（上限 ${VERIFY_DELTA_MAX_BYTES / 1024} KB），已不是「修 finding」的量；請 commit 後開新一輪整份審`, { nextAction: "handoff", cycleKey });
  }
  if (!claudeOnly) {
    // reviewer=claude 不外送，比照整份審免機密閘門
    const gate = secretGate(delta.paths, options["allow-secrets"]);
    if (gate) return fail(gate);
  }

  const since = snap.stage === "verify" ? "verification" : "review";
  const target = { mode: "verify", label: `fix delta since last ${since} (${delta.paths.length} file${delta.paths.length === 1 ? "" : "s"})` };
  const deltaInfo = { fromTree: snap.tree, toTree: now.tree, paths: delta.paths, bytes: delta.bytes };
  if (claudeOnly) {
    // 快照不滾動：CLI 在 subagent 開始前就返回，不知道自審有沒有成功；先滾動的話，失敗後重試只會得到空 delta
    return emit(
      {
        ...base("review", { ...common, reason: "reviewer-claude", error: "reviewer=claude：Codex 已停用，請依 Skill 用 Claude 唯讀 subagent 驗收修正（self-review.md D 變體）" }),
        reviewer: "claude",
        target,
        delta: deltaInfo,
        checks: checksResults,
        checksWarnings
      },
      options.json,
      renderReview
    );
  }

  const reserved = reserveRound(root, cycleKey, cfg.maxRounds);
  if (!reserved.ok) {
    return fail(`此批改動已送審 ${reserved.used} 次（maxRounds=${cfg.maxRounds}），不再送審；請用交還格式交使用者裁決，或 commit 後開新一輪`, { nextAction: "handoff", round: reserved.used, maxRounds: cfg.maxRounds, cycleKey });
  }
  const tmp = path.join(os.tmpdir(), `codex-dispatch-verify-${crypto.randomBytes(4).toString("hex")}.md`);
  fs.writeFileSync(tmp, buildVerifyPrompt({ claimed, declined, patch: delta.patch, checks: checksResults }), "utf8");
  try {
    const result = await runWithPolicy({ kind: "review", cfg, root, build: () => ["task", "--json", "--prompt-file", tmp], interpret: interpretTask({ requireJson: true, verify: true }), retries });
    Object.assign(result, common, { target, delta: deltaInfo, checks: checksResults, round: reserved.round, maxRounds: cfg.maxRounds, cycleKey, fixed: claimed.map((f) => f.index) });
    if (checksWarnings.length) result.checksWarnings = checksWarnings;
    if (options["skip-checks"] && cfg.checks.length) result.checksSkipped = true;
    if (result.ok) {
      // 確定性分流（不靠 prompt 自律）：範圍內＝① 指名某條宣稱已修的 finding 沒修好（位置不在 delta 也算，修正可能改在別的檔）
      // ② 位置在 delta 檔內 ③ 由 delta 檔造成（delta 弄壞沒改動的呼叫端）。其餘只呈現。
      const inDelta = new Set(delta.paths);
      const claimedIdx = new Set(claimed.map((f) => f.index));
      const inScope = [];
      const outOfScope = [];
      for (const f of result.findings) {
        const hit = (f.ref !== null && claimedIdx.has(f.ref)) || inDelta.has(relFindingPath(root, f.file)) || inDelta.has(relFindingPath(root, f.caused_by_file));
        (hit ? inScope : outOfScope).push(f);
      }
      inScope.forEach((f, i) => {
        f.index = i + 1;
      });
      result.findings = inScope;
      result.outOfScope = outOfScope;
      result.modelVerdict = result.verdict;
      result.verdict = inScope.length ? "needs-attention" : "approve";
    }
    if (!result.ok && (result.reason === "quota" || result.reason === "local-error")) {
      releaseRound(root, cycleKey, reserved.reservationId);
      result.round = reserved.round - 1;
      result.roundReleased = true;
    } else {
      result.cycleReset = completeRound(root, cycleKey, reserved.reservationId, { approve: result.ok && result.findings.length === 0 });
      // 驗收成功就把基準滾到這次送出的 tree：下一次驗收只看這之後的改動、--fixed 指這次的編號。失敗則保留舊快照，補審時重送同一段。
      if (result.ok && !result.cycleReset) {
        saveSnapshot(root, cycleKey, { tree: now.tree, findings: result.findings, stage: "verify" });
        result.snapshotTree = now.tree;
      }
    }
    emit(result, options.json, renderReview);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

// ---------- plan-review ----------
function buildPlanPrompt(relPath, content) {
  return [
    "You are reviewing an IMPLEMENTATION PLAN (a markdown document), not code. Do not modify any files.",
    `Plan file: ${relPath}`,
    "You may read the repository (read-only) to verify claims the plan makes about existing code or dependencies.",
    "",
    "Report:",
    "1. Factual errors (claims about APIs, tools, or existing code that are wrong).",
    "2. Design flaws, missing failure modes, unsafe defaults.",
    "3. Items that are unnecessary for the stated scope.",
    "4. Prior knowledge (implementation plans only; skip this item for review/verification/acceptance entry files): near the top (after the title and any provenance note) the plan should have a 「既有知識」 (prior knowledge) section listing what was searched in the project's knowledge base and older plans, and what was found. If the section is missing, report that as one finding. If it is present, check that the plan does not contradict or silently ignore what it lists (e.g. re-trying an approach recorded as failed without saying what is different this time).",
    "",
    "Output ONLY a single JSON object, no markdown fences, no prose before or after, with exactly this shape:",
    '{"verdict":"approve"|"needs-attention","summary":"one paragraph","findings":[{"severity":"critical"|"high"|"medium"|"low","title":"...","body":"...","file":"<plan path>","line_start":<int>,"line_end":<int>,"confidence":<0..1>,"recommendation":"..."}],"next_steps":["..."]}',
    "line_start/line_end refer to line numbers in the plan file. Use an empty findings array if there is nothing to report.",
    "",
    "----- PLAN CONTENT BEGIN -----",
    content,
    "----- PLAN CONTENT END -----"
  ].join("\n");
}

function interpretTask({ requireJson, verify = false }) {
  return (r, payload) => {
    const spawnErr = interpretSpawn(r);
    if (spawnErr) return spawnErr;
    if (!payload) {
      return {
        ok: false,
        reason: r.status === 0 ? "invalid-output" : "codex-error",
        error: tailLines(r.stderr || r.stdout) || `companion exit ${r.status}`,
        retryable: true
      };
    }
    if (payload.status !== 0) {
      return { ok: false, reason: "codex-error", error: tailLines(payload.stderr) || `codex status ${payload.status ?? "?"}`, raw: payload.rawOutput ?? null, retryable: true };
    }
    const raw = typeof payload.rawOutput === "string" ? payload.rawOutput : "";
    if (!requireJson) {
      if (!raw.trim()) return { ok: false, reason: "invalid-output", error: "Codex 沒有輸出", retryable: true };
      return { ok: true, reason: null, raw, touchedFiles: payload.touchedFiles ?? [], threadId: payload.threadId ?? null };
    }
    const parsed = parseJsonLoose(raw);
    const v = validateStructured(parsed, { verify });
    if (!v.ok) return { ok: false, reason: "invalid-output", error: v.error, raw, retryable: true };
    return { ok: true, reason: null, verdict: v.verdict, summary: v.summary, findings: v.findings, nextSteps: v.nextSteps, raw, threadId: payload.threadId ?? null };
  };
}

async function cmdPlanReview(argv) {
  const { options, positionals } = parseArgv(argv, {
    valueOptions: ["cwd", "model", "effort", "retries"],
    booleanOptions: ["json", "allow-secrets"]
  });
  const roots = rootsOrFail("plan-review", options, renderReview);
  if (!roots) return;
  const root = roots.reviewRoot;
  const { config: cfg } = loadConfig(root);
  const file = positionals[0];
  if (!file) return emit(localError("plan-review", "缺少計畫檔路徑：plan-review <file>"), options.json, renderReview);
  const resolved = resolveInputFile(file, roots);
  if (resolved.error) return emit(localError("plan-review", resolved.error), options.json, renderReview);
  const abs = resolved.abs;
  if (cfg.reviewer === "claude") {
    return emit(
      { ...base("plan-review", { reason: "reviewer-claude", error: "reviewer=claude：Codex 已停用，請依 Skill 用 Claude 唯讀 subagent 審計畫（self-review.md B 變體）" }), reviewer: "claude", target: { mode: "plan", label: resolved.rel, path: abs }, reviewRoot: roots.reviewRoot, configRoot: roots.configRoot },
      options.json,
      renderReview
    );
  }
  const gate = secretGate([resolved.rel], options["allow-secrets"]);
  if (gate) return emit(localError("plan-review", gate), options.json, renderReview);
  const retries = parseRetries(options.retries);
  if (retries === null) return emit(localError("plan-review", `--retries 必須是 0..${MAX_RETRIES} 的整數`), options.json, renderReview);
  const content = fs.readFileSync(abs, "utf8");
  const rel = resolved.rel;
  const tmp = path.join(os.tmpdir(), `codex-dispatch-plan-${crypto.randomBytes(4).toString("hex")}.md`);
  fs.writeFileSync(tmp, buildPlanPrompt(rel, content), "utf8");
  try {
    const build = () => {
      const args = ["task", "--json", "--prompt-file", tmp];
      if (options.model) args.push("--model", options.model);
      if (options.effort) args.push("--effort", options.effort);
      return args;
    };
    const result = await runWithPolicy({
      kind: "plan-review",
      cfg,
      root,
      build,
      interpret: interpretTask({ requireJson: true }),
      retries
    });
    result.target = { mode: "plan", label: rel };
    result.reviewRoot = roots.reviewRoot;
    result.configRoot = roots.configRoot;
    emit(result, options.json, renderReview);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

// ---------- rescue ----------
async function cmdRescue(argv) {
  const { options, positionals } = parseArgv(argv, {
    valueOptions: ["cwd", "model", "effort", "prompt-file", "retries"],
    booleanOptions: ["json", "write", "allow-secrets"]
  });
  const roots = rootsOrFail("rescue", options, renderRescue);
  if (!roots) return;
  const root = roots.reviewRoot;
  const { config: cfg } = loadConfig(root);
  const prompt = positionals.join(" ").trim();
  if (!prompt && !options["prompt-file"]) return emit(localError("rescue", "缺少任務描述：rescue [--write] <prompt> 或 --prompt-file <f>"), options.json, renderRescue);
  const write = Boolean(options.write);
  if (cfg.reviewer === "claude") {
    return emit(
      { ...base("rescue", { reason: "reviewer-claude", error: "reviewer=claude：Codex 已停用，請依 Skill 用 Claude 唯讀 subagent 重新診斷（self-review.md C 變體）" }), reviewer: "claude", write, reviewRoot: roots.reviewRoot, configRoot: roots.configRoot },
      options.json,
      renderRescue
    );
  }
  let promptFileAbs = null;
  if (options["prompt-file"]) {
    const resolved = resolveInputFile(options["prompt-file"], roots);
    if (resolved.error) return emit(localError("rescue", `--prompt-file：${resolved.error}`), options.json, renderRescue);
    promptFileAbs = resolved.abs;
    const gate = secretGate([resolved.rel], options["allow-secrets"]);
    if (gate) return emit(localError("rescue", gate), options.json, renderRescue);
  }
  const retries = parseRetries(options.retries, write ? 0 : 1);
  if (retries === null) return emit(localError("rescue", `--retries 必須是 0..${MAX_RETRIES} 的整數`), options.json, renderRescue);
  const build = () => {
    const args = ["task", "--json"];
    if (write) args.push("--write");
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--effort", options.effort);
    if (promptFileAbs) args.push("--prompt-file", promptFileAbs);
    if (prompt) args.push(prompt);
    return args;
  };
  const result = await runWithPolicy({
    kind: "rescue",
    cfg,
    root,
    build,
    interpret: interpretTask({ requireJson: false }),
    // 有寫入權限時預設不自動重試，避免重複改碼
    retries: write ? 0 : retries
  });
  result.write = write;
  result.reviewRoot = roots.reviewRoot;
  result.configRoot = roots.configRoot;
  emit(result, options.json, renderRescue);
}

// ---------- plan-architect（Antigravity CLI `agy` 規劃層：唯讀、可降級、不碰 Codex） ----------
const AGY_TIMEOUT_DEFAULT_SEC = 600;
const AGY_TIMEOUT_MIN_SEC = 5;
const AGY_TIMEOUT_MAX_SEC = 1800;
/** agy 自己的 --print-timeout 先到；父程序再多等這麼久才強制結束 */
const AGY_PARENT_GRACE_MS = 5000;
const AGY_MODEL_RE = /^[A-Za-z0-9._-]{1,80}$/;
const AGY_EFFORTS = ["low", "medium", "high"];
/** 測試與非標準安裝用：agy 可執行檔的絕對路徑；.js/.mjs/.cjs 結尾就用 node 跑 */
const AGY_ENV_OVERRIDE = "CODEX_DISPATCH_AGY";
const FINGERPRINT_HASH_MAX = 8 * 1024 * 1024;
/** ignored 清單的例外：範本檔（node_modules 裡常見）不含祕密；visible 清單維持 review 同一套規則 */
const SECRET_TEMPLATE_RE = /(^|\/)\.env\.(example|sample|template|dist)$/i;

/**
 * 找 agy：環境變數覆寫 → PATH（Windows 只認 .exe/.com；.cmd/.bat 在 Node ≥18.20 不能無 shell spawn，本指令永不用 shell）
 * → %LOCALAPPDATA%\agy\bin（安裝器預設位置，既有 shell 的 PATH 不一定刷新過）。
 */
function findAgy() {
  const override = process.env[AGY_ENV_OVERRIDE];
  if (override) {
    let ok = false;
    try {
      ok = path.isAbsolute(override) && fs.statSync(override).isFile();
    } catch {
      ok = false;
    }
    if (!ok) return { ok: false, reason: "agy-not-installed", error: `${AGY_ENV_OVERRIDE}=${override} 不是存在的絕對路徑檔案` };
    return /\.(mjs|cjs|js)$/i.test(override) ? { ok: true, bin: override, cmd: process.execPath, args: [override] } : { ok: true, bin: override, cmd: override, args: [] };
  }
  const win = process.platform === "win32";
  const exts = win ? [".exe", ".com"] : [""];
  const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  if (win && process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, "agy", "bin"));
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, `agy${ext}`);
      try {
        if (!fs.statSync(file).isFile()) continue;
      } catch {
        continue;
      }
      if (!win) {
        try {
          fs.accessSync(file, fs.constants.X_OK);
        } catch {
          continue;
        }
      }
      return { ok: true, bin: file, cmd: file, args: [] };
    }
  }
  return {
    ok: false,
    reason: "agy-not-installed",
    error: "找不到 agy 指令（PATH 與 %LOCALAPPDATA%\\agy\\bin 都沒有）。安裝：curl -fsSL https://antigravity.google/cli/install.sh | bash 並登入；不裝也可以——plan-architect 會降級為 Claude 自己寫計畫"
  };
}

/**
 * 工作區指紋：porcelain 條目 ＋ 每個 dirty／untracked 檔的內容 sha1（>8MB 或讀不到內容的檔用 size+mtime+ctime），遞迴 submodule／巢狀 repo。
 * 只比 porcelain 文字不夠：本來就 dirty 的檔再被改一次、既有 untracked 檔內容變了，狀態列完全一樣。
 * ignored 檔不在指紋內（plan mode 本身不寫，這只是第三層偵測）。取不到回 null。
 */
function workspaceFingerprint(root) {
  const h = crypto.createHash("sha1");
  const seen = new Set();
  const walk = (dir, prefix, depth) => {
    if (depth > 10) return false;
    const key = canonicalPath(dir);
    if (seen.has(key)) return true;
    seen.add(key);
    const r = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: dir, encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.error || r.status !== 0) return false;
    h.update(`${prefix}\n${r.stdout}\n`);
    const fields = r.stdout.split("\0");
    const files = [];
    for (let i = 0; i < fields.length; i += 1) {
      const f = fields[i];
      if (!f) continue;
      files.push(f.slice(3));
      if (/[RC]/.test(f.slice(0, 2))) i += 1; // rename/copy：下一欄是原路徑，內容已在新路徑那筆
    }
    const nested = new Set(gitSubmodulePaths(dir));
    for (const rel of files) {
      if (rel.endsWith("/")) {
        nested.add(rel.slice(0, -1)); // 未登記的巢狀 repo
        continue;
      }
      const abs = path.join(dir, rel);
      let st;
      try {
        st = fs.lstatSync(abs);
      } catch {
        h.update(`${rel}:missing\n`);
        continue;
      }
      if (st.isDirectory()) continue;
      let content = null;
      if (st.isFile() && st.size <= FINGERPRINT_HASH_MAX) {
        try {
          content = fs.readFileSync(abs);
        } catch {
          content = null; // 讀不到（例如使用者送出前暫時把憑證檔設成不可讀）→ 退回 size+mtime+ctime，不中斷
        }
      }
      if (content) h.update(`${rel}:${crypto.createHash("sha1").update(content).digest("hex")}\n`);
      else h.update(`${rel}:${st.size}:${st.mtimeMs}:${st.ctimeMs}\n`); // ctime：mtime 可被 touch -r 改回，ctime 不行
    }
    for (const n of nested) {
      const sub = path.join(dir, n);
      if (!fs.existsSync(path.join(sub, ".git"))) continue;
      if (!walk(sub, `${prefix}${n}/`, depth + 1)) return false;
    }
    return true;
  };
  return walk(root, "", 0) ? h.digest("hex") : null;
}

/**
 * 寫入目標（可能尚未存在）是否落在 root 內：找最近存在的祖先取 realpath 比對（symlink 由 realpath 解掉），
 * 尚未存在的段落不得含 `.`/`..`。insideRoot 對不存在的路徑一律 false，不能直接用。
 */
function insideRootForWrite(root, abs) {
  let cur = path.resolve(abs);
  const pending = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    pending.unshift(path.basename(cur));
    cur = parent;
  }
  if (pending.some((s) => s === "." || s === ".." || !s)) return false;
  return insideRoot(root, cur);
}

function planSlug(prompt) {
  const s = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  if (s.length >= 3) return s;
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return `plan-${ymd}-${crypto.randomBytes(2).toString("hex")}`;
}

/** 輸出檔：--output 相對呼叫者 cwd；預設 <規則根>/<planDir>/<slug>.md。必須 .md、在兩根之一內、非 symlink、不覆寫（除非 --force）。 */
function resolveOutputPath({ output, prompt, roots, cfg, force }) {
  const abs = output ? path.resolve(process.cwd(), output) : path.join(roots.configRoot, cfg.planDir, `${planSlug(prompt)}.md`);
  if (!/\.md$/i.test(abs)) return { error: `輸出檔必須是 .md：${abs}` };
  const owner = [roots.reviewRoot, roots.configRoot].find((r) => insideRootForWrite(r, abs));
  if (!owner) return { error: `輸出檔必須在審查根（${roots.reviewRoot}）或規則根（${roots.configRoot}）內：${abs}` };
  const symlinkErr = refuseSymlink(abs);
  if (symlinkErr) return { error: symlinkErr };
  if (fs.existsSync(abs)) {
    if (!fs.statSync(abs).isFile()) return { error: `不是一般檔案：${abs}` };
    if (!force) return { error: `輸出檔已存在：${abs}（要覆寫加 --force，或用 --output 指定別的檔名）` };
  }
  return { abs, rel: path.relative(owner, abs).split(path.sep).join("/") };
}

function buildArchitectPrompt(request) {
  return [
    "You are a senior software architect acting as a READ-ONLY planning assistant for a coding agent.",
    "Produce an implementation plan for the request below, grounded in the repository in the current workspace. Read as much of the codebase as you need.",
    "",
    "Hard rules:",
    "- READ-ONLY: do not create, modify, or delete any file; do not run shell commands. You are in plan mode; writes are blocked anyway.",
    "- Output the plan DIRECTLY IN YOUR RESPONSE TEXT as Markdown (not as a file or artifact): no preamble, no closing remarks, no code fence wrapping the whole document. Start with a level-1 title line.",
    "- Write the plan in the same language as the request.",
    "- Use exactly these level-2 sections in this order: 既有知識 / 目標 / 涉及檔案 / 步驟 / 測試方式 / 不做什麼 / 風險與未知.",
    "- 既有知識: copy the 既有知識 block from the request verbatim if the request has one (it records what was tried or decided before — respect it: do not re-propose an approach it records as failed unless you say what is different); if the request has none, write （請求未附）.",
    "- Reference existing files, functions and dependencies by their real relative paths and names; do not invent APIs. Mark anything you could not verify as (未驗證).",
    "- Prefer the minimal change set: no rewrites, no opportunistic refactors. Do not include full code listings (short snippets of at most 10 lines are fine).",
    "",
    "----- REQUEST BEGIN -----",
    request,
    "----- REQUEST END -----"
  ].join("\n");
}

function runAgy(found, { root, prompt, model, effort, timeoutSec }) {
  // --dangerously-skip-permissions：print 模式沒有人能回答工具確認，預設 toolPermission=request-review 會把
  // ListDir 之類需要確認的唯讀工具「soft-deny」並以空回應結束整段對話（實測 2026-09-08 讀 47 步後在 step 48 被砍）。
  // plan mode 本身擋寫、下方另有工作區指紋守衛，所以自動核准只影響唯讀工具。
  const args = [...found.args, "--add-dir", root, "--mode", "plan", "--dangerously-skip-permissions", "--output-format", "json", "--print-timeout", `${timeoutSec}s`];
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  args.push("-p", prompt); // -p 永遠最後：agy 的 -p 把下一個 token 當 prompt，放前面會吃掉其他旗標
  const started = Date.now();
  const r = spawnSync(found.cmd, args, { cwd: root, encoding: "utf8", timeout: timeoutSec * 1000 + AGY_PARENT_GRACE_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const timedOut = Boolean(r.error && r.error.code === "ETIMEDOUT");
  return {
    status: r.status,
    signal: r.signal ?? null,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    error: r.error ? (timedOut ? `agy 逾時（${timeoutSec}s ＋ ${AGY_PARENT_GRACE_MS / 1000}s）` : r.error.message) : null,
    durationMs: Date.now() - started
  };
}

/** 解析 agy --output-format json；plan mode 偶爾只回「已產生計畫（連結）」，沒有標題就當 invalid-output 交呼叫端降級。 */
function interpretAgy(r) {
  const errTail = tailLines(r.stderr);
  if (r.error) return { ok: false, reason: "agy-error", error: `${r.error}${errTail ? `；stderr：${errTail}` : ""}` };
  if (r.status !== 0 || r.signal) return { ok: false, reason: "agy-error", error: errTail || tailLines(r.stdout) || `agy exit ${r.status ?? r.signal}`, raw: r.stdout || null };
  const payload = parseJsonLoose(r.stdout);
  if (!payload || typeof payload !== "object" || !("status" in payload || "response" in payload)) {
    return { ok: false, reason: "invalid-output", error: `agy 輸出不是預期的 JSON${errTail ? `；stderr：${errTail}` : ""}`, raw: r.stdout || null };
  }
  if (payload.status !== "SUCCESS") {
    return { ok: false, reason: "agy-error", error: `agy status ${payload.status ?? "?"}${payload.error ? `：${payload.error}` : ""}${errTail ? `；stderr：${errTail}` : ""}`, raw: r.stdout };
  }
  const denied = Array.isArray(payload.denied_actions) ? payload.denied_actions.map((d) => d && d.action).filter(Boolean) : [];
  const response = typeof payload.response === "string" ? payload.response.trim() : "";
  // denied_actions 非空＝print 模式的工具確認被 soft-deny（agy 會直接結束對話、response 空）。runAgy 已帶
  // --dangerously-skip-permissions，仍出現多半是 agy 版本不認這個旗標；不是 --add-dir 的問題。
  const deniedHint = denied.length ? `agy 在 print 模式把需要確認的工具 soft-deny（denied_actions: ${denied.join(", ")}），對話提前結束；dispatch 已帶 --dangerously-skip-permissions，請確認 agy 版本支援此旗標（agy --help）` : "";
  if (denied.length && !response) return { ok: false, reason: "invalid-output", error: `${deniedHint}${errTail ? `；stderr：${errTail}` : ""}`, raw: r.stdout };
  if (!response) return { ok: false, reason: "invalid-output", error: `agy 回應空白${errTail ? `；stderr：${errTail}` : ""}`, raw: r.stdout };
  if (!/^#{1,6}\s+\S/m.test(response)) return { ok: false, reason: "invalid-output", error: "agy 回應沒有任何 Markdown 標題，不像計畫（plan mode 有時只回「已產生計畫」連結）", raw: r.stdout };
  return { ok: true, response, conversationId: typeof payload.conversation_id === "string" ? payload.conversation_id : null, durationSeconds: typeof payload.duration_seconds === "number" ? payload.duration_seconds : null, usage: payload.usage ?? null, deniedActions: denied };
}

/** agy 的回應把檔名包成 [name](file:///C:/abs#L1)；計畫檔要純文字 */
function flattenFileLinks(text) {
  return text.replace(/\[([^\]]+)\]\(file:\/\/[^)]*\)/g, "$1");
}

/** 把 agy 回應整理成標準計畫檔：標題、來源前言、本體、審查紀錄段（plan-review 後由 Claude 補一行）。 */
function formatPlanMarkdown({ response, prompt, conversationId, durationMs }) {
  let body = flattenFileLinks(response).replace(/\r\n/g, "\n").trim();
  const fence = body.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
  if (fence) body = fence[1].trim();
  const lines = body.split("\n");
  const titleIdx = lines.findIndex((l) => /^#\s+\S/.test(l));
  const head = prompt.replace(/\s+/g, " ").trim();
  const title = titleIdx >= 0 ? lines[titleIdx] : `# 計畫：${head.slice(0, 60)}${head.length > 60 ? "…" : ""}`;
  const rest = (titleIdx >= 0 ? [...lines.slice(0, titleIdx), ...lines.slice(titleIdx + 1)] : lines).join("\n").trim();
  const meta = [
    `> Antigravity CLI 規劃草案（codex-dispatch plan-architect）。conversation：${conversationId ?? "未知"}；產出：${new Date().toISOString()}；耗時 ${Math.round(durationMs / 1000)}s。`,
    "> 草案僅供 Claude 審閱修訂，並需經 Codex plan-review 後才作為實作依據。",
    `> 需求：${head.length > 200 ? `${head.slice(0, 200)}…` : head}`
  ];
  let doc = [title, "", ...meta, "", rest].join("\n").trim();
  if (!/^##\s+計畫審查紀錄\s*$/m.test(doc)) doc += "\n\n## 計畫審查紀錄\n- （尚未經 Codex plan-review）";
  return `${doc}\n`;
}

async function cmdPlanArchitect(argv) {
  const { options, positionals } = parseArgv(argv, {
    valueOptions: ["cwd", "output", "model", "effort", "timeout"],
    booleanOptions: ["json", "force", "allow-secrets"]
  });
  const K = "plan-architect";
  const fail = (error, extra) => emit(localError(K, error, extra), options.json, renderPlanArchitect);
  const roots = rootsOrFail(K, options, renderPlanArchitect);
  if (!roots) return;
  const root = roots.reviewRoot;
  const { config: cfg } = loadConfig(root);
  const prompt = positionals.join(" ").trim();
  if (!prompt) return fail("缺少需求描述：plan-architect <prompt> [--output <file>]");
  if (options.model !== undefined && !AGY_MODEL_RE.test(options.model)) return fail("--model 只接受字母、數字、. _ -（最長 80 字）");
  if (options.effort !== undefined && !AGY_EFFORTS.includes(options.effort)) return fail(`--effort 只接受 ${AGY_EFFORTS.join("|")}`);
  const timeoutSec = options.timeout === undefined ? AGY_TIMEOUT_DEFAULT_SEC : /^\d+$/.test(String(options.timeout)) ? Number(options.timeout) : NaN;
  if (!(timeoutSec >= AGY_TIMEOUT_MIN_SEC && timeoutSec <= AGY_TIMEOUT_MAX_SEC)) return fail(`--timeout 必須是 ${AGY_TIMEOUT_MIN_SEC}..${AGY_TIMEOUT_MAX_SEC} 的整數（秒）`);
  if (cfg.planner === "off") {
    return emit(
      { ...base(K, { reviewRoot: roots.reviewRoot, configRoot: roots.configRoot, prompt, output: null, outputRel: null, agy: null }), reason: "planner-off", error: "planner=off：Antigravity 規劃層已停用，由 Claude 自己寫計畫", fallback: "claude" },
      options.json,
      renderPlanArchitect
    );
  }
  if (!gitTopLevel(root)) return fail(`${root} 不是 git repo；機密閘門要靠 git 列舉工作區檔案，請先 git init`);
  const out = resolveOutputPath({ output: options.output, prompt, roots, cfg, force: Boolean(options.force) });
  if (out.error) return fail(out.error);
  // 機密閘門：agy 讀整個 --add-dir 工作區（含 .gitignore 忽略的檔、submodule、巢狀 repo），列不出來就拒絕
  const listed = gitWorkspaceFiles(root);
  if (listed.error) return fail(`無法列舉工作區檔案（機密閘門 fail-closed）：${listed.error}`);
  const scan = [...listed.visible, ...listed.ignored.filter((p) => !SECRET_TEMPLATE_RE.test(p))];
  const allowSecrets = Boolean(options["allow-secrets"]) || cfg.plannerAllowSecrets === true; // 強制讀取：設定檔開關或旗標
  const gate = secretGate(scan, allowSecrets, "交給 Antigravity（agy 會讀整個工作區，含 .gitignore 忽略的檔，內容會送到 Google）");
  if (gate) return fail(`${gate}。要讓 agy 連機密檔一起讀（內容送到 Google）就在 ${CONFIG_REL} 設 "plannerAllowSecrets": true；或 monorepo／submodule 佈局改 --cwd <子 repo> 縮小審查根`);

  const common = { reviewRoot: roots.reviewRoot, configRoot: roots.configRoot, prompt, output: null, outputRel: null, fallback: null, agy: null };
  const found = findAgy();
  if (!found.ok) return emit({ ...base(K, common), reason: found.reason, error: found.error, fallback: "claude" }, options.json, renderPlanArchitect);

  const before = workspaceFingerprint(root);
  if (before === null) return fail("無法取得工作區指紋（執行前）：git status 失敗");
  const r = runAgy(found, { root, prompt: buildArchitectPrompt(prompt), model: options.model, effort: options.effort, timeoutSec });
  const result = base(K, { ...common, attempts: 1, agy: { bin: found.bin, model: options.model ?? null, effort: options.effort ?? null, conversationId: null, durationMs: r.durationMs, timeoutSec, usage: null } });
  // 第三層：agy 應該只讀；工作區有任何變動就不採用它的輸出
  const after = workspaceFingerprint(root);
  if (after === null || after !== before) {
    result.reason = "agy-error";
    result.error = after === null ? "無法取得工作區指紋（執行後）：git status 失敗" : "Antigravity 執行後工作區有變動（plan mode 應該只讀）；不採用其輸出，請用 git status 檢查並還原";
    result.fallback = "claude";
    return emit(result, options.json, renderPlanArchitect);
  }
  const it = interpretAgy(r);
  if (!it.ok) {
    Object.assign(result, { reason: it.reason, error: it.error, raw: it.raw ?? null, fallback: "claude" });
    return emit(result, options.json, renderPlanArchitect);
  }
  const doc = formatPlanMarkdown({ response: it.response, prompt, conversationId: it.conversationId, durationMs: r.durationMs });
  const tmp = `${out.abs}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(out.abs), { recursive: true });
    if (options.force) {
      fs.writeFileSync(tmp, doc, "utf8");
      const symlinkErr = refuseSymlink(out.abs);
      if (symlinkErr) throw new Error(symlinkErr);
      fs.renameSync(tmp, out.abs);
    } else {
      fs.writeFileSync(out.abs, doc, { encoding: "utf8", flag: "wx" }); // exclusive create：agy 跑了幾分鐘期間若有人建了同名檔，不覆蓋
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    return fail(err.code === "EEXIST" ? `輸出檔在執行期間被建立，未覆蓋：${out.abs}（要覆寫加 --force）` : `寫入計畫檔失敗：${err.message}`);
  }
  Object.assign(result, { ok: true, output: out.abs, outputRel: out.rel, raw: it.response });
  Object.assign(result.agy, { conversationId: it.conversationId, usage: it.usage, deniedActions: it.deniedActions });
  result.nextSteps = [`審閱並修訂草案：${out.rel}`, `送 Codex 審計畫：plan-review ${out.rel} --json`];
  emit(result, options.json, renderPlanArchitect);
}

function renderPlanArchitect(r) {
  if (!r.ok) {
    const lines = [`✗ plan-architect 失敗（reason=${r.reason}）`, `  ${r.error ?? "(無錯誤訊息)"}`];
    if (r.fallback === "claude") lines.push("  → 降級：由 Claude 自己寫計畫（流程不中斷）");
    return `${lines.join("\n")}\n`;
  }
  let preview = "";
  try {
    preview = fs.readFileSync(r.output, "utf8").split("\n").slice(0, 20).join("\n");
  } catch {
    preview = "";
  }
  const a = r.agy ?? {};
  return `# Antigravity plan-architect\nOutput: ${r.output}\nagy: ${a.bin ?? "?"}  model=${a.model ?? "default"}  effort=${a.effort ?? "default"}  ${Math.round((a.durationMs ?? 0) / 1000)}s  conversation=${a.conversationId ?? "?"}\n\n${preview}\n…\n\n## Next steps\n${(r.nextSteps ?? []).map((s) => `- ${s}`).join("\n")}\n`;
}

// ---------- resolve / quota / preflight ----------
function cmdResolve(argv) {
  const { options } = parseArgv(argv, { booleanOptions: ["json"] });
  const r = resolveCompanion();
  const result = r.ok ? { ok: true, kind: "resolve", ...r } : localError("resolve", r.error, { candidates: r.candidates });
  emit(result, options.json, (x) => (x.ok ? `官方 codex plugin ${x.version}\n${x.scriptPath}\n` : `✗ ${x.error}\n`));
}

async function cmdQuota(argv) {
  const { options } = parseArgv(argv, { valueOptions: ["cwd", "threshold"], booleanOptions: ["json"] });
  const root = projectRoot(options.cwd);
  const { config: cfg } = loadConfig(root);
  if (cfg.reviewer === "claude") return emit({ ok: true, kind: "quota", reason: null, disabled: true, reviewer: "claude", threshold: null, quota: null, error: null }, options.json, renderQuota);
  const threshold = options.threshold !== undefined ? Number(options.threshold) : cfg.quotaThreshold;
  const q = quotaView(await readQuota({ threshold }));
  const result = { ok: q.status !== "unknown", kind: "quota", reason: q.status === "unknown" ? "codex-error" : null, threshold, quota: q, error: q.error };
  emit(result, options.json, renderQuota);
}

/** 在 TOML 文字中找 [windows] 表的行範圍（含表頭行；到下一個 [table] 前）。找不到回 null。 */
function findWindowsTable(lines) {
  const start = lines.findIndex((l) => /^\s*\[windows\]\s*(#.*)?$/.test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}

function windowsSandboxCheck() {
  if (process.platform !== "win32") return { status: "ok", detail: "非 Windows，無需設定" };
  const file = path.join(codexHomeDir(), "config.toml");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const lines = text.split(/\r?\n/);
  const table = findWindowsTable(lines);
  const sandboxLine = table ? lines.slice(table.start + 1, table.end).find((l) => /^\s*sandbox\s*=/.test(l)) : null;
  const m = sandboxLine ? sandboxLine.match(/^\s*sandbox\s*=\s*"([^"]*)"/) : null;
  const value = m ? m[1] : null;
  if (value === "unelevated") return { status: "ok", detail: `${file}: [windows] sandbox = "unelevated"`, file };
  if (value === "elevated") {
    return {
      status: "warn",
      detail: `${file}: [windows] sandbox = "elevated"——需已完成管理員端沙箱設定；若 Codex review 回 "blocked by policy"，改成 "unelevated"`,
      fix: `preflight --write-windows-sandbox 會把它改為 "unelevated"`,
      file
    };
  }
  return {
    status: "fail",
    detail: value
      ? `${file}: [windows] sandbox = "${value}" 不是支援的值（elevated | unelevated）`
      : `${file} 未設定 [windows] sandbox；Codex 在沙箱內跑 git 會被 "blocked by policy" 擋住`,
    fix: `在 ${file} 的 [windows] 表設定：sandbox = "unelevated"（或執行 preflight --write-windows-sandbox）`,
    file
  };
}

/** TOML 感知寫入：已有 [windows] 表 → 就地改/加 sandbox 行；沒有 → 檔尾新增表。不會產生重複表。 */
function writeWindowsSandbox(file) {
  const symlinkErr = refuseSymlink(file);
  if (symlinkErr) throw new Error(symlinkErr);
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const lines = text.split(/\r?\n/);
  const table = findWindowsTable(lines);
  const assignment = 'sandbox = "unelevated"';
  if (table) {
    const idx = lines.slice(table.start + 1, table.end).findIndex((l) => /^\s*sandbox\s*=/.test(l));
    if (idx >= 0) lines[table.start + 1 + idx] = assignment;
    else lines.splice(table.start + 1, 0, assignment);
  } else {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    if (lines.length) lines.push("");
    lines.push("[windows]", assignment);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join("\n").replace(/\n*$/, "")}\n`, "utf8");
}

async function cmdPreflight(argv) {
  const { options } = parseArgv(argv, { valueOptions: ["cwd"], booleanOptions: ["json", "write-windows-sandbox"] });
  const root = projectRoot(options.cwd);
  const { config: cfg, source, warning } = loadConfig(root);
  const checks = [];
  const claudeOnly = cfg.reviewer === "claude";
  const skip = (name) => ({ name, required: false, status: "skip", detail: "reviewer=claude，已停用（不需要 Codex）" });

  const comp = claudeOnly ? { ok: false } : resolveCompanion();
  if (claudeOnly) checks.push(skip("companion"));
  else {
    checks.push({
      name: "companion",
      required: true,
      status: comp.ok ? "ok" : "fail",
      detail: comp.ok ? `codex@openai-codex ${comp.version}（${comp.installPath}）` : comp.error
    });
  }

  if (claudeOnly) checks.push(skip("codexCli"), skip("codexAuth"), skip("reviewGate"));
  if (comp.ok) {
    const r = runCompanion(["setup", "--json"], { cwd: root, scriptPath: comp.scriptPath, timeoutMs: 60_000 });
    const p = parseJsonLoose(r.stdout);
    checks.push({
      name: "codexCli",
      required: true,
      status: p?.codex?.available ? "ok" : "fail",
      detail: p?.codex?.detail ?? tailLines(r.stderr) ?? "無法取得 setup 結果",
      fix: p?.codex?.available ? undefined : "npm install -g @openai/codex"
    });
    checks.push({
      name: "codexAuth",
      required: true,
      status: p?.auth?.loggedIn ? "ok" : "fail",
      detail: p?.auth?.detail ?? "未知",
      fix: p?.auth?.loggedIn ? undefined : "在終端機執行 codex login"
    });
    checks.push({
      name: "reviewGate",
      required: false,
      status: p?.reviewGateEnabled ? "warn" : "ok",
      detail: p?.reviewGateEnabled ? "官方 review gate 已開啟——撞限額會無限迴圈，建議 /codex:setup --disable-review-gate" : "官方 review gate 關閉（正確）"
    });
  }

  const top = gitTopLevel(root);
  checks.push({ name: "git", required: true, status: top ? "ok" : "fail", detail: top ? `git 根：${top}` : `${root} 不是 git repo`, fix: top ? undefined : "git init（不需 commit 或 remote）" });

  if (claudeOnly) checks.push(skip("windowsSandbox"));
  else {
    let ws = windowsSandboxCheck();
    if (ws.status !== "ok" && options["write-windows-sandbox"]) {
      try {
        writeWindowsSandbox(ws.file);
        ws = { ...windowsSandboxCheck(), written: true };
      } catch (err) {
        ws = { ...ws, detail: `${ws.detail}；自動寫入失敗：${err.message}` };
      }
    }
    checks.push({ name: "windowsSandbox", required: true, ...ws });
  }

  let q = null;
  if (claudeOnly) checks.push(skip("quota"));
  else {
    q = await quotaFor(cfg);
    const tokenExpired = q.status === "unknown" && /token_expired|401 Unauthorized/.test(q.error || "");
    if (tokenExpired) {
      // codex login status 會說已登入，但後端已拒絕 token（升級方案、久未使用都會發生）
      const auth = checks.find((c) => c.name === "codexAuth");
      if (auth) {
        auth.status = "fail";
        auth.detail = "登入 token 已過期（後端回 401 token_expired），雖然 codex login status 顯示已登入";
        auth.fix = "在終端機執行：codex logout 然後 codex login";
      }
    }
    checks.push({
      name: "quota",
      required: false,
      status: q.status === "exhausted" ? "warn" : q.status === "unknown" ? "warn" : "ok",
      detail: tokenExpired ? "查詢失敗：token 過期（見 codexAuth）" : quotaMessage(q)
    });
  }

  // Antigravity 規劃層（選配）：只回報，不影響 ready
  if (cfg.planner === "off") checks.push({ name: "planner", required: false, status: "skip", detail: "planner=off，Antigravity 規劃層已停用" });
  else {
    const a = findAgy();
    checks.push({
      name: "planner",
      required: false,
      status: a.ok ? "ok" : "warn",
      detail: a.ok ? `Antigravity CLI agy（${a.bin}）` : "找不到 agy（選配；未裝時 plan-architect 自動降級為 Claude 自己寫計畫）",
      fix: a.ok ? undefined : "curl -fsSL https://antigravity.google/cli/install.sh | bash 並登入；不想用就在設定檔設 \"planner\": \"off\""
    });
  }

  checks.push({ name: "config", required: false, status: warning ? "warn" : "ok", detail: warning ?? `${source === "defaults" ? "使用預設值" : source}` });
  const { checksSource, checksWarnings } = loadConfig(root);
  checks.push({
    name: "groundTruth",
    required: false,
    status: checksWarnings.length ? "warn" : "ok",
    detail: cfg.checks.length
      ? `${cfg.checks.length} 條機械檢查（${checksSource}，逾時 ${cfg.checksTimeoutSec}s）：${cfg.checks.join(" ; ")}`
      : `未設定機械檢查（可在 <規則根>/${LOCAL_CONFIG_REL} 設 "checks": ["npm test"]，此檔不進 git）`,
    fix: checksWarnings.length ? checksWarnings.join("；") : undefined
  });

  const ready = checks.every((c) => !c.required || c.status === "ok");
  const result = { ok: ready, kind: "preflight", reason: ready ? null : "local-error", root, config: cfg, checks, quota: q };
  emit(result, options.json, renderPreflight);
}

// ---------- state ----------
function cmdState(argv) {
  const { options } = parseArgv(argv, {
    valueOptions: ["cwd", "add-unreviewed", "reason", "kind", "scope", "error", "id"],
    booleanOptions: ["json", "list", "clear", "self-reviewed", "all"]
  });
  const roots = rootsOrFail("state", options, renderState);
  if (!roots) return;
  const root = roots.reviewRoot;
  if (options["add-unreviewed"] !== undefined) {
    if (!options["add-unreviewed"] || options["add-unreviewed"].startsWith("--")) {
      return emit(localError("state", `--add-unreviewed 後面要接描述文字（收到「${options["add-unreviewed"] || ""}」）；旗標請放在描述之後`), options.json, (x) => `✗ ${x.error}\n`);
    }
    const entry = addUnreviewed(root, {
      description: options["add-unreviewed"],
      reason: options.reason || "codex-error",
      kind: options.kind || "review",
      scope: options.scope || "working-tree",
      error: options.error || null,
      selfReviewed: Boolean(options["self-reviewed"])
    });
    return emit({ ok: true, kind: "state", action: "add", entry, file: stateFile(root) }, options.json, (x) => `已記入未審清單 #${x.entry.id}：${x.entry.description}\n`);
  }
  if (options.clear) {
    const n = clearUnreviewed(root, options.id ? [options.id] : null);
    return emit({ ok: true, kind: "state", action: "clear", removed: n, file: stateFile(root) }, options.json, (x) => `已清除 ${x.removed} 筆未審條目\n`);
  }
  // 在規則根執行（沒指定 --cwd 到 sub-repo）時，一併列出所有 sub-repo 的 state；壞檔只警告
  const aggregate = options.all || (path.resolve(root) === path.resolve(roots.configRoot) && !options.cwd);
  if (aggregate) {
    const { states, warnings } = loadAllStates(roots.configRoot);
    const own = stateFile(root);
    if (!states.some((s) => s.file === own)) {
      const st = loadState(root);
      states.unshift({ ...st, file: own });
    }
    const repos = states.map((s) => ({ file: s.file, reviewRoot: s.reviewRoot || root, unreviewed: s.unreviewed, rounds: s.rounds, staleCount: s.unreviewed.filter((e) => e.stale).length }));
    return emit({ ok: true, kind: "state", action: "list", aggregate: true, configRoot: roots.configRoot, repos, warnings }, options.json, renderStateAll);
  }
  const st = loadState(root);
  emit({ ok: true, kind: "state", action: "list", file: stateFile(root), reviewRoot: root, configRoot: roots.configRoot, unreviewed: st.unreviewed, rounds: st.rounds, staleCount: st.staleCount }, options.json, renderState);
}

function renderStateAll(r) {
  if (!r.ok) return `✗ ${r.error}\n`;
  const lines = [`規則根 ${r.configRoot}（${r.repos.length} 個 repo）`];
  for (const repo of r.repos) {
    lines.push(`\n[${repo.reviewRoot}]`);
    lines.push(renderState({ ok: true, unreviewed: repo.unreviewed, staleCount: repo.staleCount }).trimEnd());
  }
  for (const w of r.warnings ?? []) lines.push(`  ⚠ ${w}`);
  return `${lines.join("\n")}\n`;
}

// ---------- snippet ----------
function snippetText() {
  return [
    SNIPPET_START,
    "## Codex 協作（codex-dispatch）",
    "- 本專案啟用 codex-dispatch：Claude 規劃與實作，Codex 只審不寫。規則正本：Skill `codex-dispatch:dispatch`（動工前先讀）。",
    "- 設定：`.claude/codex-dispatch.config.json`（門檻、輪數上限、失敗策略）；未審清單：`.claude/state/codex-dispatch.json`。",
    "- Codex 失敗絕不阻塞或無限重試：審 diff 失敗→記入未審清單繼續做；審計畫/救援失敗→詢問使用者。收工前補審或逐項標記「未經 Codex 審查」。",
    "- 使用者照常下指令即可，不需背 Codex 指令。",
    SNIPPET_END,
    ""
  ].join("\n");
}

/** 接線目標：CLAUDE.md（進 git，全隊共用）或 CLAUDE.local.md（只在本機）。兩者 Claude Code 都會載入。 */
const SNIPPET_TARGETS = { claude: "CLAUDE.md", local: "CLAUDE.local.md" };

/**
 * 掃描兩個候選檔的標記狀態。回 [{name, file, state: "missing"|"absent"|"valid"|"invalid", error?, lines?, loc?}]
 * 任何寫入／移除都必須先跑這個；有 invalid 就不得動任何檔。
 */
function scanSnippetTargets(root) {
  return Object.entries(SNIPPET_TARGETS).map(([name, base]) => {
    const file = path.join(root, base);
    const symlinkErr = refuseSymlink(file);
    if (symlinkErr) return { name, file, state: "invalid", error: symlinkErr };
    if (!fs.existsSync(file)) return { name, file, state: "missing" };
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split(/\r?\n/);
    const loc = locateSnippet(lines);
    if (loc.error) return { name, file, state: "invalid", error: loc.error, text };
    if (loc.absent) return { name, file, state: "absent", text };
    return { name, file, state: "valid", loc, lines, text };
  });
}

/** CLAUDE.local.md 是否會被 git 忽略／是否已被追蹤（用 git 的有效規則，不自己讀 .gitignore） */
function gitIgnoreStatus(root, rel) {
  const inRepo = Boolean(gitTopLevel(root));
  if (!inRepo) return { git: false };
  // 在鎖內呼叫：加 timeout，避免 git 卡住讓鎖被判定 stale 而被搶走
  const opts = { cwd: root, encoding: "utf8", windowsHide: true, timeout: 5000 };
  const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", rel], opts).status === 0;
  const ignored = spawnSync("git", ["check-ignore", "-q", "--", rel], opts).status === 0;
  return { git: true, tracked, ignored };
}

function cmdSnippet(argv) {
  const { options } = parseArgv(argv, { valueOptions: ["cwd", "target"], booleanOptions: ["json", "write", "local"] });
  const root = projectRoot(options.cwd);
  const snippet = snippetText();
  const render = (x) => {
    if (!x.ok) return `✗ ${x.error}\n`;
    const where = x.presentIn.length ? `（已接線：${x.presentIn.join("、")}）` : "（尚未接線：CLAUDE.md / CLAUDE.local.md 都沒有標記段）";
    const w = (x.warnings ?? []).map((s) => `  ⚠ ${s}`).join("\n");
    if (x.written) return `${x.updated ? "已更新" : "已寫入"} ${x.file}\n${w ? `${w}\n` : ""}`;
    return `${where}\n${w ? `${w}\n` : ""}\n${x.snippet}`;
  };
  const fail = (error) => emit(localError("snippet", error), options.json, render);

  const targetName0 = options.target || (options.local ? "local" : null);
  if (targetName0 && !SNIPPET_TARGETS[targetName0]) return fail(`--target 只接受 claude 或 local（收到「${targetName0}」）`);

  if (!options.write) {
    const scan = scanSnippetTargets(root);
    const invalid = scan.filter((s) => s.state === "invalid");
    if (invalid.length) return fail(invalid.map((s) => `${s.file}：${s.error}`).join("；"));
    const presentIn = scan.filter((s) => s.state === "valid").map((s) => path.basename(s.file));
    const warnings = presentIn.length > 1 ? ["CLAUDE.md 與 CLAUDE.local.md 都含標記段；請保留一個（可用 unwire 清掉再 setup）"] : [];
    return emit({ ok: true, kind: "snippet", presentIn, files: scan.map((s) => ({ file: s.file, state: s.state })), warnings, snippet }, options.json, render);
  }

  // 寫入：整段在專案鎖內做（掃描 → 決定目標 → 寫），兩個視窗同時 setup 也不會各寫一個檔；temp 檔失敗時清掉
  let outcome;
  try {
    outcome = withLock(root, () => {
      const scan = scanSnippetTargets(root);
      const invalid = scan.filter((s) => s.state === "invalid");
      if (invalid.length) return { error: invalid.map((s) => `${s.file}：${s.error}`).join("；") };
      const valid = scan.filter((s) => s.state === "valid");
      if (valid.length > 1) return { error: "兩個檔都含標記段，拒絕寫入；請先 unwire 清理" };
      // 決定目標：明確指定 > 已接線的那個檔 > 預設 CLAUDE.md
      const existingTarget = valid[0] ?? null;
      const targetName = targetName0 || (existingTarget ? existingTarget.name : "claude");
      if (existingTarget && existingTarget.name !== targetName) {
        return { error: `${path.basename(existingTarget.file)} 已含標記段，不能再寫到 ${SNIPPET_TARGETS[targetName]}（會雙重接線）；要換目標請先 unwire` };
      }
      const target = scan.find((s) => s.name === targetName);
      const warnings = [];
      if (targetName === "local") {
        const gs = gitIgnoreStatus(root, SNIPPET_TARGETS.local);
        if (gs.git && gs.tracked) warnings.push("CLAUDE.local.md 已被 git 追蹤——它本該只在本機；請 git rm --cached 並加入 .gitignore");
        else if (gs.git && !gs.ignored) warnings.push("CLAUDE.local.md 未被 .gitignore 忽略；建議加一行 CLAUDE.local.md（本工具不代改 .gitignore）");
      }
      let next;
      if (target.state === "valid") {
        const { start, end } = target.loc;
        const lines = [...target.lines.slice(0, start), ...snippet.trimEnd().split("\n"), ...target.lines.slice(end + 1)];
        next = `${lines.join("\n").replace(/\n*$/, "")}\n`;
      } else {
        const existing = target.text ?? "";
        next = `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${existing ? "\n" : ""}${snippet}`;
      }
      const tmp = `${target.file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      try {
        fs.writeFileSync(tmp, next, "utf8");
        // rename 前最後一次確認：鎖仍是我的、另一檔沒在這期間被接線、目標沒被外部編輯器改過
        if (!lockStillOwned(root)) throw new Error("專案鎖在寫入前被其他程序接手（可能是本程序停頓過久），為安全起見中止；請重新執行");
        const other = scanSnippetTargets(root).find((s) => s.name !== targetName);
        if (other && other.state === "valid") throw new Error(`${path.basename(other.file)} 在掃描之後被接線，為避免雙重接線而中止；請重新執行`);
        const nowText = fs.existsSync(target.file) ? fs.readFileSync(target.file, "utf8") : null;
        if ((target.text ?? null) !== nowText) throw new Error(`${target.file} 在掃描之後被修改，為避免蓋掉新內容而中止；請重新執行`);
        fs.renameSync(tmp, target.file);
      } catch (err) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* ignore */
        }
        return { error: err.message };
      }
      return { file: target.file, updated: target.state === "valid", warnings };
    });
  } catch (err) {
    return fail(`無法取得專案鎖：${err.message}`);
  }
  if (outcome.error) return fail(outcome.error);
  emit({ ok: true, kind: "snippet", file: outcome.file, presentIn: [path.basename(outcome.file)], written: true, updated: outcome.updated, warnings: outcome.warnings, snippet }, options.json, render);
}

// ---------- unwire（反接線） ----------
/** 找 CLAUDE.md 的標記段：必須恰好各一、start 在前。回 {start,end} 行索引或 {error}。 */
function locateSnippet(lines) {
  const starts = lines.map((l, i) => (l.trim() === SNIPPET_START ? i : -1)).filter((i) => i >= 0);
  const ends = lines.map((l, i) => (l.trim() === SNIPPET_END ? i : -1)).filter((i) => i >= 0);
  if (starts.length === 0 && ends.length === 0) return { absent: true };
  if (starts.length !== 1 || ends.length !== 1) return { error: `標記數量不對（start ${starts.length}、end ${ends.length}），需各恰好一個；請手動整理後再跑` };
  if (starts[0] > ends[0]) return { error: "標記順序相反（end 在 start 前）；請手動整理後再跑" };
  return { start: starts[0], end: ends[0] };
}

/**
 * 路徑安全：root 到 file 的每一層都不能是 symlink，且 realpath 必須留在 root 內。
 * 不存在的層級視為安全（尚未建立）。回 null 表示安全，否則回錯誤訊息。
 */
function unsafePath(root, file) {
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return `${file} 不在專案根 ${root} 內`;
  let cur = root;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return `${cur} 是 symlink，拒絕處理`;
    } catch {
      return null; // 這層不存在 → 之後也不存在
    }
  }
  return fs.existsSync(file) && !insideRoot(root, file) ? `${file} 解析後不在專案根內` : null;
}

function cmdUnwire(argv) {
  const { options } = parseArgv(argv, { valueOptions: ["root", "cwd"], booleanOptions: ["json", "yes", "purge-config", "purge-state"] });
  // unwire 在「規則根」執行（接線段在那裡）；--root 明確指定，否則從 cwd 往上找
  const root = options.root ? path.resolve(options.root) : resolveRoots(options.cwd).configRoot;
  const dryRun = !options.yes;
  const actions = [];
  const warnings = [];
  const fail = (error) => emit(localError("unwire", error, { dryRun, actions, warnings }), options.json, renderUnwire);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return fail(`專案根不存在：${root}`);

  // ===== 階段 1：只規劃，不動任何檔案 =====
  const cfgFile = path.join(root, CONFIG_REL);
  const stFile = stateFile(root);
  const pendingFile = path.join(path.dirname(stFile), "codex-pending.md");
  for (const f of [...Object.values(SNIPPET_TARGETS).map((b) => path.join(root, b)), cfgFile, stFile, pendingFile]) {
    const err = unsafePath(root, f);
    if (err) return fail(err);
  }

  // CLAUDE.md 與 CLAUDE.local.md 都掃；任一檔標記畸形 → 整體中止（尚未動任何檔）
  const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
  const scan = scanSnippetTargets(root);
  const invalid = scan.filter((s) => s.state === "invalid");
  if (invalid.length) return fail(invalid.map((s) => `${s.file}：${s.error}`).join("；"));
  const claudePlans = []; // [{file, mode:"delete"|"modify", remaining, loc, hash}]
  for (const s of scan.filter((x) => x.state === "valid")) {
    const rest = [...s.lines.slice(0, s.loc.start), ...s.lines.slice(s.loc.end + 1)];
    while (rest.length && rest[rest.length - 1].trim() === "") rest.pop();
    const remaining = rest.join("\n");
    const hash = sha(s.text); // 執行前重讀比對，避免用過期快照蓋掉別人剛改的內容
    claudePlans.push(remaining.trim() === "" ? { file: s.file, mode: "delete", loc: s.loc, hash } : { file: s.file, mode: "modify", loc: s.loc, remaining, kept: rest.length, hash });
  }

  const purgeConfig = options["purge-config"] && fs.existsSync(cfgFile);
  if (fs.existsSync(cfgFile) && !purgeConfig) warnings.push(`保留使用者設定 ${cfgFile}（要刪加 --purge-config）`);

  // state：自身 + 規則根底下所有 sub-repo 的 state（submodule 佈局）
  const { states: allStates, warnings: stateWarnings } = loadAllStates(root);
  const statePaths = [...new Set([...allStates.map((s) => s.file), pendingFile].filter((p) => fs.existsSync(p)))];
  const purgeStateWanted = options["purge-state"] && statePaths.length > 0;
  if (statePaths.length) {
    const pendingTotal = allStates.reduce((n, s) => n + s.unreviewed.length, 0);
    if (pendingTotal) {
      warnings.push(`⚠ 未審清單仍有 ${pendingTotal} 筆（${allStates.flatMap((s) => s.unreviewed.map((e) => `#${e.id} ${e.description}`)).join("；")}）`);
    }
    warnings.push(...stateWarnings.map((w) => `⚠ ${w}`));
    if (!purgeStateWanted) warnings.push(`保留工作流狀態 ${stFile}${allStates.length > 1 ? ` 等 ${allStates.length} 個檔` : ""}（要刪加 --purge-state；請先關閉其他 Claude session）`);
  }

  // 規劃清單（執行順序：state → config → CLAUDE.md；最可能失敗的鎖操作放最前，失敗時什麼都還沒動）
  if (purgeStateWanted) for (const p of statePaths) actions.push({ file: p, action: "delete", detail: "--purge-state（在 state 鎖內刪除）" });
  if (purgeConfig) actions.push({ file: cfgFile, action: "delete", detail: "--purge-config" });
  for (const p of claudePlans) {
    if (p.mode === "delete") actions.push({ file: p.file, action: "delete", detail: `刪除標記段（第 ${p.loc.start + 1}–${p.loc.end + 1} 行）後整檔為空，刪除檔案` });
    else actions.push({ file: p.file, action: "modify", detail: `刪除標記段第 ${p.loc.start + 1}–${p.loc.end + 1} 行，其餘 ${p.kept} 行保留` });
  }

  // ===== 階段 2：執行（每一步前重新驗證路徑，防檢查後被換成 symlink；任一步失敗回報已完成/未完成）=====
  if (!dryRun) {
    const mark = (file, status) => {
      const a = actions.find((x) => x.file === file && !x.status);
      if (a) a.status = status;
    };
    const guard = (file) => {
      const err = unsafePath(root, file);
      if (err) throw new Error(err);
    };
    // 外部編輯器不會配合我們的鎖，雜湊檢查與 rename 之間永遠有空隙 → 動手前先備份到 state 目錄，撞到也找得回來
    const backupDir = path.dirname(stateFile(root));
    const guardClaudeMd = (p) => {
      guard(p.file);
      const current = fs.readFileSync(p.file, "utf8");
      if (sha(current) !== p.hash) throw new Error(`${p.file} 在預覽之後被修改過，為避免蓋掉新內容而中止；請重新執行 unwire`);
      fs.mkdirSync(backupDir, { recursive: true });
      const backup = path.join(backupDir, `${path.basename(p.file)}.${new Date().toISOString().replace(/[:.]/g, "-")}.bak`);
      fs.writeFileSync(backup, current, "utf8");
      warnings.push(`已備份原 ${path.basename(p.file)} → ${backup}`);
    };
    try {
      // 先把所有目標檢查完、備份完（零修改），任一失敗此時中止什麼都沒動；全部通過才進入破壞性操作
      for (const p of claudePlans) guardClaudeMd(p);
      if (purgeStateWanted) for (const p of statePaths) guard(p);
      if (purgeConfig) guard(cfgFile);

      if (purgeStateWanted) {
        const { removed, skipped } = purgeAllStates(root); // 拿不到鎖會拋錯 → 此時尚未動任何檔案
        for (const p of removed) mark(p, "done");
        for (const s of skipped) warnings.push(`⚠ 未刪（無法驗證）：${s}`);
      }
      if (purgeConfig) {
        guard(cfgFile);
        fs.unlinkSync(cfgFile);
        mark(cfgFile, "done");
      }
      for (const p of claudePlans) {
        // 動手前一刻再驗一次路徑與內容雜湊（備份已在 preflight 做過）：縮小「別人剛改了、我用舊快照蓋掉」的窗口
        guard(p.file);
        if (sha(fs.readFileSync(p.file, "utf8")) !== p.hash) throw new Error(`${p.file} 在檢查之後又被修改，為避免蓋掉新內容而中止；請重新執行 unwire`);
        if (p.mode === "delete") {
          fs.unlinkSync(p.file); // unlink 不跟隨 symlink
        } else {
          // 寫暫存檔再 rename：rename 取代的是目標本身，不會跟隨 symlink 寫到別處
          const tmp = `${p.file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
          fs.writeFileSync(tmp, `${p.remaining}\n`, "utf8");
          fs.renameSync(tmp, p.file);
        }
        mark(p.file, "done");
      }
    } catch (err) {
      for (const a of actions) if (!a.status) a.status = "not-done";
      const done = actions.filter((a) => a.status === "done").map((a) => a.file);
      return fail(`執行中斷：${err.message}${done.length ? `；已完成：${done.join(", ")}` : "（未動任何檔案）"}；其餘未執行`);
    }
  }

  const next = [
    "plugin 本體請另外執行：claude plugin uninstall codex-dispatch@codex-dispatch-plugin --scope local",
    "（本指令永不碰 plans/、也不動 ~/.codex/config.toml 與官方 codex plugin）"
  ];
  emit({ ok: true, kind: "unwire", root, dryRun, actions, warnings, next }, options.json, renderUnwire);
}

function renderUnwire(r) {
  const lines = [`codex-dispatch unwire — ${r.dryRun ? "預覽（dry-run，未動任何檔案）" : "已執行"}${r.root ? `  root=${r.root}` : ""}`];
  if (!r.ok) lines.push(`✗ ${r.error}`);
  if (r.actions?.length) {
    lines.push(r.dryRun ? "將執行：" : "已執行：");
    for (const a of r.actions) lines.push(`  - [${a.action}]${a.status ? ` (${a.status})` : ""} ${a.file}  ${a.detail}`);
  } else if (r.ok) {
    lines.push("（沒有可移除的接線）");
  }
  for (const w of r.warnings ?? []) lines.push(`  ${w}`);
  if (r.ok && r.dryRun && r.actions?.length) lines.push("確認後加 --yes 執行。");
  for (const n of r.next ?? []) lines.push(n);
  return `${lines.join("\n")}\n`;
}

// ---------- 渲染 ----------
function renderFindings(findings) {
  if (!findings || findings.length === 0) return "（無 findings）\n";
  return `${findings
    .map((f) => {
      const loc = f.file ? ` — ${f.file}${f.line_start ? `:${f.line_start}${f.line_end && f.line_end !== f.line_start ? `-${f.line_end}` : ""}` : ""}` : "";
      const conf = typeof f.confidence === "number" ? ` (confidence ${f.confidence})` : "";
      return `- ${f.index ? `#${f.index} ` : ""}[${f.severity.toUpperCase()}] ${f.title}${loc}${conf}\n  ${f.body}${f.recommendation ? `\n  → ${f.recommendation}` : ""}`;
    })
    .join("\n")}\n`;
}

function renderFailure(r) {
  if (r.reason === "reviewer-claude") {
    const lines = [`○ ${r.kind}：reviewer=claude，Codex 已停用 → 改走 Claude 自審 subagent`, `  Target: ${r.target?.label ?? "?"}${r.target?.base ? `（base ${r.target.base}）` : ""}`, `  Root: ${r.reviewRoot ?? "?"}`];
    if (r.delta) lines.push(`  Delta: git diff --no-renames ${r.delta.fromTree} ${r.delta.toTree}（${r.delta.paths.length} 檔）`);
    if (r.checks?.length) lines.push("  機械檢查：", renderChecks(r.checks));
    for (const w of r.checksWarnings ?? []) lines.push(`  ⚠ ${w}`);
    return `${lines.join("\n")}\n`;
  }
  const lines = [`✗ ${r.kind} 失敗（reason=${r.reason}，attempts=${r.attempts}）`, `  ${r.error ?? "(無錯誤訊息)"}`];
  if (r.checks?.length) lines.push("  機械檢查：", renderChecks(r.checks));
  if (r.quota) lines.push(`  ${quotaMessage(r.quota)}`);
  for (const w of r.checksWarnings ?? []) lines.push(`  ⚠ ${w}`);
  return `${lines.join("\n")}\n`;
}

function renderReview(r) {
  if (!r.ok) return renderFailure(r);
  const checksLine = r.checks?.length ? `\nGround truth:\n${renderChecks(r.checks)}` : r.checksSkipped ? "\n⚠ 機械檢查已跳過（--skip-checks）" : "";
  const warnLines = (r.checksWarnings ?? []).map((w) => `\n⚠ ${w}`).join("");
  const head = `# Codex ${r.kind}${r.mode ? ` (${r.mode})` : ""}\nTarget: ${r.target?.label ?? "?"}${r.stage === "verify" ? `\nStage: verify（只驗收修正；宣稱已修 #${(r.fixed ?? []).join(", #")}）` : ""}${r.round ? `\nRound: ${r.round}/${r.maxRounds}` : ""}${r.quota ? `\n${quotaMessage(r.quota)}` : ""}${checksLine}${warnLines}${r.submodulesSkipped ? `\n⚠ 未審到 submodule 內的改動：${r.submodulesSkipped.join(", ")}（請 --cwd 進該 repo 另外送審）` : ""}\n`;
  if (r.verdict === null || r.verdict === undefined) return `${head}\n${r.raw ?? ""}\n${r.note ? `\n（${r.note}）\n` : ""}`;
  const low = r.lowConfidence?.length ? `\n## Low confidence (< ${r.confidenceThreshold})\n${renderFindings(r.lowConfidence)}` : "";
  const oos = r.outOfScope?.length ? `\n## Out of scope（不在這次修正範圍內，只呈現、不處理）\n${renderFindings(r.outOfScope)}` : "";
  const notes = `${r.treeChangedDuringReview ? "\n⚠ 審查期間 working tree 有變動；下次驗收的 delta 會包含那些變動\n" : ""}${r.snapshotError ? `\n⚠ 快照失敗（${r.snapshotError}）：這批改動無法 --verify\n` : ""}`;
  return `${head}${r.strict ? "Mode: strict adversarial（未校準，只跑一次）\n" : ""}\nVerdict: ${r.verdict}\n${r.summary ? `${r.summary}\n` : ""}\n## Findings\n${renderFindings(r.findings)}${low}${oos}${notes}${r.nextSteps?.length ? `\n## Next steps\n${r.nextSteps.map((s) => `- ${s}`).join("\n")}\n` : ""}`;
}

function renderRescue(r) {
  if (!r.ok) return renderFailure(r);
  return `# Codex rescue${r.write ? " (write)" : " (read-only)"}\n${r.quota ? `${quotaMessage(r.quota)}\n` : ""}\n${r.raw ?? ""}\n${r.touchedFiles?.length ? `\nTouched files:\n${r.touchedFiles.map((f) => `- ${f}`).join("\n")}\n` : ""}`;
}

function renderQuota(r) {
  if (r.disabled) return "Codex 額度檢查已停用（reviewer=claude）\n";
  const q = r.quota;
  const lines = [quotaMessage(q), `  門檻 ${r.threshold}%`];
  if (q.secondary?.usedPercent !== undefined && q.secondary !== null) lines.push(`  secondary 窗口：${q.secondary.usedPercent}%${q.secondary.resetsAt ? `，重置 ${q.secondary.resetsAt}` : ""}`);
  return `${lines.join("\n")}\n`;
}

function renderPreflight(r) {
  const icon = { ok: "✓", warn: "⚠", fail: "✗", skip: "－" };
  const lines = r.checks.map((c) => `${icon[c.status]} ${c.name.padEnd(15)} ${c.detail}${c.fix ? `\n    → ${c.fix.replace(/\n/g, "\n      ")}` : ""}${c.written ? "\n    （已自動寫入）" : ""}`);
  return `codex-dispatch preflight — ${r.ok ? "READY" : "NOT READY"}\n${lines.join("\n")}\n`;
}

function renderState(r) {
  const lines = [`未審清單（${r.unreviewed.length} 筆${r.staleCount ? `，其中 ${r.staleCount} 筆超過 24h 未處理` : ""}）：`];
  for (const e of r.unreviewed) {
    lines.push(`- #${e.id} [${e.kind}/${e.reason}]${e.selfReviewed ? " [自審]" : ""}${e.stale ? " [STALE]" : ""} ${e.description}`);
    lines.push(`    ${e.createdAt}  head=${e.headSha ? e.headSha.slice(0, 8) : "-"}  files=${e.changedPaths?.length ?? 0}${e.quota?.resetsAt ? `  重置 ${e.quota.resetsAt}` : ""}`);
  }
  if (r.unreviewed.length === 0) lines.push("  （空）");
  return `${lines.join("\n")}\n`;
}

// ---------- help / main ----------
function help() {
  const header = fs.readFileSync(new URL(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n/, "");
  return `${header.replace(/^\/\*\*?\s?|^ \*\s?/gm, "")}\n預設設定：${JSON.stringify(DEFAULTS)}\n設定檔：<專案>/${CONFIG_REL}\n`;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "resolve":
      return cmdResolve(rest);
    case "quota":
      return cmdQuota(rest);
    case "preflight":
      return cmdPreflight(rest);
    case "review":
      return cmdReview(rest);
    case "plan-review":
      return cmdPlanReview(rest);
    case "rescue":
      return cmdRescue(rest);
    case "plan-architect":
      return cmdPlanArchitect(rest);
    case "state":
      return cmdState(rest);
    case "snippet":
      return cmdSnippet(rest);
    case "unwire":
      return cmdUnwire(rest);
    case "help":
    case "--help":
    case "-h":
    case undefined:
      process.stdout.write(help());
      return;
    default:
      process.stderr.write(`未知子指令：${cmd}\n\n${help()}`);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  process.stdout.write(`${JSON.stringify({ ok: false, kind: "dispatch", reason: "local-error", error: err?.stack || String(err) }, null, 2)}\n`);
  process.exitCode = 2;
});
