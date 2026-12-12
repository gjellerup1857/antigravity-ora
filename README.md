<p align="center">
  <img src="assets/logo.svg" alt="Ora Logo" width="92" height="92" />
</p>

<h1 align="center">Ora (<code>antigravity-ora</code>)</h1>

<p align="center">
  <strong>High-Precision, Low-Token Engineering Intelligence &amp; Stateless Thin Conductor DAG Autopilot for Google Antigravity — slice exact <code>k-hop</code> code + feature invariants, firewall noisy test logs with 19-class secret redaction, share bilingual BM25 traces across subagents, and enforce hard evidence gates in one zero-dependency plugin.</strong>
</p>

<p align="center">
  <em>專為 Google Antigravity 打造的高精度低 Token 工程智慧與無狀態 Autopilot 外掛：讓 AI 改碼前只讀精準上下游與架構不變量（~500 tokens），跑測試與建置不再把數千行雜訊灌爆視窗，並以可驗證的 DAG 硬閘門與 2 次連敗斷路器穩定推進多步驟開發。</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.1.0-4f46e5?style=flat-square" alt="Version v0.1.0" />
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D18.0.0_ESM-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 18 ESM" /></a>
  <img src="https://img.shields.io/badge/native_deps-zero-0284c7?style=flat-square" alt="Zero Native Dependencies" />
  <a href="#10-個-mcp-工具與控制面板資源一覽"><img src="https://img.shields.io/badge/MCP_Tools-10-6366f1?style=flat-square" alt="10 MCP Tools" /></a>
  <a href="#3-支-0-token-生命週期-hooks"><img src="https://img.shields.io/badge/Hooks-3_(0--Token)-10b981?style=flat-square" alt="3 0-Token Hooks" /></a>
  <a href="#開發建置與測試"><img src="https://img.shields.io/badge/tests-30%2F30_passing-16a34a?style=flat-square" alt="30/30 Tests Passing" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-f59e0b?style=flat-square" alt="Apache-2.0 License" /></a>
</p>

<p align="center">
  <img src="docs/screenshots/hero-overview.png" alt="Ora Architecture & Key Capabilities Overview" width="100%" />
</p>

---

## Before vs. After Ora

長對話與多子代理開發最常卡在三個瓶頸：**無節制讀檔撐爆 Context Window**、**終端機雜訊與重複除錯白燒 Token**，以及 **多步任務中偷懶跳過驗證或陷入連敗死循環**。Ora 以純 Node.js ESM（零 C++ 原生編譯）在四個維度徹底翻轉開發效率：

| Workflow | Before (Unassisted Agent Sessions) | After (With Ora) |
| :--- | :--- | :--- |
| **Reading Impact Scope Before Edits** | Blind `grep` + full-file reads burn tens of thousands of tokens and still miss hidden business invariants or past rejected approaches. | **Dual Code + Feature Decision Graph `k-hop` slicing** (`~500 tokens`/query) returns exact line ranges, upstream `Callers` / downstream `Callees`, persistent `invariants`, `rejected_alternatives`, and **Stale Anchor alerts**. |
| **Running Tests, Linters & Builds** | One `tsc && vitest` or `go test -race ./...` dumps 4,000+ noisy lines into chat, washing out early instructions and risking secret leaks. | **CaptureOnce Log Firewall** detects chained commands (`tsc && vitest` / `go vet && go test`), runs **4,000-line Head + Tail dual-end scanning**, streams **19-class linear-time secret redaction** to `.agents/runtime/blobs/`, and returns a crisp summary + on-demand line/grep slicer (**185k+ tokens saved** verified on a 312-file Go+TS full-stack run). |
| **Cross-Subagent Debugging** | Spawned subagents have zero visibility into prior failed runs and repeat the same dead-end investigations. | **Bilingual BM25 Trace Bus + 0-Token `PostToolUse` Hook** silently archives command failures and subagent completions; query in ZH/EN + `camelCase`/`snake_case` before retrying. |
| **Multi-Step Autonomous Execution** | Agents skip tests, mark broken tasks done, lose state across compactions, or burn budget looping on a blocked failure. | **Stateless Thin Conductor DAG Autopilot** enforces a hard **Evidence Gate** (`source === "capture_once"` & `exit_code === 0`), trips a **2-failure Circuit Breaker** to request a **Human Hint**, and auto-writes `.agents/runtime/handoff-snapshot.md`. |
| **Live Progress & Oversight** | No visual overview of DAG topology, blocked nodes, graph staleness, or archived redacted logs. | **Interactive Ora Control Panel** (`open_ora_panel`, `320.6 KB` single-file zero-CDN MCP App) lets you inspect DAG layers, submit Human Hints, query dual graphs, and slice redacted logs while returning **`< 150 tokens`** to the model. |

