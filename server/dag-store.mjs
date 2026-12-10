/**
 * Ora Stateless DAG Orchestrator & Persistent Exploration Graph (`server/dag-store.mjs`)
 *
 * Append-only event-sourced DAG persistence backed by `.agents/runtime/exploration.jsonl`
 * with deterministic cycle detection, prerequisite-gated frontier computation,
 * consecutive-failure stop-loss (2 failures -> human hint), and automatic compact
 * `.agents/runtime/handoff-snapshot.md` + `.agents/runtime/dag_state.json` refresh.
 *
 * Zero external dependencies — Node >= 18 ESM builtins + Ora internal modules only.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ORA_REL_PATHS,
  atomicWriteFile,
  atomicWriteJson,
  createCodedError,
  ensureDir,
  getOraPaths,
  isPlainObject,
  withFileLock,
} from "./fs-utils.mjs";
import { redactObject, redactSecrets } from "./redact.mjs";
import { loadTraceRecords } from "./trace-bus.mjs";

export const DAG_SCHEMA_VERSION = 1;
export const MAX_CONSECUTIVE_FAILURES = 2;
export const DEFAULT_FRONTIER_MAX_ITEMS = 5;
export const MAX_FRONTIER_ITEMS = 100;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const TRACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_PLAN_MODES = new Set(["replace", "append"]);
const VALID_FACT_STATUSES = new Set(["done", "verified", "failed", "blocked", "skipped", "hint"]);
const MAX_EXPLORATION_BYTES = 16 * 1024 * 1024;
const MAX_HANDOFF_FACTS = 25;
const MAX_HANDOFF_OPEN_INTENTS = 30;
const MAX_HANDOFF_ANCHORS = 40;

function generateId(prefix) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp =
    String(d.getUTCFullYear()) +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds());
  return `${prefix}_${stamp}_${crypto.randomBytes(4).toString("hex")}`;
}

function serializeJsonLine(obj) {
  return (
    JSON.stringify(obj)
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029") + "\n"
  );
}

function normalizeSafeId(raw, label = "id") {
  if (typeof raw !== "string") {
    throw createCodedError("ERR_INVALID_DAG_ID", `${label} must be a non-empty string.`);
  }
  const s = raw.trim();
  if (
    !s ||
    s.length > 120 ||
    RESERVED_KEYS.has(s) ||
    s.includes("..") ||
    s.includes("/") ||
    s.includes("\\") ||
    s.includes("\0") ||
    !SAFE_ID_RE.test(s)
  ) {
    throw createCodedError(
      "ERR_INVALID_DAG_ID",
      `Invalid ${label} "${s}": must match ${SAFE_ID_RE} without path traversal or reserved keys.`
    );
  }
  return s;
}

function normalizeStringList(items, { maxCount = 50, maxItemLen = 300, redact = true } = {}) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const cleaned = (redact ? redactSecrets(raw) : raw).trim();
    if (!cleaned) continue;
    const bounded = cleaned.length > maxItemLen ? cleaned.slice(0, maxItemLen) : cleaned;
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    out.push(bounded);
    if (out.length >= maxCount) break;
  }
  return out;
}

function normalizePrereqList(rawPrereqs, { strict = false } = {}) {
  if (!Array.isArray(rawPrereqs)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of rawPrereqs) {
    if (typeof raw !== "string" || !raw.trim()) {
      if (strict) {
        throw createCodedError("ERR_INVALID_DAG_ID", "prereqs must contain non-empty string IDs.");
      }
      continue;
    }
    const id = strict ? normalizeSafeId(raw, "prereq") : raw.trim();
    if (!id || RESERVED_KEYS.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function normalizePriority(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-100, Math.min(100, Math.trunc(n)));
}

function normalizeSingleLine(text, maxLen = 220) {
  const s = redactSecrets(String(text || ""))
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 3))}...`;
}

function normalizeIntentInput(raw, orderIndex) {
  if (!isPlainObject(raw)) {
    throw createCodedError("ERR_INVALID_DAG_INTENT", `Intent at index ${orderIndex} must be an object.`);
  }
  const id = normalizeSafeId(raw.id ?? raw.intent_id, "intent_id");
  const rawTitle = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : id;
  const title = redactSecrets(rawTitle).slice(0, 200);
  const description =
    typeof raw.description === "string" && raw.description.trim()
      ? redactSecrets(raw.description.trim()).slice(0, 1000)
      : "";
  const prereqs = normalizePrereqList(raw.prereqs, { strict: true });
  const anchors = normalizeStringList(raw.anchors ?? raw.code_graph_anchors, {
    maxCount: 50,
    maxItemLen: 300,
    redact: true,
  });
  const scope_files = normalizeStringList(raw.scope_files, {
    maxCount: 50,
    maxItemLen: 300,
    redact: true,
  });
  const acceptance = normalizeStringList(raw.acceptance, {
    maxCount: 20,
    maxItemLen: 300,
    redact: true,
  });
  const priority = normalizePriority(raw.priority);

  return {
    id,
    title,
    description,
    prereqs,
    anchors,
    ...(scope_files.length > 0 ? { scope_files } : {}),
    acceptance,
    priority,
  };
}

/**
 * Detect cycles in a list (or map) of DAG intents using deterministic 3-color DFS
 * and compute a deterministic topological order (prereqs before dependents) when acyclic.
 *
 * @param {Array<{ id: string, prereqs?: string[], priority?: number }> | Record<string, any>} intentsInput
 * @returns {{ hasCycle: boolean, cycles: string[][], topoOrder: string[] }}
 */
