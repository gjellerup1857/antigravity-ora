/**
 * Ora Feature Decision Graph Engine (`server/feature-store.mjs`)
 *
 * Persists architectural decisions, non-negotiable invariants, rejected alternatives,
 * and code graph anchors in `<workspace>/.agents/feature_graph.json`.
 *
 * Exports:
 *  - FEATURE_GRAPH_VERSION
 *  - VALID_FEATURE_STATUSES
 *  - loadFeatureGraph(workspaceDir)
 *  - loadFeatureGraphStrict(workspaceDir)
 *  - upsertFeatureNode(workspaceDir, payload, codeGraph?)
 *  - findFeaturesByAnchors(featureGraph, nodeIds?, filePaths?, opts?)
 *  - detectStaleAnchors(featureGraph, codeGraph?, opts?)
 */

import path from "node:path";
import {
  atomicWriteJson,
  backupCorruptedFile,
  createCodedError,
  getOraPaths,
  isPlainObject,
  readJsonStrict,
  withFileLock,
} from "./fs-utils.mjs";
import { resolveAnchor } from "./graph-loader.mjs";
import { redactSecrets } from "./redact.mjs";

export const FEATURE_GRAPH_VERSION = 1;
export const VALID_FEATURE_STATUSES = Object.freeze(["planned", "active", "deprecated"]);

const VALID_STATUS_SET = new Set(VALID_FEATURE_STATUSES);
const VALID_MERGE_MODES = new Set(["merge", "replace"]);
export const FEATURE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const KNOWN_NODE_PREFIX_RE =
  /^(function|class|method|module|interface|type|symbol|external|file):/;
const STATUS_PRIORITY = Object.freeze({
  active: 0,
  planned: 1,
  deprecated: 2,
});

function createEmptyGraph() {
  return {
    version: FEATURE_GRAPH_VERSION,
    updated_at: null,
    features: {},
  };
}