---

## Compatibility & Supported Terminals

| Host / Platform | Support | Available Capabilities |
| :--- | :---: | :--- |
| **Antigravity Desktop App (2.0+)** | ✅ Full | All 10 MCP Tools, Interactive **Ora Control Panel** (`open_ora_panel` via `ui://ora/panel.html`), 3 0-Token Lifecycle Hooks (`SessionStart` / `PreInvocation` / `PostToolUse`), and Thin Conductor `/ora` skill |
| **Antigravity IDE** | ✅ Full | All 10 MCP Tools, Interactive **Ora Control Panel** in side pane / chat, 3 0-Token Lifecycle Hooks, and `/ora` skill |
| **Antigravity CLI (`agy`)** | ✅ Supported | All 9 headless MCP Tools (Dual Graphs, CaptureOnce, BM25 Traces, DAG Autopilot), all 3 0-Token Lifecycle Hooks, and `/ora` skill *(interactive MCP App panel requires Desktop/IDE)* |
| **Operating Systems** | ✅ Cross-Platform | **macOS**, **Windows**, and **Linux** (requires **Node.js ≥ 18.0.0** ESM; **zero C++ native dependencies**, no `node-gyp` required) |

---

## Visual Showcase — 互動式控制面板實機截圖

Ora 內建基於官方 `@modelcontextprotocol/ext-apps` 協議打造的 **Ora Control Panel**（`open_ora_panel`），全介面採純 DOM API 建構（零 `innerHTML`、零外部字型或 CDN），內嵌純 DOM 向量 SVG 標誌，單檔僅 **320.6 KB**：

### 1. DAG Autopilot 看板（`tab: "dag"`）
以拓撲分層與貝茲連線呈現所有任務節點狀態（`done` / `ready` / `blocked` / `pending`），即時追蹤驗證完成率、累計節省 Token 與最近事蹟（`Recent Facts`）。當節點觸發 **2 次連敗斷路器** 時，可直接在受阻卡片內輸入 **Human Hint** 一鍵解鎖重啟推進。

![Ora Control Panel — DAG Autopilot 看板](docs/screenshots/panel-dag.png)

### 2. 雙圖譜檢視器與過期錨點告警（`tab: "graph"`）
即時掌握 Code Graph 檔案／節點／邊規模與新鮮度，一鍵觸發增量重同步；輸入任意符號或檔案即可展開 `1-hop` / `2-hop` 上下游呼叫鏈（`Callers` / `Callees`），同步列出綁定的架構不變量（`Bound Invariants`）、已否決方案（`Rejected Alternatives`）與醒目的**過期錨點告警（`Stale Anchors`）**。

![Ora Control Panel — 雙圖譜檢視器](docs/screenshots/panel-graph.png)

### 3. CaptureOnce 防火牆與雙語 BM25 Trace 檢視器（`tab: "traces"`）
支援中英雙語與程式碼識別字 BM25 搜尋及「僅錯誤」篩選；點選任一 Trace 即可依行號區間（`start_line` / `end_line`）或 `grep` 關鍵字按需載入原始日誌切片，並直觀確認 19 類機密（如 `[REDACTED:GITHUB_TOKEN]`、`[REDACTED:DB_CRED]`、`[REDACTED:OPENAI_KEY]`）皆已在落盤前完成串流脫敏。

![Ora Control Panel — CaptureOnce 與 Trace 檢視器](docs/screenshots/panel-traces.png)

---

## 系統架構與設計理念

