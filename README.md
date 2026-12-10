<p align="center">
  <img src="assets/logo.svg" alt="Ora Logo" width="96" height="96" />
</p>

# Ora (`antigravity-ora`)

**專為 Google Antigravity 打造的高精度低 Token 工程智慧與無狀態 Autopilot 外掛**

[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18.0.0_ESM-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Native Deps](https://img.shields.io/badge/native_deps-zero-0ea5e9)](#系統架構與設計理念)
[![MCP Tools](https://img.shields.io/badge/MCP_Tools-10-6366f1)](#10-個-mcp-工具一覽)
[![Hooks](https://img.shields.io/badge/Lifecycle_Hooks-3_(0--Token)-10b981)](#3-支-0-token-生命週期-hooks)
[![Tests](https://img.shields.io/badge/tests-29%2F29_passing-22c55e)](#開發建置與測試)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-f59e0b)](./LICENSE)

> **讓 AI Agent 在修改任何程式碼前只讀「真正相關的上下文」，跑任何測試都不再把數千行終端日誌灌進視窗，並以可驗證的 DAG 硬閘門穩定推進多步驟開發。**

---

## 為什麼需要 Ora？

長對話與多子代理開發最常死於三件事：**無節制讀檔撐爆 Context Window**、**終端機雜訊與重複除錯白燒 Token**，以及 **AI 在多步任務中偷懶跳過驗證或陷入死循環**。Ora 將四層核心能力整合為單一純 Node.js ESM 外掛，零 C++ 原生編譯依賴、開箱即用：

| 常見開發痛點 | Ora 解法 | 實際效益 |
| :--- | :--- | :--- |
| 改動前整檔狂讀、盲目 `grep`，不確定改了會撞壞誰 | **Code Graph + Feature Decision Graph 雙圖譜 `k-hop` 切片** | 單次查詢約 ~500 tokens，同時回傳上下游呼叫鏈、架構不變量（`invariants`）與已否決方案（`rejected_alternatives`） |
| 跑一次 `npm test` / `tsc` / `build` 灌入數千行日誌洗掉記憶 | **CaptureOnce 壓縮防火牆 + 19 類線性時間機密脫敏** | 原始輸出自動脫敏落盤至 `.agents/runtime/blobs/`，只回傳精煉錯誤摘要與行號切片介面 |
| 子代理之間互不知道對方踩過什麼坑，反覆重查同一個錯誤 | **中英雙語 BM25 跨子代理 Trace 搜尋 + `PostToolUse` 自動側錄** | 失敗指令與子代理完工狀態 0-Token 自動歸檔，開工前先搜歷史 Trace 避免重蹈覆轍 |
| 多步任務容易忘記前置條件、沒跑測試就宣稱完成、或連敗空轉 | **無狀態 Thin Conductor DAG + Evidence Gate + 2 次連敗斷路器** | 強制驗證 `exit_code === 0` 的 `capture_once` 證據才解鎖下游；連敗 2 次自動熔斷請求人類 `hint` |
| 不清楚目前 Autopilot 跑到哪裡、有哪些圖譜錨點已過期 | **互動式 Ora Control Panel（MCP App `open_ora_panel`）** | 單檔自包含零 CDN 互動看板，一鍵檢視 DAG、送出 Human Hint 解鎖、查雙圖譜與切片日誌（回傳模型 < 150 tokens） |

---

## 互動式控制面板實機截圖

Ora 內建基於 `@modelcontextprotocol/ext-apps` 打造的 **Ora Control Panel**（`open_ora_panel`），所有畫面皆由純 DOM API 建構、無任何外部 CDN，直接內嵌於 Antigravity 對話或側邊欄：

### 1. DAG Autopilot 看板（`tab: "dag"`）
拓撲分層呈現所有任務節點與相依曲線（`done` / `ready` / `pending` / `blocked`），追蹤完成進度與累計節省 Token；當節點觸發 2 次連敗熔斷時，可直接於受阻卡片內輸入 **Human Hint** 一鍵解鎖繼續推進。

![Ora Control Panel — DAG Autopilot 看板](docs/screenshots/panel-dag.png)

### 2. 雙圖譜檢視器（`tab: "graph"`）
即時顯示 Code Graph 檔案／節點／邊統計與新鮮度，支援 `k-hop` 符號上下游查詢（`Callers` / `Callees`），同步列出綁定的架構不變量（`Bound Invariants`）、已否決方案（`Rejected Alternatives`），以及醒目的**過期錨點告警（`Stale Anchors`）**與一鍵重同步。

![Ora Control Panel — 雙圖譜檢視器](docs/screenshots/panel-graph.png)

### 3. CaptureOnce & 雙語 BM25 Trace 檢視器（`tab: "traces"`）
支援中英雙語 BM25 搜尋與僅顯示錯誤篩選，點選任一 Trace 即可按行號範圍或 `grep` 關鍵字按需載入原始日誌切片，並可直觀驗證 19 類機密（如 `[REDACTED:GITHUB_TOKEN]`、`[REDACTED:DB_CRED]`）已在寫入磁碟前完成串流脫敏。

![Ora Control Panel — CaptureOnce 與 Trace 檢視器](docs/screenshots/panel-traces.png)

---

## 系統架構與設計理念

```mermaid
flowchart TB
    subgraph IDE["Antigravity IDE / Agent Runtime"]
        Conductor["Thin Conductor (主對話調度器)"]
        Workers["Short-Lived Workers (最小上下文子代理)"]
        PanelUI["Ora Control Panel (ui://ora/panel.html)"]
    end

    subgraph Hooks["0-Token Lifecycle Hooks (零第三方依賴)"]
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
    PanelUI <-->|"MCP App Bridge (JSON-RPC)"| T5
    IDE -.->|"0-Token 背景觸發"| Hooks

    H1 -.->|"陳舊檢查與背景增量同步"| D1
    H2 -.->|"自動追蹤活躍工作區"| Disk
    H3 -.->|"脫敏側錄失敗與子代理完工"| D3

    T1 <-->|"withFileLockAsync"| D1
    T1 <-->|"withFileLock"| D2
    T2 -->|"串流脫敏 + 背壓控制"| D3
    T3 <--> D3
    T4 <-->|"withDagLock + 驗證 traces.jsonl"| D4
    T4 -.->|"查驗 exit_code === 0"| D3
    T5 -.->|"唯讀去敏快照"| Disk
```

### 核心設計原則
- **純 Node.js >= 18 ESM、零 C++ 原生依賴**：不需 `node-gyp`、不需本機編譯工具鏈，跨 macOS / Linux / Windows 一致運作；3 支生命週期 Hook 更維持 **0 第三方相依套件**，啟動延遲僅毫秒級。
- **零汙染與冷啟動安全**：面板唯讀快照絕不在非 Ora 工作區自動建立 `.agents/` 目錄；對損壞的 JSON/JSONL 檔案具備單行跳過與降級容錯能力。
- **極致 Schema 精簡**：全部 10 個 MCP 工具的 `tools/list` 描述總長度控制在 **< 8,600 字元**（實測 ~7,977 字元），避免工具定義本身消耗過多系統提示詞額度。

---

## 10 個 MCP 工具一覽

### Phase 1：雙圖譜上下文切片 ＋ CaptureOnce 防火牆 ＋ 雙語 BM25

| 工具名稱 | 屬性 | 核心用途 |
| :--- | :--- | :--- |
| `ora_sync_code_graph` | 寫入 | 掃描工作區原始碼（內建支援 TypeScript / JavaScript / Go / Python，並相容既有 `code-graph-nexus` 格式），支援 `incremental` 增量更新與反向入邊補連，同時檢查過期 Feature 錨點 |
| `ora_query_context` | 唯讀 | 以符號或檔案為起點執行 `k-hop` 拓撲切片，同步回傳精準行號、上下游呼叫關係，以及所有綁定的 `invariants` 與 `rejected_alternatives` |
| `ora_upsert_feature` | 寫入 | 將業務規則、架構不變量與已否決方案持久化至 `.agents/feature_graph.json`，錨定至 Code Graph 符號（支援 `merge` 累加與 `replace` 覆寫） |
| `ora_run_captured` | 執行 | 透過 CaptureOnce 防火牆執行測試／建置／Linter 指令：即時串流脫敏、10 MiB 截斷保護與背壓控制，落盤完整日誌並只回傳精煉錯誤摘要與 `trace_id` |
| `ora_search_traces` | 唯讀 | 使用中英雙語（CJK 雙字元 + 英文 camelCase/snake_case 識別字拆分）BM25 演算法搜尋跨子代理歷史 Trace，支援排除指定 `intent_id` 與 `only_errors` 篩選 |
| `ora_read_trace_slice` | 唯讀 | 按行號區間（`start_line` / `end_line`）與 `grep` 關鍵字按需精準讀取歸檔的日誌切片，不把整份 log 倒進對話 |

### Phase 2：無狀態 Thin Conductor DAG Autopilot ＋ 硬性雙閘門

| 工具名稱 | 屬性 | 核心用途 |
| :--- | :--- | :--- |
| `ora_plan_dag` | 寫入 | 規劃多步驟無環任務圖（內建拓撲循環相依檢查 `detectCycles`），明確標定 `prereqs`、`anchors`、`scope_files` 與 `acceptance`，並自動更新 `handoff-snapshot.md` |
| `ora_get_frontier` | 唯讀 | 計算前置 `prereqs` 皆已驗證通過的可派發任務清單（`ready_intents`），自動整合雙圖譜打包每個子任務所需的最小 `context_slice` 與 `prereq_facts` |
| `ora_record_fact` | 寫入 | 紀錄任務結果（`done` / `failed` / `blocked` / `skipped` / `hint`），強制執行 **Evidence 驗收閘門** 與 **2 次連敗斷路器**，並於同一原子鎖內刷新狀態鏡像與 `handoff-snapshot.md` |

### Phase 3：互動式控制面板（MCP App）

| 工具 / 資源 | 屬性 | 核心用途 |
| :--- | :--- | :--- |
| `open_ora_panel` | 唯讀 | 啟動互動式 **Ora Control Panel**（可指定初始頁籤 `dag` / `graph` / `traces`），傳送去敏即時快照至 UI，並僅回傳 `< 150 tokens` 的精簡狀態摘要給模型 |
| `ui://ora/panel.html` | Resource | 319 KB 單檔自包含控制面板前端（`dist/panel.html`），帶 `(path, mtimeMs, size)` 記憶體快取，零外部網路請求 |

---

## Thin Conductor Autopilot 與雙重硬閘門

搭配隨附技能 [`skills/ora/SKILL.md`](./skills/ora/SKILL.md)，Ora 強制落實**瘦調度器（Thin Conductor）**多代理協作模式：

1. **主對話只調度、不寫業務碼**：主代理僅負責 `ora_plan_dag` → `ora_get_frontier` → 平行派發短命子代理（`invoke_subagent`）→ 驗收後 `ora_record_fact`，保持主視窗乾淨俐落。
2. **短命 Worker 最小上下文**：子代理僅接收單一 Intent 目標、`scope_files` 邊界與 `ora_get_frontier` 自動切片的 `context_slice`。
3. **硬性 Evidence 驗收閘門（防偷懶與偽造完成）**：
   - 當呼叫 `ora_record_fact({ status: "done" })` 且未提供 `skip_evidence_reason`（僅限純文件／靜態稽核）時，必須傳入 `evidence_trace_id`。
   - Ora 會實際讀取 `.agents/runtime/traces.jsonl`，嚴格驗證四項條件：
     1. 該 `trace_id` 確實存在於磁碟紀錄中；
     2. `source === "capture_once"`（封堵拿 `PostToolUse` 的 `invoke_subagent` 結束紀錄繞過）；
     3. `exit_code === 0`；
     4. 若紀錄綁定 `intent_id` 必須與當前任務相符，且不可重複挪用其他任務已用過的證據（`ERR_EVIDENCE_TRACE_REUSED` / `ERR_EVIDENCE_TRACE_INTENT_MISMATCH`）。
   - 任一條件不符即直接拒絕標記完成（`gate_rejected: true`）且**絕不解鎖下游節點**。
4. **2 次連敗停損斷路器（防空轉燒額度）**：
   - 從 `exploration.jsonl` 即時計算同一 `intent_id` 的連續 `failed` 次數。
   - 一旦連續失敗達 **2 次**，自動將該節點轉為 `blocked` 並回傳 `require_human_hint: true`，強制停止盲試並向開發者請示指引；人類可於聊天或 **Ora Control Panel** 送出 `status: "hint"` 解鎖重啟。
5. **無縫交接快照**：每次 DAG 狀態異動皆自動覆寫精簡版 `.agents/runtime/handoff-snapshot.md`（固定收錄 `Goal`、`Verified Facts`、`Open Intents`、`Anchored Files`），開啟全新對話也能零痛點接手。

---

## 3 支 0-Token 生命週期 Hooks

宣告於 [`hooks.json`](./hooks.json)，全部打包為獨立零依賴 ESM 腳本（`scripts/*.mjs`），完全在背景執行不消耗任何模型 Token：

- **`SessionStart` → `scripts/session-boot.mjs`**（超時 4s）：會話啟動時以檔案大小快速門檻（512 KiB）與原子鎖（`fs.openSync(..., "wx")`）防抖，偵測到 Code Graph 陳舊時靜默觸發背景增量同步。
- **`PreInvocation` → `scripts/track-workspace.mjs`**（超時 3s）：自動追蹤目前活躍工作區路徑，讓代理呼叫 `ora_*` 時即使省略 `workspace` 參數也能精準定位專案。
- **`PostToolUse` → `scripts/hook-capture.mjs`**（超時 4s，matcher: `run_command|execute|invoke_subagent|define_subagent`）：僅在指令失敗或子代理結束時，將輸出通過機密脫敏引擎後以 `fs.appendFileSync` 安全寫入 `.agents/runtime/traces.jsonl`，並永遠輸出 `{}` 絕不干擾權限決策。

---

## 安全、併發與效能防護

- **19 類線性時間機密脫敏引擎（`server/redact.mjs`）**：無巢狀量詞防 ReDoS，支援跨 Chunk 串流脫敏與冪等重跑，覆蓋 `PRIVATE_KEY`（含多行 PEM 與 JSON 轉義 PEM）、`DB_CRED`、`BEARER`、`BASIC_AUTH`、`COOKIE`、`JWT`、`OPENAI_KEY`、`ANTHROPIC_KEY`、`GOOGLE_KEY`、`AWS_KEY`、`GITHUB_TOKEN`、`GITLAB_TOKEN`、`SLACK_TOKEN`、`STRIPE_KEY`、`API_KEY`、`URL_SECRET`、`CLI_SECRET`、`ENV_SECRET` 與 `SENSITIVE_FIELD`，同時內建程式碼型別關鍵字與佔位符防誤殺白名單。
- **前端零 XSS 與極簡包體**：`ui/panel.mjs` 全面使用 `textContent` 與 DOM API，嚴禁拼接 `innerHTML`；打包時經 esbuild 與自訂 Zod 語系剪枝外掛，將單檔自包含 `dist/panel.html` 壓縮至 **319 KB**（零外部字型或 CDN），並在建置期自動透過 `vm.Script` 驗證內嵌腳本語法與未轉義標籤注入防護。
- **雙軌檔案鎖防止事件迴圈死鎖（`server/fs-utils.mjs`）**：
  - 同步短交易（Feature / DAG 寫入）採用 `withFileLock`（並強制對誤傳的 async 回呼拋出 `ERR_SYNC_LOCK_ASYNC_CALLBACK`，從根源杜絕 `Atomics.wait` 卡死事件迴圈）。
  - 非同步磁碟掃描（Code Graph 同步）採用 `withFileLockAsync`（同行程 Promise 佇列 ＋ 非阻塞 `timers/promises` 重試 ＋ 陳舊鎖自動回收）。
- **子行程與 I/O 安全**：`server/capture-once.mjs` 檢查 `cwd` symlink 逃逸、對寫入磁碟的 `blobStream` 實施 `pause()` / `drain` 背壓控制、單次輸出硬性上限 10 MiB，並於 MCP Server 關閉或收到 `SIGINT` / `SIGTERM` 時自動清理 `activeChildPids`，防止留下孤兒背景行程。

---

## 快速開始

### 環境需求
- **Node.js `>= 18.0.0`**（支援原生 ESM 與 `node:test`）
- **Google Antigravity**（支援 Plugin / MCP Server / MCP Apps / Lifecycle Hooks）

### 方式一：安裝為 Antigravity 外掛（推薦）

將本專案複製或克隆至 Antigravity 全域外掛目錄（或對應工作區外掛目錄）：

```bash
git clone https://github.com/gjellerup1857/antigravity-ora.git ~/.gemini/config/plugins/ora
cd ~/.gemini/config/plugins/ora
npm install
npm run build
```

重新載入 Antigravity 後，於 Plugins Manager 確認 **Ora** 已啟用即可直接使用。專案已隨附預先打包的 `dist/server.mjs`、`dist/panel.html` 與 `scripts/*.mjs`，若僅執行不修改原始碼，亦可直接啟用。

### 試試這些提示詞

- `Sync Ora code graph for this workspace and report any stale feature anchors`
- `Query Ora k-hop context and active invariants before modifying a target symbol`
- `Run tests via Ora CaptureOnce and search prior subagent error traces`
- `Open the Ora control panel to inspect DAG autopilot status, dual graphs, and recent traces`

---

## 開發、建置與測試

```bash
# 安裝開發相依（esbuild、MCP SDK、ext-apps、zod）
npm install

# 打包所有產物並自動執行語法、零依賴與安全檢驗
npm run build

# 開發模式建置（保留 sourcemap / 未壓縮）
npm run build:dev

# 執行完整 29 項單元與 E2E 整合測試（G1–G10.3）
npm test
```

### 建置產物一覽

| 產物路徑 | 用途 | 特性 |
| :--- | :--- | :--- |
| `dist/server.mjs` | Ora MCP Server 執行檔 | 單檔 ESM，內含 10 個工具與 MCP App Resource |
| `dist/panel.html` | Ora Control Panel UI | 319 KB 單檔自包含 HTML（內嵌 JS/CSS、零外部 CDN） |
| `scripts/session-boot.mjs` | `SessionStart` Hook | 0 第三方依賴、4s 超時內完成 |
| `scripts/track-workspace.mjs` | `PreInvocation` Hook | 0 第三方依賴、3s 超時內完成 |
| `scripts/hook-capture.mjs` | `PostToolUse` Hook | 0 第三方依賴、內嵌脫敏引擎、永不干擾工具決策 |

### 測試覆蓋範圍（29/29 全綠）

測試套件位於 [`tests/core.test.mjs`](./tests/core.test.mjs)，涵蓋 10 大測試群組：
- **G1**：Code Graph 掃描（TS/JS/Go/Python）、`k-hop` 上下游查詢與符號錨點解析
- **G2**：Feature Decision Graph `merge`/`replace`、過期錨點偵測與跨行程鎖
- **G3**：19 類機密脫敏引擎（ReDoS 線性時間、跨 Chunk 串流、冪等性與防誤殺）
- **G4**：CaptureOnce 壓縮防火牆、`cwd` symlink 逃逸阻擋、10 MiB 截斷與串流背壓
- **G5**：中英雙語 BM25 排序、Trace 切片查詢與 `exclude_intent_id` 過濾
- **G6**：MCP Server E2E（10 工具註冊確認、`tools/list` schema 大小守衛 `< 8,600` 字元、workspace 自動解析）
- **G7**：DAG 循環相依攔截、前置解鎖順序、`exploration.jsonl` 重播一致性、`handoff-snapshot.md` 同步、Evidence Gate 硬驗證與 2 次連敗斷路器（G7.1–G7.5）
- **G8**：`PostToolUse` Hook（`hook-capture.mjs`）自動側錄失敗與子代理完工、脫敏寫入與永遠輸出 `{}` 驗證
- **G9**：高風險回歸防線（`FEATURE_ID_RE` 統一、DAG 全交易原子鎖、孤兒子行程清理、增量反向入邊補連、`withFileLockAsync` 同行程防死鎖與同步鎖 async 回呼拒絕）
- **G10**：`buildPanelSnapshot` 唯讀去敏與冷啟動安全、MCP E2E `open_ora_panel`（`< 150 tokens`）與 `ui://ora/panel.html` 讀取、`dist/panel.html` 零外部 CDN 與零未轉義注入檢查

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
│   ├── capture-once.mjs      # CaptureOnce 壓縮防火牆與子行程管理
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
│   ├── panel.mjs
│   └── panel.css
├── scripts/
│   ├── build.mjs             # esbuild 打包與安全性／語法／零依賴自動校驗
│   ├── session-boot.mjs      # 建置產物（0 依賴）
│   ├── track-workspace.mjs   # 建置產物（0 依賴）
│   └── hook-capture.mjs      # 建置產物（0 依賴）
├── dist/
│   ├── server.mjs            # 建置產物（MCP Server）
│   └── panel.html            # 建置產物（單檔自包含 UI）
├── docs/screenshots/         # 控制面板實機 2x Retina 截圖
└── tests/core.test.mjs       # 29 項單元與 E2E 整合測試套件
```

---

## License

本專案採用 [Apache License 2.0](./LICENSE) 授權釋出。
