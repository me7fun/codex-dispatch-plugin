/**
 * Codex 額度查詢：codex app-server stdio JSON-RPC → account/rateLimits/read。
 * 實驗性 API（官方 plugin 未使用）：嚴格 timeout，任何失敗 → status "unknown"，絕不擋流程。查詢本身不耗 Codex 額度。
 */
import { spawn } from "node:child_process";

export const QUOTA_STATUS = ["available", "exhausted", "unknown"];

function toIso(sec, windowMins) {
  // 0／負數不是真的重置時間（否則會變成 1970 年而被當成已過期）。
  // 有窗口長度時：重置時間減窗口長度＝窗口開始；開始點不晚於 epoch 的值不可能是真的時間點（像「剩幾秒」），一樣不收。
  // 不能拿「現在」當下限：快照的數字要有新請求才更新，舊到幾天前的重置時間是真的（見 classifyQuota）。
  const floor = typeof windowMins === "number" && Number.isFinite(windowMins) && windowMins > 0 ? windowMins * 60 : 0;
  return typeof sec === "number" && Number.isFinite(sec) && sec > floor ? new Date(sec * 1000).toISOString() : null;
}

function windowView(w) {
  if (!w || typeof w !== "object") return null;
  const windowMins = typeof w.windowDurationMins === "number" ? w.windowDurationMins : null;
  return {
    usedPercent: typeof w.usedPercent === "number" ? w.usedPercent : null,
    windowMins,
    resetsAt: toIso(w.resetsAt, windowMins)
  };
}

/** 把 rateLimits 原始物件整理成扁平快照（尚未判定 status）。 */
export function normalizeRateLimits(raw) {
  const rl = raw?.rateLimits ?? raw?.rateLimitsByLimitId?.codex ?? null;
  if (!rl || typeof rl !== "object") return null;
  return {
    planType: rl.planType ?? null,
    reached: rl.rateLimitReachedType ?? null,
    spendControlReached: rl.spendControlReached ?? null,
    primary: windowView(rl.primary),
    secondary: windowView(rl.secondary),
    credits: rl.credits ?? null
  };
}

function isStale(w, nowMs) {
  if (!w || typeof w.resetsAt !== "string") return false;
  const t = Date.parse(w.resetsAt);
  // 不是正數時間（epoch 0 以前／解析不出來）→ 當成沒有重置時間，不算過期
  return Number.isFinite(t) && t > 0 && t <= nowMs;
}

/** 重置時間已過的窗口名稱（"primary" / "secondary"）。 */
export function staleWindowNames(snapshot, nowMs = Date.now()) {
  if (!snapshot) return [];
  return ["primary", "secondary"].filter((name) => isStale(snapshot[name], nowMs));
}

/** rateLimitReachedType 裡唯一和時間窗口有關的值；workspace_* 等其他值和窗口無關。 */
const WINDOW_REACHED = "rate_limit_reached";

/**
 * 是誰擋的：null＝沒擋；{ window: "primary"|"secondary", usedPercent, resetsAt }＝窗口擋；{ window: null, why: "reached"|"spend-control" }＝非窗口原因。
 * staleAsLive：重置時間已過的窗口照樣當成有效（送失敗後的 re-check 用，判斷失敗原因不套用過期豁免）。
 */
export function quotaBlocker(snapshot, threshold = 95, nowMs = Date.now(), { staleAsLive = false } = {}) {
  if (!snapshot) return null;
  // 花費上限和時間窗口無關，永遠擋
  if (snapshot.spendControlReached === true) return { window: null, why: "spend-control" };
  // workspace_* 或看不懂的值：和時間窗口無關，永遠擋
  if (snapshot.reached && snapshot.reached !== WINDOW_REACHED) return { window: null, why: "reached" };
  const stale = (w) => !staleAsLive && isStale(w, nowMs);
  const named = ["primary", "secondary"]
    .map((name) => ({ name, w: snapshot[name] }))
    .filter(({ w }) => w && typeof w.usedPercent === "number");
  const over = named.filter(({ w }) => !stale(w) && w.usedPercent >= threshold);
  if (over.length) {
    // 兩個都擋時指向較晚重置的那個（沒有重置時間＝不知道何時解除，算最晚）
    const at = ({ w }) => (w.resetsAt ? Date.parse(w.resetsAt) : Infinity);
    const { name, w } = over.reduce((a, b) => (at(b) > at(a) ? b : a));
    return { window: name, usedPercent: w.usedPercent, resetsAt: w.resetsAt ?? null };
  }
  // rate_limit_reached 沒說是哪個窗口：只有已過重置、當時達門檻的窗口能解釋它時，才當成重置前的舊狀態
  if (snapshot.reached && !named.some(({ w }) => stale(w) && w.usedPercent >= threshold)) return { window: null, why: "reached" };
  return null;
}

/**
 * 三態判定：exhausted / available / unknown
 * 要看重置時間：app-server 的數字要有新請求才更新，重置後仍回舊的用量；不看時間會因不送而永遠卡在 exhausted。
 * options.staleAsLive：見 quotaBlocker。
 */
export function classifyQuota(snapshot, threshold = 95, nowMs = Date.now(), options = {}) {
  if (!snapshot) return "unknown";
  if (quotaBlocker(snapshot, threshold, nowMs, options)) return "exhausted";
  const windows = [snapshot.primary, snapshot.secondary].filter((w) => w && typeof w.usedPercent === "number");
  if (windows.length === 0) return "unknown";
  return "available";
}