export function detectCycles(intentsInput) {
  const list = Array.isArray(intentsInput)
    ? intentsInput
    : isPlainObject(intentsInput)
      ? Object.values(intentsInput)
      : [];

  /** @type {Map<string, { id: string, prereqs: string[], priority: number, order: number }>} */
  const nodes = new Map();
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!isPlainObject(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || RESERVED_KEYS.has(id)) continue;
    nodes.set(id, {
      id,
      prereqs: normalizePrereqList(item.prereqs, { strict: false }),
      priority: normalizePriority(item.priority),
      order: typeof item.order === "number" ? item.order : i,
    });
  }

  if (nodes.size === 0) {
    return { hasCycle: false, cycles: [], topoOrder: [] };
  }

  // Build prerequisite dependency adjacency: edge u -> p means u depends on p (p must precede u)
  // Also build execution adjacency: edge p -> u means completing p unlocks u
  /** @type {Map<string, string[]>} */
  const depAdj = new Map();
  /** @type {Map<string, string[]>} */
  const unlockAdj = new Map();
  /** @type {Map<string, number>} */
  const inDegree = new Map();

  for (const id of nodes.keys()) {
    depAdj.set(id, []);
    unlockAdj.set(id, []);
    inDegree.set(id, 0);
  }

  for (const node of nodes.values()) {
    for (const p of node.prereqs) {
      if (!nodes.has(p)) continue; // External/already-verified prereq outside current intent set
      depAdj.get(node.id).push(p);
      unlockAdj.get(p).push(node.id);
      inDegree.set(node.id, (inDegree.get(node.id) || 0) + 1);
    }
  }

  // Deterministic 3-color DFS (0=white, 1=gray, 2=black) to extract exact cycle paths
  const color = new Map();
  const stack = [];
  const stackIndex = new Map();
  const cycles = [];
  const cycleSigSeen = new Set();

  const sortedIds = [...nodes.keys()].sort((a, b) => {
    const oa = nodes.get(a).order;
    const ob = nodes.get(b).order;
    return oa - ob || a.localeCompare(b);
  });

  function recordCycle(cyclePath) {
    // Canonicalize rotation for deduplication (keep directed order)
    const body = cyclePath.slice(0, -1);
    if (body.length === 0) return;
    let minIdx = 0;
    for (let i = 1; i < body.length; i++) {
      if (body[i].localeCompare(body[minIdx]) < 0) minIdx = i;
    }
    const rotated = [...body.slice(minIdx), ...body.slice(0, minIdx)];
    const sig = rotated.join("->");
    if (cycleSigSeen.has(sig)) return;
    cycleSigSeen.add(sig);
    cycles.push([...rotated, rotated[0]]);
  }

  function dfs(u) {
    color.set(u, 1);
    stackIndex.set(u, stack.length);
    stack.push(u);

    const deps = depAdj.get(u) || [];
    for (const v of deps) {
      const c = color.get(v) || 0;
      if (c === 1) {
        const startIdx = stackIndex.get(v);
        if (startIdx !== undefined) {
          recordCycle([...stack.slice(startIdx), v]);
        }
      } else if (c === 0) {
        dfs(v);
      }
    }

    stack.pop();
    stackIndex.delete(u);
    color.set(u, 2);
  }

  for (const id of sortedIds) {
    if ((color.get(id) || 0) === 0) {
      dfs(id);
    }
  }

  if (cycles.length > 0) {
    return { hasCycle: true, cycles, topoOrder: [] };
  }

  // Kahn's topological sort (prereqs before dependents), deterministic ordering
  const compareReady = (a, b) => {
    const na = nodes.get(a);
    const nb = nodes.get(b);
    if (nb.priority !== na.priority) return nb.priority - na.priority;
    if (na.order !== nb.order) return na.order - nb.order;
    return a.localeCompare(b);
  };

  const ready = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) ready.push(id);
  }
  ready.sort(compareReady);

  const topoOrder = [];
  while (ready.length > 0) {
    const curr = ready.shift();
    topoOrder.push(curr);
    for (const next of unlockAdj.get(curr) || []) {
      const nextDeg = (inDegree.get(next) || 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        ready.push(next);
        ready.sort(compareReady);
      }
    }
  }

  if (topoOrder.length !== nodes.size) {
    return { hasCycle: true, cycles: cycles.length > 0 ? cycles : [["cycle_detected"]], topoOrder: [] };
  }

  return { hasCycle: false, cycles: [], topoOrder };
}

/**
 * Append a single exploration event line to `.agents/runtime/exploration.jsonl`
 * using `fs.appendFileSync` (concurrency-safe append-only log) after mandatory secret redaction.
 *
 * @param {string} workspaceDir
 * @param {object} event
 * @param {{ explorationFile?: string }} [opts]
 * @returns {{ written: true, event_id: string, bytes: number, path: string, event: object }}
 */
export function appendExplorationEvent(workspaceDir, event, opts = {}) {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) {
    throw createCodedError("ERR_INVALID_WORKSPACE", "workspaceDir must be a non-empty string.");
  }
  if (!isPlainObject(event)) {
    throw createCodedError("ERR_INVALID_EVENT", "event must be a plain object.");
  }

  const paths = getOraPaths(workspaceDir);
  const targetFile =
    typeof opts.explorationFile === "string" && opts.explorationFile.trim()
      ? path.resolve(opts.explorationFile)
      : paths.explorationFile;

  ensureDir(path.dirname(targetFile));

  const enriched = {
    schema_version: DAG_SCHEMA_VERSION,
    event_id:
      typeof event.event_id === "string" && event.event_id.trim()
        ? event.event_id.trim()
        : generateId("ev"),
    timestamp:
      typeof event.timestamp === "string" && Number.isFinite(Date.parse(event.timestamp))
        ? new Date(Date.parse(event.timestamp)).toISOString()
        : new Date().toISOString(),
    ...event,
  };

  const redacted = redactObject(enriched);
  const line = serializeJsonLine(redacted);
  const buf = Buffer.from(line, "utf8");

  fs.appendFileSync(targetFile, buf, { flag: "a" });

  return {
    written: true,
    event_id: redacted.event_id,
    bytes: buf.length,
    path: targetFile,
    event: redacted,
  };
}

function createEmptyDagState() {
  return {
    version: DAG_SCHEMA_VERSION,
    exists: false,
    plan_id: null,
    title: "",
    goal: "",
    status: "empty",
    created_at: null,
    updated_at: null,
    intents: {},
    intent_order: [],
    facts: [],
    verified_ids: [],
    failure_streaks: {},
    anchors: [],
    stats: {
      total: 0,
      done: 0,
      skipped: 0,
      ready: 0,
      pending: 0,
      failed: 0,
      blocked: 0,
      needs_human_hint: 0,
    },
    events_count: 0,
    corrupted_lines: 0,
  };
}

function hydrateIntentRecord(raw, order) {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  return {
    id,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : id,
    description: typeof raw.description === "string" ? raw.description : "",
    prereqs: normalizePrereqList(raw.prereqs, { strict: false }),
    anchors: normalizeStringList(raw.anchors ?? raw.code_graph_anchors, {
      maxCount: 50,
      maxItemLen: 300,
      redact: false,
    }),
    scope_files: normalizeStringList(raw.scope_files, {
      maxCount: 50,
      maxItemLen: 300,
      redact: false,
    }),
    acceptance: normalizeStringList(raw.acceptance, {
      maxCount: 20,
      maxItemLen: 300,
      redact: false,
    }),
    priority: normalizePriority(raw.priority),
    order,
    status: "pending",
    outcome: null,
    attempts: 0,
    failures: 0,
    consecutive_failures: 0,
    require_human_hint: false,
    needs_human_hint: false,
    blocked_reason: null,
    last_error: null,
    last_trace_id: null,
    verified_fact: null,
    hints: [],
    updated_at: null,
  };
}

function mergeUniqueStrings(targetArr, incomingArr, maxCount = 50) {
  const seen = new Set(targetArr);
  for (const item of incomingArr || []) {
    if (typeof item !== "string" || !item.trim()) continue;
    const s = item.trim();
    if (seen.has(s)) continue;
    seen.add(s);
    targetArr.push(s);
    if (targetArr.length >= maxCount) break;
  }
}

function createReplayAccumulator() {
  return {
    planId: null,
    title: "",
    goal: "",
    createdAt: null,
    updatedAt: null,
    explicitTerminalStatus: null,
    eventsCount: 0,
    corruptedLines: 0,
    /** @type {Record<string, ReturnType<typeof hydrateIntentRecord>>} */
    intents: {},
    /** @type {string[]} */
    intentOrder: [],
    /** @type {Array<object>} */
    facts: [],
    /** @type {Set<string>} */
    verifiedSet: new Set(),
    /** @type {Map<string, number>} */
    failureStreaks: new Map(),
  };
}

