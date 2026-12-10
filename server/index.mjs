#!/usr/bin/env node
/**
 * Ora (antigravity-ora) Phase 1 + Phase 2 + Phase 3 MCP Server (stdio)
 *
 * Registers 10 token-efficient tools + 1 MCP App UI resource (`ui://ora/panel.html`):
 *  Phase 1:
 *   1. ora_sync_code_graph
 *   2. ora_query_context
 *   3. ora_upsert_feature
 *   4. ora_run_captured
 *   5. ora_search_traces
 *   6. ora_read_trace_slice
 *  Phase 2 (Stateless DAG Orchestration):
 *   7. ora_plan_dag
 *   8. ora_get_frontier
 *   9. ora_record_fact
 *  Phase 3 (Interactive Control Panel MCP App):
 *  10. open_ora_panel
 *
 * Also supports `--sync-graph <workspaceDir>` CLI mode invoked by SessionStart hook.
 * Never writes non-JSON-RPC output to stdout.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";

import {
  atomicWriteJson,
  createCodedError,
  extractHostHints,
  getOraPaths,
  isMainModule,
  resolvePluginDataDir,
  resolveWorkspaceDir,
} from "./fs-utils.mjs";
import {
  estimateTokens,
  extractKHopSubgraph,
  loadCodeGraph,
  scanWorkspaceFallback,
} from "./graph-loader.mjs";
import {
  FEATURE_ID_RE,
  detectStaleAnchors,
  findFeaturesByAnchors,
  loadFeatureGraph,
  upsertFeatureNode,
} from "./feature-store.mjs";
import { redactSecrets } from "./redact.mjs";
import {
  TRACE_ID_RE,
  cleanupActiveChildren,
  compressOutput,
  executeAndCapture,
  maybePruneOldBlobs,
  pruneOldBlobs,
  readBlobSlice,
  resolveBlobPath,
} from "./capture-once.mjs";
import { appendTraceRecord, searchTracesBm25 } from "./trace-bus.mjs";
import {
  computeFrontier,
  detectCycles,
  planDag,
  rebuildDagState,
  recordFact,
  writeHandoffSnapshot,
} from "./dag-store.mjs";
import { buildPanelModelSummary, buildPanelSnapshot } from "./panel-data.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

export const ORA_PANEL_RESOURCE_URI = "ui://ora/panel.html";

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const DEFAULT_DEPS = Object.freeze({
  atomicWriteJson,
  extractHostHints,
  getOraPaths,
  resolvePluginDataDir,
  resolveWorkspaceDir,
  loadCodeGraph,
  scanWorkspaceFallback,
  extractKHopSubgraph,
  estimateTokens,
  loadFeatureGraph,
  upsertFeatureNode,
  findFeaturesByAnchors,
  detectStaleAnchors,
  redactSecrets,
  executeAndCapture,
  compressOutput,
  readBlobSlice,
  pruneOldBlobs,
  maybePruneOldBlobs,
  resolveBlobPath,
  appendTraceRecord,
  searchTracesBm25,
  planDag,
  recordFact,
  rebuildDagState,
  computeFrontier,
  detectCycles,
  writeHandoffSnapshot,
  buildPanelSnapshot,
  buildPanelModelSummary,
});

export function parseCliArgs(argv = []) {
  let dataDir = process.env.PLUGIN_DATA || "";
  let syncGraphWorkspace = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--data-dir=")) {
      dataDir = a.slice("--data-dir=".length);
    } else if (a === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (a.startsWith("--sync-graph=")) {
      syncGraphWorkspace = a.slice("--sync-graph=".length);
    } else if (a === "--sync-graph" && argv[i + 1]) {
      syncGraphWorkspace = argv[++i];
    }
  }
  return { dataDir, syncGraphWorkspace };
}

function okResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function errResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === "object" && err.code ? String(err.code) : "ORA_ERROR";
  const payload = { ok: false, code, error: message };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function isValidDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

async function queryMcpRoots(server) {
  try {
    const caps = server.server?.getClientCapabilities?.();
    if (caps?.roots) {
      const res = await server.server.listRoots();
      if (Array.isArray(res?.roots)) return res.roots;
    }
  } catch {
    // Host may not implement roots/list
  }
  return [];
}

function collectSubgraphRefs(subgraph) {
  const nodeIds = new Set();
  const filePaths = new Set();

  if (Array.isArray(subgraph?.involved_node_ids)) {
    for (const id of subgraph.involved_node_ids) {
      if (typeof id === "string" && id) nodeIds.add(id);
    }
  }
  if (Array.isArray(subgraph?.involved_files)) {
    for (const f of subgraph.involved_files) {
      if (typeof f === "string" && f) filePaths.add(f);
    }
  }

  for (const list of [subgraph?.matched_nodes, subgraph?.callers, subgraph?.callees]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item?.id === "string" && item.id) nodeIds.add(item.id);
      if (typeof item?.file === "string" && item.file) filePaths.add(item.file);
    }
  }

  return {
    nodeIds: [...nodeIds],
    filePaths: [...filePaths],
  };
}

function registerPhase1Tools(server, ctx) {
  const { deps, resolveWorkspace, disableBackgroundPrune, pruneIntervalMs, hasCustomRedact } = ctx;

  // 1. ora_sync_code_graph
  server.registerTool(
    "ora_sync_code_graph",
    {
      title: "Sync Code Graph",
      description: "Scan workspace into .agents/code_graph.json and detect stale feature anchors.",
      inputSchema: {
        mode: z.enum(["incremental", "full"]).optional().describe("Default: incremental"),
        include_globs: z.array(z.string().min(1)).max(50).optional(),
        workspace: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args = {}, extra = {}) => {
      try {
        const ws = await resolveWorkspace(args.workspace, extra);
        const t0 = performance.now();
        const scan = await deps.scanWorkspaceFallback(ws, {
          mode: args.mode ?? "incremental",
          include_globs: args.include_globs,
        });
        const codeGraph = scan?.graph ?? deps.loadCodeGraph(ws);
        const featureGraph = deps.loadFeatureGraph(ws);
        const staleAnchors = codeGraph ? deps.detectStaleAnchors(featureGraph, codeGraph) : [];
        const durationMs = Math.max(0, Math.round(performance.now() - t0));

        return okResult({
          files_scanned: Number(scan?.files_scanned ?? 0),
          nodes_count: Number(scan?.nodes_count ?? codeGraph?.stats?.nodes ?? 0),
          edges_count: Number(scan?.edges_count ?? codeGraph?.stats?.edges ?? 0),
          stale_anchors: staleAnchors,
          ...(scan?.incoming_relink_skipped ? { incoming_relink_skipped: true } : {}),
          duration_ms: durationMs,
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 2. ora_query_context
  server.registerTool(
    "ora_query_context",
    {
      title: "Query Code & Feature Context",
      description: "Query k-hop code neighborhood and bound feature invariants/rejected alternatives.",
      inputSchema: {
        target: z.string().min(1).describe("Symbol, file path, or node ID"),
        hops: z.number().int().min(1).max(2).optional().describe("1..2 (default 1)"),
        include_features: z.boolean().optional().describe("Default: true"),
        workspace: z.string().optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args = {}, extra = {}) => {
      try {
        const ws = await resolveWorkspace(args.workspace, extra);
        let codeGraph = deps.loadCodeGraph(ws);
        let autoSynced = false;

        if (!codeGraph) {
          const scan = await deps.scanWorkspaceFallback(ws, { mode: "full" });
          codeGraph = scan?.graph ?? deps.loadCodeGraph(ws);
          autoSynced = true;
        }

        const includeFeatures = args.include_features !== false;
        const hops = args.hops ?? 1;
        const maxTokens = includeFeatures ? 600 : 800;

        const subgraph = codeGraph
          ? deps.extractKHopSubgraph(codeGraph, args.target, hops, maxTokens)
          : { matched_nodes: [], callers: [], callees: [], budget: { truncated: false } };

        let invariants = [];
        let rejectedAlternatives = [];

        if (includeFeatures) {
          const { nodeIds, filePaths } = collectSubgraphRefs(subgraph);
          if (nodeIds.length > 0 || filePaths.length > 0) {
            const featureGraph = deps.loadFeatureGraph(ws);
            const found = deps.findFeaturesByAnchors(featureGraph, nodeIds, filePaths, { codeGraph });
            invariants = Array.isArray(found?.invariants) ? found.invariants : [];
            rejectedAlternatives = Array.isArray(found?.rejected_alternatives)
              ? found.rejected_alternatives
              : [];
          }
        }

        const payload = {
          matched_nodes: Array.isArray(subgraph?.matched_nodes) ? subgraph.matched_nodes : [],
          callers: Array.isArray(subgraph?.callers) ? subgraph.callers : [],
          callees: Array.isArray(subgraph?.callees) ? subgraph.callees : [],
          invariants,
          rejected_alternatives: rejectedAlternatives,
        };
        if (autoSynced) payload.auto_synced = true;
        if (subgraph?.budget?.truncated) payload.truncated = true;

        return okResult(payload);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 3. ora_upsert_feature
  server.registerTool(
    "ora_upsert_feature",
    {
      title: "Upsert Feature Node",
      description: "Create or update a feature with invariants, rejected alternatives, and code anchors.",
      inputSchema: {
        feature_id: z
          .string()
          .min(1)
          .max(120)
          .regex(FEATURE_ID_RE)
          .refine((v) => !RESERVED_KEYS.has(v), "Reserved feature_id"),
        title: z.string().min(1).max(200),
        status: z.enum(["planned", "active", "deprecated"]).optional(),
        invariants: z.array(z.string().min(1)).max(100).optional(),
        rejected_alternatives: z.array(z.string().min(1)).max(100).optional(),
        code_graph_anchors: z.array(z.string().min(1)).max(200).optional(),
        spec_ref: z.string().max(300).optional(),
        merge_mode: z.enum(["merge", "replace"]).optional().describe("Default: merge"),
        workspace: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args = {}, extra = {}) => {
      try {
        const ws = await resolveWorkspace(args.workspace, extra);
        let codeGraph = null;
        let graphWarning = "";
        try {
          codeGraph = deps.loadCodeGraph(ws);
        } catch (err) {
          if (err?.code === "GRAPH_CORRUPTED") {
            graphWarning =
              "code_graph.json is corrupted; anchors were saved unverified. Run ora_sync_code_graph({ mode: 'full' }) to rebuild.";
          } else {
            throw err;
          }
        }

        const res = deps.upsertFeatureNode(
          ws,
          {
            feature_id: args.feature_id,
            title: args.title,
            status: args.status,
            invariants: args.invariants,
            rejected_alternatives: args.rejected_alternatives,
            code_graph_anchors: args.code_graph_anchors,
            spec_ref: args.spec_ref,
            merge_mode: args.merge_mode,
          },
          codeGraph
        );

        const payload = {
          saved: Boolean(res?.saved),
          feature_id: res?.feature_id ?? args.feature_id,
          validated_anchors: Array.isArray(res?.validated_anchors) ? res.validated_anchors : [],
          missing_anchors: Array.isArray(res?.missing_anchors) ? res.missing_anchors : [],
        };
        const warning = graphWarning || res?.warning;
        if (warning) payload.warning = warning;

        return okResult(payload);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 4. ora_run_captured
  server.registerTool(
    "ora_run_captured",
    {
      title: "Run Captured Command",
      description: "Run command, redact & archive raw log, return compressed summary and trace_id.",
      inputSchema: {
        command: z.string().min(1),
        cwd: z.string().optional(),
        intent_id: z.string().max(120).optional(),
        timeout_sec: z.number().int().min(1).max(600).optional().describe("Default: 60"),
        workspace: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args = {}, extra = {}) => {
      try {
        const ws = await resolveWorkspace(args.workspace, extra);
        const execOpts = {
          workspaceDir: ws,
          cwd: args.cwd,
          intent_id: args.intent_id ?? null,
          timeout_sec: args.timeout_sec ?? 60,
        };
        if (hasCustomRedact) {
          execOpts.redactFn = deps.redactSecrets;
        }

        const cap = await deps.executeAndCapture(args.command, execOpts);
        const comp = deps.compressOutput(
          cap.lines,
          cap.exit_code,
          cap.command || args.command,
          {
            rawLines: cap.raw_lines,
            rawBytes: cap.raw_bytes,
            timedOut: cap.timed_out,
            truncated: cap.truncated,
          }
        );

        const traceRecord = {
          trace_id: cap.trace_id,
          intent_id: cap.intent_id ?? args.intent_id ?? null,
          timestamp: cap.timestamp,
          source: "capture_once",
          command: cap.command || args.command,
          cwd: cap.cwd,
          exit_code: cap.exit_code,
          duration_ms: cap.duration_ms,
          raw_lines: cap.raw_lines,
          blob_lines: cap.blob_lines,
          saved_tokens_est: comp.saved_tokens_est,
          summary: comp.summary,
          error_signatures: Array.isArray(comp.error_signatures) ? comp.error_signatures : [],
          files: Array.isArray(comp.files) ? comp.files : [],
        };

        if (hasCustomRedact) {
          deps.appendTraceRecord(ws, traceRecord, deps.redactSecrets);
        } else {
          deps.appendTraceRecord(ws, traceRecord);
        }

        if (!disableBackgroundPrune) {
          const paths = deps.getOraPaths(ws);
          deps.maybePruneOldBlobs(paths.runtimeDir, {
            maxAgeDays: 7,
            throttleMs: pruneIntervalMs,
          });
        }

        const payload = {
          trace_id: cap.trace_id,
          exit_code: cap.exit_code,
          duration_ms: cap.duration_ms,
          summary: comp.summary,
          raw_lines: cap.raw_lines,
          saved_tokens_est: comp.saved_tokens_est,
        };
        if (cap.timed_out) payload.timed_out = true;

        return okResult(payload);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 5. ora_search_traces
  server.registerTool(
    "ora_search_traces",
    {
      title: "Search Execution Traces",
      description: "BM25 search past traces; supports excluding current intent and error-only filter.",
      inputSchema: {
        query: z.string().describe("Keywords or error code (ZH/EN)"),
        exclude_intent_id: z.string().max(120).optional(),
        only_errors: z.boolean().optional(),
        limit: z.number().int().min(1).max(20).optional().describe("Default: 5"),
        workspace: z.string().optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args = {}, extra = {}) => {
      try {
        const ws = await resolveWorkspace(args.workspace, extra);
        const res = deps.searchTracesBm25(ws, args.query ?? "", {
          exclude_intent_id: args.exclude_intent_id,
          only_errors: args.only_errors,
          limit: args.limit ?? 5,
        });
        return okResult({
          hits: Array.isArray(res?.hits) ? res.hits : [],
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 6. ora_read_trace_slice
  server.registerTool(
    "ora_read_trace_slice",
    {
      title: "Read Trace Blob Slice",
      description: "Read a line range or grep matches from an archived trace log.",
      inputSchema: {
        trace_id: z.string().min(1).max(128).regex(TRACE_ID_RE),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional(),
        grep: z.string().max(200).optional(),
        workspace: z.string().optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args = {}, extra = {}) => {
      try {
        if (
          args.start_line !== undefined &&
          args.end_line !== undefined &&
          args.end_line < args.start_line
        ) {
          throw createCodedError("INVALID_RANGE", "end_line must be greater than or equal to start_line");
        }
        const ws = await resolveWorkspace(args.workspace, extra);
        const { blobPath, blobsDir, traceId } = deps.resolveBlobPath(ws, args.trace_id, {
          isWorkspace: true,
        });
        const slice = await deps.readBlobSlice(blobPath, {
          start_line: args.start_line,
          end_line: args.end_line,
          grep: args.grep,
          blobsDir,
          traceId,
        });

        const payload = {
          trace_id: slice.trace_id,
          total_lines: slice.total_lines,
          range: slice.range,
          content: slice.content,
        };
        if (slice.truncated) payload.truncated = true;
        if (slice.matched_lines !== undefined) payload.matched_lines = slice.matched_lines;

        return okResult(payload);
      } catch (err) {
        return errResult(err);
      }
    }
  );
}

function buildIntentContextSnapshot(intent, { codeGraph, featureGraph, deps, hops, maxTokens }) {
  const rawAnchors = [
    ...(Array.isArray(intent?.anchors) ? intent.anchors : []),
    ...(Array.isArray(intent?.scope_files) ? intent.scope_files : []),
  ];
  const anchors = [...new Set(rawAnchors.map((s) => String(s || "").trim()).filter(Boolean))].slice(0, 5);
  if (anchors.length === 0) {
    return null;
  }

  const matchedMap = new Map();
  const callerMap = new Map();
  const calleeMap = new Map();
  const nodeIds = new Set();
  const filePaths = new Set();
  let truncated = false;

  const perAnchorBudget = Math.max(100, Math.floor(maxTokens / anchors.length));

  for (const anchor of anchors) {
    if (typeof anchor !== "string" || !anchor.trim()) continue;
    const trimmed = anchor.trim();
    if (!trimmed.includes(":") || trimmed.startsWith("file:")) {
      filePaths.add(trimmed.startsWith("file:") ? trimmed.slice(5) : trimmed);
    } else {
      nodeIds.add(trimmed);
    }

    if (!codeGraph) continue;
    const sub = deps.extractKHopSubgraph(codeGraph, trimmed, hops, perAnchorBudget);
    if (sub?.budget?.truncated) truncated = true;

    const refs = collectSubgraphRefs(sub);
    for (const nid of refs.nodeIds) nodeIds.add(nid);
    for (const fp of refs.filePaths) filePaths.add(fp);

    for (const n of sub?.matched_nodes || []) {
      if (n?.id && !matchedMap.has(n.id)) matchedMap.set(n.id, n);
    }
    for (const n of sub?.callers || []) {
      if (n?.id && !matchedMap.has(n.id) && !callerMap.has(n.id)) callerMap.set(n.id, n);
    }
    for (const n of sub?.callees || []) {
      if (n?.id && !matchedMap.has(n.id) && !calleeMap.has(n.id)) calleeMap.set(n.id, n);
    }
  }

  const matchedNodes = [...matchedMap.values()];
  const callers = [];
  const callees = [];

  let usedTokens = deps.estimateTokens({ matched_nodes: matchedNodes });
  const callerList = [...callerMap.values()];
  const calleeList = [...calleeMap.values()];
  const maxPairs = Math.max(callerList.length, calleeList.length);

  for (let i = 0; i < maxPairs; i++) {
    if (i < callerList.length) {
      const c = callerList[i];
      const cost = deps.estimateTokens(c);
      if (usedTokens + cost <= maxTokens) {
        callers.push(c);
        usedTokens += cost;
      } else {
        truncated = true;
      }
    }
    if (i < calleeList.length) {
      const c = calleeList[i];
      const cost = deps.estimateTokens(c);
      if (usedTokens + cost <= maxTokens) {
        callees.push(c);
        usedTokens += cost;
      } else {
        truncated = true;
      }
    }
  }

  let invariants = [];
  let rejectedAlternatives = [];
  if (featureGraph && (nodeIds.size > 0 || filePaths.size > 0)) {
    const found = deps.findFeaturesByAnchors(featureGraph, [...nodeIds], [...filePaths], {
      codeGraph,
    });
    invariants = Array.isArray(found?.invariants) ? found.invariants : [];
    rejectedAlternatives = Array.isArray(found?.rejected_alternatives)
      ? found.rejected_alternatives
      : [];
  }

  return {
    matched_nodes: matchedNodes,
    callers,
    callees,
    invariants,
    rejected_alternatives: rejectedAlternatives,
    ...(truncated ? { truncated: true } : {}),
  };
}

function collectPrereqFacts(intent, dagState) {
  const prereqs = Array.isArray(intent?.prereqs) ? intent.prereqs : [];
  if (prereqs.length === 0) return [];

  const out = [];
  for (const pid of prereqs) {
    const node = dagState?.intents?.[pid];
    if (node?.verified_fact) {
      out.push({
        intent_id: pid,
        summary: node.verified_fact.summary,
        evidence: node.verified_fact.evidence || [],
        ...(node.verified_fact.trace_id ? { trace_id: node.verified_fact.trace_id } : {}),
      });
      continue;
    }
    // Fallback: latest verified fact matching pid from free-form facts
    const facts = Array.isArray(dagState?.facts) ? dagState.facts : [];
    for (let i = facts.length - 1; i >= 0; i--) {
      const f = facts[i];
      if (f && f.intent_id === pid && f.status === "verified") {
        out.push({
          intent_id: pid,
          summary: f.summary,
          evidence: f.evidence || [],
          ...(f.trace_id ? { trace_id: f.trace_id } : {}),
        });
        break;
      }
    }
  }
  return out;
}

function registerPhase2Tools(server, ctx) {
  const { deps, resolveWorkspace } = ctx;

  // 7. ora_plan_dag
  server.registerTool(
    "ora_plan_dag",
    {
      title: "Plan Exploration DAG",
      description: "Validate cycles, persist task DAG, and refresh handoff-snapshot.md.",
      inputSchema: {
        goal: z.string().min(1),
        plan_id: z.string().min(1).optional(),
        title: z.string().min(1).optional(),
        mode: z.enum(["replace", "append"]).optional(),
        intents: z
          .array(
            z.object({
              id: z.string().min(1),
              title: z.string().min(1),
              description: z.string().optional(),
              prereqs: z.array(z.string().min(1)).optional(),
              anchors: z.array(z.string().min(1)).optional(),
              scope_files: z.array(z.string().min(1)).optional(),
              acceptance: z.array(z.string().min(1)).optional(),
              priority: z.number().int().optional(),
            })
          )
          .min(1),
        workspace: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args = {}, extra = {}) => {
      try {
        const ws = await resolveWorkspace(args.workspace, extra);
        const res = deps.planDag(ws, {
          goal: args.goal,
          plan_id: args.plan_id,
          title: args.title,
          mode: args.mode,
          intents: args.intents,
        });
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 8. ora_get_frontier
  server.registerTool(
    "ora_get_frontier",
    {
      title: "Get DAG Frontier",
      description: "Return ready intents (verified prereqs) with minimal code & feature snapshots.",
      inputSchema: {
        max_items: z.number().int().min(1).max(20).optional(),
        include_context: z.boolean().optional(),
        hops: z.number().int().min(1).max(2).optional(),
        max_tokens_per_intent: z.number().int().min(100).max(1200).optional(),
        workspace: z.string().optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args = {}, extra = {}) => {
      try {
        const ws = await resolveWorkspace(args.workspace, extra);
        const dagState = deps.rebuildDagState(ws);
        const maxItems = args.max_items ?? 5;
        const includeContext = args.include_context !== false;
        const hops = args.hops ?? 1;
        const maxTokensPerIntent = args.max_tokens_per_intent ?? 350;

        const frontier = deps.computeFrontier(dagState, maxItems);

        let codeGraph = null;
        let featureGraph = null;
        let contextWarning = "";
        let autoSynced = false;

        const needsContextLookup =
          includeContext &&
          frontier.ready.some(
            (item) =>
              (Array.isArray(item.anchors) && item.anchors.length > 0) ||
              (Array.isArray(item.scope_files) && item.scope_files.length > 0)
          );

        if (needsContextLookup) {
          try {
            codeGraph = deps.loadCodeGraph(ws);
            if (!codeGraph) {
              const scan = await deps.scanWorkspaceFallback(ws, { mode: "full" });
              codeGraph = scan?.graph ?? deps.loadCodeGraph(ws);
              autoSynced = true;
            }
          } catch (err) {
            if (err?.code === "GRAPH_CORRUPTED") {
              contextWarning =
                "code_graph.json is corrupted; code context omitted. Run ora_sync_code_graph({ mode: 'full' }) to rebuild.";
            } else {
              contextWarning = `Unable to load code graph: ${err instanceof Error ? err.message : String(err)}`;
            }
          }
          featureGraph = deps.loadFeatureGraph(ws);
        }

        const enrichedFrontier = frontier.ready.map((item) => {
          const entry = {
            ...item,
            prereq_facts: collectPrereqFacts(item, dagState),
          };
          if (includeContext) {
            const slice = buildIntentContextSnapshot(item, {
              codeGraph,
              featureGraph,
              deps,
              hops,
              maxTokens: maxTokensPerIntent,
            });
            if (slice) {
              entry.context_slice = slice;
            }
          }
          return entry;
        });

        const payload = {
          plan_id: dagState.plan_id,
          title: dagState.title,
          goal: dagState.goal,
          status: dagState.status,
          stats: dagState.stats,
          all_done: frontier.all_done,
          total_ready: frontier.total_ready,
          ready_intents: enrichedFrontier.map((r) => r.id),
          frontier: enrichedFrontier,
          require_human_hint: Boolean(frontier.require_human_hint),
          needs_human_hint: frontier.needs_human_hint,
        };
        if (autoSynced) payload.auto_synced = true;
        if (contextWarning) payload.context_warning = contextWarning;

        return okResult(payload);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 9. ora_record_fact
  server.registerTool(
    "ora_record_fact",
    {
      title: "Record Fact or Outcome",
      description: "Verify evidence trace (exit_code===0), enforce 2-failure circuit breaker, and refresh handoff.",
      inputSchema: {
        intent_id: z.string().min(1),
        status: z.enum(["done", "verified", "failed", "blocked", "skipped", "hint"]).optional(),
        summary: z.string().min(1),
        evidence_trace_id: z.string().min(1).optional(),
        skip_evidence_reason: z.string().min(1).optional(),
        evidence: z.array(z.string().min(1)).optional(),
        trace_id: z.string().min(1).optional(),
        anchors: z.array(z.string().min(1)).optional(),
        hint: z.string().min(1).optional(),
        workspace: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args = {}, extra = {}) => {
      try {
        const ws = await resolveWorkspace(args.workspace, extra);
        const res = deps.recordFact(ws, {
          intent_id: args.intent_id,
          status: args.status,
          summary: args.summary,
          evidence_trace_id: args.evidence_trace_id,
          skip_evidence_reason: args.skip_evidence_reason,
          evidence: args.evidence,
          trace_id: args.trace_id,
          anchors: args.anchors,
          hint: args.hint,
        });
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    }
  );
}

function isValidFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

let panelHtmlCache = null;

export function clearPanelHtmlCache() {
  panelHtmlCache = null;
}

/**
 * Load bundled panel HTML with `(path, mtimeMs, size)` in-memory caching so
 * repeated `resources/read` calls do not re-read disk synchronously.
 *
 * Dev-only escape hatch: `process.env.ORA_PANEL_HTML` may point to a local
 * development HTML file for live UI iteration; do NOT expose as a production config.
 */