/** readQuota 的結果（純函式）：頂層 usedPercent／resetsAt 固定是 primary；blockedBy 只在 exhausted 時有值。 */
export function quotaResult(snap, threshold = 95, nowMs = Date.now(), options = {}) {
  const status = classifyQuota(snap, threshold, nowMs, options);
  return {
    status,
    usedPercent: snap.primary?.usedPercent ?? null,
    resetsAt: snap.primary?.resetsAt ?? null,
    planType: snap.planType,
    reached: snap.reached,
    primary: snap.primary,
    secondary: snap.secondary,
    staleWindows: staleWindowNames(snap, nowMs),
    blockedBy: status === "exhausted" ? quotaBlocker(snap, threshold, nowMs, options) : null,
    error: null
  };
}

function unknownQuota(error) {
  return { status: "unknown", usedPercent: null, resetsAt: null, planType: null, reached: null, primary: null, secondary: null, staleWindows: [], blockedBy: null, error };
}

/** 一行額度訊息；exhausted 時講清楚是哪個窗口（或哪個非窗口原因）擋的。 */
export function quotaMessage(q) {
  if (q.status === "unknown" && /token_expired|401 Unauthorized/.test(q.error || "")) {
    return "Codex 額度 unknown：登入 token 已過期，請在終端機執行 codex logout 再 codex login";
  }
  const plan = q.planType ? `（${q.planType}）` : "";
  const b = q.status === "exhausted" ? q.blockedBy : null;
  let head;
  if (b?.window) {
    head = `${b.window} 窗口已用 ${typeof b.usedPercent === "number" ? `${b.usedPercent}%` : "?"}${b.resetsAt ? `，重置 ${b.resetsAt}` : ""}`;
  } else if (b?.why === "spend-control") {
    head = "已達花費上限（spendControlReached）";
  } else if (b?.why === "reached") {
    head = `Codex 回報已達上限（rateLimitReachedType=${q.reached ?? "?"}）`;
  } else {
    const pct = typeof q.usedPercent === "number" ? `${q.usedPercent}%` : "?";
    head = `已用 ${pct}${q.resetsAt ? `，重置 ${q.resetsAt}` : ""}`;
  }
  const stale = Array.isArray(q.staleWindows) && q.staleWindows.length ? `；${q.staleWindows.join("、")} 窗口的重置時間已過，數字是重置前的舊值` : "";
  return `Codex 額度 ${q.status}${plan}：${head}${stale}${q.error ? `；查詢錯誤：${q.error}` : ""}`;
}

/**
 * @returns {Promise<{status:string, usedPercent:number|null, resetsAt:string|null, planType:string|null, reached:string|null, primary, secondary, staleWindows:string[], blockedBy:object|null, error:string|null}>}
 * staleAsLive：見 quotaBlocker（送失敗後的 re-check 傳 true）。
 */
export function readQuota({ timeoutMs = 10_000, threshold = 95, staleAsLive = false } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let buf = "";
    let stderr = "";
    let child = null;
    let timer = null;

    const finish = (payload) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try {
        // 先關 stdin：app-server 讀到 EOF 會自己結束。shell 模式下 kill 只殺得到外層 shell，
        // Windows 上 codex app-server 本身可能留下來
        if (child && child.stdin && !child.stdin.destroyed) child.stdin.end();
      } catch {
        /* ignore */
      }
      try {
        if (child) child.kill();
      } catch {
        /* ignore */
      }
      resolve(payload);
    };
    const fail = (error) => finish(unknownQuota(error));

    try {
      // 單一命令字串 + shell：Windows 才找得到 codex.cmd，且不觸發 Node DEP0190 警告
      child = spawn("codex app-server", { shell: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      return fail(`無法啟動 codex app-server：${err.message}`);
    }
    timer = setTimeout(() => fail(`額度查詢逾時（${timeoutMs}ms）`), timeoutMs);

    const send = (o) => {
      try {
        child.stdin.write(`${JSON.stringify(o)}\n`);
      } catch (err) {
        fail(`寫入 app-server 失敗：${err.message}`);
      }
    };

    child.on("error", (err) => fail(`codex app-server 錯誤：${err.message}`));
    // app-server 一啟動就結束時，寫 stdin 會非同步噴 EPIPE；沒接住整個 dispatch 會崩潰。
    // 只接住、不在這裡判失敗：交給 exit／逾時回報，才保留 stderr 最後一行（登入過期等提示靠它）
    child.stdin.on("error", () => {});
    child.on("exit", (code) => {
      if (!done) {
        const last = stderr.trim().split(/\r?\n/).filter(Boolean).pop();
        fail(`codex app-server 提前結束（exit ${code}）${last ? `：${last}` : ""}`);
      }
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.stdout.on("data", (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 0) {
          if (msg.error) return fail(`initialize 失敗：${msg.error.message ?? JSON.stringify(msg.error)}`);
          send({ jsonrpc: "2.0", method: "initialized" });
          send({ jsonrpc: "2.0", id: 1, method: "account/rateLimits/read", params: null });
        } else if (msg.id === 1) {
          if (msg.error) return fail(`account/rateLimits/read 失敗（${msg.error.code ?? "?"}）：${msg.error.message ?? ""}`);
          const snap = normalizeRateLimits(msg.result);
          if (!snap) return fail("rateLimits 回應缺少可辨識欄位");
          return finish(quotaResult(snap, threshold, Date.now(), { staleAsLive }));
        }
      }
    });

    send({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { clientInfo: { name: "codex-dispatch", title: "codex-dispatch", version: "0.1.0" } }
    });
  });
}