function applyExplorationEventToAcc(acc, ev) {
  if (!isPlainObject(ev)) {
    acc.corruptedLines += 1;
    return;
  }

  acc.eventsCount += 1;
  const evType = String(ev.type || ev.event || "").toLowerCase();
  const evTs = typeof ev.timestamp === "string" && ev.timestamp ? ev.timestamp : acc.updatedAt;
  if (evTs) acc.updatedAt = evTs;

  if (evType === "dag_plan" || evType === "plan_created") {
    const mode = String(ev.mode || "replace").toLowerCase();
    acc.explicitTerminalStatus = null;

    if (mode !== "append" || !acc.planId) {
      acc.intents = {};
      acc.intentOrder = [];
      acc.facts = [];
      acc.verifiedSet = new Set();
      acc.failureStreaks = new Map();
      acc.planId =
        (typeof ev.plan_id === "string" && ev.plan_id.trim()) ||
        (typeof ev.dag_id === "string" && ev.dag_id.trim()) ||
        generateId("plan");
      acc.goal = typeof ev.goal === "string" ? ev.goal.trim() : "";
      acc.title =
        (typeof ev.title === "string" && ev.title.trim()) ||
        (acc.goal ? acc.goal.slice(0, 80) : acc.planId);
      acc.createdAt = evTs || acc.createdAt;
    } else {
      if (typeof ev.goal === "string" && ev.goal.trim()) acc.goal = ev.goal.trim();
      if (typeof ev.title === "string" && ev.title.trim()) acc.title = ev.title.trim();
    }

    const rawIntents = Array.isArray(ev.intents) ? ev.intents : [];
    for (const rawItem of rawIntents) {
      if (!isPlainObject(rawItem)) continue;
      const id = typeof rawItem.id === "string" ? rawItem.id.trim() : "";
      if (!id || RESERVED_KEYS.has(id)) continue;
      if (!Object.prototype.hasOwnProperty.call(acc.intents, id)) {
        const rec = hydrateIntentRecord(rawItem, acc.intentOrder.length);
        rec.updated_at = evTs || null;
        acc.intents[id] = rec;
        acc.intentOrder.push(id);
      } else {
        // Update metadata in append mode without wiping progress
        const cur = acc.intents[id];
        if (typeof rawItem.title === "string" && rawItem.title.trim()) cur.title = rawItem.title.trim();
        if (typeof rawItem.description === "string" && rawItem.description.trim()) {
          cur.description = rawItem.description.trim();
        }
        mergeUniqueStrings(cur.anchors, rawItem.anchors ?? rawItem.code_graph_anchors, 50);
        mergeUniqueStrings(cur.scope_files, rawItem.scope_files, 50);
        mergeUniqueStrings(cur.acceptance, rawItem.acceptance, 20);
      }
    }
    return;
  }

  if (evType === "fact" || evType === "intent_fact" || evType === "fact_recorded") {
    const intentId = String(ev.intent_id || ev.node_id || ev.id || "").trim();
    if (!intentId || RESERVED_KEYS.has(intentId)) return;

    const rawOutcome = String(ev.outcome || ev.fact_status || ev.status || "verified").toLowerCase();
    const factStatus =
      rawOutcome === "done" || rawOutcome === "completed"
        ? "verified"
        : VALID_FACT_STATUSES.has(rawOutcome)
          ? rawOutcome
          : "verified";

    const factSummary = typeof ev.summary === "string" ? ev.summary.trim() : "";
    const factEvidence = normalizeStringList(ev.evidence, { maxCount: 20, maxItemLen: 300, redact: false });
    const factAnchors = normalizeStringList(ev.anchors, { maxCount: 50, maxItemLen: 300, redact: false });
    const factTraceId =
      typeof ev.evidence_trace_id === "string" && ev.evidence_trace_id.trim()
        ? ev.evidence_trace_id.trim()
        : typeof ev.trace_id === "string" && ev.trace_id.trim()
          ? ev.trace_id.trim()
          : null;
    const skipEvidenceReason =
      typeof ev.skip_evidence_reason === "string" && ev.skip_evidence_reason.trim()
        ? ev.skip_evidence_reason.trim()
        : null;
    const factHint =
      typeof ev.hint === "string" && ev.hint.trim()
        ? ev.hint.trim()
        : factStatus === "hint"
          ? factSummary
          : null;

    const factRecord = {
      fact_id: typeof ev.fact_id === "string" && ev.fact_id ? ev.fact_id : ev.event_id || generateId("fact"),
      intent_id: intentId,
      status: factStatus,
      summary: factSummary,
      evidence: factEvidence,
      trace_id: factTraceId,
      ...(factTraceId ? { evidence_trace_id: factTraceId } : {}),
      ...(skipEvidenceReason ? { skip_evidence_reason: skipEvidenceReason } : {}),
      anchors: factAnchors,
      ...(factHint ? { hint: factHint } : {}),
      timestamp: evTs || null,
    };
    acc.facts.push(factRecord);

    if (factStatus === "verified") {
      acc.verifiedSet.add(intentId);
      acc.failureStreaks.set(intentId, 0);
    } else if (factStatus === "failed") {
      acc.verifiedSet.delete(intentId);
      acc.failureStreaks.set(intentId, (acc.failureStreaks.get(intentId) || 0) + 1);
    } else if (factStatus === "hint" || factStatus === "skipped") {
      if (factStatus === "skipped") acc.verifiedSet.delete(intentId);
      acc.failureStreaks.set(intentId, 0);
    }

    if (Object.prototype.hasOwnProperty.call(acc.intents, intentId)) {
      const node = acc.intents[intentId];
      node.updated_at = evTs || node.updated_at;
      mergeUniqueStrings(node.anchors, factAnchors, 50);
      if (factTraceId) node.last_trace_id = factTraceId;

      if (factStatus === "verified") {
        node.attempts += 1;
        node.status = "done";
        node.outcome = "verified";
        node.consecutive_failures = 0;
        node.require_human_hint = false;
        node.needs_human_hint = false;
        node.blocked_reason = null;
        node.last_error = null;
        node.verified_fact = {
          fact_id: factRecord.fact_id,
          summary: factSummary,
          evidence: factEvidence,
          trace_id: factTraceId,
          ...(skipEvidenceReason ? { skip_evidence_reason: skipEvidenceReason } : {}),
          timestamp: evTs || null,
        };
      } else if (factStatus === "failed") {
        node.attempts += 1;
        node.failures += 1;
        node.consecutive_failures = acc.failureStreaks.get(intentId) || node.consecutive_failures + 1;
        node.outcome = "failed";
        node.last_error = factSummary || "Task failed";
        if (node.consecutive_failures >= MAX_CONSECUTIVE_FAILURES) {
          node.require_human_hint = true;
          node.needs_human_hint = true;
          node.blocked_reason = "consecutive_failures_circuit_breaker";
          node.status = "blocked";
        } else {
          node.status = "failed";
        }
        acc.verifiedSet.delete(intentId);
      } else if (factStatus === "blocked") {
        node.outcome = "blocked";
        node.status = "blocked";
        node.blocked_reason = node.blocked_reason || "explicit_blocked";
        node.last_error = factSummary || node.last_error;
      } else if (factStatus === "skipped") {
        node.outcome = "skipped";
        node.status = "skipped";
        node.consecutive_failures = 0;
        node.require_human_hint = false;
        node.needs_human_hint = false;
        node.blocked_reason = null;
        acc.verifiedSet.delete(intentId);
      } else if (factStatus === "hint") {
        if (factHint) mergeUniqueStrings(node.hints, [factHint], 20);
        node.consecutive_failures = 0;
        node.require_human_hint = false;
        node.needs_human_hint = false;
        node.blocked_reason = null;
        if (node.status === "needs_hint" || node.status === "failed" || node.status === "blocked") {
          node.status = "pending";
        }
      }

      // Non-failed events carrying an explicit hint also clear stop-loss
      if (factHint && factStatus !== "hint" && factStatus !== "failed") {
        mergeUniqueStrings(node.hints, [factHint], 20);
        node.consecutive_failures = 0;
        node.require_human_hint = false;
        node.needs_human_hint = false;
        node.blocked_reason = null;
        acc.failureStreaks.set(intentId, 0);
      }
    }
    return;
  }

  if (
    evType === "dag_completed" ||
    evType === "plan_completed" ||
    evType === "dag_archived" ||
    evType === "dag_cancelled"
  ) {
    acc.explicitTerminalStatus = evType.replace(/^(?:dag|plan)_/, "");
  }
}

