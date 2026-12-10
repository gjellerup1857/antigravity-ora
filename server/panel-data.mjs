/**
 * Ora Control Panel Read-Only Snapshot Aggregator (`server/panel-data.mjs`)
 *
 * Pure Node >= 18 ESM, zero external dependencies.
 * Aggregates four workspace data sources (Code Graph, Feature Graph, DAG State,
 * and Trace Bus) into a redacted, UI-ready snapshot without ever mutating disk
 * or creating `.agents/` on uninitialized workspaces.
 *
 * Exports:
 *  - buildPanelSnapshot(workspaceDir, opts?)
 *  - buildPanelModelSummary(snapshot)
 */

import fs from "node:fs";
import path from "node:path";
import { getOraPaths, isPlainObject, safeReadJson } from "./fs-utils.mjs";
import { estimateTokens, loadCodeGraph } from "./graph-loader.mjs";
import { detectStaleAnchors, loadFeatureGraph } from "./feature-store.mjs";
import { computeFrontier, rebuildDagState } from "./dag-store.mjs";
import { isErrorTrace, loadTraceRecords } from "./trace-bus.mjs";
import { redactObject } from "./redact.mjs";

const PANEL_SCHEMA_VERSION = 1;
const VALID_TABS = new Set(["dag", "graph", "traces"]);
const DEFAULT_TAB = "dag";
const MAX_RECENT_FACTS = 20;
const MAX_RECENT_TRACES = 30;
const FRONTIER_SCAN_LIMIT = 100;
const MAX_MODEL_SUMMARY_TOKENS = 149;
const REDACT_MAX_NODES = 50_000;

const FEATURE_STATUS_ORDER = Object.freeze({
  active: 0,
  planned: 1,
  deprecated: 2,
});

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function toNonNegInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function toSignedInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.trunc(n);
}

function normalizeTab(rawTab) {
  if (typeof rawTab !== "string") return DEFAULT_TAB;
  const normalized = rawTab.trim().toLowerCase();
  return VALID_TABS.has(normalized) ? normalized : DEFAULT_TAB;
}

