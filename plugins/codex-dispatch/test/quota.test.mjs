/**
 * 額度判定純函式測試：classifyQuota / staleWindowNames 注入現在時間，驗證重置時間已過的窗口不再擋（花費上限照擋）。
 * 不 spawn codex；只 import lib/quota.mjs。
 * 執行：node --test plugins/codex-dispatch/test/*.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as quota from "../scripts/lib/quota.mjs";

const { classifyQuota, staleWindowNames, normalizeRateLimits } = quota;

const NOW = Date.parse("2026-06-15T12:00:00.000Z");
const PAST = new Date(NOW - 60 * 60 * 1000).toISOString();
const FUTURE = new Date(NOW + 60 * 60 * 1000).toISOString();
const AT_NOW = new Date(NOW).toISOString();

function win(usedPercent, resetsAt) {
  return { usedPercent, windowMins: 300, resetsAt };
}

function snap({ reached = null, spendControlReached = null, primary = null, secondary = null } = {}) {
  return { planType: "plus", reached, spendControlReached, primary, secondary, credits: null };
}

test("a. snapshot null → unknown", () => {
  assert.equal(classifyQuota(null, 95, NOW), "unknown");
});

test("b. 沒有帶數字的窗口：reached null → unknown；reached=rate_limit_reached → exhausted", () => {
  const noNum = { primary: win(null, FUTURE), secondary: null };
  assert.equal(classifyQuota(snap(noNum), 95, NOW), "unknown");
  assert.equal(classifyQuota(snap({ ...noNum, reached: "rate_limit_reached" }), 95, NOW), "exhausted");
});

test("c. spendControlReached true，窗口全部已過重置 → 仍 exhausted", () => {
  const s = snap({ spendControlReached: true, primary: win(10, PAST), secondary: win(10, PAST) });
  assert.equal(classifyQuota(s, 95, NOW), "exhausted");
});

test("d. primary 95%、重置還沒過 → exhausted", () => {
  assert.equal(classifyQuota(snap({ primary: win(95, FUTURE) }), 95, NOW), "exhausted");
});

test("e. primary 95% 已過重置；secondary 50% 還沒過 → available", () => {
  const s = snap({ primary: win(95, PAST), secondary: win(50, FUTURE) });
  assert.equal(classifyQuota(s, 95, NOW), "available");
});

test("f. primary 95% 已過重置；secondary 96% 還沒過 → exhausted", () => {
  const s = snap({ primary: win(95, PAST), secondary: win(96, FUTURE) });
  assert.equal(classifyQuota(s, 95, NOW), "exhausted");
});

test("g. primary 95%、沒有 resetsAt → exhausted（沒有時間就照舊擋）", () => {
  assert.equal(classifyQuota(snap({ primary: win(95, null) }), 95, NOW), "exhausted");
});

test("h. reached=rate_limit_reached；primary 100% 已過重置；secondary 50% 還沒過 → available", () => {
  const s = snap({ reached: "rate_limit_reached", primary: win(100, PAST), secondary: win(50, FUTURE) });
  assert.equal(classifyQuota(s, 95, NOW), "available");
});

test("i. reached=rate_limit_reached；primary 10% 已過重置；secondary 50% 還沒過 → exhausted（過期窗口解釋不了 reached）", () => {
  const s = snap({ reached: "rate_limit_reached", primary: win(10, PAST), secondary: win(50, FUTURE) });
  assert.equal(classifyQuota(s, 95, NOW), "exhausted");
});

test("j. reached=rate_limit_reached；兩個窗口都還沒過、都低於門檻 → exhausted", () => {
  const s = snap({ reached: "rate_limit_reached", primary: win(10, FUTURE), secondary: win(50, FUTURE) });
  assert.equal(classifyQuota(s, 95, NOW), "exhausted");
});

test("k. 兩個窗口都低於門檻、都還沒過、reached null → available", () => {
  const s = snap({ primary: win(10, FUTURE), secondary: win(50, FUTURE) });
  assert.equal(classifyQuota(s, 95, NOW), "available");
});

test("l. resetsAt 恰好等於 NOW → 算已過", () => {
  const s = snap({ primary: win(95, AT_NOW) });
  assert.equal(classifyQuota(s, 95, NOW), "available");
  assert.deepEqual(staleWindowNames(s, NOW), ["primary"]);
});

test("m. staleWindowNames", () => {
  assert.deepEqual(staleWindowNames(snap({ primary: win(95, PAST), secondary: win(10, PAST) }), NOW), ["primary", "secondary"]);
  assert.deepEqual(staleWindowNames(snap({ primary: win(95, FUTURE), secondary: win(10, FUTURE) }), NOW), []);
  assert.deepEqual(staleWindowNames(null, NOW), []);
  assert.deepEqual(staleWindowNames(snap({ primary: win(95, "not-a-date"), secondary: win(10, null) }), NOW), []);
  // 無法解析的 resetsAt 不算過期 → 照舊擋
  assert.equal(classifyQuota(snap({ primary: win(95, "not-a-date") }), 95, NOW), "exhausted");
});

test("n. 不傳 nowMs 時用現在時間：resetsAt 在 2000 年的 95% primary → available", () => {
  const raw = {
    rateLimits: {
      planType: "plus",
      rateLimitReachedType: null,
      spendControlReached: null,
      primary: { usedPercent: 95, windowDurationMins: 300, resetsAt: Date.parse("2000-01-01T00:00:00Z") / 1000 },
      secondary: null
    }
  };
  const s = normalizeRateLimits(raw);
  assert.equal(s.primary.resetsAt, "2000-01-01T00:00:00.000Z");
  assert.equal(classifyQuota(s), "available");
  assert.deepEqual(staleWindowNames(s), ["primary"]);
});

// ---------- A：reached 只有 rate_limit_reached 能被過期窗口豁免 ----------
const WORKSPACE_REACHED = [
  "workspace_owner_credits_depleted",
  "workspace_member_credits_depleted",
  "workspace_owner_usage_limit_reached",
  "workspace_member_usage_limit_reached"
];

test("A1. reached=workspace_*（和時間窗口無關）＋已過期 100% 窗口 → exhausted", () => {
  for (const reached of WORKSPACE_REACHED) {
    const s = snap({ reached, primary: win(100, PAST), secondary: win(10, FUTURE) });
    assert.equal(classifyQuota(s, 95, NOW), "exhausted", reached);
  }
});

test("A2. reached 是看不懂的字串＋已過期 100% 窗口 → exhausted", () => {
  const s = snap({ reached: "some_future_type", primary: win(100, PAST), secondary: win(100, PAST) });
  assert.equal(classifyQuota(s, 95, NOW), "exhausted");
});

test("A3. 門檻 50＋rate_limit_reached：過期窗口 ≥ 門檻才能解釋（不要求接近 100%）", () => {
  // 過期 60% ≥ 50 → 能解釋 → available
  assert.equal(classifyQuota(snap({ reached: "rate_limit_reached", primary: win(60, PAST), secondary: win(10, FUTURE) }), 50, NOW), "available");
  // 過期 40% < 50 → 解釋不了 → exhausted
  assert.equal(classifyQuota(snap({ reached: "rate_limit_reached", primary: win(40, PAST), secondary: win(10, FUTURE) }), 50, NOW), "exhausted");
  // live 55% ≥ 50 → exhausted
  assert.equal(classifyQuota(snap({ reached: "rate_limit_reached", primary: win(60, PAST), secondary: win(55, FUTURE) }), 50, NOW), "exhausted");
});

// ---------- B：resetsAt 不是正數時間 → 不算過期 ----------
test("B1. 原始 resetsAt 0／負數 → 不正規化成 1970 年；100% 窗口仍 exhausted", () => {
  for (const resetsAt of [0, -5]) {
    const raw = { rateLimits: { planType: "plus", rateLimitReachedType: null, spendControlReached: null, primary: { usedPercent: 100, windowDurationMins: 300, resetsAt }, secondary: null } };
    const s = normalizeRateLimits(raw);
    assert.equal(s.primary.resetsAt, null, `resetsAt=${resetsAt}`);
    assert.equal(classifyQuota(s, 95, NOW), "exhausted", `resetsAt=${resetsAt}`);
    assert.deepEqual(staleWindowNames(s, NOW), [], `resetsAt=${resetsAt}`);
  }
});

test("B1b. 原始 resetsAt 是很小的正數（≤ 窗口長度秒數：窗口得在 1970 年前開始，像「剩幾秒」而不是時間點）→ null；100% 仍 exhausted", () => {
  for (const resetsAt of [0.5, 1, 300 * 60]) {
    const raw = { rateLimits: { planType: "plus", rateLimitReachedType: null, spendControlReached: null, primary: { usedPercent: 100, windowDurationMins: 300, resetsAt }, secondary: null } };
    const s = normalizeRateLimits(raw);
    assert.equal(s.primary.resetsAt, null, `resetsAt=${resetsAt}`);
    assert.equal(classifyQuota(s, 95, NOW), "exhausted", `resetsAt=${resetsAt}`);
  }
  // 窗口長度 +1 秒起就照常轉換（只擋不可能的值；舊的真實時間點仍算過期，見 n）
  const ok = normalizeRateLimits({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 300 * 60 + 1 } } });
  assert.equal(ok.primary.resetsAt, new Date((300 * 60 + 1) * 1000).toISOString());
  // 沒有窗口長度 → 只能擋 0／負數
  const noLen = normalizeRateLimits({ rateLimits: { primary: { usedPercent: 100, resetsAt: 1 } } });
  assert.equal(noLen.primary.resetsAt, new Date(1000).toISOString());
});

test("B2. 快照裡 resetsAt 是 epoch 0 的字串 → 不算過期", () => {
  const s = snap({ primary: win(100, new Date(0).toISOString()) });
  assert.equal(classifyQuota(s, 95, NOW), "exhausted");
  assert.deepEqual(staleWindowNames(s, NOW), []);
});

// ---------- C：送失敗後的 re-check 不套用過期豁免 ----------
test("C1. 過期 96% 窗口：閘門 available；re-check 選項（過期照樣有效）→ exhausted", () => {
  const s = snap({ primary: win(96, PAST), secondary: win(10, FUTURE) });
  assert.equal(classifyQuota(s, 95, NOW), "available");
  assert.equal(classifyQuota(s, 95, NOW, { staleAsLive: true }), "exhausted");
  // rate_limit_reached＋過期窗口：re-check 也不豁免
  const r = snap({ reached: "rate_limit_reached", primary: win(100, PAST), secondary: win(10, FUTURE) });
  assert.equal(classifyQuota(r, 95, NOW, { staleAsLive: true }), "exhausted");
});

// ---------- D：blockedBy 與訊息講清楚是誰擋的 ----------
test("D1. quotaBlocker：primary 過期、secondary live ≥ 門檻 → 指向 secondary", () => {
  const s = snap({ primary: win(97, PAST), secondary: win(96, FUTURE) });
  assert.deepEqual(quota.quotaBlocker(s, 95, NOW), { window: "secondary", usedPercent: 96, resetsAt: FUTURE });
  assert.deepEqual(quota.quotaBlocker(snap({ primary: win(10, FUTURE) }), 95, NOW), null);
  assert.deepEqual(quota.quotaBlocker(snap({ spendControlReached: true, primary: win(10, FUTURE) }), 95, NOW), { window: null, why: "spend-control" });
  assert.deepEqual(quota.quotaBlocker(snap({ reached: "workspace_owner_credits_depleted", primary: win(10, FUTURE) }), 95, NOW), { window: null, why: "reached" });
  assert.deepEqual(quota.quotaBlocker(snap({ reached: "rate_limit_reached", primary: win(10, FUTURE) }), 95, NOW), { window: null, why: "reached" });
});

test("D2. quotaResult：exhausted 帶 blockedBy；available 為 null；頂層 usedPercent／resetsAt 仍是 primary", () => {
  const q = quota.quotaResult(snap({ primary: win(97, PAST), secondary: win(96, FUTURE) }), 95, NOW);
  assert.equal(q.status, "exhausted");
  assert.deepEqual(q.blockedBy, { window: "secondary", usedPercent: 96, resetsAt: FUTURE });
  assert.equal(q.usedPercent, 97);
  assert.equal(q.resetsAt, PAST);
  assert.deepEqual(q.staleWindows, ["primary"]);
  assert.equal(quota.quotaResult(snap({ primary: win(10, FUTURE) }), 95, NOW).blockedBy, null);
});

test("D3. quotaMessage：primary 過期、secondary 擋 → 印 secondary 的百分比與重置時間", () => {
  const q = quota.quotaResult(snap({ primary: win(97, PAST), secondary: win(96, FUTURE) }), 95, NOW);
  const msg = quota.quotaMessage(q);
  assert.match(msg, /secondary/);
  assert.match(msg, /96%/);
  assert.ok(msg.includes(FUTURE), msg);
  assert.ok(!msg.includes(`重置 ${PAST}`), msg);
});

test("D4. quotaMessage：有過期窗口時帶「重置時間已過、舊值」那段（available 與 exhausted 各一）", () => {
  const STALE_NOTE = "primary 窗口的重置時間已過，數字是重置前的舊值";
  const avail = quota.quotaResult(snap({ primary: win(97, PAST), secondary: win(10, FUTURE) }), 95, NOW);
  assert.equal(avail.status, "available");
  assert.ok(quota.quotaMessage(avail).includes(STALE_NOTE), quota.quotaMessage(avail));
  const exh = quota.quotaResult(snap({ primary: win(97, PAST), secondary: win(96, FUTURE) }), 95, NOW);
  assert.equal(exh.status, "exhausted");
  assert.ok(quota.quotaMessage(exh).includes(STALE_NOTE), quota.quotaMessage(exh));
  // 沒有過期窗口 → 不帶
  assert.ok(!quota.quotaMessage(quota.quotaResult(snap({ primary: win(10, FUTURE) }), 95, NOW)).includes("重置時間已過"));
});