function finalizeReplayAccumulator(acc) {
  if (acc.eventsCount === 0) {
    const empty = createEmptyDagState();
    empty.corrupted_lines = acc.corruptedLines;
    return empty;
  }

  const anchorSet = new Set();
  const stats = {
    total: acc.intentOrder.length,
    done: 0,
    skipped: 0,
    ready: 0,
    pending: 0,
    failed: 0,
    blocked: 0,
    needs_human_hint: 0,
  };

  for (const id of acc.intentOrder) {
    const node = acc.intents[id];
    for (const a of node.anchors) anchorSet.add(a);
    for (const f of node.scope_files || []) anchorSet.add(f);

    if (node.status === "done") {
      stats.done += 1;
      continue;
    }
    if (node.status === "skipped") {
      stats.skipped += 1;
      continue;
    }
    if (node.require_human_hint || node.needs_human_hint || node.status === "needs_hint") {
      node.require_human_hint = true;
      node.needs_human_hint = true;
      node.status = "blocked";
      node.blocked_reason = node.blocked_reason || "consecutive_failures_circuit_breaker";
      stats.blocked += 1;
      stats.needs_human_hint += 1;
      continue;
    }
    if (node.status === "blocked") {
      stats.blocked += 1;
      continue;
    }

    const prereqsMet = node.prereqs.every((p) => acc.verifiedSet.has(p));
    if (node.status === "failed") {
      stats.failed += 1;
      if (prereqsMet) {
        stats.ready += 1;
      } else {
        stats.pending += 1;
      }
    } else if (prereqsMet) {
      node.status = "ready";
      stats.ready += 1;
    } else {
      node.status = "pending";
      stats.pending += 1;
    }
  }

  for (const f of acc.facts) {
    for (const a of f.anchors || []) anchorSet.add(a);
  }

  let overallStatus = "empty";
  if (acc.explicitTerminalStatus) {
    overallStatus = acc.explicitTerminalStatus;
  } else if (acc.intentOrder.length > 0) {
    if (stats.done + stats.skipped === acc.intentOrder.length) {
      overallStatus = "completed";
    } else if (stats.ready === 0 && (stats.needs_human_hint > 0 || stats.blocked > 0)) {
      overallStatus = "stalled";
    } else {
      overallStatus = "running";
    }
  } else if (acc.facts.length > 0) {
    overallStatus = "running";
  }

  const failureStreaksObj = {};
  for (const [k, v] of acc.failureStreaks.entries()) {
    if (v > 0) failureStreaksObj[k] = v;
  }

  return {
    version: DAG_SCHEMA_VERSION,
    exists: acc.eventsCount > 0,
    plan_id: acc.planId,
    title: acc.title,
    goal: acc.goal,
    status: overallStatus,
    created_at: acc.createdAt,
    updated_at: acc.updatedAt,
    intents: acc.intents,
    intent_order: [...acc.intentOrder],
    facts: [...acc.facts],
    verified_ids: [...acc.verifiedSet].sort(),
    failure_streaks: failureStreaksObj,
    anchors: [...anchorSet].sort(),
    stats,
    events_count: acc.eventsCount,
    corrupted_lines: acc.corruptedLines,
  };
}

function loadReplayAccumulator(workspaceDir, opts = {}) {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) {
    throw createCodedError("ERR_INVALID_WORKSPACE", "workspaceDir must be a non-empty string.");
  }

  const paths = getOraPaths(workspaceDir);
  const targetFile =
    typeof opts.explorationFile === "string" && opts.explorationFile.trim()
      ? path.resolve(opts.explorationFile)
      : paths.explorationFile;

  const acc = createReplayAccumulator();
  let stat;
  try {
    stat = fs.statSync(targetFile);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return acc;
    }
    throw err;
  }

  if (!stat.isFile() || stat.size === 0) {
    return acc;
  }
  if (stat.size > MAX_EXPLORATION_BYTES) {
    throw createCodedError(
      "ERR_EXPLORATION_TOO_LARGE",
      `exploration.jsonl exceeds maximum replay size (${MAX_EXPLORATION_BYTES} bytes).`
    );
  }

  const rawText = fs.readFileSync(targetFile, "utf8");
  const lines = rawText.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      acc.corruptedLines += 1;
      continue;
    }
    applyExplorationEventToAcc(acc, ev);
  }

  return acc;
}

/**
 * Rebuild full DAG state by deterministically replaying `.agents/runtime/exploration.jsonl`.
 * Tolerates corrupted/truncated lines and computes derived ready/pending/done/blocked statuses.
 *
 * @param {string} workspaceDir
 * @param {{ explorationFile?: string }} [opts]
 */
export function rebuildDagState(workspaceDir, opts = {}) {
  const acc = loadReplayAccumulator(workspaceDir, opts);
  return finalizeReplayAccumulator(acc);
}

/**
 * Compute dispatchable frontier from a rebuilt DAG state.
 * Only returns incomplete, non-blocked, non-stop-loss intents whose every prereq
 * has been verified as a `fact`.
 *
 * @param {ReturnType<typeof rebuildDagState>} dagState
 * @param {number} [maxItems=5]
 */