export function loadPanelHtml(rootDir = PLUGIN_ROOT) {
  const envOverride =
    typeof process.env.ORA_PANEL_HTML === "string" ? process.env.ORA_PANEL_HTML.trim() : "";
  let targetPath = path.join(rootDir, "dist", "panel.html");

  if (envOverride) {
    const overridePath = path.resolve(envOverride);
    if (isValidFile(overridePath)) {
      targetPath = overridePath;
    }
  }

  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    throw createCodedError(
      "ERR_PANEL_NOT_BUILT",
      `Ora control panel bundle not found at ${targetPath}. Run 'npm run build' first.`
    );
  }
  if (!stat.isFile()) {
    throw createCodedError(
      "ERR_PANEL_NOT_BUILT",
      `Ora control panel path is not a regular file: ${targetPath}`
    );
  }

  if (
    panelHtmlCache &&
    panelHtmlCache.path === targetPath &&
    panelHtmlCache.mtimeMs === stat.mtimeMs &&
    panelHtmlCache.size === stat.size
  ) {
    return panelHtmlCache.html;
  }

  const html = fs.readFileSync(targetPath, "utf8");
  panelHtmlCache = {
    path: targetPath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    html,
  };
  return html;
}

function registerPhase3Tools(server, ctx) {
  const { deps, resolveWorkspace, pluginRoot } = ctx;

  registerAppResource(
    server,
    "Ora Control Panel",
    ORA_PANEL_RESOURCE_URI,
    {
      description: "Interactive Ora control panel (DAG Autopilot, Dual Graphs, Traces).",
      _meta: { ui: { prefersBorder: false } },
    },
    async (uri) => ({
      contents: [
        {
          uri: typeof uri === "string" ? uri : uri.href,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadPanelHtml(pluginRoot),
        },
      ],
    })
  );

  // 10. open_ora_panel
  registerAppTool(
    server,
    "open_ora_panel",
    {
      title: "Ora Control Panel",
      description: "Open interactive Ora control panel (DAG autopilot, dual graphs, traces).",
      inputSchema: {
        tab: z.enum(["dag", "graph", "traces"]).optional(),
        workspace: z.string().optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: ORA_PANEL_RESOURCE_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Ora Panel" },
            { type: "global", title: "Ora" },
          ],
        },
      },
    },
    async (args = {}, extra = {}) => {
      try {
        const hasExplicitWorkspace =
          typeof args.workspace === "string" && args.workspace.trim().length > 0;
        let ws = "";
        if (hasExplicitWorkspace) {
          ws = await resolveWorkspace(args.workspace, extra);
        } else {
          try {
            ws = await resolveWorkspace("", extra);
          } catch (err) {
            if (err?.code === "ERR_WORKSPACE_NOT_FOUND") {
              ws = "";
            } else {
              throw err;
            }
          }
        }

        const snapshot = deps.buildPanelSnapshot(ws, { tab: args.tab });
        const modelSummary = deps.buildPanelModelSummary(snapshot);
        return {
          content: [{ type: "text", text: JSON.stringify(modelSummary) }],
          structuredContent: snapshot,
        };
      } catch (err) {
        return errResult(err);
      }
    }
  );
}