```mermaid
flowchart TB
    subgraph IDE["Antigravity Desktop / IDE / CLI Runtime"]
        Conductor["Thin Conductor (主對話調度器)"]
        Workers["Short-Lived Workers (最小上下文子代理)"]
        PanelUI["Ora Control Panel (ui://ora/panel.html · 320.6 KB)"]
    end

    subgraph Hooks["3 支 0-Token 生命週期 Hooks (零第三方依賴)"]
        H1["SessionStart — session-boot.mjs (4s)"]
        H2["PreInvocation — track-workspace.mjs (3s)"]
        H3["PostToolUse — hook-capture.mjs (4s)"]
    end

    subgraph MCP["Ora MCP Server (dist/server.mjs — 10 Tools)"]
        T1["雙圖譜引擎 (graph-loader + feature-store)"]
        T2["CaptureOnce 防火牆 (capture-once + redact)"]
        T3["Trace 匯流排 (bm25 + trace-bus)"]
        T4["DAG Autopilot 引擎 (dag-store + Evidence Gate)"]
        T5["Panel 聚合層 (panel-data + ext-apps)"]
    end

    subgraph Disk["Workspace Local State (.agents/)"]
        D1[".agents/code_graph.json"]
        D2[".agents/feature_graph.json"]
        D3[".agents/runtime/traces.jsonl + blobs/"]
        D4[".agents/runtime/exploration.jsonl + handoff-snapshot.md"]
    end

    Conductor --> MCP
    Workers --> MCP
    PanelUI <-->|"MCP App Bridge (JSON-RPC 2026-01-26)"| T5
    IDE -.->|"0-Token 背景觸發"| Hooks

    H1 -.->|"陳舊檢查與背景增量同步"| D1
    H2 -.->|"自動追蹤活躍工作區"| Disk
    H3 -.->|"脫敏側錄失敗與子代理完工"| D3

    T1 <-->|"withFileLockAsync"| D1
    T1 <-->|"withFileLock"| D2
    T2 -->|"串流脫敏 + 10 MiB 背壓"| D3
    T3 <--> D3
    T4 <-->|"withDagLock + 查驗 traces.jsonl"| D4
    T4 -.->|"強制驗證 exit_code === 0"| D3
    T5 -.->|"唯讀去敏快照"| Disk
```

### 核心設計原則
- **純 Node.js ≥ 18 ESM、零 C++ 原生依賴**：不需 `node-gyp` 與本機編譯鏈，跨 macOS / Linux / Windows 一致運行；3 支生命週期 Hook 更維持 **0 第三方套件依賴**，背景冷啟動僅毫秒級。
- **零汙染與冷啟動安全**：面板唯讀快照絕不在尚未啟用 Ora 的工作區私建 `.agents/` 目錄；對意外損壞的 JSON/JSONL 具備單行跳過與降級容錯能力。
- **極致 Schema 精簡**：全部 10 個 MCP 工具的 `tools/list` 定義總長度受自動化測試守衛壓在 **`< 8,600` 字元**（實測 ~7,977 字元），不讓工具宣告本身浪費系統提示詞額度。

---

## 10 個 MCP 工具與控制面板資源一覽

### Phase 1：雙圖譜上下文切片 ＋ CaptureOnce 防火牆 ＋ 雙語 BM25

| 工具名稱 | 屬性 | 核心用途 |
| :--- | :---: | :--- |
| `ora_sync_code_graph` | 寫入 | 掃描工作區原始碼（內建支援 TypeScript / JavaScript / Go / Python，並相容既有 `code-graph-nexus` 格式），支援 `incremental` 增量同步與反向入邊補連，並回報過期 Feature 錨點 |
| `ora_query_context` | 唯讀 | 以符號或檔案為起點執行 `k-hop` 拓撲切片，同步回傳精準行號、上下游呼叫關係（`callers` / `callees`），以及所有綁定的 `invariants` 與 `rejected_alternatives` |
| `ora_upsert_feature` | 寫入 | 將關鍵業務規則、架構不變量與已否決方案持久化至 `.agents/feature_graph.json`，錨定至真實 `code_graph_anchors`（預設 `merge` 累加，支援 `replace` 覆寫） |
| `ora_run_captured` | 執行 | 透過 CaptureOnce 防火牆執行測試／建置／Linter 指令：複合指令（`&&` / `;` / `\|\|` / `\|`）末端精準判定解析器、4,000 行 Head+Tail 雙端掃描、19 類串流脫敏與 10 MiB 背壓保護，落盤完整日誌並僅回傳精煉摘要與 `trace_id` |
| `ora_search_traces` | 唯讀 | 以中英雙語（CJK 雙字元 + 英文 `camelCase` / `snake_case` 拆分）BM25 演算法檢索跨子代理歷史 Trace，支援排除指定 `intent_id` 與 `only_errors` 篩選 |
| `ora_read_trace_slice` | 唯讀 | 按行號區間（`start_line` / `end_line`）或 `grep` 關鍵字按需精準讀取歸檔的脫敏日誌切片，徹底告別整份 log 洗版 |