export function computeFrontier(dagState, maxItems = DEFAULT_FRONTIER_MAX_ITEMS) {
  const limit = Number.isFinite(Number(maxItems))
    ? Math.max(1, Math.min(MAX_FRONTIER_ITEMS, Math.trunc(Number(maxItems))))
    : DEFAULT_FRONTIER_MAX_ITEMS;

  if (!dagState || !isPlainObject(dagState.intents)) {
    return {
      ready: [],
      total_ready: 0,
      needs_human_hint: [],
      blocked_count: 0,
      pending_count: 0,
      completed_count: 0,
      total_intents: 0,
      all_done: false,
    };
  }

  const verifiedSet = new Set(Array.isArray(dagState.verified_ids) ? dagState.verified_ids : []);
  const order = Array.isArray(dagState.intent_order)
    ? dagState.intent_order
    : Object.keys(dagState.intents);

  // Also ensure intents with status === "done" and outcome === "verified" are in verifiedSet
  for (const id of order) {
    const node = dagState.intents[id];
    if (node && node.status === "done" && (node.outcome === "verified" || node.outcome === null)) {
      verifiedSet.add(id);
    }
  }

  const allReady = [];
  const needsHumanHint = [];
  let blockedCount = 0;
  let pendingCount = 0;
  let completedCount = 0;

  for (const id of order) {
    const node = dagState.intents[id];
    if (!node) continue;

    if (node.status === "done" || node.status === "skipped") {
      completedCount += 1;
      continue;
    }

    if (node.require_human_hint || node.needs_human_hint || node.status === "needs_hint") {
      blockedCount += 1;
      needsHumanHint.push({
        id: node.id,
        title: node.title,
        status: "blocked",
        failures: node.failures,
        consecutive_failures: node.consecutive_failures,
        require_human_hint: true,
        last_error: node.last_error,
        last_trace_id: node.last_trace_id,
      });
      continue;
    }

    if (node.status === "blocked") {
      blockedCount += 1;
      continue;
    }

    const prereqs = Array.isArray(node.prereqs) ? node.prereqs : [];
    const prereqsSatisfied = prereqs.every((p) => verifiedSet.has(p));

    if (prereqsSatisfied) {
      allReady.push(node);
    } else {
      pendingCount += 1;
    }
  }

  // Deterministic priority: higher priority -> fewer failures -> original plan order -> id ASC
  allReady.sort((a, b) => {
    const pDiff = normalizePriority(b.priority) - normalizePriority(a.priority);
    if (pDiff !== 0) return pDiff;
    const fDiff = (a.failures || 0) - (b.failures || 0);
    if (fDiff !== 0) return fDiff;
    const oDiff = (a.order ?? 0) - (b.order ?? 0);
    if (oDiff !== 0) return oDiff;
    return a.id.localeCompare(b.id);
  });

  const ready = allReady.slice(0, limit).map((node) => ({
    id: node.id,
    title: node.title,
    description: node.description,
    prereqs: [...node.prereqs],
    anchors: [...node.anchors],
    ...(Array.isArray(node.scope_files) && node.scope_files.length > 0
      ? { scope_files: [...node.scope_files] }
      : {}),
    acceptance: [...node.acceptance],
    priority: node.priority,
    status: node.failures > 0 ? "retry_ready" : "ready",
    attempts: node.attempts,
    failures: node.failures,
    consecutive_failures: node.consecutive_failures,
    ...(node.last_error ? { last_error: node.last_error } : {}),
    ...(node.last_trace_id ? { last_trace_id: node.last_trace_id } : {}),
    hints: [...node.hints],
  }));

  return {
    ready,
    total_ready: allReady.length,
    needs_human_hint: needsHumanHint,
    require_human_hint: needsHumanHint.length > 0,
    blocked_count: blockedCount,
    pending_count: pendingCount,
    completed_count: completedCount,
    total_intents: order.length,
    all_done: order.length > 0 && completedCount === order.length,
  };
}

/**
 * Write `.agents/runtime/dag_state.json` mirror for O(1) SessionStart hook inspection.
 */
export function writeDagStateMirror(workspaceDir, dagState) {
  const paths = getOraPaths(workspaceDir);
  const order = Array.isArray(dagState?.intent_order) ? dagState.intent_order : [];
  const nodes = order
    .map((id) => {
      const n = dagState.intents[id];
      if (!n) return null;
      return {
        id: n.id,
        title: n.title,
        status: n.status,
        prereqs: n.prereqs,
        failures: n.failures,
        require_human_hint: Boolean(n.require_human_hint || n.needs_human_hint),
        needs_human_hint: Boolean(n.needs_human_hint || n.require_human_hint),
      };
    })
    .filter(Boolean);

  const mirror = {
    version: DAG_SCHEMA_VERSION,
    plan_id: dagState?.plan_id || null,
    title: dagState?.title || "",
    goal: dagState?.goal || "",
    status: dagState?.status || "empty",
    updated_at: dagState?.updated_at || new Date().toISOString(),
    stats: dagState?.stats || {},
    nodes,
  };

  atomicWriteJson(paths.dagStateFile, redactObject(mirror));
  return paths.dagStateFile;
}

/**
 * Render and atomically write compact `.agents/runtime/handoff-snapshot.md`
 * containing fixed sections: Goal, Verified Facts, Open Intents, Anchored Files.
 *
 * @param {string} workspaceDir
 * @param {ReturnType<typeof rebuildDagState>} dagState
 */