function isExistingDirectory(dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim()) return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function normalizeSingleLine(text, maxLen = 240) {
  const cleaned = String(text ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 3))}...`;
}

function createEmptyDagStats() {
  return {
    total: 0,
    done: 0,
    skipped: 0,
    ready: 0,
    pending: 0,
    failed: 0,
    blocked: 0,
    needs_human_hint: 0,
  };
}

function createDefaultSnapshot({
  generatedAt,
  workspace = "",
  workspaceName = "",
  hasWorkspace = false,
  oraInitialized = false,
  activeTab = DEFAULT_TAB,
  warnings = [],
}) {
  return {
    schema_version: PANEL_SCHEMA_VERSION,
    generated_at: generatedAt,
    workspace,
    workspace_name: workspaceName,
    has_workspace: hasWorkspace,
    ora_initialized: oraInitialized,
    active_tab: activeTab,
    warnings,
    code_graph: {
      exists: false,
      corrupted: false,
      generator: null,
      generated_at: null,
      status: "missing",
      stats: {
        files: 0,
        nodes: 0,
        edges: 0,
      },
    },
    feature_graph: {
      total: 0,
      active_count: 0,
      planned_count: 0,
      deprecated_count: 0,
      features: [],
      stale_anchors: [],
    },
    dag: {
      exists: false,
      plan_id: null,
      title: "",
      goal: "",
      status: "empty",
      updated_at: null,
      all_done: false,
      require_human_hint: false,
      stats: createEmptyDagStats(),
      ready_ids: [],
      blocked_ids: [],
      nodes: [],
      edges: [],
      recent_facts: [],
    },
    traces: {
      total_records: 0,
      recent_count: 0,
      error_count: 0,
      cumulative_saved_tokens_est: 0,
      recent: [],
    },
  };
}

function collectCodeGraphSection(ws, paths, warnings) {
  let rawGraph = null;
  let exists = false;
  let corrupted = false;
  let generator = null;
  let generatedAt = null;
  let files = 0;
  let nodes = 0;
  let edges = 0;

  try {
    rawGraph = loadCodeGraph(ws);
    if (rawGraph) {
      exists = true;
      generator = typeof rawGraph.generator === "string" ? rawGraph.generator : null;
      generatedAt = typeof rawGraph.generatedAt === "string" ? rawGraph.generatedAt : null;
      files = toNonNegInt(rawGraph.stats?.files, 0);
      nodes = toNonNegInt(rawGraph.stats?.nodes, 0);
      edges = toNonNegInt(rawGraph.stats?.edges, 0);
    }
  } catch (err) {
    corrupted = true;
    try {
      exists = fs.existsSync(paths.codeGraphFile);
    } catch {
      exists = true;
    }
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`code_graph load failed: ${normalizeSingleLine(msg, 200)}`);
  }

  let status = corrupted ? "corrupted" : exists ? "fresh" : "missing";
  if (!corrupted && exists) {
    try {
      const statusDoc = safeReadJson(paths.graphStatusFile, null);
      if (
        isPlainObject(statusDoc) &&
        typeof statusDoc.status === "string" &&
        statusDoc.status.trim()
      ) {
        const s = statusDoc.status.trim();
        if (s !== "missing" && s !== "corrupted") {
          status = s;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`graph-status read failed: ${normalizeSingleLine(msg, 200)}`);
    }
  }

  return {
    rawGraph,
    section: {
      exists,
      corrupted,
      generator,
      generated_at: generatedAt,
      status,
      stats: {
        files,
        nodes,
        edges,
      },
    },
  };
}

function collectFeatureGraphSection(ws, codeGraph, warnings) {
  let featureGraph = null;
  try {
    featureGraph = loadFeatureGraph(ws);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`feature_graph load failed: ${normalizeSingleLine(msg, 200)}`);
    return {
      total: 0,
      active_count: 0,
      planned_count: 0,
      deprecated_count: 0,
      features: [],
      stale_anchors: [],
    };
  }

  const rawMap = isPlainObject(featureGraph?.features) ? featureGraph.features : {};
  const features = [];
  let activeCount = 0;
  let plannedCount = 0;
  let deprecatedCount = 0;

  for (const key of Object.keys(rawMap)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const item = rawMap[key];
    if (!isPlainObject(item)) continue;

    const featureId =
      typeof item.feature_id === "string" && item.feature_id.trim()
        ? item.feature_id.trim()
        : key;
    const rawStatus = typeof item.status === "string" ? item.status : "active";
    const status = Object.prototype.hasOwnProperty.call(FEATURE_STATUS_ORDER, rawStatus)
      ? rawStatus
      : "active";

    if (status === "active") activeCount += 1;
    else if (status === "planned") plannedCount += 1;
    else if (status === "deprecated") deprecatedCount += 1;

    features.push({
      feature_id: featureId,
      title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : featureId,
      status,
      invariants: Array.isArray(item.invariants)
        ? item.invariants.filter((v) => typeof v === "string")
        : [],
      rejected_alternatives: Array.isArray(item.rejected_alternatives)
        ? item.rejected_alternatives.filter((v) => typeof v === "string")
        : [],
      code_graph_anchors: Array.isArray(item.code_graph_anchors)
        ? item.code_graph_anchors.filter((v) => typeof v === "string")
        : [],
      ...(typeof item.spec_ref === "string" && item.spec_ref.trim()
        ? { spec_ref: item.spec_ref.trim() }
        : {}),
      created_at: typeof item.created_at === "string" ? item.created_at : null,
      updated_at: typeof item.updated_at === "string" ? item.updated_at : null,
    });
  }

  features.sort((a, b) => {
    const pDiff = (FEATURE_STATUS_ORDER[a.status] ?? 9) - (FEATURE_STATUS_ORDER[b.status] ?? 9);
    if (pDiff !== 0) return pDiff;
    return a.feature_id.localeCompare(b.feature_id);
  });

  let staleAnchors = [];
  try {
    const detected = detectStaleAnchors(featureGraph, codeGraph);
    if (Array.isArray(detected)) {
      staleAnchors = detected;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`stale anchor detection failed: ${normalizeSingleLine(msg, 200)}`);
  }

  return {
    total: features.length,
    active_count: activeCount,
    planned_count: plannedCount,
    deprecated_count: deprecatedCount,
    features,
    stale_anchors: staleAnchors,
  };
}

function computeTopologicalLayers(intentOrder, intentsMap, warnings) {
  const layers = new Map();
  const visiting = new Set();
  let cycleDetected = false;

  function resolveLayer(id) {
    if (layers.has(id)) return layers.get(id);
    if (visiting.has(id)) {
      cycleDetected = true;
      return 0;
    }
    const node = intentsMap[id];
    if (!isPlainObject(node)) {
      layers.set(id, 0);
      return 0;
    }

    const prereqs = Array.isArray(node.prereqs) ? node.prereqs : [];
    const internalPrereqs = [];
    for (const p of prereqs) {
      if (typeof p !== "string") continue;
      if (p === id) {
        cycleDetected = true;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(intentsMap, p)) {
        internalPrereqs.push(p);
      }
    }

    if (internalPrereqs.length === 0) {
      layers.set(id, 0);
      return 0;
    }

    visiting.add(id);
    let maxPrereqLayer = -1;
    for (const p of internalPrereqs) {
      if (visiting.has(p)) {
        cycleDetected = true;
        if (maxPrereqLayer < 0) maxPrereqLayer = 0;
        continue;
      }
      const pl = resolveLayer(p);
      if (pl > maxPrereqLayer) maxPrereqLayer = pl;
    }
    visiting.delete(id);

    const layer = maxPrereqLayer + 1;
    layers.set(id, layer);
    return layer;
  }

  for (const id of intentOrder) {
    resolveLayer(id);
  }

  if (cycleDetected) {
    warnings.push("dag contains cyclic prerequisite reference; topological layers clamped safely.");
  }

  return layers;
}

function collectDagSection(ws, warnings) {
  let dagState;
  try {
    dagState = rebuildDagState(ws);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`dag rebuild failed: ${normalizeSingleLine(msg, 200)}`);
    return {
      exists: false,
      plan_id: null,
      title: "",
      goal: "",
      status: "empty",
      updated_at: null,
      all_done: false,
      require_human_hint: false,
      stats: createEmptyDagStats(),
      ready_ids: [],
      blocked_ids: [],
      nodes: [],
      edges: [],
      recent_facts: [],
    };
  }

  if (toNonNegInt(dagState?.corrupted_lines, 0) > 0) {
    warnings.push(
      `exploration.jsonl skipped ${toNonNegInt(dagState.corrupted_lines)} corrupted line(s).`
    );
  }

  let frontier = null;
  try {
    frontier = computeFrontier(dagState, FRONTIER_SCAN_LIMIT);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`dag frontier computation failed: ${normalizeSingleLine(msg, 200)}`);
  }

  const intentsMap = isPlainObject(dagState?.intents) ? dagState.intents : {};
  const intentOrder = Array.isArray(dagState?.intent_order)
    ? dagState.intent_order.filter(
        (id) =>
          typeof id === "string" &&
          !UNSAFE_KEYS.has(id) &&
          Object.prototype.hasOwnProperty.call(intentsMap, id)
      )
    : Object.keys(intentsMap).filter((id) => !UNSAFE_KEYS.has(id));

  const layers = computeTopologicalLayers(intentOrder, intentsMap, warnings);

  const readyIds = Array.isArray(frontier?.ready)
    ? frontier.ready
        .map((item) => (typeof item?.id === "string" ? item.id : ""))
        .filter(Boolean)
    : [];

  const blockedIds = [];
  const blockedSeen = new Set();
  const nodes = [];
  const edges = [];
  const edgeSeen = new Set();

  for (let i = 0; i < intentOrder.length; i++) {
    const id = intentOrder[i];
    const node = intentsMap[id];
    if (!isPlainObject(node)) continue;

    const requireHint = Boolean(node.require_human_hint || node.needs_human_hint);
    const isBlocked = node.status === "blocked" || node.status === "needs_hint" || requireHint;
    if (isBlocked && !blockedSeen.has(id)) {
      blockedSeen.add(id);
      blockedIds.push(id);
    }

    const prereqs = Array.isArray(node.prereqs)
      ? node.prereqs.filter((p) => typeof p === "string" && p.trim())
      : [];

    for (const p of prereqs) {
      if (p === id || !Object.prototype.hasOwnProperty.call(intentsMap, p)) continue;
      const edgeKey = `${p}\0${id}`;
      if (edgeSeen.has(edgeKey)) continue;
      edgeSeen.add(edgeKey);
      edges.push({ from: p, to: id });
    }

    nodes.push({
      id,
      title: typeof node.title === "string" && node.title.trim() ? node.title.trim() : id,
      description: typeof node.description === "string" ? node.description : "",
      status: typeof node.status === "string" ? node.status : "pending",
      outcome: typeof node.outcome === "string" ? node.outcome : null,
      layer: layers.get(id) ?? 0,
      order: typeof node.order === "number" && Number.isFinite(node.order) ? node.order : i,
      priority: toSignedInt(node.priority, 0),
      prereqs,
      anchors: Array.isArray(node.anchors) ? node.anchors.filter((a) => typeof a === "string") : [],
      scope_files: Array.isArray(node.scope_files)
        ? node.scope_files.filter((f) => typeof f === "string")
        : [],
      acceptance: Array.isArray(node.acceptance)
        ? node.acceptance.filter((a) => typeof a === "string")
        : [],
      attempts: toNonNegInt(node.attempts, 0),
      failures: toNonNegInt(node.failures, 0),
      consecutive_failures: toNonNegInt(node.consecutive_failures, 0),
      require_human_hint: requireHint,
      blocked_reason: typeof node.blocked_reason === "string" ? node.blocked_reason : null,
      last_error: typeof node.last_error === "string" ? node.last_error : null,
      last_trace_id: typeof node.last_trace_id === "string" ? node.last_trace_id : null,
      hints: Array.isArray(node.hints) ? node.hints.filter((h) => typeof h === "string") : [],
      updated_at: typeof node.updated_at === "string" ? node.updated_at : null,
    });
  }

  nodes.sort((a, b) => a.layer - b.layer || a.order - b.order || a.id.localeCompare(b.id));

  const rawFacts = Array.isArray(dagState?.facts) ? dagState.facts : [];
  const recentFacts = rawFacts
    .slice(-MAX_RECENT_FACTS)
    .reverse()
    .filter(isPlainObject)
    .map((f) => ({
      fact_id: typeof f.fact_id === "string" ? f.fact_id : "",
      intent_id: typeof f.intent_id === "string" ? f.intent_id : "",
      status: typeof f.status === "string" ? f.status : "verified",
      summary: typeof f.summary === "string" ? f.summary : "",
      evidence: Array.isArray(f.evidence) ? f.evidence.filter((e) => typeof e === "string") : [],
      trace_id:
        typeof f.trace_id === "string" && f.trace_id
          ? f.trace_id
          : typeof f.evidence_trace_id === "string" && f.evidence_trace_id
            ? f.evidence_trace_id
            : null,
      ...(typeof f.skip_evidence_reason === "string" && f.skip_evidence_reason
        ? { skip_evidence_reason: f.skip_evidence_reason }
        : {}),
      ...(typeof f.hint === "string" && f.hint ? { hint: f.hint } : {}),
      timestamp: typeof f.timestamp === "string" ? f.timestamp : null,
    }));

  const rawStats = isPlainObject(dagState?.stats) ? dagState.stats : {};
  const stats = {
    total: toNonNegInt(rawStats.total, nodes.length),
    done: toNonNegInt(rawStats.done, 0),
    skipped: toNonNegInt(rawStats.skipped, 0),
    ready: toNonNegInt(rawStats.ready, readyIds.length),
    pending: toNonNegInt(rawStats.pending, 0),
    failed: toNonNegInt(rawStats.failed, 0),
    blocked: toNonNegInt(rawStats.blocked, blockedIds.length),
    needs_human_hint: toNonNegInt(
      rawStats.needs_human_hint,
      Array.isArray(frontier?.needs_human_hint) ? frontier.needs_human_hint.length : 0
    ),
  };

  return {
    exists: Boolean(dagState?.exists),
    plan_id: typeof dagState?.plan_id === "string" ? dagState.plan_id : null,
    title: typeof dagState?.title === "string" ? dagState.title : "",
    goal: typeof dagState?.goal === "string" ? dagState.goal : "",
    status: typeof dagState?.status === "string" ? dagState.status : "empty",
    updated_at: typeof dagState?.updated_at === "string" ? dagState.updated_at : null,
    all_done: Boolean(frontier?.all_done),
    require_human_hint: Boolean(frontier?.require_human_hint || stats.needs_human_hint > 0),
    stats,
    ready_ids: readyIds,
    blocked_ids: blockedIds,
    nodes,
    edges,
    recent_facts: recentFacts,
  };
}

function extractTraceHeadline(record) {
  const summary = record?.summary;
  if (typeof summary === "string") {
    const firstNonEmpty = summary
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (firstNonEmpty) return normalizeSingleLine(firstNonEmpty, 240);
  } else if (isPlainObject(summary)) {
    if (typeof summary.headline === "string" && summary.headline.trim()) {
      return normalizeSingleLine(summary.headline, 240);
    }
    if (typeof summary.message === "string" && summary.message.trim()) {
      return normalizeSingleLine(summary.message, 240);
    }
    if (
      Array.isArray(summary.error_groups) &&
      typeof summary.error_groups[0]?.signature === "string" &&
      summary.error_groups[0].signature.trim()
    ) {
      return normalizeSingleLine(summary.error_groups[0].signature, 240);
    }
    if (typeof summary.status === "string" && summary.status.trim()) {
      return normalizeSingleLine(summary.status, 120);
    }
  }

  if (
    Array.isArray(record?.error_signatures) &&
    typeof record.error_signatures[0] === "string" &&
    record.error_signatures[0].trim()
  ) {
    return normalizeSingleLine(record.error_signatures[0], 240);
  }

  return "";
}

function collectTracesSection(ws, warnings) {
  let loaded;
  try {
    loaded = loadTraceRecords(ws);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`traces load failed: ${normalizeSingleLine(msg, 200)}`);
    return {
      total_records: 0,
      recent_count: 0,
      error_count: 0,
      cumulative_saved_tokens_est: 0,
      recent: [],
    };
  }

  if (toNonNegInt(loaded?.corrupted_lines, 0) > 0) {
    warnings.push(
      `traces.jsonl skipped ${toNonNegInt(loaded.corrupted_lines)} corrupted line(s).`
    );
  }

  const records = Array.isArray(loaded?.records) ? loaded.records : [];
  let errorCount = 0;
  let cumulativeSavedTokensEst = 0;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (isErrorTrace(rec)) errorCount += 1;
    cumulativeSavedTokensEst += toNonNegInt(rec?.saved_tokens_est, 0);
  }

  const recentSlice = records.slice(-MAX_RECENT_TRACES).reverse();
  const recent = recentSlice.map((rec) => ({
    trace_id: typeof rec?.trace_id === "string" ? rec.trace_id : "",
    intent_id: typeof rec?.intent_id === "string" && rec.intent_id ? rec.intent_id : null,
    timestamp: typeof rec?.timestamp === "string" ? rec.timestamp : "",
    source: typeof rec?.source === "string" ? rec.source : "capture_once",
    tool_name: typeof rec?.tool_name === "string" && rec.tool_name.trim() ? rec.tool_name.trim() : null,
    command: typeof rec?.command === "string" ? rec.command : "",
    exit_code: toSignedInt(rec?.exit_code, 0),
    duration_ms: toNonNegInt(rec?.duration_ms, 0),
    raw_lines: toNonNegInt(rec?.raw_lines, 0),
    blob_lines: toNonNegInt(rec?.blob_lines, 0),
    saved_tokens_est: toNonNegInt(rec?.saved_tokens_est, 0),
    headline: extractTraceHeadline(rec),
    is_error: isErrorTrace(rec),
    error_signatures: Array.isArray(rec?.error_signatures)
      ? rec.error_signatures.filter((s) => typeof s === "string").slice(0, 20)
      : [],
    files: Array.isArray(rec?.files)
      ? rec.files.filter((f) => typeof f === "string").slice(0, 30)
      : [],
  }));

  return {
    total_records: records.length,
    recent_count: recent.length,
    error_count: errorCount,
    cumulative_saved_tokens_est: cumulativeSavedTokensEst,
    recent,
  };
}

/**
 * Build a read-only, fully redacted control-panel snapshot for a workspace.
 * Never creates `.agents/` or writes any file on disk.
 *
 * @param {string | null | undefined} workspaceDir
 * @param {{ active_tab?: string, tab?: string, nowMs?: number }} [opts]
 */
export function buildPanelSnapshot(workspaceDir, opts = {}) {
  const safeOpts = isPlainObject(opts) ? opts : {};
  const nowMs =
    typeof safeOpts.nowMs === "number" && Number.isFinite(safeOpts.nowMs)
      ? safeOpts.nowMs
      : Date.now();
  const generatedAt = new Date(nowMs).toISOString();
  const activeTab = normalizeTab(safeOpts.active_tab ?? safeOpts.tab);
  const warnings = [];

  // Cold-start guard: empty or non-existent workspace
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) {
    return redactObject(
      createDefaultSnapshot({
        generatedAt,
        workspace: "",
        workspaceName: "",
        hasWorkspace: false,
        oraInitialized: false,
        activeTab,
        warnings,
      }),
      { maxNodes: REDACT_MAX_NODES }
    );
  }

  const resolvedWs = path.resolve(workspaceDir.trim());
  if (!isExistingDirectory(resolvedWs)) {
    warnings.push("workspace directory does not exist.");
    return redactObject(
      createDefaultSnapshot({
        generatedAt,
        workspace: "",
        workspaceName: "",
        hasWorkspace: false,
        oraInitialized: false,
        activeTab,
        warnings,
      }),
      { maxNodes: REDACT_MAX_NODES }
    );
  }

  const workspaceName = path.basename(resolvedWs) || resolvedWs;
  const paths = getOraPaths(resolvedWs);
  const oraInitialized = isExistingDirectory(paths.agentsDir);

  // Zero-pollution guard: existing workspace without `.agents/` returns cold-start defaults
  if (!oraInitialized) {
    return redactObject(
      createDefaultSnapshot({
        generatedAt,
        workspace: resolvedWs,
        workspaceName,
        hasWorkspace: true,
        oraInitialized: false,
        activeTab,
        warnings,
      }),
      { maxNodes: REDACT_MAX_NODES }
    );
  }

  const { rawGraph, section: codeGraphSection } = collectCodeGraphSection(
    resolvedWs,
    paths,
    warnings
  );
  const featureGraphSection = collectFeatureGraphSection(resolvedWs, rawGraph, warnings);
  const dagSection = collectDagSection(resolvedWs, warnings);
  const tracesSection = collectTracesSection(resolvedWs, warnings);

  const snapshot = {
    schema_version: PANEL_SCHEMA_VERSION,
    generated_at: generatedAt,
    workspace: resolvedWs,
    workspace_name: workspaceName,
    has_workspace: true,
    ora_initialized: true,
    active_tab: activeTab,
    warnings,
    code_graph: codeGraphSection,
    feature_graph: featureGraphSection,
    dag: dagSection,
    traces: tracesSection,
  };

  return redactObject(snapshot, { maxNodes: REDACT_MAX_NODES });
}

function clampString(value, maxLen) {
  const s = typeof value === "string" ? value.trim() : "";
  if (s.length <= maxLen) return s;
  return maxLen <= 3 ? s.slice(0, Math.max(0, maxLen)) : `${s.slice(0, maxLen - 3)}...`;
}

/**
 * Build an ultra-compact model-facing summary strictly bounded under 150 tokens.
 *
 * @param {ReturnType<typeof buildPanelSnapshot> | null | undefined} snapshot
 */
export function buildPanelModelSummary(snapshot) {
  const snap = isPlainObject(snapshot) ? snapshot : {};
  const cg = isPlainObject(snap.code_graph) ? snap.code_graph : {};
  const cgStats = isPlainObject(cg.stats) ? cg.stats : {};
  const fg = isPlainObject(snap.feature_graph) ? snap.feature_graph : {};
  const dag = isPlainObject(snap.dag) ? snap.dag : {};
  const dagStats = isPlainObject(dag.stats) ? dag.stats : {};
  const tr = isPlainObject(snap.traces) ? snap.traces : {};

  const summary = redactObject({
    panel: "ora",
    tab: normalizeTab(snap.active_tab),
    workspace_name: clampString(snap.workspace_name, 40),
    has_workspace: Boolean(snap.has_workspace),
    code_graph: {
      status: clampString(cg.status || "missing", 24) || "missing",
      nodes: toNonNegInt(cgStats.nodes, 0),
      edges: toNonNegInt(cgStats.edges, 0),
    },
    features: {
      total: toNonNegInt(fg.total, 0),
      stale_anchors: Array.isArray(fg.stale_anchors)
        ? fg.stale_anchors.length
        : toNonNegInt(fg.stale_anchors, 0),
    },
    dag: {
      plan_id:
        typeof dag.plan_id === "string" && dag.plan_id.trim()
          ? clampString(dag.plan_id, 40)
          : null,
      status: clampString(dag.status || "empty", 24) || "empty",
      done: toNonNegInt(dagStats.done, 0),
      total: toNonNegInt(dagStats.total, 0),
      ready: Array.isArray(dag.ready_ids)
        ? dag.ready_ids.length
        : toNonNegInt(dagStats.ready, 0),
      blocked: Array.isArray(dag.blocked_ids)
        ? dag.blocked_ids.length
        : toNonNegInt(dagStats.blocked, 0),
      require_human_hint: Boolean(dag.require_human_hint),
    },
    traces: {
      recent_count: toNonNegInt(tr.recent_count, 0),
      error_count: toNonNegInt(tr.error_count, 0),
      saved_tokens_est: toNonNegInt(tr.cumulative_saved_tokens_est, 0),
    },
  });

  // Strict < 150 tokens safety valve for extreme multi-byte workspace_name / plan_id
  if (estimateTokens(JSON.stringify(summary)) > MAX_MODEL_SUMMARY_TOKENS) {
    summary.workspace_name = clampString(summary.workspace_name, 16);
    if (typeof summary.dag.plan_id === "string") {
      summary.dag.plan_id = clampString(summary.dag.plan_id, 16);
    }
  }
  if (estimateTokens(JSON.stringify(summary)) > MAX_MODEL_SUMMARY_TOKENS) {
    summary.workspace_name = clampString(summary.workspace_name, 8);
    if (typeof summary.dag.plan_id === "string") {
      summary.dag.plan_id = clampString(summary.dag.plan_id, 8);
    }
  }

  return summary;
}