/**
 * Create a testable Ora MCP Server instance without binding stdio.
 * Supports optional dependency overrides and extraRegistrars.
 */
export function createOraServer(options = {}) {
  const {
    dataDir = "",
    defaultWorkspace = "",
    deps: customDeps = {},
    extraRegistrars = [],
    pruneIntervalMs = 10 * 60 * 1000,
    disableBackgroundPrune = false,
    allowCwdFallback = true,
    pluginRoot = PLUGIN_ROOT,
    serverInfo = { name: "ora", version: "0.1.0" },
  } = options;

  const deps = { ...DEFAULT_DEPS, ...customDeps };
  const resolvedDataDir = deps.resolvePluginDataDir(dataDir);
  const server = new McpServer(serverInfo, { capabilities: { tools: {}, resources: {} } });

  async function resolveWorkspace(explicitWorkspace = "", extra = {}) {
    const hints = deps.extractHostHints(extra);
    const hasExplicit = typeof explicitWorkspace === "string" && explicitWorkspace.trim().length > 0;
    const mcpRoots = !hasExplicit && !hints.workspace ? await queryMcpRoots(server) : [];

    const resolved = deps.resolveWorkspaceDir({
      workspace: hasExplicit ? explicitWorkspace : "",
      hostWorkspace: hints.workspace || "",
      conversationId: hints.conversationId || "",
      mcpRoots,
      dataDir: resolvedDataDir,
      env: process.env,
      cwd: process.cwd(),
      pluginRoot,
      allowCwdFallback,
    });

    if (resolved?.workspaceDir) {
      return resolved.workspaceDir;
    }

    if (defaultWorkspace) {
      const fallbackAbs = path.resolve(defaultWorkspace);
      if (isValidDirectory(fallbackAbs)) return fallbackAbs;
    }

    throw createCodedError(
      "ERR_WORKSPACE_NOT_FOUND",
      "Unable to resolve active workspace. Pass the 'workspace' parameter explicitly."
    );
  }

  const ctx = {
    server,
    dataDir: resolvedDataDir,
    pluginRoot,
    deps,
    resolveWorkspace,
    okResult,
    errResult,
    pruneIntervalMs,
    disableBackgroundPrune,
    hasCustomRedact: typeof customDeps.redactSecrets === "function",
  };

  registerPhase1Tools(server, ctx);
  registerPhase2Tools(server, ctx);
  registerPhase3Tools(server, ctx);

  for (const register of extraRegistrars) {
    if (typeof register === "function") {
      register(server, ctx);
    }
  }

  return {
    server,
    dataDir: resolvedDataDir,
    resolveWorkspace,
    close: () => {
      cleanupActiveChildren("SIGTERM");
      return server.close();
    },
  };
}