export function writeHandoffSnapshot(workspaceDir, dagState) {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) {
    throw createCodedError("ERR_INVALID_WORKSPACE", "workspaceDir must be a non-empty string.");
  }

  const paths = getOraPaths(workspaceDir);
  const state = dagState || createEmptyDagState();
  const frontier = computeFrontier(state, MAX_FRONTIER_ITEMS);
  const readySet = new Set(frontier.ready.map((r) => r.id));

  const lines = ["# Ora Handoff Snapshot", ""];

  // 1. Goal
  lines.push("## Goal");
  if (state.goal || state.plan_id) {
    lines.push(`- **Plan**: \`${state.plan_id || "unnamed"}\` (${state.status || "running"})`);
    if (state.goal) {
      lines.push(`- **Objective**: ${normalizeSingleLine(state.goal, 400)}`);
    }
    const st = state.stats || {};
    lines.push(
      `- **Progress**: ${st.done ?? 0}/${st.total ?? 0} verified, ${frontier.total_ready} ready, ${st.pending ?? 0} pending, ${frontier.needs_human_hint.length} needs_hint`
    );
    if (state.updated_at) {
      lines.push(`- **Updated**: ${state.updated_at}`);
    }
  } else {
    lines.push("- No active DAG plan.");
  }
  lines.push("");

  // 2. Verified Facts
  lines.push("## Verified Facts");
  const verifiedFacts = [];
  const seenFactKey = new Set();
  for (let i = (state.facts || []).length - 1; i >= 0; i--) {
    const f = state.facts[i];
    if (!f || f.status !== "verified") continue;
    const key = `${f.intent_id}:${f.fact_id}`;
    if (seenFactKey.has(key)) continue;
    seenFactKey.add(key);
    verifiedFacts.push(f);
    if (verifiedFacts.length >= MAX_HANDOFF_FACTS) break;
  }
  verifiedFacts.reverse();

  if (verifiedFacts.length === 0) {
    lines.push("- None yet.");
  } else {
    for (const f of verifiedFacts) {
      const summary = normalizeSingleLine(f.summary || "Verified", 200);
      const metaParts = [];
      if (f.trace_id) metaParts.push(`trace:\`${f.trace_id}\``);
      if (f.skip_evidence_reason) {
        metaParts.push(`skip_evidence: ${normalizeSingleLine(f.skip_evidence_reason, 80)}`);
      }
      if (Array.isArray(f.evidence) && f.evidence.length > 0) {
        metaParts.push(
          `evidence: ${f.evidence
            .slice(0, 3)
            .map((e) => normalizeSingleLine(e, 80))
            .join("; ")}`
        );
      }
      const suffix = metaParts.length > 0 ? ` (${metaParts.join(" | ")})` : "";
      lines.push(`- \`${f.intent_id}\`: ${summary}${suffix}`);
    }
  }
  lines.push("");

  // 3. Open Intents
  lines.push("## Open Intents");
  const openIntents = [];
  for (const id of state.intent_order || []) {
    const n = state.intents?.[id];
    if (!n || n.status === "done" || n.status === "skipped") continue;
    openIntents.push(n);
  }

  if (openIntents.length === 0) {
    lines.push("- All intents completed.");
  } else {
    const capped = openIntents.slice(0, MAX_HANDOFF_OPEN_INTENTS);
    for (const n of capped) {
      let badge = "[PENDING]";
      if (n.require_human_hint || n.needs_human_hint || n.status === "needs_hint") {
        badge = `[BLOCKED:NEEDS_HINT ${n.consecutive_failures}/${MAX_CONSECUTIVE_FAILURES}]`;
      } else if (n.status === "blocked") {
        badge = "[BLOCKED]";
      } else if (readySet.has(n.id)) {
        badge = n.failures > 0 ? `[RETRY_READY ${n.consecutive_failures}/${MAX_CONSECUTIVE_FAILURES}]` : "[READY]";
      }

      const prereqStr =
        Array.isArray(n.prereqs) && n.prereqs.length > 0
          ? ` (prereqs: ${n.prereqs.map((p) => `\`${p}\``).join(", ")})`
          : "";
      const errStr =
        n.last_error && (n.needs_human_hint || n.failures > 0 || n.status === "blocked")
          ? ` — last_error: ${normalizeSingleLine(n.last_error, 120)}`
          : "";
      lines.push(`- ${badge} \`${n.id}\`: ${normalizeSingleLine(n.title, 160)}${prereqStr}${errStr}`);
    }
    if (openIntents.length > capped.length) {
      lines.push(`- ...and ${openIntents.length - capped.length} more open intents.`);
    }
  }
  lines.push("");

  // 4. Anchored Files
  lines.push("## Anchored Files");
  const anchors = Array.isArray(state.anchors) ? state.anchors.slice(0, MAX_HANDOFF_ANCHORS) : [];
  if (anchors.length === 0) {
    lines.push("- None anchored yet.");
  } else {
    for (const a of anchors) {
      lines.push(`- \`${normalizeSingleLine(a, 180)}\``);
    }
    if ((state.anchors || []).length > anchors.length) {
      lines.push(`- ...and ${state.anchors.length - anchors.length} more anchors.`);
    }
  }
  lines.push("");

  const content = redactSecrets(lines.join("\n"));
  atomicWriteFile(paths.handoffSnapshotFile, content, { encoding: "utf8" });

  return {
    path: paths.handoffSnapshotFile,
    rel_path: ORA_REL_PATHS.handoffSnapshotFile,
    bytes: Buffer.byteLength(content, "utf8"),
    content,
  };
}

function withDagLock(workspaceDir, fn) {
  const paths = getOraPaths(workspaceDir);
  const lockPath = path.join(paths.runtimeDir, "locks", "dag_snapshot.lock");
  return withFileLock(lockPath, fn, { timeoutMs: 3000, staleMs: 15_000 });
}

/**
 * High-level DAG plan creation / append coordinator used by `ora_plan_dag`.
 * Wraps the entire read -> validate -> append -> snapshot transaction under a single
 * exclusive file lock to prevent parallel worker TOCTOU races and avoid redundant replays.
 *
 * @param {string} workspaceDir
 * @param {{
 *   goal: string,
 *   plan_id?: string,
 *   title?: string,
 *   mode?: "replace" | "append",
 *   intents: Array<object>
 * }} payload
 */
export function planDag(workspaceDir, payload) {
  if (!isPlainObject(payload)) {
    throw createCodedError("ERR_INVALID_DAG_PLAN", "DAG plan payload must be an object.");
  }
  const goal = typeof payload.goal === "string" ? redactSecrets(payload.goal.trim()).slice(0, 500) : "";
  if (!goal) {
    throw createCodedError("ERR_INVALID_DAG_PLAN", "goal must be a non-empty string.");
  }

  const mode = payload.mode === undefined ? "replace" : String(payload.mode).toLowerCase();
  if (!VALID_PLAN_MODES.has(mode)) {
    throw createCodedError("ERR_INVALID_DAG_PLAN", `Invalid mode "${mode}". Expected "replace" or "append".`);
  }

  if (!Array.isArray(payload.intents) || payload.intents.length === 0) {
    throw createCodedError("ERR_INVALID_DAG_PLAN", "intents must be a non-empty array.");
  }
  if (payload.intents.length > 100) {
    throw createCodedError("ERR_INVALID_DAG_PLAN", "intents cannot exceed 100 items in a single plan call.");
  }

  const normalizedIntents = [];
  const batchIds = new Set();
  for (let i = 0; i < payload.intents.length; i++) {
    const item = normalizeIntentInput(payload.intents[i], i);
    if (batchIds.has(item.id)) {
      throw createCodedError("ERR_DUPLICATE_INTENT", `Duplicate intent id "${item.id}" in plan.`);
    }
    batchIds.add(item.id);
    normalizedIntents.push(item);
  }

  const explicitPlanId = payload.plan_id ? normalizeSafeId(payload.plan_id, "plan_id") : null;
  const title =
    typeof payload.title === "string" && payload.title.trim()
      ? redactSecrets(payload.title.trim()).slice(0, 160)
      : goal.slice(0, 80);

  return withDagLock(workspaceDir, () => {
    const acc = mode === "append" ? loadReplayAccumulator(workspaceDir) : createReplayAccumulator();
    const existing = mode === "append" ? finalizeReplayAccumulator(acc) : null;
    const knownIds = new Set(batchIds);
    const combinedForValidation = [];

    if (existing && existing.exists) {
      for (const id of existing.verified_ids || []) knownIds.add(id);
      for (const id of existing.intent_order || []) {
        if (batchIds.has(id)) {
          throw createCodedError(
            "ERR_DUPLICATE_INTENT",
            `Intent id "${id}" already exists in active plan "${existing.plan_id}".`
          );
        }
        knownIds.add(id);
        combinedForValidation.push(existing.intents[id]);
      }
    }
    for (const item of normalizedIntents) {
      combinedForValidation.push(item);
    }

    // Validate all prereqs reference a known intent or already-verified fact
    for (const item of normalizedIntents) {
      for (const p of item.prereqs) {
        if (!knownIds.has(p)) {
          throw createCodedError(
            "ERR_UNKNOWN_PREREQ",
            `Intent "${item.id}" references unknown prerequisite "${p}".`,
            { intent_id: item.id, prereq: p }
          );
        }
      }
    }

    // Topological cycle check BEFORE appending anything to disk
    const cycleCheck = detectCycles(combinedForValidation);
    if (cycleCheck.hasCycle) {
      const firstCycle = cycleCheck.cycles[0]?.join(" -> ") || "cycle detected";
      throw createCodedError(
        "ERR_DAG_CYCLE",
        `Cyclic dependency detected in DAG: ${firstCycle}`,
        { cycles: cycleCheck.cycles }
      );
    }

    const planId =
      explicitPlanId ||
      (mode === "append" && existing?.plan_id ? existing.plan_id : generateId("plan"));

    const verifiedExisting = new Set(existing?.verified_ids || []);
    const summaryNodes = normalizedIntents.map((item) => ({
      id: item.id,
      status: item.prereqs.every((p) => verifiedExisting.has(p)) ? "ready" : "pending",
    }));

    const appended = appendExplorationEvent(workspaceDir, {
      type: "dag_plan",
      plan_id: planId,
      dag_id: planId,
      title,
      goal,
      mode,
      intents: normalizedIntents,
      nodes: summaryNodes,
    });

    // Apply appended event in-memory without a second full JSONL disk replay
    applyExplorationEventToAcc(acc, appended.event);
    const state = finalizeReplayAccumulator(acc);
    const frontier = computeFrontier(state, MAX_FRONTIER_ITEMS);
    writeDagStateMirror(workspaceDir, state);
    const handoff = writeHandoffSnapshot(workspaceDir, state);

    return {
      plan_id: state.plan_id,
      title: state.title,
      goal: state.goal,
      mode,
      intents_count: state.intent_order.length,
      topo_order: cycleCheck.topoOrder,
      ready_intents: frontier.ready.map((r) => r.id),
      handoff_path: handoff.rel_path,
    };
  });
}

