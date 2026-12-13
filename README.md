<p align="center">
  <img src="assets/logo.svg" alt="Ora Logo" width="92" height="92" />
</p>

<h1 align="center">Ora (<code>antigravity-ora</code>)</h1>

<p align="center">
  <strong>High-Precision, Low-Token Engineering Intelligence &amp; Stateless Thin Conductor DAG Autopilot for Google Antigravity — slice exact <code>k-hop</code> code + feature invariants, firewall noisy test logs with 19-class secret redaction, share bilingual BM25 traces across subagents, and enforce hard evidence gates in one zero-native-dependency plugin.</strong>
</p>

<p align="center">
  <em>Give AI agents only the exact callers, callees, and architectural invariants they need (~500 tokens per query), keep multi-thousand-line test and build logs out of the context window, and drive multi-step engineering workflows reliably with verifiable evidence gates and a 2-failure circuit breaker.</em>
</p>

<p align="center">
  <a href="https://m8ven.ai/mcp/gjellerup1857-antigravity-ora-matv6q?s=readme"><img src="https://m8ven.ai/badge/mcp/gjellerup1857-antigravity-ora-matv6q?v=bd10b4c7bd8ff0873b935dbde82283a0" alt="M8ven Score" /></a>
  <img src="https://img.shields.io/badge/version-v0.1.0-4f46e5?style=flat-square" alt="Version v0.1.0" />
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D18.0.0_ESM-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 18 ESM" /></a>
  <img src="https://img.shields.io/badge/native_deps-zero-0284c7?style=flat-square" alt="Zero Native Dependencies" />
  <a href="#10-mcp-tools-and-control-panel-resource"><img src="https://img.shields.io/badge/MCP_Tools-10-6366f1?style=flat-square" alt="10 MCP Tools" /></a>
  <a href="#3-zero-token-lifecycle-hooks"><img src="https://img.shields.io/badge/Hooks-3_(0--Token)-10b981?style=flat-square" alt="3 0-Token Hooks" /></a>
  <a href="#development-build-and-testing"><img src="https://img.shields.io/badge/tests-30%2F30_passing-16a34a?style=flat-square" alt="30/30 Tests Passing" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-f59e0b?style=flat-square" alt="Apache-2.0 License" /></a>
</p>

<p align="center">
  <img src="docs/screenshots/hero-overview.png" alt="Ora Architecture & Key Capabilities Overview" width="100%" />
</p>

---

## What Problem It Solves & Value Delivered

- **Problem Solved**: Eliminates the four biggest failure modes of complex AI engineering sessions — blind full-file reading that exhausts context windows, multi-thousand-line test/build log dumps that drown instructions and risk leaking credentials, redundant dead-end debugging across short-lived subagents, and multi-step autonomous tasks that fake completion or loop infinitely on errors.
- **Value Delivered**: Delivers exact `k-hop` code + architectural invariant slices (`~500 tokens`/query), shields context via a 19-class linear-time secret-redacting log firewall (185k+ tokens saved verified on real Go+TS runs), shares searchable bilingual BM25 traces across subagents, and enforces hard evidence gates (`exit_code === 0`) plus a 2-failure circuit breaker — all in a zero-native-dependency plugin with a zero-CDN (`0 innerHTML`) visual control panel.

---

## Before vs. After Ora

Long-running agent sessions and multi-subagent workflows typically stall on three bottlenecks: **unbounded file reads that exhaust the context window**, **noisy terminal logs and repeated debugging that burn tokens**, and **multi-step tasks where agents skip verification or loop indefinitely on failures**. Built in pure Node.js ESM with zero C++ native compilation, Ora solves all three across five core workflows:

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

## Visual Showcase — Interactive Control Panel

Ora ships with an interactive **Ora Control Panel** (`open_ora_panel`) built on the official `@modelcontextprotocol/ext-apps` protocol. The entire UI is constructed with pure DOM APIs (zero `innerHTML`, zero external fonts or CDNs) with an inline pure-DOM SVG logo, bundled into a single **320.6 KB** self-contained HTML artifact:

### 1. DAG Autopilot Board (`tab: "dag"`)
Displays every task node across topological layers with curved Bezier dependency edges (`done` / `ready` / `blocked` / `pending`), live completion progress, cumulative saved tokens, and `Recent Facts`. When a node trips the **2-failure circuit breaker**, you can submit a **Human Hint** directly inside the blocked card to unblock and resume execution.

![Ora Control Panel — DAG Autopilot Board](docs/screenshots/panel-dag.png)

### 2. Dual-Graph Inspector & Stale Anchor Alerts (`tab: "graph"`)
Monitors Code Graph file/node/edge counts and freshness with one-click incremental resync. Query any symbol or file to expand its `1-hop` / `2-hop` call chain (`Callers` / `Callees`), inspect bound architectural `invariants` and `rejected_alternatives`, and catch highlighted **Stale Anchors** after refactors or file deletions.

![Ora Control Panel — Dual-Graph Inspector](docs/screenshots/panel-graph.png)

### 3. CaptureOnce Firewall & Bilingual BM25 Trace Viewer (`tab: "traces"`)
Supports bilingual (CJK + English) and code-identifier BM25 search with error-only filtering. Click any trace to inspect archived logs on demand by line range (`start_line` / `end_line`) or `grep` filter, and verify that 19 credential classes (such as `[REDACTED:GITHUB_TOKEN]`, `[REDACTED:DB_CRED]`, and `[REDACTED:OPENAI_KEY]`) are stream-redacted before touching disk.

![Ora Control Panel — CaptureOnce & Trace Viewer](docs/screenshots/panel-traces.png)

---

## System Architecture & Design Principles

```mermaid
flowchart TB
    subgraph IDE["Antigravity Desktop / IDE / CLI Runtime"]
        Conductor["Thin Conductor (Main Orchestrator)"]
        Workers["Short-Lived Workers (Minimal-Context Subagents)"]
        PanelUI["Ora Control Panel (ui://ora/panel.html · 320.6 KB)"]
    end

    subgraph Hooks["3 Zero-Token Lifecycle Hooks (Zero Third-Party Deps)"]
        H1["SessionStart — session-boot.mjs (4s)"]
        H2["PreInvocation — track-workspace.mjs (3s)"]
        H3["PostToolUse — hook-capture.mjs (4s)"]
    end

    subgraph MCP["Ora MCP Server (dist/server.mjs — 10 Tools)"]
        T1["Dual-Graph Engine (graph-loader + feature-store)"]
        T2["CaptureOnce Firewall (capture-once + redact)"]
        T3["Trace Bus (bm25 + trace-bus)"]
        T4["DAG Autopilot Engine (dag-store + Evidence Gate)"]
        T5["Panel Aggregator (panel-data + ext-apps)"]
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
    IDE -.->|"0-Token Background Trigger"| Hooks

    H1 -.->|"Staleness Check & Background Incremental Sync"| D1
    H2 -.->|"Auto-Track Active Workspace"| Disk
    H3 -.->|"Redacted Capture of Failures & Subagent Completions"| D3

    T1 <-->|"withFileLockAsync"| D1
    T1 <-->|"withFileLock"| D2
    T2 -->|"Stream Redaction + 10 MiB Backpressure"| D3
    T3 <--> D3
    T4 <-->|"withDagLock + Verify traces.jsonl"| D4
    T4 -.->|"Enforce exit_code === 0"| D3
    T5 -.->|"Read-Only Redacted Snapshot"| Disk
```

### Core Engineering Principles
- **Pure Node.js ≥ 18 ESM, Zero Native Dependencies**: No `node-gyp` or local compiler toolchain required; runs identically on macOS, Linux, and Windows. All 3 lifecycle hooks carry **zero third-party runtime dependencies** for millisecond cold starts.
- **Zero Pollution & Cold-Start Safety**: Read-only panel snapshots never create `.agents/` directories in workspaces that have not opted into Ora, and malformed JSON/JSONL records degrade gracefully with per-line fault tolerance.
- **Ultra-Lean Tool Schemas**: Combined `tools/list` schema size across all 10 MCP tools is enforced by automated tests to stay strictly **`< 8,600` characters** (~7,977 chars actual) so tool definitions themselves never bloat your system prompt.