/**
 * One-shot CLI helper for SessionStart background incremental code graph sync.
 * Usage: `node dist/server.mjs --sync-graph <workspaceDir>`
 */
export async function runSyncGraphCli(workspaceDir) {
  if (!workspaceDir || typeof workspaceDir !== "string") {
    throw createCodedError("ERR_WORKSPACE_NOT_FOUND", "--sync-graph requires a workspace path");
  }
  const resolvedWs = path.resolve(workspaceDir);
  if (!isValidDirectory(resolvedWs)) {
    throw createCodedError("ERR_WORKSPACE_NOT_FOUND", `Workspace directory not found: ${resolvedWs}`);
  }

  const paths = getOraPaths(resolvedWs);
  const scan = await scanWorkspaceFallback(resolvedWs, {
    mode: "incremental",
    afterWrite: (result) => {
      let graphMtimeMs = Date.now();
      try {
        graphMtimeMs = fs.statSync(paths.codeGraphFile).mtimeMs;
      } catch {
        // Fallback to current timestamp if graph file stat fails
      }

      const nowIso = new Date().toISOString();
      atomicWriteJson(paths.graphStatusFile, {
        version: 1,
        status: "fresh",
        checked_at: nowIso,
        synced_at: nowIso,
        graph_mtime_ms: graphMtimeMs,
        stale_reason: null,
        sample_changed_files: [],
        checked_files: Number(result?.files_total ?? result?.files_scanned ?? 0),
        budget_exhausted: false,
        bg_sync_triggered: false,
      });
    },
  });

  return scan;
}

let shutdownHooksRegistered = false;

function registerProcessShutdownHooks() {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;
  process.once("exit", () => {
    cleanupActiveChildren("SIGTERM");
  });
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.once(sig, () => {
      cleanupActiveChildren(sig);
      process.exit(0);
    });
  }
}

export async function startStdioServer(argv = process.argv.slice(2)) {
  const { dataDir, syncGraphWorkspace } = parseCliArgs(argv);

  if (syncGraphWorkspace) {
    await runSyncGraphCli(syncGraphWorkspace);
    return;
  }

  registerProcessShutdownHooks();

  // Guard stdout against accidental console.log calls from dependencies in stdio mode
  console.log = (...args) => {
    const line = args.map((v) => (typeof v === "string" ? v : String(v))).join(" ");
    process.stderr.write(`[ora:stdout-guard] ${line}\n`);
  };

  const { server } = createOraServer({ dataDir });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.env.ORA_DISABLE_AUTOSTART !== "1" && isMainModule(import.meta.url)) {
  startStdioServer().catch((err) => {
    process.stderr.write(`[ora] fatal: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  });
}
