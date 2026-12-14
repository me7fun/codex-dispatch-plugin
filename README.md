# codex-dispatch-plugin

Claude Code plugin：**「Claude 寫、Codex 審」的調度規則**。

- 官方 [codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 負責「怎麼跟 Codex 溝通」。
- 本 plugin 負責「**何時**呼叫、**失敗**怎麼辦、**額度**怎麼顧、結果怎麼用」——規則寫給 Claude 看，使用者照常下指令，不需背任何 Codex 指令。
- 單向：Claude Code 呼叫 Codex，Codex 只審不寫（救援也預設唯讀）。

## 為什麼用它，而不是直接裝官方 plugin 就好

官方 plugin 給你的是幾個 slash command——**要記得打、要自己判斷什麼時候打、失敗了自己處理**。本 plugin 把這些變成規則與護欄：

- **不用背指令**：規則在 SessionStart 注入、細節在 Skill；你照常說「幫我加 XX」，Claude 自己決定要不要先寫計畫、什麼時候送審、審完怎麼修。
- **Claude 其實叫不到官方指令**：官方 review 類 slash command 設了 `disable-model-invocation`，只能人打。本 plugin 直接呼叫底層 `codex-companion.mjs`，讓「Claude 自動送審」真的成立。
- **額度看得到、也擋得住**：從 Codex app-server 挖出未公開的 `account/rateLimits/read`，送審前先查（不耗額度）；≥95% 直接不送；失敗後再查一次分辨是額度還是連線。官方 issue #102「plugin 內查不到額度」在這裡不存在。窗口的重置時間已過時，不拿重置前的舊數字擋。
- **絕不卡死、絕不無限重試**：官方 review gate 撞限額會無限迴圈燒掉兩邊額度（issue #306）。本 plugin 永不開 gate；Codex 失敗時審 diff→記入未審清單繼續做、審計畫／救援→問你，重試上限 1 次。
- **Codex 掛了還有第二道**：額度用完時 Claude 開一個獨立的唯讀 subagent 自審（同一套 JSON schema、對抗式 prompt），結果照規則處理，但仍標記「未經 Codex 審查」等額度恢復補審。
- **護欄寫在程式裡，不靠 Claude 自律**：整份只審一次與送審次數上限（CLI 原子強制、多視窗安全）、驗收範圍分流（不屬於這次修正的意見只呈現）、疑似機密檔擋送（含 rename 繞過）、未審清單不自動消失（只標 STALE）、反接線先預覽再動手。
- **只審不寫**：Codex 額度花在最值得的地方——審計畫、審 diff、找根因；連救援都預設唯讀，由 Claude 套用建議。Plus 方案的 5 小時窗口撐得住。
- **自己審自己長大**：本 repo 從第一行就走這套流程。v0.1 到 v0.1.3 共 13 輪審查（Codex 12 輪 + Claude 自審 1 輪），抓出近 30 個 HIGH——路徑逃逸、`--retries Infinity`、TOML 寫壞、rename 繞過機密閘門、輪次計數競態、TOCTOU symlink、沒 commit 的專案變終身上限……每一條都在 `plans/` 的審查紀錄裡。

## 它做什麼

| 情境 | 行為 |
|---|---|
| 估計改動 >50 行或 >3 檔 | **先查既有知識**（專案知識庫、舊計畫：以前試過、定過什麼，寫進計畫書開頭「既有知識」段）→ **Antigravity CLI 先出規劃草案**（選配、唯讀；沒裝或失敗就自動降級為 Claude 自己寫）→ Claude 審閱修訂 → Codex 審計畫 → 採納後才實作 |
| 實作完成 | Codex **整份審 1 次**（結構化 findings）→ Claude **逐條查證、不照單全收**：要有失敗的測試或實際錯誤輸出才算真 bug，真 bug 就修（**不分 severity**），不算的收工逐條列出 → 修完**只把修正的部分送驗收**（`review --verify`，最多 2 次）：只問修好了沒、有沒有弄壞別的。同一批改動最多送 3 次（`maxRounds=3`），仍未過才交給你 |
| 同一 bug 修 2 次失敗 | 交 Codex 救援（唯讀診斷，Claude 套用建議） |
| 使用者說「嚴格審查」 | `--strict` 全對抗 review（不校準），**只跑一次**當最終稽核，不進迴圈 |
| 小改動 | 不送審 |
| **Codex 失敗／額度用完** | 送審前先查額度（不耗額度）；失敗自動分類（額度／連線／輸出壞掉）；審 diff 失敗→**Claude 開獨立 subagent 自審**後記入未審清單繼續做，審計畫／救援失敗→詢問使用者（選項含「改由 Claude 自審」）。**絕不阻塞、絕不無限重試。** 收工前補審或逐項標記「⚠ 未經 Codex 審查（已由 Claude 自審）」 |

## 前置條件

1. Node.js ≥ 18.18
2. Codex CLI：`npm install -g @openai/codex`，並在終端機 `codex login`（ChatGPT 帳號，Free 可用但額度小）
3. 官方 plugin（在 Claude Code 內）：
   ```
   /plugin marketplace add openai/codex-plugin-cc
   /plugin install codex@openai-codex
   ```
   **不要**開啟它的 review gate（撞限額會無限迴圈）。
4. 目標專案是 git repo（本機 `git init` 即可，不需 commit 或 remote；Codex review 靠 git diff 定義「改了什麼」）。

**submodule／多 repo 佈局**（規則在上層 client 根、改動在 `games/<game>/` 各自的 repo）原生支援，用雙根：
- **審查根** = 改動所在的 repo：diff、HEAD、審查輪次以它為準。Claude 帶 `--cwd games/<game>` 即可。
- **規則根** = 從審查根往上找到的已接線目錄：設定檔、CLAUDE.md 規則、`plans/`、以及**所有 sub-repo 的 state** 都在這（`.claude/state/codex-dispatch/<game>-<hash>.json`，game repo 裡不留任何檔）。
- 從上層 repo 送審只看得到子模組指標 → CLI 拒絕並提示 `--cwd`；未初始化的 submodule → 提示 `git submodule update --init`。
- 各 game 的輪次、未審清單獨立，多視窗同時開發不同 game 互不影響；在規則根 `/codex-dispatch:status` 會列出全部。
5. **選配**：Antigravity CLI `agy`（`curl -fsSL https://antigravity.google/cli/install.sh | bash`，跑一次 `agy` 完成 Google 登入）——裝了就多一層「Antigravity 規劃草案」；沒裝流程完全不變。不需要 MCP、不需要 plugin。見下方「Antigravity 規劃層」。
6. **Windows 必做**：`~/.codex/config.toml` 加入
   ```toml
   [windows]
   sandbox = "unelevated"
   ```
   否則 Codex 在沙箱裡跑 git 會被 `blocked by policy` 擋住、什麼都審不了。`/codex-dispatch:setup` 會檢查並可代寫。

## 安裝

```bash
claude plugin marketplace add me7fun/codex-dispatch-plugin
# 在目標專案根目錄：
claude plugin install codex-dispatch@codex-dispatch-plugin --scope local
```
然後在 Claude Code 內執行 `/codex-dispatch:setup`：檢查上述前置條件、把 5 行規則段接線到專案。接線目標會問你選一個：
- **`CLAUDE.md`**：進 git，全隊共用（團隊專案）。
- **`CLAUDE.local.md`**：只在本機、不進 git（個人專案、或不想讓 clone 的人看到；Claude Code 會與 CLAUDE.md 一起載入）。記得把它加進 `.gitignore`，setup 會提醒但不代改。

之後 setup / uninstall 都會自動偵測段落在哪個檔；要換目標先 `/codex-dispatch:uninstall` 再 setup。

## 指令

| 指令 | 用途 |
|---|---|
| `/codex-dispatch:setup [--write] [--local]` | 前置檢查 + 接線（CLAUDE.md 或 CLAUDE.local.md） |
| `/codex-dispatch:status` | Codex 額度（不耗額度）+ 未審清單 |
| `/codex-dispatch:review [--adversarial\|--native\|--strict] [--verify [--fixed 1,3]] [--base ref] [--scope s] [focus]` | 手動送審目前改動（`--strict` = 全對抗最終稽核；`--verify` = 只驗收上次送審之後的修正） |
| `/codex-dispatch:uninstall [--purge-config] [--purge-state]` | 反接線：移除 CLAUDE.md 段（預設只預覽、再確認），可選一併 `claude plugin uninstall` |

平常不需要打指令——SessionStart hook 會注入規則摘要，Claude 依 Skill `codex-dispatch:dispatch` 自動調度。

## 設定（可省略）

`<專案>/.claude/codex-dispatch.config.json`：
```json
{
  "quotaThreshold": 95,
  "lineThreshold": 50,
  "fileThreshold": 3,
  "maxRounds": 3,
  "onCodexUnavailable": "auto",
  "reviewMode": "adversarial",
  "planDir": "plans",
  "selfReview": "auto",
  "confidenceThreshold": 0.75,
  "reviewer": "codex",
  "planner": "auto",
  "plannerAllowSecrets": false
}
```
- `reviewer`：`codex`（預設）｜`claude`——**只停用 Codex 審查與救援**：審 diff／審計畫／救援全改由 Claude 唯讀 subagent 自審（同一套 prompt 與 findings 規則，次數也相同：整份 1 次＋驗收最多 2 次）。這是你的決定，不是降級：不查額度、不佔輪次、不記未審清單、不加「未經 Codex 審查」標題、Stop hook 放行、`preflight` 把 Codex 相關檢查標為略過。沒裝 Codex 的人設這個就能用整套流程。
- `planner`：`auto`（預設，有 `agy` 就先出草案）｜`off`（不用 Antigravity）。要**完全不碰外部 AI**要兩個都關：`{ "reviewer": "claude", "planner": "off" }`。
- `plannerAllowSecrets`：`false`（預設）｜`true`＝**強制讀取**。agy 讀的是整個工作區、連 `.gitignore` 忽略的檔都讀，又沒有任何排除清單，所以預設只要工作區裡有一個疑似機密檔（`.npmrc`、`*.key`、`.env`…，含子 repo 與 node_modules）就整個拒絕。設 `true` 就不再拒絕，等於每次都帶 `--allow-secrets`；代價是那些檔的內容可能被 agy 讀走送到 Google。monorepo 根下有很多子 repo 的人通常需要開這個。只影響 `plan-architect`，Codex 審查的機密閘門不受影響。
- `confidenceThreshold`：Codex 給每條 finding 的信心低於此值 → 另列在 `lowConfidence`、不影響 verdict 標籤。處置與其他 findings 相同：一樣逐條查證、有證據才修。
- `onCodexUnavailable`：`auto`（審 diff→繼續、審計畫/救援→詢問）｜`ask`（全部詢問）｜`continue`（全部繼續）
- `selfReview`：Codex 不可用時的降級——`auto`（審 diff 失敗自動由 Claude 唯讀 subagent 自審）｜`ask`（每次先問）｜`off`。自審過的條目仍留在未審清單（標「[自審]」），額度恢復後仍建議補審；這種降級自審只做一次、不做驗收（補審成功後才走正常的驗收流程）。prompt 有四個變體（審 diff／審計畫／rescue 重新診斷／驗收修正）在 `prompts/self-review.md`。手動的 `/codex-dispatch:review` 不會自審，它只回報 Codex 結果。
- `reviewMode`：`adversarial`（結構化 JSON＋嚴重度校準；查證 → 修 → 驗收的流程用這個）｜`native`（Codex 原生審查，純文字，只呈現不自動修、不進驗收）
- `maxRounds`：同一批未 commit 改動的總送審次數，預設 3（整份 1 次＋驗收最多 2 次）。設 1＝只審一次、不驗收。`--strict` 與 native 不進驗收流程，只受這個總數限制。

**為什麼整份只審一次、之後只驗收修正**：早期版本每輪都把整份 diff 重送，結果每輪都冒出新意見、幾乎每次都跑滿 3 輪——審查者每輪看到的都是一份「你剛改過的新 diff」，而官方 adversarial prompt 的定義是「只要有任何實質風險就 needs-attention」，它永遠挑得出東西；額度也撐不住（2026-09-17 觀測：連續兩次整份 adversarial review 把 5 小時額度窗從 4% 用到 100%）。v0.1.18 曾改成「只送一次、修完不重送」，但那留下兩個洞：修正的程式碼沒人看，而 finding 算不算數全憑 Claude 讀自己的碼判斷。現在的做法把挑刺的兩個來源分開擋：**算不上 bug 的刺**由查證擋（要有失敗的測試或實際錯誤輸出才修）；**越送越多的刺**由驗收範圍擋（`review --verify` 只送上次送審之後的 delta，只問兩個封閉題，回來的意見不屬於這次修正範圍的由 CLI 分到 `outOfScope`、只呈現）。severity 不參與任何決定：實測同一份 diff、同一份 prompt 連跑三次，兩個核心 bug **三次都抓到**，漂移的只有 severity 標籤（同一個 bug 在 HIGH／MEDIUM 之間跳）。對抗式全開的 `--strict` 只在使用者明說「嚴格審查」時跑一次，不進這個流程。成本實測（2026-10-02，本 repo 用這套流程審它自己）：整份審 11 檔約 1000 行用掉 5 小時窗的 2 個百分點，兩次驗收（各 3–5 KB 的 delta）合計 1 個百分點——整份審的成本隨當時狀況差很多，但驗收只送修正的 delta，遠比整份審便宜。詳見 `plans/review-verify-loop.md`。

## 機械檢查先行（Ground Truth）

送 Codex 前先跑你自己的 test／lint／typecheck，任一失敗就**不送 Codex、不佔輪次**（確定的失敗不需要 AI 判斷，也省額度）；全過的結果附進 prompt 當 Codex 的根據。設定放**本機、不進 git** 的檔案（因為它會執行 shell 指令，不能讓 clone 下來的設定替你跑）：

`<規則根>/.claude/codex-dispatch.local.json`
```json
{ "checks": ["npm test --silent", "npm run lint"], "checksTimeoutSec": 300 }
```
- 此檔被 git 追蹤時整組停用並警告；最多 10 條、逾時 10–1800 秒；失敗回 `reason=checks-failed`（exit 2）。
- 只在 adversarial 模式會把結果附進 prompt；native 模式只當閘門。`--skip-checks` 跳過（Claude 只在你明說時用）。

## Antigravity 規劃層（選配）

三方協同：**Antigravity 規劃 → Codex 審計畫 → Claude 實作 → Codex 審 diff**。Antigravity CLI（`agy`）只負責「讀整個專案、出一份規劃草案」，其餘全部照舊。

| | |
|---|---|
| 觸發 | 改動估計 >50 行或 >3 檔時，Claude 先跑 `dispatch.mjs plan-architect "<需求>"`，草案寫到 `<規則根>/plans/<slug>.md`，Claude 審閱修訂後再送 `plan-review` |
| 怎麼跑 | `agy --add-dir <審查根> --mode plan --dangerously-skip-permissions --output-format json --print-timeout <sec>s -p "<prompt>"`，無 shell、`-p` 固定放最後（agy 的 `-p` 會把下一個 token 當 prompt） |
| 唯讀怎麼保證 | ① `--mode plan`：實測 headless 下不寫 repo（只在 `~/.gemini/antigravity-cli/brain/` 留副本），連 `--dangerously-skip-permissions` 都擋得住；**預設模式加 `--add-dir` 會真的寫檔，所以永遠不用**；② shell 指令 headless 一律自動拒絕；③ 執行前後比對工作區指紋（porcelain 條目＋dirty/untracked 檔內容 sha1；讀不到內容的檔改用大小＋修改時間＋狀態變更時間），有變動就不採用輸出 |
| 降級條件 | `agy` 不在 PATH 也不在 `%LOCALAPPDATA%\agy\bin`（`reason=agy-not-installed`）、執行失敗／逾時／`status≠SUCCESS`／工作區被改（`agy-error`）、回應空白／讀檔被拒／沒有標題（`invalid-output`）→ `ok:false`，Claude 一句告知後**自己寫計畫**，不重試、不中斷、不記未審清單 |
| 機密 | **agy 不尊重 `.gitignore`**（實測讀得出 gitignored `.env` 與忽略目錄內的檔），也沒有任何排除清單。執行前列舉整個工作區：tracked ＋ untracked ＋ **ignored**，遞迴 submodule 與巢狀 repo；命中機密樣式就拒絕（`local-error`）。ignored 清單放過 `.env.example/.sample/.template/.dist` 範本檔。不想被擋：設定 `plannerAllowSecrets: true`（強制讀取，機密內容可能送到 Google）或改 `--cwd <子 repo>` |
| 為什麼帶 `--dangerously-skip-permissions` | print 模式沒人能回答工具確認；agy 預設 `toolPermission=request-review`，模型叫到 ListDir 之類需確認的**唯讀**工具就被 soft-deny、對話立刻結束、回 `status:SUCCESS` 但 `response:""`（實測讀 47 步後在第 48 步被砍；小 prompt 碰不到所以 smoke test 會過）。plan mode 禁寫、又有指紋守衛，此旗標只影響唯讀工具的確認 |
| 不做 | 不查 Antigravity 額度、不自動接著跑 plan-review（每步可見）、不加設定鍵（要關掉就別裝 agy）、不代改 `~/.gemini/antigravity-cli/settings.json` |

非標準安裝可設環境變數 `CODEX_DISPATCH_AGY=<agy 絕對路徑>`。

## 收工兜底（Stop hook）

本 session 用過 dispatch 且未審清單非空時，最終回覆必須有「⚠ 未經 Codex 審查」標題，否則 Stop hook 擋下要求補上（同一輪最多擋 2 次）。**它只看文字與本機 state，零 Codex 呼叫**——跟官方 review gate 撞限額無限迴圈的問題無關。同一批未審標過一次後不再重複擋。

## 底層 CLI

所有 Codex 呼叫走 `plugins/codex-dispatch/scripts/dispatch.mjs`（`--json` 回統一結果物件；exit 0 成功、1 Codex 端失敗、2 本地錯誤）：
`resolve` / `quota` / `preflight` / `plan-architect <prompt> [--output f]` / `review` / `review --verify [--fixed 1,3]` / `plan-review <file>` / `rescue [--write] <prompt>` / `state` / `snippet` / `unwire`。
它會從 `~/.claude/plugins/installed_plugins.json` 找官方 plugin 的 `codex-companion.mjs` 直接執行——因為官方 review 類 slash command 設了 `disable-model-invocation`，Claude 自己呼叫不到。

## 資料與安全

- Codex review 會把 **diff 內容**（含未 commit、未追蹤的檔案）送到 OpenAI；plan-review 送計畫全文。
- `plan-architect` 讓 Antigravity CLI 讀**整個工作區**（它自己決定讀哪些檔，且不看 `.gitignore`），內容送到 Google；執行前先過同一套機密閘門（含 ignored、submodule、巢狀 repo）。
- CLI 送審前會擋下疑似機密檔（`.env*`、`*.pem/*.key`、`credentials.json`、`auth.json`、`.npmrc`…），回 `local-error`；確認無機密才加 `--allow-secrets`。`plan-architect` 可用設定 `plannerAllowSecrets: true` 永久放行（強制讀取）。
- `plan-review` / `--prompt-file` 只接受專案根目錄內的一般檔案（realpath 比對，擋 symlink 逃逸）。
- 未審清單**不會自動清除**（超過 24 小時標示 STALE）——「沒審」是義務，只有補審成功或使用者明確決定才解除。
- 審查次數（同一批未 commit 改動整份審 1 次、之後只能 `--verify`，總共最多 `maxRounds` 次）：沒有任何 finding 或 commit 才開新一輪；7 天沒動自動清除。驗收靠 state 檔裡的 working tree 快照（git tree SHA）算出修正 delta，不動你的 index。多個 Claude 視窗同時審同一專案是安全的（跨程序鎖 + 原子佔用）。

## 已知限制

- 額度查詢用的 `account/rateLimits/read` 是 Codex app-server 的實驗性 API；查不到時狀態為 `unknown`，不擋流程。
- 官方 plugin 更新可能改變 `codex-companion.mjs` 的介面；本 plugin 只依賴 `review/adversarial-review/task/setup` 四個子指令與 `--json` 輸出。
- **worktree／子 repo 的常駐 broker**：官方 companion 會為每個執行過的目錄留一個常駐的 `app-server-broker`（node 行程），只在對話結束時關掉對話所在目錄那一個。本 plugin 在對話所在目錄以外（worktree、子 repo）送審完，會用官方 lib 的紀錄找到那個目錄的 broker 並請它關閉（確認端點關了才清紀錄、不按 PID 殺行程）。官方還有排隊中／執行中的 job、或另一個 dispatch 正在同一個目錄送審時不關。官方之後改了這組介面就退回什麼都不做（結果的 `broker` 欄位會寫原因）。v0.1.25 以前留下的要手動停：Windows 用 `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*app-server-broker.mjs*serve*'` 先列出來確認，再對要停的 PID 用 `Stop-Process -Id <PID>`；macOS／Linux 用 `pgrep -fl app-server-broker.mjs`。
- 不做：review gate、cloud task、fast mode、自動等待額度重置（改用未審清單 + 下次 session 接手）。
- Antigravity 規劃層只在 `agy` 1.1.27 實測過 headless／plan mode 行為；額度用完或未登入時只會看到 `agy-error` 並降級。工作區指紋不含 ignored 檔。

## 反安裝

```
/codex-dispatch:uninstall
```
只移除 setup 寫進 `CLAUDE.md` 或 `CLAUDE.local.md` 的標記段（自動偵測在哪；先預覽、再確認；動手前備份到 `.claude/state/`）。`.claude/codex-dispatch.config.json`（你的設定）與 `.claude/state/`（未審清單）預設保留，要清才加 `--purge-config` / `--purge-state`；`plans/` 永不碰。plugin 本體由指令最後詢問是否執行 `claude plugin uninstall codex-dispatch@codex-dispatch-plugin --scope local`。

底層：`node <plugin>/scripts/dispatch.mjs unwire [--yes] [--purge-config] [--purge-state] [--root <dir>]`。

## 開發

本 repo 用 `plans/` 放計畫、以自身流程 dogfood（計畫先經 Codex 審查再實作）。維護者本機另裝 wiki plugin 做知識庫，相關檔案走 `.git/info/exclude` 不進版控。

測試（`node:test`，不需安裝任何套件；用假 CLI，不會真的呼叫 Codex／agy）：
```bash
node --test "plugins/codex-dispatch/test/*.test.mjs"
```
維護者本機把它設成 review 前的機械檢查：`.claude/codex-dispatch.local.json` → `{ "checks": ["node --test plugins/codex-dispatch/test/*.test.mjs"] }`。

**改完怎麼更新到各專案**：安裝本質是「複製到版本化快取」，改原始碼不會自動生效。維護者本機把 marketplace 註冊為目錄（`claude plugin marketplace add <本機路徑>`），改完跑 `node update.js`（bump patch → marketplace update → 對 `projects.local.txt` 列的專案跑 `claude plugin update`）。從 GitHub 安裝的使用者則是 `claude plugin marketplace update codex-dispatch-plugin` + `claude plugin update codex-dispatch@codex-dispatch-plugin --scope local`（需先 push）。