---

## 10 MCP Tools and Control Panel Resource

### Phase 1: Dual-Graph Context Slicing + CaptureOnce Firewall + Bilingual BM25

| Tool | Mode | Purpose |
| :--- | :---: | :--- |
| `ora_sync_code_graph` | Write | Scans workspace source files (built-in TypeScript / JavaScript / Go / Python parsers, backward-compatible with `code-graph-nexus`), supports `incremental` sync with incoming-edge relinking, and reports stale feature anchors |
| `ora_query_context` | Read-Only | Performs `k-hop` topological slicing around a target symbol or file, returning exact line ranges, upstream `callers` / downstream `callees`, and all bound `invariants` and `rejected_alternatives` |
| `ora_upsert_feature` | Write | Persists key business rules, architectural invariants, and rejected alternatives into `.agents/feature_graph.json`, anchored to real `code_graph_anchors` (default `merge` mode preserves existing rules; optional `replace` mode prunes stale entries) |
| `ora_run_captured` | Exec | Runs tests, builds, or linters behind the CaptureOnce firewall: chained-command (`&&` / `;` / `\|\|` / `\|`) tail parser detection, 4,000-line Head+Tail dual-end scanning, 19-class streaming secret redaction, and 10 MiB backpressure cap — archiving full logs while returning only a concise summary and `trace_id` |
| `ora_search_traces` | Read-Only | Searches cross-subagent execution history using bilingual (CJK bigrams + English `camelCase` / `snake_case` identifier tokenization) BM25 ranking with `exclude_intent_id` and `only_errors` filters |
| `ora_read_trace_slice` | Read-Only | Fetches archived redacted log slices on demand by line range (`start_line` / `end_line`) or `grep` pattern without flooding the context window |

### Phase 2: Stateless Thin Conductor DAG Autopilot + Dual Hard Gates

| Tool | Mode | Purpose |
| :--- | :---: | :--- |
| `ora_plan_dag` | Write | Plans an acyclic multi-step execution DAG (with built-in topological cycle detection `detectCycles`), explicit `prereqs`, `anchors`, `scope_files`, and `acceptance` criteria, refreshing `handoff-snapshot.md` automatically |
| `ora_get_frontier` | Read-Only | Computes dispatchable `ready_intents` whose `prereqs` are all verified facts, automatically bundling each task's minimal dual-graph `context_slice` and `prereq_facts` |
| `ora_record_fact` | Write | Records task outcomes (`done` / `failed` / `blocked` / `skipped` / `hint`), enforces the **Evidence Gate** and **2-Failure Circuit Breaker**, and refreshes the DAG state mirror and `handoff-snapshot.md` inside a single atomic lock |

### Phase 3: Interactive Control Panel (MCP App)

| Tool / Resource | Mode | Purpose |
| :--- | :---: | :--- |
| `open_ora_panel` | Read-Only | Launches the interactive **Ora Control Panel** (optional initial `tab`: `dag` / `graph` / `traces`), delivers a live redacted snapshot to the UI, and returns a **`< 150 tokens`** status summary to the model |
| `ui://ora/panel.html` | Resource | **320.6 KB** single-file self-contained control panel frontend (`dist/panel.html`) with inline pure-DOM SVG logo, `(path, mtimeMs, size)` memory caching, and zero external network requests |

---

## Thin Conductor Autopilot & Dual Hard Gates

Paired with [`skills/ora/SKILL.md`](./skills/ora/SKILL.md), Ora enforces a disciplined **Thin Conductor** multi-agent workflow:

1. **Main Thread Orchestrates, Never Bloats**: The main conversation only runs `ora_plan_dag` → `ora_get_frontier` → parallel short-lived workers (`invoke_subagent`) → verification → `ora_record_fact`, keeping the coordinator context sharp.
2. **Minimal-Context Short-Lived Workers**: Each worker receives only a single Intent objective, its `scope_files` boundary, and the dual-graph `context_slice` packed by `ora_get_frontier`.
3. **Hard Evidence Gate (Prevents Skipped Tests & Fake Completions)**:
   - Calling `ora_record_fact({ status: "done" })` without an explicit `skip_evidence_reason` (reserved for non-executable docs/audit tasks) requires an `evidence_trace_id`.
   - Ora reads `.agents/runtime/traces.jsonl` on disk and enforces four checks:
     1. The `trace_id` exists in the archived trace log;
     2. `source === "capture_once"` (blocks using `PostToolUse` subagent hook records to bypass verification);
     3. `exit_code === 0`;
     4. If bound to an `intent_id`, it must match the target intent and cannot be reused from another completed intent (`ERR_EVIDENCE_TRACE_REUSED` / `ERR_EVIDENCE_TRACE_INTENT_MISMATCH`).
   - Any failure immediately rejects completion (`gate_rejected: true`) and **never unlocks downstream intents**.
4. **2-Failure Circuit Breaker (Stops Runaway Retry Loops)**:
   - Computes consecutive `failed` outcomes for each `intent_id` directly from `exploration.jsonl`.
   - Upon reaching **2 consecutive failures**, Ora automatically transitions the intent to `blocked` and returns `require_human_hint: true`, halting blind retries until the developer supplies a `status: "hint"` in chat or via the **Ora Control Panel**.
5. **Seamless Handoff Snapshots**: Every DAG transition rewrites a concise `.agents/runtime/handoff-snapshot.md` (`Goal`, `Verified Facts`, `Open Intents`, `Anchored Files`), enabling zero-friction continuation across fresh sessions or context compactions.

---

## 3 Zero-Token Lifecycle Hooks

Registered in [`hooks.json`](./hooks.json) and pre-bundled as standalone, zero-dependency ESM scripts (`scripts/*.mjs`), all hooks execute in the background without spending model tokens:

- **`SessionStart` → `scripts/session-boot.mjs`** (`14.1 KB` · 4s timeout): Uses a 512 KiB fast-path threshold and an atomic debounce lock (`fs.openSync(..., "wx")`) to silently trigger background incremental Code Graph refreshes when stale.
- **`PreInvocation` → `scripts/track-workspace.mjs`** (`5.9 KB` · 3s timeout): Automatically tracks the active workspace path so `ora_*` calls resolve the right project even when `workspace` is omitted.
- **`PostToolUse` → `scripts/hook-capture.mjs`** (`30.7 KB` · 4s timeout, matcher: `run_command|execute|invoke_subagent|define_subagent`): Captures only failed commands and completed subagent runs, redacts secrets inline before appending with `fs.appendFileSync` to `.agents/runtime/traces.jsonl`, and always emits `{}` so it never interferes with permission decisions.

---

## Security, Concurrency & Performance Safeguards

- **19-Class Linear-Time Secret Redaction Engine (`server/redact.mjs`)**: Zero nested quantifiers (ReDoS-safe), cross-chunk streaming support, and strict idempotency across `PRIVATE_KEY` (multi-line & JSON-escaped PEM), `DB_CRED`, `BEARER`, `BASIC_AUTH`, `COOKIE`, `JWT`, `OPENAI_KEY`, `ANTHROPIC_KEY`, `GOOGLE_KEY`, `AWS_KEY`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `SLACK_TOKEN`, `STRIPE_KEY`, `API_KEY`, `URL_SECRET`, `CLI_SECRET`, `ENV_SECRET`, and `SENSITIVE_FIELD`, paired with an anti-false-positive allowlist for code type keywords and safe placeholders.
- **Chained-Command Detection & Head+Tail Dual-End Scanning (`server/capture-once.mjs`)**: Inspects the tail segment of chained commands (`npx tsc --noEmit && npx vitest run`, `go vet ./... && go test -race ./...`) to select the primary test parser (`vitest_jest` / `go_test` / `pytest` / `tsc` / `git`), and scans the **first 2,000 + last 2,000 lines** of large outputs so both early failures and final summaries are preserved.
- **Zero-XSS Pure-DOM UI & Compact Bundle**: `ui/panel.mjs` constructs all UI and SVG nodes via `textContent` and DOM APIs with zero `innerHTML` concatenation. `scripts/build.mjs` bundles with esbuild plus a custom Zod locale pruner to keep `dist/panel.html` at **320.6 KB** (zero external CDN), verified at build time via `vm.Script` syntax validation and unescaped-tag injection checks.
- **Dual-Track File Locking (`server/fs-utils.mjs`)**:
  - Synchronous short transactions (Feature / DAG writes) use `withFileLock` and throw `ERR_SYNC_LOCK_ASYNC_CALLBACK` if an async callback is passed, preventing `Atomics.wait` event-loop deadlocks by construction.
  - Async disk scans (Code Graph sync) use `withFileLockAsync` with an in-process Promise queue, non-blocking `timers/promises` retries, and stale-lock reclamation.