### Phase 2：無狀態 Thin Conductor DAG Autopilot ＋ 雙重硬閘門

| 工具名稱 | 屬性 | 核心用途 |
| :--- | :---: | :--- |
| `ora_plan_dag` | 寫入 | 規劃多步驟無環任務圖（內建拓撲循環相依攔截 `detectCycles`），明確定義 `prereqs`、`anchors`、`scope_files` 與 `acceptance`，並自動更新 `handoff-snapshot.md` |
| `ora_get_frontier` | 唯讀 | 計算前置 `prereqs` 全數通過驗收的可派發任務清單（`ready_intents`），自動整合雙圖譜打包每個子任務所需的最小 `context_slice` 與 `prereq_facts` |
| `ora_record_fact` | 寫入 | 紀錄任務推進結果（`done` / `failed` / `blocked` / `skipped` / `hint`），強制執行 **Evidence 驗收閘門** 與 **2 次連敗斷路器**，並於單一原子鎖內同步刷新狀態鏡像與 `handoff-snapshot.md` |

### Phase 3：互動式控制面板（MCP App）

| 工具 / 資源 | 屬性 | 核心用途 |
| :--- | :---: | :--- |
| `open_ora_panel` | 唯讀 | 開啟互動式 **Ora Control Panel**（可指定初始頁籤 `dag` / `graph` / `traces`），傳送即時去敏快照至 UI，並僅回傳 **`< 150 tokens`** 精簡摘要給模型 |
| `ui://ora/panel.html` | Resource | **320.6 KB** 單檔自包含控制面板前端（`dist/panel.html`），內嵌純 DOM 向量 Logo，帶 `(path, mtimeMs, size)` 記憶體快取、零外部網路請求 |

---

## Thin Conductor Autopilot 與雙重硬閘門

搭配隨附技能 [`skills/ora/SKILL.md`](./skills/ora/SKILL.md)，Ora 落實**瘦調度器（Thin Conductor）**多代理協作模式：

1. **主對話只調度、不堆疊長上下文**：主代理僅負責 `ora_plan_dag` → `ora_get_frontier` → 平行派發短命子代理（`invoke_subagent`）→ 驗收後 `ora_record_fact`，維持主對話乾淨俐落。
2. **短命 Worker 最小上下文切片**：每位子代理只拿到單一 Intent 目標、`scope_files` 邊界與 `ora_get_frontier` 自動產出的雙圖譜 `context_slice`。
3. **硬性 Evidence 驗收閘門（防跳過驗證與偽造完成）**：
   - 呼叫 `ora_record_fact({ status: "done" })` 且未聲明 `skip_evidence_reason`（僅限純文件／靜態稽核）時，必須附上 `evidence_trace_id`。
   - Ora 直接查驗磁碟 `.agents/runtime/traces.jsonl`，嚴格校驗四項條件：
     1. 該 `trace_id` 確實存在於歸檔紀錄中；
     2. `source === "capture_once"`（防堵以 `PostToolUse` 的 `invoke_subagent` 結束紀錄魚目混珠）；
     3. `exit_code === 0`；
     4. 若紀錄綁定 `intent_id` 須與當前任務相符，且禁止重複挪用其他任務已消耗之證據（`ERR_EVIDENCE_TRACE_REUSED` / `ERR_EVIDENCE_TRACE_INTENT_MISMATCH`）。
   - 任一條件不符立即拒絕標記完成（`gate_rejected: true`）且**絕不解鎖下游任務**。
4. **2 次連敗停損斷路器（防死循環空燒額度）**：
   - 從 `exploration.jsonl` 即時統計同一 `intent_id` 連續 `failed` 次數。
   - 一旦連敗達 **2 次**，自動將該節點鎖定為 `blocked` 並回傳 `require_human_hint: true`，立即停手請示人類；開發者可於對話或 **Ora Control Panel** 送出 `status: "hint"` 一鍵解鎖重啟。
5. **無縫交接快照**：每次 DAG 異動自動覆寫精簡版 `.agents/runtime/handoff-snapshot.md`（收錄 `Goal`、`Verified Facts`、`Open Intents`、`Anchored Files`），跨對話或壓縮後亦能零痛點續跑。

---

## 3 支 0-Token 生命週期 Hooks

