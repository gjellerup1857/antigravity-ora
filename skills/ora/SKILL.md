---
name: ora
description: >-
  Token-efficient engineering workflow using Ora MCP tools for k-hop code &
  feature invariant lookup, CaptureOnce compressed command execution, bilingual
  BM25 trace search across subagents, persistent feature decision memory, and
  stateless Thin Conductor DAG autopilot with hard evidence and circuit-breaker
  gates, plus an interactive MCP App control panel. Use before editing
  unfamiliar code, running noisy build/test commands, debugging recurring
  failures, persisting architectural invariants, orchestrating multi-step tasks,
  or inspecting live DAG/graph/trace state visually.
---

# Ora Engineering Workflow

Use only the registered Ora tools (`ora_*` and `open_ora_panel`; pass `workspace` if known, otherwise Ora auto-tracks the active project):

1. **Thin Conductor Autopilot for Multi-Step DAG Tasks**:
   - **Conductor Never Writes Business Code**: For multi-step engineering tasks, the main conversation acts strictly as a Thin Conductor. Do NOT read large source files or edit business code directly in the main thread; only orchestrate: `ora_plan_dag` -> `ora_get_frontier` -> parallel short-lived workers (`invoke_subagent`) -> verify evidence -> `ora_record_fact`.
   - **Plan Acyclic DAG with Boundaries**: Call `ora_plan_dag(goal, intents)` first with explicit `prereqs`, `anchors`, `scope_files`, and `acceptance`. Every state transition refreshes `.agents/runtime/handoff-snapshot.md`.
   - **Minimal Context for Short-Lived Workers**: When dispatching a subagent via `invoke_subagent`, pass ONLY a single Intent objective, its `scope_files` boundary, its `prereq_facts`, and the `context_slice` bundled by `ora_get_frontier`.
   - **Hard Evidence Gate (`exit_code === 0`)**: Every worker MUST verify its changes via `ora_run_captured(command, intent_id)` (passing the current `intent_id`) and return the passing `trace_id` (`exit_code === 0`). Call `ora_record_fact({ intent_id, status: "done", evidence_trace_id, summary })` — Ora queries `.agents/runtime/traces.jsonl` and rejects `done` (`gate_rejected: true`) if the trace is missing, not from `capture_once`, bound to or reused by another intent, or has `exit_code !== 0`. Only non-executable tasks (e.g., docs/audit) may omit `evidence_trace_id` by supplying an explicit `skip_evidence_reason`.
   - **Drive to Completion & 2-Failure Circuit Breaker**: While `ora_get_frontier` returns non-empty `ready_intents`, keep advancing automatically to the next wave without pausing to ask the user. Stop and report to the user ONLY when `all_done: true` OR when an intent hits 2 consecutive `failed` outcomes (Ora automatically transitions it to `blocked` and returns `require_human_hint: true`). Never retry blindly after `require_human_hint: true`; ask the user for a `hint` and resume only via `ora_record_fact({ intent_id, status: "hint", summary: "<human hint>" })`.
2. **Query Context Before Editing**:
   - Call `ora_query_context(target, hops=1)` before modifying symbols or files to inspect callers/callees plus bound `invariants` and `rejected_alternatives` (~500 tokens).
   - After major refactors, file deletions, or when requested, call `ora_sync_code_graph` and resolve any reported `stale_anchors`.
3. **Run Noisy Commands via CaptureOnce**:
   - Use `ora_run_captured(command, intent_id)` for tests, builds, linters, or large diffs instead of dumping raw terminal logs into context.
   - Read the compressed `summary` first; only fetch raw lines on demand with `ora_read_trace_slice(trace_id, start_line, end_line, grep)`.
4. **Search Cross-Agent Traces Before Redoing Work**:
   - Before re-debugging errors or continuing subagent work, call `ora_search_traces(query, exclude_intent_id, only_errors)` to reuse prior findings (including PostToolUse auto-captured failures and subagent completions), then drill into relevant logs via `ora_read_trace_slice`.
5. **Persist Invariants & Rejected Decisions**:
   - Whenever a non-obvious rule, invariant, or rejected alternative is agreed upon, call `ora_upsert_feature` anchored to `code_graph_anchors` (default `merge_mode: "merge"` preserves existing rules; pass `merge_mode: "replace"` only when pruning stale entries).
6. **Open the Interactive Ora Control Panel**:
   - Call `open_ora_panel(tab?)` (optional `tab`: `"dag"` | `"graph"` | `"traces"`) to launch the interactive Ora control panel UI while keeping the model-facing response under 150 tokens:
     - **DAG Autopilot (`dag`)**: Live topological DAG board, progress metrics, recent facts, and Human Hint submission to unblock circuit-broken intents (`ora_record_fact` with `status: "hint"`).
     - **Dual Graphs (`graph`)**: Code Graph and Feature Graph overview, stale anchor inspection, on-demand sync (`ora_sync_code_graph`), and interactive k-hop context queries (`ora_query_context`).
     - **Traces (`traces`)**: Bilingual BM25 trace search (`ora_search_traces`) with error filtering and on-demand log slice / grep viewing (`ora_read_trace_slice`).