- **Subprocess & I/O Hygiene**: Blocks `cwd` symlink escapes, enforces `pause()` / `drain` write backpressure and a 10 MiB blob cap on `blobStream`, and terminates tracked `activeChildPids` on MCP server shutdown or `SIGINT` / `SIGTERM` to prevent orphan background processes.

---

## Quick Start & Installation

### Prerequisites
- **Node.js `>= 18.0.0`** (native ESM and `node:test`)
- **Google Antigravity** (Desktop 2.0+ / IDE / CLI `agy`)

### Option 1: One-Command Install via Antigravity CLI (Recommended)

```bash
agy plugin install https://github.com/gjellerup1857/antigravity-ora
```

### Option 2: Clone Directly into the Global Plugins Directory

```bash
git clone https://github.com/gjellerup1857/antigravity-ora.git ~/.gemini/config/plugins/ora
```

> **Ready Out of the Box**: The repository ships with pre-built, build-verified `dist/server.mjs`, `dist/panel.html`, and `scripts/*.mjs` artifacts. End users can enable **Ora** immediately in Antigravity Plugins Manager without running `npm install`. If you modify source files locally, run `npm install && npm run build && npm test`.

### Try These Prompts

- `/ora Sync the Code Graph for this workspace and check for any stale feature anchors`
- `Open the Ora control panel to inspect DAG autopilot status, dual graphs, and recent traces`
- `Query Ora k-hop context and active invariants before modifying a target symbol`
- `Run tests via Ora CaptureOnce and search prior subagent error traces`

---

## Development, Build, and Testing

```bash
# Install dev & runtime dependencies (esbuild, MCP SDK, ext-apps, zod)
npm install

# Build all 5 artifacts with automated syntax, zero-dependency, and safety verification
npm run build

# Development build (unminified / sourcemaps)
npm run build:dev

# Run the complete 30-test unit & E2E integration suite (G1–G10.3)
npm test
```

### Build Artifacts

| Artifact | Size | Role & Guarantees |
| :--- | :---: | :--- |
| `dist/server.mjs` | ~935 KB | Single-file ESM Ora MCP Server (10 tools + MCP App resource) |
| `dist/panel.html` | ~320.6 KB | Single-file self-contained Ora Control Panel (inline pure-DOM JS/CSS/SVG, zero CDN) |
| `scripts/session-boot.mjs` | ~14.1 KB | `SessionStart` Hook (0 third-party deps, 4s timeout) |
| `scripts/track-workspace.mjs` | ~5.9 KB | `PreInvocation` Hook (0 third-party deps, 3s timeout) |
| `scripts/hook-capture.mjs` | ~30.7 KB | `PostToolUse` Hook (0 third-party deps, inline redactor, never blocks permissions) |

### Test Coverage (30/30 Passing)