宣告於 [`hooks.json`](./hooks.json)，全部預打包為獨立零依賴 ESM 腳本（`scripts/*.mjs`），完全在背景執行且不花費任何模型 Token：

- **`SessionStart` → `scripts/session-boot.mjs`**（14.1 KB · 超時 4s）：啟動時以 512 KiB 快速門檻與原子鎖（`fs.openSync(..., "wx")`）防抖，偵測到 Code Graph 陳舊即於背景靜默執行增量更新。
- **`PreInvocation` → `scripts/track-workspace.mjs`**（5.9 KB · 超時 3s）：自動追蹤目前活躍工作區路徑，呼叫 `ora_*` 時即便省略 `workspace` 參數亦能精準鎖定專案。
- **`PostToolUse` → `scripts/hook-capture.mjs`**（30.7 KB · 超時 4s，matcher: `run_command|execute|invoke_subagent|define_subagent`）：僅於指令失敗或子代理完成時，先經內嵌機密脫敏引擎過濾，再以 `fs.appendFileSync` 安全追加至 `.agents/runtime/traces.jsonl`，永遠回傳 `{}` 絕不干擾權限決策。

---

## 安全、併發與效能防護

- **19 類線性時間機密脫敏引擎（`server/redact.mjs`）**：零巢狀量詞防 ReDoS，支援跨 Chunk 串流脫敏與冪等重跑，完整涵蓋 `PRIVATE_KEY`（含多行與 JSON 轉義 PEM）、`DB_CRED`、`BEARER`、`BASIC_AUTH`、`COOKIE`、`JWT`、`OPENAI_KEY`、`ANTHROPIC_KEY`、`GOOGLE_KEY`、`AWS_KEY`、`GITHUB_TOKEN`、`GITLAB_TOKEN`、`SLACK_TOKEN`、`STRIPE_KEY`、`API_KEY`、`URL_SECRET`、`CLI_SECRET`、`ENV_SECRET` 與 `SENSITIVE_FIELD`，內建程式碼型別關鍵字與佔位符防誤殺白名單。
- **複合指令偵測與 Head+Tail 雙端壓縮（`server/capture-once.mjs`）**：針對 `npx tsc --noEmit && npx vitest run`、`go vet ./... && go test -race ./...` 等鏈式命令，優先由末端核心測試段判定解析器（`vitest_jest` / `go_test` / `pytest` / `tsc` / `git`），並對超大輸出執行 **前 2,000 行 + 後 2,000 行雙端採樣**，同時鎖定開頭報錯與結尾總結不漏訊號。
- **前端純 DOM 零 XSS 與極簡包體**：`ui/panel.mjs` 全面使用 `textContent` 與純 DOM / SVG DOM API，嚴禁任何 `innerHTML` 拼接；建置期透過 esbuild + 自訂 Zod 語系剪枝將 `dist/panel.html` 壓至 **320.6 KB**（零外部字型或 CDN），並以 `vm.Script` 與正則守衛自動驗證腳本語法與未轉義標籤防護。
- **雙軌檔案鎖防止事件迴圈死鎖（`server/fs-utils.mjs`）**：
  - 同步短交易（Feature / DAG 寫入）採用 `withFileLock`（並強制攔截誤傳 async 回呼拋出 `ERR_SYNC_LOCK_ASYNC_CALLBACK`，從根源杜絕 `Atomics.wait` 卡死事件迴圈）。
  - 非同步磁碟掃描（Code Graph 同步）採用 `withFileLockAsync`（同行程 Promise 佇列 ＋ 非阻塞 `timers/promises` 重試 ＋ 陳舊鎖自動回收）。
- **子行程與 I/O 安全**：阻擋 `cwd` symlink 逃逸、對寫入磁碟的 `blobStream` 強制實施 `pause()` / `drain` 背壓控制與 10 MiB 單次截斷上限，並於 MCP Server 關閉或收到 `SIGINT` / `SIGTERM` 時自動終止所有 `activeChildPids` 行程樹，杜絕孤兒背景測試行程。

---

## 快速開始與安裝

### 環境需求
- **Node.js `>= 18.0.0`**（支援原生 ESM 與 `node:test`）
- **Google Antigravity**（Desktop 2.0+ / IDE / CLI `agy`）

### 方式一：透過 Antigravity CLI 一鍵安裝（推薦）

```bash
agy plugin install https://github.com/gjellerup1857/antigravity-ora
```