/**
 * Verify that `evidenceTraceId` exists in `.agents/runtime/traces.jsonl`, was produced by
 * `capture_once` (blocking PostToolUse subagent hooks), matches `expectedIntentId` (when bound),
 * was not already consumed to verify a different intent, and exited with `exit_code === 0`.
 * Relies on `trace-bus.mjs` stat-fingerprinted cache (`ino`/`size`/`mtimeMs`) to avoid full re-parses.
 *
 * @param {string} workspaceDir
 * @param {string | undefined | null} evidenceTraceId
 * @param {string | null} [expectedIntentId]
 * @param {{ existingFacts?: Array<object> }} [opts]
 * @returns {{ ok: true, trace: object } | { ok: false, code: string, reason: string, trace?: object }}
 */
export function verifyEvidenceTrace(workspaceDir, evidenceTraceId, expectedIntentId = null, opts = {}) {
  const raw = typeof evidenceTraceId === "string" ? evidenceTraceId.trim() : "";
  if (!raw) {
    return {
      ok: false,
      code: "ERR_MISSING_EVIDENCE_TRACE",
      reason:
        "Evidence gate rejected: marking an intent done/verified requires a passing evidence_trace_id (source=\"capture_once\", exit_code === 0 in .agents/runtime/traces.jsonl) or an explicit skip_evidence_reason.",
    };
  }
  if (!TRACE_ID_RE.test(raw)) {
    return {
      ok: false,
      code: "ERR_INVALID_EVIDENCE_TRACE_ID",
      reason: `Evidence gate rejected: invalid evidence_trace_id "${raw}". Must match ${TRACE_ID_RE}.`,
    };
  }

  const loaded = loadTraceRecords(workspaceDir);
  const records = Array.isArray(loaded?.records) ? loaded.records : [];
  let matched = null;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]?.trace_id === raw) {
      matched = records[i];
      break;
    }
  }

  if (!matched) {
    return {
      ok: false,
      code: "ERR_EVIDENCE_TRACE_NOT_FOUND",
      reason: `Evidence gate rejected: evidence_trace_id "${raw}" was not found in .agents/runtime/traces.jsonl. Execute verification via ora_run_captured first.`,
    };
  }

  if (matched.source !== "capture_once") {
    return {
      ok: false,
      code: "ERR_EVIDENCE_TRACE_SOURCE",
      reason: `Evidence gate rejected: trace "${raw}" has source="${matched.source}" (required "capture_once"). Run command verification via ora_run_captured.`,
      trace: matched,
    };
  }

  if (expectedIntentId && matched.intent_id && matched.intent_id !== expectedIntentId) {
    return {
      ok: false,
      code: "ERR_EVIDENCE_TRACE_INTENT_MISMATCH",
      reason: `Evidence gate rejected: trace "${raw}" belongs to intent "${matched.intent_id}", not "${expectedIntentId}".`,
      trace: matched,
    };
  }

  if (expectedIntentId && Array.isArray(opts.existingFacts)) {
    const reusedBy = opts.existingFacts.find(
      (f) =>
        f &&
        f.status === "verified" &&
        f.intent_id &&
        f.intent_id !== expectedIntentId &&
        (f.evidence_trace_id === raw || f.trace_id === raw)
    );
    if (reusedBy) {
      return {
        ok: false,
        code: "ERR_EVIDENCE_TRACE_REUSED",
        reason: `Evidence gate rejected: trace "${raw}" was already used to verify intent "${reusedBy.intent_id}". Run fresh verification for "${expectedIntentId}" via ora_run_captured.`,
        trace: matched,
      };
    }
  }

  if (matched.exit_code !== 0) {
    return {
      ok: false,
      code: "ERR_EVIDENCE_TRACE_FAILED",
      reason: `Evidence gate rejected: evidence_trace_id "${raw}" has exit_code=${matched.exit_code} (required exit_code === 0). Fix the failure and re-run via ora_run_captured.`,
      trace: matched,
    };
  }

  return { ok: true, trace: matched };
}

/**
 * High-level fact / failure / human-hint recorder used by `ora_record_fact`.
 * Serializes the full read -> gate-verify -> append -> in-memory apply -> snapshot transaction
 * under a single exclusive file lock to prevent parallel worker TOCTOU races and redundant replays.
 *
 * Enforces two hard Autopilot gates:
 *  1. Evidence Gate: `status: "done" | "verified"` without `skip_evidence_reason` MUST reference
 *     a `capture_once` trace in `.agents/runtime/traces.jsonl` with `exit_code === 0`, matching
 *     `intent_id` (if bound) and not reused across different intents.
 *  2. Failure Circuit Breaker: 2 consecutive `failed` outcomes for the same `intent_id` (computed
 *     from `exploration.jsonl`) automatically transitions it to `blocked` with `require_human_hint: true`.
 *
 * @param {string} workspaceDir
 * @param {{
 *   intent_id: string,
 *   status?: "done" | "verified" | "failed" | "blocked" | "skipped" | "hint",
 *   summary: string,
 *   evidence?: string[],
 *   evidence_trace_id?: string,
 *   trace_id?: string,
 *   skip_evidence_reason?: string,
 *   anchors?: string[],
 *   hint?: string
 * }} payload
 */