The full suite lives in [`tests/core.test.mjs`](./tests/core.test.mjs) across 10 test groups:
- **G1**: Polyglot Code Graph scanning (TS/JS/Go/Python), `k-hop` caller/callee queries, and symbol anchor resolution
- **G2**: Feature Decision Graph `merge`/`replace`, stale anchor detection, and cross-process file locking
- **G3**: 19-class secret redaction engine (linear-time ReDoS guard, cross-chunk streaming, idempotency, false-positive protection)
- **G4 (incl. G4.7)**: CaptureOnce log firewall, `cwd` symlink escape blocking, 10 MiB cap & backpressure, chained-command (`tsc && vitest`) tail parser detection, and 4,000-line Head/Tail dual-end scanning
- **G5**: Bilingual & code-identifier BM25 ranking, trace line/grep slicing, and `exclude_intent_id` filtering
- **G6**: MCP Server E2E (10-tool registration, `tools/list` `< 8,600`-char schema budget guard, automatic workspace resolution)
- **G7 (G7.1–G7.5)**: DAG cycle rejection, prerequisite unlock ordering, `exploration.jsonl` replay determinism, `handoff-snapshot.md` sync, hard Evidence Gate, and 2-failure circuit breaker
- **G8**: `PostToolUse` hook (`hook-capture.mjs`) failure & subagent capture, secret redaction, and invariant `{}` stdout contract
- **G9**: High-severity regression guards (`FEATURE_ID_RE` parity, full-transaction DAG lock, orphan child cleanup, incremental incoming-edge relinking, `withFileLockAsync` deadlock prevention, and sync-lock async-callback rejection)
- **G10 (G10.1–G10.3)**: Read-only redacted `buildPanelSnapshot` & cold-start safety, MCP E2E `open_ora_panel` (`< 150 tokens`) & `ui://ora/panel.html` read, and `dist/panel.html` zero-CDN / zero-injection checks

---

## Project Structure

```text
Ora/
├── plugin.json               # Antigravity plugin manifest, logo & suggested prompts
├── assets/                   # Plugin vector icons (logo.svg / icon.svg)
├── mcp_config.json           # MCP Server launch configuration
├── hooks.json                # SessionStart / PreInvocation / PostToolUse hook registry
├── skills/ora/SKILL.md       # Thin Conductor Autopilot engineering workflow skill
├── server/                   # Pure Node.js ESM core source modules
│   ├── index.mjs             # MCP Server entry point (10 Tools + App Resource)
│   ├── graph-loader.mjs      # Polyglot Code Graph scanner, incremental relinking & k-hop queries
│   ├── feature-store.mjs     # Feature Decision Graph persistence & stale anchor detection
│   ├── redact.mjs            # 19-class linear-time streaming secret redaction engine
│   ├── capture-once.mjs      # CaptureOnce log firewall, chained-command parser & child cleanup
│   ├── bm25.mjs              # Bilingual & code-identifier BM25 search engine
│   ├── trace-bus.mjs         # JSONL trace index cache & line/grep blob slice reader
│   ├── dag-store.mjs         # Stateless exploration DAG, Evidence Gate & circuit breaker
│   ├── panel-data.mjs        # Read-only redacted control panel snapshot aggregator
│   ├── fs-utils.mjs          # Atomic writes, withFileLock & withFileLockAsync
│   ├── session-boot.mjs      # SessionStart hook source
│   ├── track-workspace.mjs   # PreInvocation hook source
│   └── hook-capture.mjs      # PostToolUse hook source
├── ui/                       # Ora Control Panel frontend source (pure DOM APIs, zero framework)
│   ├── panel.html
│   ├── panel.mjs             # Inline pure-DOM SVG logo & 3-tab interactive logic
│   └── panel.css
├── scripts/
│   ├── build.mjs             # esbuild bundler + syntax / zero-dep / safety verifier
│   ├── session-boot.mjs      # Built artifact (0 third-party deps)
│   ├── track-workspace.mjs   # Built artifact (0 third-party deps)
│   └── hook-capture.mjs      # Built artifact (0 third-party deps)
├── dist/
│   ├── server.mjs            # Built artifact (MCP Server)
│   └── panel.html            # Built artifact (self-contained single-file UI)
├── docs/screenshots/         # 2x Retina hero overview & live control panel screenshots
└── tests/core.test.mjs       # 30-test unit & E2E integration suite
```

---

## Antigravity Plugin Ecosystem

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