### 方式二：手動克隆至全域外掛目錄

```bash
git clone https://github.com/gjellerup1857/antigravity-ora.git ~/.gemini/config/plugins/ora
```

> **開箱即用**：倉庫已內附預先打包且通過自動化安全驗證的 `dist/server.mjs`、`dist/panel.html` 與 `scripts/*.mjs`；僅使用者可直接於 Antigravity Plugins Manager 啟用 **Ora**，無需執行 `npm install`。若要自行修改原始碼再建置，請執行 `npm install && npm run build && npm test`。

### 試試這些提示詞

- `/ora 為這個專案同步 Code Graph 並檢查有無過期的 Feature 錨點`
- `Open the Ora control panel to inspect DAG autopilot status, dual graphs, and recent traces`
- `Query Ora k-hop context and active invariants before modifying a target symbol`
- `Run tests via Ora CaptureOnce and search prior subagent error traces`

---

## 開發、建置與測試

```bash
# 安裝開發相依（esbuild、MCP SDK、ext-apps、zod）
npm install

# 打包全部 5 支產物並自動執行語法、零依賴與安全守衛檢驗
npm run build

# 開發模式建置（保留 sourcemap / 未壓縮）
npm run build:dev

# 執行完整 30 項單元與 E2E 整合測試（G1–G10.3）
npm test
```

### 建置產物一覽

| 產物路徑 | 實測大小 | 用途與特性 |
| :--- | :---: | :--- |
| `dist/server.mjs` | ~935 KB | Ora MCP Server 單檔 ESM，內含 10 個工具與 MCP App Resource |
| `dist/panel.html` | ~320.6 KB | 單檔自包含 Ora Control Panel（內嵌純 DOM JS/CSS/SVG、零外部 CDN） |
| `scripts/session-boot.mjs` | ~14.1 KB | `SessionStart` Hook（0 第三方依賴、4s 超時內完成） |
| `scripts/track-workspace.mjs` | ~5.9 KB | `PreInvocation` Hook（0 第三方依賴、3s 超時內完成） |
| `scripts/hook-capture.mjs` | ~30.7 KB | `PostToolUse` Hook（0 第三方依賴、內嵌脫敏引擎、永不干擾權限決策） |

### 測試覆蓋範圍（30/30 全綠）

完整測試套件位於 [`tests/core.test.mjs`](./tests/core.test.mjs)，涵蓋 10 大測試群組：
- **G1**：Code Graph 多語言掃描（TS/JS/Go/Python）、`k-hop` 上下游查詢與符號錨點解析
- **G2**：Feature Decision Graph `merge`/`replace`、過期錨點偵測與跨行程檔案鎖
- **G3**：19 類機密脫敏引擎（線性時間防 ReDoS、跨 Chunk 串流、冪等性與白名單防誤殺）
- **G4（含 G4.7）**：CaptureOnce 壓縮防火牆、`cwd` symlink 逃逸阻擋、10 MiB 截斷背壓、複合指令（如 `tsc && vitest`）末端解析器判定與 4,000 行 Head/Tail 雙端掃描
- **G5**：中英雙語與程式碼識別字 BM25 排序、Trace 行號／grep 切片與 `exclude_intent_id` 過濾
- **G6**：MCP Server E2E（10 工具註冊確認、`tools/list` schema 大小守衛 `< 8,600` 字元、workspace 自動解析）
- **G7（G7.1–G7.5）**：DAG 循環相依攔截、前置解鎖順序、`exploration.jsonl` 重播一致性、`handoff-snapshot.md` 同步、Evidence Gate 硬驗證與 2 次連敗斷路器
- **G8**：`PostToolUse` Hook（`hook-capture.mjs`）自動側錄失敗與子代理完工、脫敏寫入與永遠回傳 `{}` 驗證
- **G9**：高風險回歸防線（`FEATURE_ID_RE` 統一、DAG 全交易原子鎖、孤兒子行程清理、增量反向入邊補連、`withFileLockAsync` 同行程防死鎖與同步鎖 async 回呼拒絕）
- **G10（G10.1–G10.3）**：`buildPanelSnapshot` 唯讀去敏與冷啟動安全、MCP E2E `open_ora_panel`（`< 150 tokens`）與 `ui://ora/panel.html` 讀取、`dist/panel.html` 零外部 CDN 與零未轉義注入檢查

---

## 專案目錄結構