function normalizeRelPath(raw) {
  const s = String(raw || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
  return s;
}

function hasUnsafePathTraversal(p) {
  if (!p) return false;
  if (p.includes("\0") || /[\r\n]/.test(p)) return true;
  if (p.startsWith("/") || /^[A-Za-z]:\//.test(p)) return true;
  const parts = p.split("/");
  return parts.includes("..");
}

function validateFeatureId(raw) {
  if (typeof raw !== "string") {
    throw createCodedError("ERR_INVALID_FEATURE_ID", "feature_id must be a non-empty string.");
  }
  const id = raw.trim();
  if (!id || id.length > 120) {
    throw createCodedError(
      "ERR_INVALID_FEATURE_ID",
      "feature_id must be between 1 and 120 characters."
    );
  }
  if (
    UNSAFE_KEYS.has(id) ||
    id.includes("..") ||
    id.includes("/") ||
    id.includes("\\") ||
    id.includes("\0") ||
    !FEATURE_ID_RE.test(id)
  ) {
    throw createCodedError(
      "ERR_INVALID_FEATURE_ID",
      `Invalid feature_id "${id}". Use letters, digits, '.', '_', ':', or '-' without path traversal.`
    );
  }
  return id;
}

/**
 * Normalize and validate an anchor string.
 * Returns { ok: true, anchor, dedupKey } or { ok: false, error }.
 */
function normalizeAnchor(raw) {
  if (typeof raw !== "string") {
    return { ok: false, error: "Anchor must be a non-empty string." };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) {
    return { ok: false, error: "Anchor must be between 1 and 512 characters." };
  }
  if (trimmed.includes("\0") || /[\r\n]/.test(trimmed)) {
    return { ok: false, error: "Anchor cannot contain null bytes or newlines." };
  }

  // file:<relPath>
  if (trimmed.startsWith("file:")) {
    const rel = normalizeRelPath(trimmed.slice(5));
    if (!rel || hasUnsafePathTraversal(rel)) {
      return { ok: false, error: `Unsafe or empty file anchor "${trimmed}".` };
    }
    const normalized = `file:${rel}`;
    return { ok: true, anchor: normalized, dedupKey: normalized };
  }

  // module:<dir>
  if (trimmed.startsWith("module:")) {
    const rawDir = trimmed.slice(7).trim();
    if (rawDir === "__root__" || rawDir === "." || rawDir === "") {
      const normalized = "module:__root__";
      return { ok: true, anchor: normalized, dedupKey: normalized };
    }
    const dir = normalizeRelPath(rawDir);
    if (!dir || hasUnsafePathTraversal(dir)) {
      return { ok: false, error: `Unsafe module anchor "${trimmed}".` };
    }
    const normalized = `module:${dir}`;
    return { ok: true, anchor: normalized, dedupKey: normalized };
  }

  // Typed node IDs: function:..., class:..., method:..., interface:..., type:..., symbol:..., external:...
  const prefixMatch = trimmed.match(KNOWN_NODE_PREFIX_RE);
  if (prefixMatch) {
    const prefix = prefixMatch[0];
    const body = trimmed.slice(prefix.length).replace(/\\/g, "/");
    if (!body) {
      return { ok: false, error: `Empty node anchor "${trimmed}".` };
    }
    // Check path portion before optional second ':' (e.g. function:src/auth.ts:login)
    const colonIdx = body.indexOf(":");
    const pathPart = colonIdx >= 0 ? normalizeRelPath(body.slice(0, colonIdx)) : body;
    if (hasUnsafePathTraversal(pathPart)) {
      return { ok: false, error: `Unsafe node anchor "${trimmed}".` };
    }
    const normalized =
      colonIdx >= 0 ? `${prefix}${pathPart}${body.slice(colonIdx)}` : `${prefix}${body}`;
    return { ok: true, anchor: normalized, dedupKey: normalized };
  }

  // Bare file path or file:symbol shorthand (e.g. "src/auth.ts" or "src/auth.ts:login")
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const rel = normalizeRelPath(trimmed.slice(0, colonIdx));
    const sym = trimmed.slice(colonIdx + 1).trim();
    if (!rel || !sym || hasUnsafePathTraversal(rel)) {
      return { ok: false, error: `Unsafe file:symbol anchor "${trimmed}".` };
    }
    const normalized = `${rel}:${sym}`;
    return { ok: true, anchor: normalized, dedupKey: normalized };
  }

  const rel = normalizeRelPath(trimmed);
  if (!rel || hasUnsafePathTraversal(rel)) {
    return { ok: false, error: `Unsafe path anchor "${trimmed}".` };
  }
  // Canonical dedupKey aligns bare "src/auth.ts" with "file:src/auth.ts"
  return { ok: true, anchor: rel, dedupKey: `file:${rel}` };
}

function textDedupKey(str) {
  return String(str || "")
    .trim()
    .replace(/\s+/g, " ");
}

function sanitizeTextList(items, { redact = true } = {}) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== "string") continue;
    const raw = redact ? redactSecrets(item) : item;
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const key = textDedupKey(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function mergeTextLists(existing, incoming, mode) {
  if (incoming === undefined) return [...existing];
  const cleanIncoming = sanitizeTextList(incoming, { redact: true });
  if (mode === "replace") return cleanIncoming;

  const out = [];
  const seen = new Set();
  for (const item of existing) {
    const key = textDedupKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  for (const item of cleanIncoming) {
    const key = textDedupKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function sanitizeAnchorsList(items, { strict = false } = {}) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const res = normalizeAnchor(raw);
    if (!res.ok) {
      if (strict) {
        throw createCodedError("ERR_INVALID_ANCHOR", res.error, { anchor: raw });
      }
      continue;
    }
    if (seen.has(res.dedupKey)) continue;
    seen.add(res.dedupKey);
    out.push(res.anchor);
  }
  return out;
}

function mergeAnchorsList(existing, incoming, mode) {
  if (incoming === undefined) return [...existing];
  const cleanIncoming = sanitizeAnchorsList(incoming, { strict: true });
  if (mode === "replace") return cleanIncoming;

  const out = [];
  const seen = new Set();
  for (const a of existing) {
    const res = normalizeAnchor(a);
    const key = res.ok ? res.dedupKey : a;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(res.ok ? res.anchor : a);
  }
  for (const a of cleanIncoming) {
    const res = normalizeAnchor(a);
    if (!res.ok || seen.has(res.dedupKey)) continue;
    seen.add(res.dedupKey);
    out.push(res.anchor);
  }
  return out;
}

function normalizeLoadedFeature(idFallback, raw) {
  if (!isPlainObject(raw)) return null;
  const rawId = typeof raw.feature_id === "string" && raw.feature_id.trim() ? raw.feature_id : idFallback;
  let featureId;
  try {
    featureId = validateFeatureId(rawId);
  } catch {
    return null;
  }

  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : featureId;
  const status =
    typeof raw.status === "string" && VALID_STATUS_SET.has(raw.status) ? raw.status : "active";
  const invariants = sanitizeTextList(raw.invariants, { redact: false });
  const rejected_alternatives = sanitizeTextList(raw.rejected_alternatives, { redact: false });
  const code_graph_anchors = sanitizeAnchorsList(raw.code_graph_anchors, { strict: false });
  const specRef =
    typeof raw.spec_ref === "string" && raw.spec_ref.trim() ? raw.spec_ref.trim() : undefined;
  const nowIso = new Date().toISOString();
  const created_at =
    typeof raw.created_at === "string" && raw.created_at.trim() ? raw.created_at.trim() : nowIso;
  const updated_at =
    typeof raw.updated_at === "string" && raw.updated_at.trim() ? raw.updated_at.trim() : created_at;

  const node = {
    feature_id: featureId,
    title,
    status,
    invariants,
    rejected_alternatives,
    code_graph_anchors,
    ...(specRef !== undefined ? { spec_ref: specRef } : {}),
    created_at,
    updated_at,
  };
  return node;
}

function normalizeLoadedGraph(data) {
  const version =
    typeof data?.version === "number" && Number.isInteger(data.version) && data.version > 0
      ? data.version
      : FEATURE_GRAPH_VERSION;
  const updated_at =
    typeof data?.updated_at === "string" && data.updated_at.trim() ? data.updated_at.trim() : null;

  const features = {};
  const rawFeatures = data?.features;

  if (Array.isArray(rawFeatures)) {
    // Backward-compatible support for hand-authored array format
    for (const item of rawFeatures) {
      const node = normalizeLoadedFeature("", item);
      if (node && !UNSAFE_KEYS.has(node.feature_id)) {
        features[node.feature_id] = node;
      }
    }
  } else if (isPlainObject(rawFeatures)) {
    for (const key of Object.keys(rawFeatures)) {
      if (UNSAFE_KEYS.has(key)) continue;
      const node = normalizeLoadedFeature(key, rawFeatures[key]);
      if (node && !UNSAFE_KEYS.has(node.feature_id)) {
        features[node.feature_id] = node;
      }
    }
  }

  return { version, updated_at, features };
}

function buildSortedFeaturesMap(featuresObj) {
  const sorted = {};
  for (const key of Object.keys(featuresObj).sort()) {
    if (UNSAFE_KEYS.has(key)) continue;
    sorted[key] = featuresObj[key];
  }
  return sorted;
}

/**
 * Ensure arbitrary codeGraph input (CodeGraphIndex, simplified Map mock, or raw parsed JSON)
 * satisfies the CodeGraphIndex shape expected by graph-loader's `resolveAnchor`.
 */
function ensureCodeGraphView(codeGraph) {
  if (!codeGraph || typeof codeGraph !== "object") return null;
  if (codeGraph.exists === false) return null;

  // Already a full CodeGraphIndex from graph-loader.mjs
  if (
    codeGraph.nodes instanceof Map &&
    codeGraph.fileIndex instanceof Map &&
    codeGraph.aliasIndex instanceof Map
  ) {
    return codeGraph;
  }

  const nodes = codeGraph.nodes instanceof Map ? codeGraph.nodes : new Map();
  if (Array.isArray(codeGraph.nodes)) {
    for (const n of codeGraph.nodes) {
      if (n && typeof n.id === "string") nodes.set(n.id, n);
    }
  }

  const fileIndex = codeGraph.fileIndex instanceof Map ? codeGraph.fileIndex : new Map();
  const symbolIndex = codeGraph.symbolIndex instanceof Map ? codeGraph.symbolIndex : new Map();
  const aliasIndex = codeGraph.aliasIndex instanceof Map ? codeGraph.aliasIndex : new Map();

  const addAlias = (alias, id) => {
    if (!alias || !id) return;
    let list = aliasIndex.get(alias);
    if (!list) {
      list = [];
      aliasIndex.set(alias, list);
    }
    if (!list.includes(id)) list.push(id);
  };

  for (const [id, n] of nodes.entries()) {
    const file = typeof n?.file === "string" ? normalizeRelPath(n.file) : "";
    if (file) {
      if (!codeGraph.fileIndex) {
        let fList = fileIndex.get(file);
        if (!fList) {
          fList = [];
          fileIndex.set(file, fList);
        }
        if (!fList.includes(id)) fList.push(id);
      }
      if (n.type === "file") {
        addAlias(file, id);
        addAlias(`file:${file}`, id);
      } else if (typeof n?.name === "string" && n.name) {
        addAlias(`${file}:${n.name}`, id);
        if (n.receiver) {
          addAlias(`${file}:${n.receiver}.${n.name}`, id);
          addAlias(`${n.type}:${file}:${n.receiver}.${n.name}`, id);
        } else if (n.type) {
          addAlias(`${n.type}:${file}:${n.name}`, id);
        }
        if (n.module) {
          const nxType = n.type === "interface" || n.type === "type" ? "class" : n.type;
          addAlias(
            `${nxType}:${n.module}.${n.receiver ? `${n.receiver}.` : ""}${n.name}`,
            id
          );
        }
      }
    }
    if (!codeGraph.symbolIndex && typeof n?.name === "string" && n.name && n.type !== "file") {
      const lower = n.name.toLowerCase();
      let sList = symbolIndex.get(lower);
      if (!sList) {
        sList = [];
        symbolIndex.set(lower, sList);
      }
      if (!sList.includes(id)) sList.push(id);
    }
  }

  // Also ensure fileIndex keys are searchable as aliases
  for (const [rel, ids] of fileIndex.entries()) {
    const norm = normalizeRelPath(rel);
    if (!norm) continue;
    for (const id of ids || []) {
      addAlias(norm, id);
      addAlias(`file:${norm}`, id);
    }
  }

  return {
    ...codeGraph,
    nodes,
    fileIndex,
    symbolIndex,
    aliasIndex,
  };
}

function isGraphEmpty(graphView) {
  if (!graphView) return true;
  const nodeCount = graphView.nodes instanceof Map ? graphView.nodes.size : 0;
  const fileCount = graphView.fileIndex instanceof Map ? graphView.fileIndex.size : 0;
  return nodeCount === 0 && fileCount === 0;
}

function extractSymbolTail(anchor) {
  if (typeof anchor !== "string") return "";
  if (anchor.startsWith("file:") || anchor.startsWith("module:")) return "";
  const body = anchor.replace(KNOWN_NODE_PREFIX_RE, "");
  // Prefer text after last ':' (Ora canonical format) or last '.' (code-graph-nexus format)
  const colonIdx = body.lastIndexOf(":");
  const segment = colonIdx >= 0 ? body.slice(colonIdx + 1) : body;
  const dotIdx = segment.lastIndexOf(".");
  const sym = dotIdx >= 0 ? segment.slice(dotIdx + 1) : segment;
  if (!sym || sym.includes("/")) return "";
  return sym.toLowerCase();
}

function deriveModulesFromFiles(fileSet) {
  const modules = new Set();
  for (const rel of fileSet) {
    const norm = normalizeRelPath(rel);
    if (!norm) continue;
    const dir = path.posix.dirname(norm);
    if (!dir || dir === ".") {
      modules.add("module:__root__");
    } else {
      modules.add(`module:${dir}`);
      // Include parent module segments as well when nested
      let parent = path.posix.dirname(dir);
      while (parent && parent !== "." && parent !== "/") {
        modules.add(`module:${parent}`);
        const next = path.posix.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
    }
  }
  return modules;
}

// ──────────────────────────────────────────────────────────────────────────────
// Public API
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Strictly load `.agents/feature_graph.json`, distinguishing missing vs unreadable vs corrupted JSON.
 * @param {string} workspaceDir
 */
export function loadFeatureGraphStrict(workspaceDir) {
  const paths = getOraPaths(workspaceDir);
  const res = readJsonStrict(paths.featureGraphFile, { requireObject: true });

  if (res.status === "not_found") {
    return {
      status: "not_found",
      filePath: paths.featureGraphFile,
      graph: createEmptyGraph(),
      rawText: null,
      error: null,
      errorCode: "ENOENT",
    };
  }

  if (res.status === "unreadable") {
    return {
      status: "unreadable",
      filePath: paths.featureGraphFile,
      graph: createEmptyGraph(),
      rawText: null,
      error: res.error,
      errorCode: res.errorCode,
    };
  }

  if (res.status === "invalid_json") {
    return {
      status: "invalid_json",
      filePath: paths.featureGraphFile,
      graph: createEmptyGraph(),
      rawText: res.rawText,
      error: res.error,
      errorCode: res.errorCode,
    };
  }

  if (
    res.data.features !== undefined &&
    !isPlainObject(res.data.features) &&
    !Array.isArray(res.data.features)
  ) {
    return {
      status: "invalid_json",
      filePath: paths.featureGraphFile,
      graph: createEmptyGraph(),
      rawText: res.rawText,
      error: "'features' field must be an object or array.",
      errorCode: "INVALID_FEATURES_SHAPE",
    };
  }

  return {
    status: "ok",
    filePath: paths.featureGraphFile,
    graph: normalizeLoadedGraph(res.data),
    rawText: res.rawText,
    error: null,
    errorCode: null,
  };
}

/**
 * Safely load `.agents/feature_graph.json` for read paths.
 * Returns an empty graph structure when the file does not exist or is corrupted (logs warning to stderr).
 * @param {string} workspaceDir
 */
export function loadFeatureGraph(workspaceDir) {
  const strict = loadFeatureGraphStrict(workspaceDir);
  if (strict.status === "ok" || strict.status === "not_found") {
    return strict.graph;
  }
  console.error(
    `[ora:feature-store] Unable to load ${strict.filePath} (${strict.status}: ${strict.error}); returning empty graph.`
  );
  return createEmptyGraph();
}

/**
 * Create or update a feature node, validate its anchors against `codeGraph`,
 * and persist `.agents/feature_graph.json` atomically.
 *
 * Default `merge_mode` is `"merge"` (preserves existing invariants/rejected_alternatives/anchors
 * and appends deduplicated new entries) so partial updates never accidentally wipe prior rules.
 * Pass `merge_mode: "replace"` to explicitly overwrite supplied array fields.
 *
 * @param {string} workspaceDir
 * @param {object} payload
 * @param {object | null} [codeGraph]
 */
export function upsertFeatureNode(workspaceDir, payload, codeGraph = null) {
  if (!isPlainObject(payload)) {
    throw createCodedError("ERR_INVALID_FEATURE_PAYLOAD", "Feature payload must be an object.");
  }

  const featureId = validateFeatureId(payload.feature_id);

  const mergeMode = payload.merge_mode === undefined ? "merge" : String(payload.merge_mode);
  if (!VALID_MERGE_MODES.has(mergeMode)) {
    throw createCodedError(
      "ERR_INVALID_MERGE_MODE",
      `Invalid merge_mode "${mergeMode}". Expected "merge" or "replace".`
    );
  }

  if (payload.status !== undefined && !VALID_STATUS_SET.has(payload.status)) {
    throw createCodedError(
      "ERR_INVALID_FEATURE_STATUS",
      `Invalid status "${payload.status}". Expected one of: ${VALID_FEATURE_STATUSES.join(", ")}.`
    );
  }

  if (payload.invariants !== undefined && !Array.isArray(payload.invariants)) {
    throw createCodedError("ERR_INVALID_FEATURE_PAYLOAD", "invariants must be an array of strings.");
  }
  if (
    payload.rejected_alternatives !== undefined &&
    !Array.isArray(payload.rejected_alternatives)
  ) {
    throw createCodedError(
      "ERR_INVALID_FEATURE_PAYLOAD",
      "rejected_alternatives must be an array of strings."
    );
  }
  if (payload.code_graph_anchors !== undefined && !Array.isArray(payload.code_graph_anchors)) {
    throw createCodedError(
      "ERR_INVALID_FEATURE_PAYLOAD",
      "code_graph_anchors must be an array of strings."
    );
  }

  // Eagerly validate incoming anchors before acquiring lock
  if (payload.code_graph_anchors !== undefined) {
    sanitizeAnchorsList(payload.code_graph_anchors, { strict: true });
  }

  const paths = getOraPaths(workspaceDir);
  const lockPath = path.join(paths.runtimeDir, "locks", "feature_graph.lock");

  const { action, feature } = withFileLock(
    lockPath,
    () => {
      const before = loadFeatureGraphStrict(workspaceDir);
      if (before.status === "unreadable") {
        throw createCodedError(
          "FEATURE_GRAPH_UNREADABLE",
          `Cannot read "${before.filePath}" (${before.errorCode}: ${before.error}). Refusing to overwrite.`,
          { filePath: before.filePath, causeCode: before.errorCode }
        );
      }
      if (before.status === "invalid_json") {
        const backupPath = backupCorruptedFile(
          paths.runtimeDir,
          before.filePath,
          before.rawText || "",
          "corrupted"
        );
        throw createCodedError(
          "FEATURE_GRAPH_CORRUPTED",
          `Feature graph "${before.filePath}" contains invalid JSON (${before.error}). Original file preserved${
            backupPath ? ` (backup saved at ${backupPath})` : ""
          }. Fix syntax before saving.`,
          { filePath: before.filePath, backupPath }
        );
      }

      const graph = before.graph;
      const existing = Object.prototype.hasOwnProperty.call(graph.features, featureId)
        ? graph.features[featureId]
        : null;
      const nowIso = new Date().toISOString();

      let title;
      if (typeof payload.title === "string" && payload.title.trim()) {
        title = redactSecrets(payload.title.trim()).slice(0, 200);
      } else if (existing?.title) {
        title = existing.title;
      } else {
        throw createCodedError(
          "ERR_INVALID_FEATURE_PAYLOAD",
          "title is required when creating a new feature node."
        );
      }

      const status = payload.status ?? existing?.status ?? "active";
      const invariants = mergeTextLists(existing?.invariants || [], payload.invariants, mergeMode);
      const rejected_alternatives = mergeTextLists(
        existing?.rejected_alternatives || [],
        payload.rejected_alternatives,
        mergeMode
      );
      const code_graph_anchors = mergeAnchorsList(
        existing?.code_graph_anchors || [],
        payload.code_graph_anchors,
        mergeMode
      );

      let specRef = existing?.spec_ref;
      if (payload.spec_ref === null || payload.spec_ref === "") {
        specRef = undefined;
      } else if (typeof payload.spec_ref === "string" && payload.spec_ref.trim()) {
        specRef = redactSecrets(payload.spec_ref.trim()).slice(0, 300);
      }

      const nextFeature = {
        feature_id: featureId,
        title,
        status,
        invariants,
        rejected_alternatives,
        code_graph_anchors,
        ...(specRef !== undefined ? { spec_ref: specRef } : {}),
        created_at: existing?.created_at || nowIso,
        updated_at: nowIso,
      };

      const nextFeatures = { ...graph.features, [featureId]: nextFeature };
      const nextDoc = {
        version: FEATURE_GRAPH_VERSION,
        updated_at: nowIso,
        features: buildSortedFeaturesMap(nextFeatures),
      };

      atomicWriteJson(paths.featureGraphFile, nextDoc);

      return {
        action: existing ? "updated" : "created",
        feature: nextFeature,
      };
    },
    { timeoutMs: 1500, staleMs: 10_000 }
  );

  // Validate anchors against provided codeGraph (never silently claim all valid when graph is absent)
  const graphView = ensureCodeGraphView(codeGraph);
  const anchors = feature.code_graph_anchors;
  const validated_anchors = [];
  const missing_anchors = [];
  let code_graph_status = "loaded";
  let warning;

  if (!graphView) {
    code_graph_status = "missing";
    missing_anchors.push(...anchors);
    if (anchors.length > 0) {
      warning =
        "Code graph (.agents/code_graph.json) is not built yet; anchors were saved unverified. Run ora_sync_code_graph first.";
    }
  } else if (isGraphEmpty(graphView)) {
    code_graph_status = "empty";
    missing_anchors.push(...anchors);
    if (anchors.length > 0) {
      warning =
        "Code graph is empty; anchors could not be verified. Run ora_sync_code_graph to index workspace files.";
    }
  } else {
    for (const anchor of anchors) {
      const resolved = resolveAnchor(graphView, anchor);
      if (resolved && resolved.valid) {
        validated_anchors.push(anchor);
      } else {
        missing_anchors.push(anchor);
      }
    }
  }

  return {
    saved: true,
    action,
    feature_id: featureId,
    feature,
    validated_anchors,
    missing_anchors,
    code_graph_status,
    ...(warning ? { warning } : {}),
  };
}

/**
 * Reverse-lookup active/planned features bound to any of the k-hop matched nodeIds or filePaths.
 * Supports optional `opts.codeGraph` to expand cross-format aliases (e.g., code-graph-nexus <-> Ora IDs).
 *
 * @param {object | null} featureGraph
 * @param {Iterable<string>} [nodeIds]
 * @param {Iterable<string>} [filePaths]
 * @param {{ includePlanned?: boolean, includeDeprecated?: boolean, codeGraph?: object | null }} [opts]
 */
export function findFeaturesByAnchors(featureGraph, nodeIds = [], filePaths = [], opts = {}) {
  const empty = {
    invariants: [],
    rejected_alternatives: [],
    matched_features: [],
  };
  if (!featureGraph || typeof featureGraph !== "object") return empty;

  const featuresObj = isPlainObject(featureGraph.features) ? featureGraph.features : {};
  const featureKeys = Object.keys(featuresObj);
  if (featureKeys.length === 0) return empty;

  const includePlanned = opts.includePlanned !== false;
  const includeDeprecated = Boolean(opts.includeDeprecated);
  const graphView = ensureCodeGraphView(opts.codeGraph);

  const nodeIdSet = new Set();
  const filePathSet = new Set();
  const moduleSet = new Set();

  for (const id of nodeIds || []) {
    if (typeof id !== "string" || !id.trim()) continue;
    const trimmed = id.trim();
    nodeIdSet.add(trimmed);
    if (trimmed.startsWith("file:")) {
      const rel = normalizeRelPath(trimmed.slice(5));
      if (rel) filePathSet.add(rel);
    } else if (trimmed.startsWith("module:")) {
      moduleSet.add(trimmed);
    }
    if (graphView?.nodes instanceof Map) {
      const node = graphView.nodes.get(trimmed);
      if (node) {
        if (typeof node.file === "string" && node.file.trim()) {
          filePathSet.add(normalizeRelPath(node.file));
        }
        if (typeof node.module === "string" && node.module.trim()) {
          moduleSet.add(`module:${node.module.trim()}`);
        }
      }
    }
  }

  for (const fp of filePaths || []) {
    if (typeof fp !== "string" || !fp.trim()) continue;
    const stripped = fp.trim().startsWith("file:") ? fp.trim().slice(5) : fp.trim();
    const rel = normalizeRelPath(stripped);
    if (rel) {
      filePathSet.add(rel);
      nodeIdSet.add(`file:${rel}`);
    }
  }

  for (const mod of deriveModulesFromFiles(filePathSet)) {
    moduleSet.add(mod);
  }

  if (nodeIdSet.size === 0 && filePathSet.size === 0 && moduleSet.size === 0) {
    return empty;
  }

  const matched = [];

  for (const key of featureKeys) {
    if (UNSAFE_KEYS.has(key)) continue;
    const feat = featuresObj[key];
    if (!isPlainObject(feat)) continue;

    const status = VALID_STATUS_SET.has(feat.status) ? feat.status : "active";
    if (status === "deprecated" && !includeDeprecated) continue;
    if (status === "planned" && !includePlanned) continue;

    const anchors = Array.isArray(feat.code_graph_anchors) ? feat.code_graph_anchors : [];
    const matchedAnchors = [];

    for (const rawAnchor of anchors) {
      if (typeof rawAnchor !== "string" || !rawAnchor.trim()) continue;
      const anchor = rawAnchor.trim();
      let isHit = false;

      // Direct node ID match
      if (nodeIdSet.has(anchor)) {
        isHit = true;
      }

      // Module anchor match (e.g. module:src/auth)
      if (!isHit && anchor.startsWith("module:") && moduleSet.has(anchor)) {
        isHit = true;
      }

      // File anchor match ("file:src/auth.ts" or bare "src/auth.ts")
      if (!isHit) {
        if (anchor.startsWith("file:")) {
          const rel = normalizeRelPath(anchor.slice(5));
          if (rel && filePathSet.has(rel)) isHit = true;
        } else if (!KNOWN_NODE_PREFIX_RE.test(anchor) && !anchor.includes(":")) {
          const rel = normalizeRelPath(anchor);
          if (rel && filePathSet.has(rel)) isHit = true;
        }
      }

      // Alias expansion via codeGraph when provided (bridges code-graph-nexus <-> Ora canonical IDs)
      if (!isHit && graphView) {
        const resolved = resolveAnchor(graphView, anchor);
        if (resolved && resolved.valid) {
          if (
            Array.isArray(resolved.canonical_ids) &&
            resolved.canonical_ids.some((cid) => nodeIdSet.has(cid))
          ) {
            isHit = true;
          } else if (
            Array.isArray(resolved.files) &&
            resolved.files.some((f) => filePathSet.has(normalizeRelPath(f)))
          ) {
            isHit = true;
          }
        }
      }

      if (isHit) {
        matchedAnchors.push(anchor);
      }
    }

    if (matchedAnchors.length > 0) {
      matched.push({
        feature_id: feat.feature_id || key,
        title: feat.title || feat.feature_id || key,
        status,
        ...(feat.spec_ref ? { spec_ref: feat.spec_ref } : {}),
        matched_anchors: matchedAnchors,
        invariants: Array.isArray(feat.invariants) ? feat.invariants : [],
        rejected_alternatives: Array.isArray(feat.rejected_alternatives)
          ? feat.rejected_alternatives
          : [],
      });
    }
  }

  // Deterministic ordering: active > planned > deprecated, then more matched anchors, then feature_id ASC
  matched.sort((a, b) => {
    const pDiff = (STATUS_PRIORITY[a.status] ?? 9) - (STATUS_PRIORITY[b.status] ?? 9);
    if (pDiff !== 0) return pDiff;
    const cDiff = b.matched_anchors.length - a.matched_anchors.length;
    if (cDiff !== 0) return cDiff;
    return a.feature_id.localeCompare(b.feature_id);
  });

  const invariants = [];
  const rejected_alternatives = [];
  const seenInv = new Set();
  const seenRej = new Set();

  for (const m of matched) {
    for (const inv of m.invariants) {
      const k = textDedupKey(inv);
      if (!k || seenInv.has(k)) continue;
      seenInv.add(k);
      invariants.push({
        feature_id: m.feature_id,
        title: m.title,
        status: m.status,
        text: inv,
      });
    }
    for (const rej of m.rejected_alternatives) {
      const k = textDedupKey(rej);
      if (!k || seenRej.has(k)) continue;
      seenRej.add(k);
      rejected_alternatives.push({
        feature_id: m.feature_id,
        title: m.title,
        status: m.status,
        text: rej,
      });
    }
  }

  const matched_features = matched.map(({ invariants: _i, rejected_alternatives: _r, ...rest }) => rest);

  return {
    invariants,
    rejected_alternatives,
    matched_features,
  };
}

/**
 * Scan all feature anchors against `codeGraph` and report stale/missing entries
 * for `ora_sync_code_graph`.
 *
 * @param {object | null} featureGraph
 * @param {object | null} codeGraph
 * @param {{ includeDeprecated?: boolean }} [opts]
 * @returns {Array<{ feature_id: string, title: string, status: string, anchor: string, reason: string, hint?: string }>}
 */
export function detectStaleAnchors(featureGraph, codeGraph = null, opts = {}) {
  if (!featureGraph || typeof featureGraph !== "object") return [];
  const featuresObj = isPlainObject(featureGraph.features) ? featureGraph.features : {};
  const includeDeprecated = Boolean(opts.includeDeprecated);
  const graphView = ensureCodeGraphView(codeGraph);

  const stale = [];
  const sortedIds = Object.keys(featuresObj).sort();

  for (const key of sortedIds) {
    if (UNSAFE_KEYS.has(key)) continue;
    const feat = featuresObj[key];
    if (!isPlainObject(feat)) continue;

    const status = VALID_STATUS_SET.has(feat.status) ? feat.status : "active";
    if (status === "deprecated" && !includeDeprecated) continue;

    const featureId = feat.feature_id || key;
    const title = feat.title || featureId;
    const anchors = Array.isArray(feat.code_graph_anchors) ? [...feat.code_graph_anchors].sort() : [];

    for (const anchor of anchors) {
      const check = normalizeAnchor(anchor);
      if (!check.ok) {
        stale.push({
          feature_id: featureId,
          title,
          status,
          anchor: String(anchor ?? ""),
          reason: "invalid_anchor_format",
        });
        continue;
      }

      if (!graphView) {
        stale.push({
          feature_id: featureId,
          title,
          status,
          anchor,
          reason: "code_graph_missing",
        });
        continue;
      }

      const resolved = resolveAnchor(graphView, anchor);
      if (resolved && resolved.valid) {
        continue;
      }

      const reason = resolved?.reason || "symbol_not_found";
      let hint;

      // Best-effort relocation hint via symbolIndex when a symbol moved to another file/module
      if (graphView.symbolIndex instanceof Map && reason !== "file_not_found") {
        const symTail = extractSymbolTail(anchor);
        if (symTail) {
          const candidates = (graphView.symbolIndex.get(symTail) || []).filter(
            (cid) => cid !== anchor
          );
          if (candidates.length > 0) {
            hint = `Symbol may have moved; candidates: ${candidates.slice(0, 3).join(", ")}`;
          }
        }
      }

      stale.push({
        feature_id: featureId,
        title,
        status,
        anchor,
        reason,
        ...(hint ? { hint } : {}),
      });
    }
  }

  return stale;
}