export function recordFact(workspaceDir, payload) {
  if (!isPlainObject(payload)) {
    throw createCodedError("ERR_INVALID_FACT", "Fact payload must be an object.");
  }

  const intentId = normalizeSafeId(payload.intent_id, "intent_id");
  const rawStatus = payload.status === undefined ? "done" : String(payload.status).toLowerCase();
  if (!VALID_FACT_STATUSES.has(rawStatus)) {
    throw createCodedError(
      "ERR_INVALID_FACT",
      `Invalid status "${rawStatus}". Expected one of: ${[...VALID_FACT_STATUSES].join(", ")}.`
    );
  }
  const normalizedOutcome = rawStatus === "done" ? "verified" : rawStatus;

  const summary =
    typeof payload.summary === "string" ? redactSecrets(payload.summary.trim()).slice(0, 1000) : "";
  if (!summary) {
    throw createCodedError("ERR_INVALID_FACT", "summary must be a non-empty string.");
  }

  const evidence = normalizeStringList(payload.evidence, { maxCount: 20, maxItemLen: 300, redact: true });
  const anchors = normalizeStringList(payload.anchors, { maxCount: 50, maxItemLen: 300, redact: true });

  const skipEvidenceReason =
    typeof payload.skip_evidence_reason === "string" && payload.skip_evidence_reason.trim()
      ? redactSecrets(payload.skip_evidence_reason.trim()).slice(0, 300)
      : undefined;

  const rawEvidenceTrace =
    payload.evidence_trace_id !== undefined && payload.evidence_trace_id !== null && payload.evidence_trace_id !== ""
      ? payload.evidence_trace_id
      : payload.trace_id;

  if (
    !(normalizedOutcome === "verified" && !skipEvidenceReason) &&
    rawEvidenceTrace !== undefined &&
    rawEvidenceTrace !== null &&
    rawEvidenceTrace !== ""
  ) {
    if (typeof rawEvidenceTrace !== "string" || !TRACE_ID_RE.test(rawEvidenceTrace.trim())) {
      throw createCodedError(
        "ERR_INVALID_FACT",
        `Invalid trace_id "${String(rawEvidenceTrace)}": must match ${TRACE_ID_RE}.`
      );
    }
  }

  const hint =
    typeof payload.hint === "string" && payload.hint.trim()
      ? redactSecrets(payload.hint.trim()).slice(0, 1000)
      : normalizedOutcome === "hint"
        ? summary
        : undefined;

  return withDagLock(workspaceDir, () => {
    const acc = loadReplayAccumulator(workspaceDir);
    const beforeState = finalizeReplayAccumulator(acc);

    let traceId;
    if (normalizedOutcome === "verified" && !skipEvidenceReason) {
      // Hard Gate 1: Evidence verification against .agents/runtime/traces.jsonl
      const gate = verifyEvidenceTrace(
        workspaceDir,
        typeof rawEvidenceTrace === "string" ? rawEvidenceTrace : "",
        intentId,
        { existingFacts: beforeState.facts }
      );
      if (!gate.ok) {
        return {
          recorded: false,
          gate_rejected: true,
          code: gate.code,
          reason: gate.reason,
          intent_id: intentId,
          evidence_trace_id: typeof rawEvidenceTrace === "string" ? rawEvidenceTrace.trim() || null : null,
          ...(gate.trace ? { trace_exit_code: gate.trace.exit_code } : {}),
          newly_unlocked: [],
          all_done: false,
        };
      }
      traceId = gate.trace.trace_id;
    } else if (typeof rawEvidenceTrace === "string" && rawEvidenceTrace.trim()) {
      traceId = rawEvidenceTrace.trim();
    }

    const beforeFrontier = computeFrontier(beforeState, MAX_FRONTIER_ITEMS);
    const beforeReadyIds = new Set(beforeFrontier.ready.map((r) => r.id));

    // Hard Gate 2 (Circuit Breaker): compute consecutive failure count from replayed state
    const priorStreak =
      beforeState.intents?.[intentId]?.consecutive_failures ??
      beforeState.failure_streaks?.[intentId] ??
      0;
    const projectedStreak = normalizedOutcome === "failed" ? priorStreak + 1 : 0;
    const circuitTripped =
      normalizedOutcome === "failed" && projectedStreak >= MAX_CONSECUTIVE_FAILURES;

    const factId = generateId("fact");
    const mirrorNodeStatus =
      normalizedOutcome === "verified"
        ? "done"
        : normalizedOutcome === "hint"
          ? "ready"
          : circuitTripped
            ? "blocked"
            : normalizedOutcome;

    const appended = appendExplorationEvent(workspaceDir, {
      type: "fact",
      plan_id: beforeState.plan_id,
      fact_id: factId,
      intent_id: intentId,
      node_id: intentId,
      status: mirrorNodeStatus,
      outcome: normalizedOutcome,
      summary,
      evidence,
      ...(traceId ? { trace_id: traceId, evidence_trace_id: traceId } : {}),
      ...(skipEvidenceReason ? { skip_evidence_reason: skipEvidenceReason } : {}),
      ...(anchors.length > 0 ? { anchors } : {}),
      ...(hint ? { hint } : {}),
    });

    // Apply newly appended event in-memory (eliminating duplicate full JSONL replay)
    applyExplorationEventToAcc(acc, appended.event);
    const afterState = finalizeReplayAccumulator(acc);
    const afterFrontier = computeFrontier(afterState, MAX_FRONTIER_ITEMS);
    writeDagStateMirror(workspaceDir, afterState);
    const handoff = writeHandoffSnapshot(workspaceDir, afterState);

    const newlyUnlocked = afterFrontier.ready
      .map((r) => r.id)
      .filter((id) => id !== intentId && !beforeReadyIds.has(id));

    const intentNode = afterState.intents[intentId] || null;
    const consecutiveFailures =
      intentNode?.consecutive_failures ?? afterState.failure_streaks?.[intentId] ?? 0;
    const requireHumanHint =
      Boolean(intentNode?.require_human_hint || intentNode?.needs_human_hint) ||
      consecutiveFailures >= MAX_CONSECUTIVE_FAILURES;
    const finalIntentStatus =
      intentNode?.status ||
      (requireHumanHint ? "blocked" : normalizedOutcome === "verified" ? "done" : normalizedOutcome);

    const result = {
      recorded: true,
      gate_rejected: false,
      fact_id: factId,
      plan_id: afterState.plan_id,
      intent_id: intentId,
      outcome: normalizedOutcome,
      intent_status: finalIntentStatus,
      consecutive_failures: consecutiveFailures,
      require_human_hint: requireHumanHint,
      needs_human_hint: requireHumanHint,
      newly_unlocked: newlyUnlocked,
      ready_count: afterFrontier.total_ready,
      all_done: afterFrontier.all_done,
      handoff_path: handoff.rel_path,
    };

    if (requireHumanHint) {
      result.stop_loss_message = `Circuit breaker tripped: intent "${intentId}" failed ${consecutiveFailures} consecutive times and has been transitioned to "blocked". Pause autopilot and ask the human user for a hint, then resume via ora_record_fact({ intent_id: "${intentId}", status: "hint", summary: "<human hint>" }).`;
    }

    return result;
  });
}