```text
Ora/
├── plugin.json               # Antigravity 外掛清單、Logo 與建議提示詞
├── assets/                   # 外掛專屬向量圖示（logo.svg / icon.svg）
├── mcp_config.json           # MCP Server 啟動設定
├── hooks.json                # SessionStart / PreInvocation / PostToolUse Hook 註冊
├── skills/ora/SKILL.md       # Thin Conductor Autopilot 工程工作流技能規範
├── server/                   # 純 Node.js ESM 核心原始碼
│   ├── index.mjs             # MCP Server 入口（10 Tools + App Resource）
│   ├── graph-loader.mjs      # 多語言 Code Graph 掃描、增量補邊與 k-hop 查詢
│   ├── feature-store.mjs     # Feature Decision Graph 持久化與過期錨點偵測
│   ├── redact.mjs            # 19 類線性時間串流脫敏引擎
│   ├── capture-once.mjs      # CaptureOnce 壓縮防火牆、複合指令解析與子行程管理
│   ├── bm25.mjs              # 中英雙語與程式碼識別字 BM25 檢索引擎
│   ├── trace-bus.mjs         # JSONL Trace 索引快取與行號/grep 切片讀取
│   ├── dag-store.mjs         # 無狀態探索圖 DAG、Evidence Gate 與連敗斷路器
│   ├── panel-data.mjs        # 唯讀去敏控制面板快照聚合層
│   ├── fs-utils.mjs          # 原子寫入、withFileLock 與 withFileLockAsync
│   ├── session-boot.mjs      # SessionStart Hook 源碼
│   ├── track-workspace.mjs   # PreInvocation Hook 源碼
│   └── hook-capture.mjs      # PostToolUse Hook 源碼
├── ui/                       # Ora Control Panel 前端源碼（純 DOM API，零框架依賴）
│   ├── panel.html
│   ├── panel.mjs             # 內含純 DOM SVG Logo 與三頁籤互動邏輯
│   └── panel.css
├── scripts/
│   ├── build.mjs             # esbuild 打包與安全性／語法／零依賴自動校驗
│   ├── session-boot.mjs      # 建置產物（0 依賴）
│   ├── track-workspace.mjs   # 建置產物（0 依賴）
│   └── hook-capture.mjs      # 建置產物（0 依賴）
├── dist/
│   ├── server.mjs            # 建置產物（MCP Server）
│   └── panel.html            # 建置產物（單檔自包含 UI）
├── docs/screenshots/         # 2x Retina 封面全景與控制面板實機截圖
└── tests/core.test.mjs       # 30 項單元與 E2E 整合測試套件
```

---

## Antigravity 外掛生態家族

| Plugin | Focus | Install Command |
| :--- | :--- | :--- |
| **[Ora](https://github.com/gjellerup1857/antigravity-ora)** | Dual k-hop code/feature graphs, CaptureOnce secret firewall, bilingual BM25 traces & evidence-gated DAG autopilot | `agy plugin install https://github.com/gjellerup1857/antigravity-ora` |
| **[Context Dock](https://github.com/gjellerup1857/antigravity-context-dock)** | 5-dimension context health monitor, color-coded Turn Minimap, 0-token chat health bars & 1-click Smart Handoff | `agy plugin install https://github.com/gjellerup1857/antigravity-context-dock` |
| **[Skill Dock](https://github.com/gjellerup1857/antigravity-skill-dock)** | Per-project Skills, Rules, Agents & MCP library manager + Skill Mixer | `agy plugin install https://github.com/gjellerup1857/antigravity-skill-dock` |
| **[Agent Dock](https://github.com/gjellerup1857/antigravity-agent-dock)** | Inline `/new-agent` builder, live Subagent Radar (`/save-agent`), and `@rules:agent-` mention bridge | `agy plugin install https://github.com/gjellerup1857/antigravity-agent-dock` |
| **[MCP Dock](https://github.com/gjellerup1857/antigravity-mcp-dock)** | Inline `/new-mcp` builder & JSON importer, live Stdio/HTTP connection probe, and 3-scope MCP manager | `agy plugin install https://github.com/gjellerup1857/antigravity-mcp-dock` |

---

## Author & License

- **Author**: [gjellerup1857](https://github.com/gjellerup1857)
- **LinkedIn**: [linkedin.com/in/gjellerup1857](https://www.linkedin.com/in/gjellerup1857)
- **License**: Released under the [Apache License 2.0](./LICENSE).
