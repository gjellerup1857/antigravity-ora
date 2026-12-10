/**
 * Ora Code Asset Graph Engine (`server/graph-loader.mjs`)
 *
 * Zero external dependencies — Node >= 18 ESM builtins + `./fs-utils.mjs` only.
 * Bidirectional superset of `code-graph-nexus` `.agents/code_graph.json`:
 * - Reads both `code-graph-nexus` (`meta`/`nodes`/`links`/`line`/`inherits`) and Ora graphs.
 * - Writes `code-graph-nexus`-compatible JSON enriched with `version`, `file_mtimes`,
 *   `file_sizes`, `file:` nodes, `start_line`/`end_line`, and collision-free file-scoped IDs.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_IGNORE_DIRS,
  atomicWriteJson,
  createCodedError,
  getOraPaths,
  toPosixRelPath,
  withFileLockAsync,
} from "./fs-utils.mjs";

const GRAPH_VERSION = 1;
const ORA_GENERATOR = "ora-graph-scanner v1";
const MAX_GRAPH_JSON_BYTES = 50 * 1024 * 1024; // 50 MiB OOM guard
const MAX_CACHED_WORKSPACES = 8;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024; // 1 MiB per source file
const DEFAULT_MAX_FILES = 5000;
const READ_CONCURRENCY = 16;

const EXTRA_EXCLUDE_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".agents",
  ".gemini",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  "coverage",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".idea",
  ".vscode",
]);

const EXT_TO_LANG = Object.freeze({
  ".ts": "ts",
  ".tsx": "ts",
  ".js": "js",
  ".jsx": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".go": "go",
  ".py": "python",
});

const JS_RESOLVE_EXTS = [".ts", ".tsx", ".mjs", ".js", ".jsx", ".cjs"];

const EDGE_PRIORITY = Object.freeze({
  calls: 0,
  inherits: 1,
  imports: 2,
  contains: 3,
});

const NODE_TYPE_PRIORITY = Object.freeze({
  function: 0,
  method: 1,
  class: 2,
  interface: 3,
  type: 4,
  file: 5,
  module: 6,
  external: 7,
});

const KNOWN_ANCHOR_PREFIXES = [
  "function:",
  "class:",
  "method:",
  "interface:",
  "type:",
  "module:",
  "file:",
  "external:",
  "symbol:",
];

const CALL_NOISE_NAMES = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "catch",
  "finally",
  "with",
  "return",
  "throw",
  "new",
  "typeof",
  "instanceof",
  "delete",
  "void",
  "await",
  "yield",
  "super",
  "this",
  "self",
  "cls",
  "require",
  "import",
  "export",
  "function",
  "class",
  "def",
  "func",
  "go",
  "defer",
  "select",
  "range",
  "len",
  "cap",
  "make",
  "append",
  "copy",
  "close",
  "panic",
  "recover",
  "complex",
  "real",
  "imag",
  "min",
  "max",
  "clear",
  "print",
  "println",
  "enumerate",
  "isinstance",
  "issubclass",
  "getattr",
  "setattr",
  "hasattr",
  "delattr",
  "str",
  "int",
  "float",
  "bool",
  "bytes",
  "list",
  "dict",
  "set",
  "tuple",
  "frozenset",
  "object",
  "type",
  "zip",
  "sorted",
  "reversed",
  "sum",
  "any",
  "all",
  "abs",
  "round",
  "open",
  "format",
  "repr",
  "id",
  "hash",
  "iter",
  "next",
  "callable",
  "console",
  "Math",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "Promise",
  "JSON",
  "Date",
  "RegExp",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Symbol",
  "BigInt",
  "Buffer",
  "URL",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
]);

const GENERIC_METHOD_NOISE = new Set([
  "get",
  "set",
  "has",
  "add",
  "delete",
  "clear",
  "push",
  "pop",
  "shift",
  "unshift",
  "slice",
  "splice",
  "concat",
  "join",
  "split",
  "trim",
  "trimStart",
  "trimEnd",
  "replace",
  "replaceAll",
  "match",
  "matchAll",
  "search",
  "test",
  "exec",
  "map",
  "filter",
  "reduce",
  "forEach",
  "some",
  "every",
  "find",
  "findIndex",
  "includes",
  "indexOf",
  "lastIndexOf",
  "startsWith",
  "endsWith",
  "toLowerCase",
  "toUpperCase",
  "toString",
  "valueOf",
  "keys",
  "values",
  "entries",
  "sort",
  "reverse",
  "flat",
  "flatMap",
  "then",
  "catch",
  "finally",
  "log",
  "warn",
  "error",
  "info",
  "debug",
  "trace",
  "parse",
  "stringify",
  "read",
  "write",
  "close",
  "open",
  "end",
  "on",
  "off",
  "emit",
  "once",
  "format",
  "append",
  "extend",
  "update",
  "items",
  "strip",
  "lstrip",
  "rstrip",
  "lower",
  "upper",
  "startswith",
  "endswith",
]);

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "yield",
  "await",
  "delete",
  "else",
  "do",
]);

/** @type {Map<string, { fingerprint: string, graph: any }>} */
const graphCache = new Map();

// ═══════════════════════════════════════════════════════════════════════════
// Public Utilities: Token Estimation & Path Normalization
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Deterministic mixed ASCII/CJK token estimator (zero dependencies).
 * ASCII code/JSON ~3.5 chars/token, non-ASCII/CJK ~1.2 chars/token (conservative).
 * @param {unknown} value
 * @returns {number}
 */
export function estimateTokens(value) {
  if (value === null || value === undefined) return 0;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 3.5 + nonAscii / 1.2);
}

/**
 * Normalize a relative file path to POSIX format without leading `./` or redundant slashes.
 * @param {string} rawPath
 * @param {string} [workspaceAbs]
 * @returns {string}
 */
function normalizeRelPath(rawPath, workspaceAbs) {
  if (typeof rawPath !== "string") return "";
  let p = rawPath.trim().replaceAll("\\", "/");
  if (!p) return "";
  if (workspaceAbs && path.isAbsolute(rawPath)) {
    const rel = toPosixRelPath(workspaceAbs, rawPath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      p = rel;
    }
  }
  p = p.replace(/\/+/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function moduleOfRel(relPath) {
  const dir = path.posix.dirname(relPath);
  return !dir || dir === "." ? "__root__" : dir;
}

function normalizeEdgeType(rawType) {
  if (typeof rawType !== "string") return "calls";
  const t = rawType.trim().toLowerCase();
  if (t === "extends" || t === "implements" || t === "inherits") return "inherits";
  if (t === "contains" || t === "imports" || t === "calls") return t;
  return t || "calls";
}

function addToMapArray(map, key, value) {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  if (!arr.includes(value)) arr.push(value);
}

function isExcludedDirName(name) {
  return DEFAULT_IGNORE_DIRS.has(name) || EXTRA_EXCLUDE_DIRS.has(name);
}

// ═══════════════════════════════════════════════════════════════════════════
// Graph Indexing & Cache (`loadCodeGraph`, `invalidateGraphCache`)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Invalidate in-memory graph cache for a specific workspace or all workspaces.
 * @param {string} [workspaceDir]
 */
export function invalidateGraphCache(workspaceDir) {
  if (!workspaceDir) {
    graphCache.clear();
    return;
  }
  graphCache.delete(path.resolve(workspaceDir));
}

function setCachedGraph(wsAbs, fingerprint, graph) {
  if (graphCache.has(wsAbs)) {
    graphCache.delete(wsAbs);
  } else if (graphCache.size >= MAX_CACHED_WORKSPACES) {
    const oldestKey = graphCache.keys().next().value;
    if (oldestKey !== undefined) graphCache.delete(oldestKey);
  }
  graphCache.set(wsAbs, { fingerprint, graph });
}

function buildCodeGraphIndex(raw, wsAbs, sourcePath) {
  const nodes = new Map();
  const outEdges = new Map();
  const inEdges = new Map();
  const fileIndex = new Map();
  const symbolIndex = new Map();
  const aliasIndex = new Map();

  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  for (const rn of rawNodes) {
    if (!rn || typeof rn !== "object" || typeof rn.id !== "string" || !rn.id.trim()) {
      continue;
    }
    const id = rn.id.trim();
    const type = typeof rn.type === "string" && rn.type ? rn.type : "function";
    const file = typeof rn.file === "string" && rn.file ? normalizeRelPath(rn.file, wsAbs) : undefined;
    const mod =
      typeof rn.module === "string" && rn.module
        ? rn.module.replaceAll("\\", "/")
        : file
          ? moduleOfRel(file)
          : undefined;
    const startLine = Number.isInteger(rn.start_line)
      ? rn.start_line
      : Number.isInteger(rn.line)
        ? rn.line
        : 0;
    const endLine = Number.isInteger(rn.end_line) && rn.end_line >= startLine ? rn.end_line : startLine;
    const name =
      typeof rn.name === "string" && rn.name
        ? rn.name
        : file
          ? path.posix.basename(file)
          : id;

    const node = {
      id,
      type,
      name,
      qualname: typeof rn.qualname === "string" ? rn.qualname : id,
      module: mod,
      file,
      line: startLine || undefined,
      start_line: startLine || undefined,
      end_line: endLine || undefined,
      kind: typeof rn.kind === "string" ? rn.kind : undefined,
      receiver: typeof rn.receiver === "string" && rn.receiver ? rn.receiver : undefined,
      exported: typeof rn.exported === "boolean" ? rn.exported : undefined,
      lang: typeof rn.lang === "string" ? rn.lang : undefined,
      loc: Number.isInteger(rn.loc) ? rn.loc : undefined,
      is_package: rn.is_package === true ? true : undefined,
      bases: Array.isArray(rn.bases) ? rn.bases.filter((b) => typeof b === "string") : undefined,
      args: Array.isArray(rn.args) ? rn.args.filter((a) => typeof a === "string") : undefined,
      doc: typeof rn.doc === "string" && rn.doc ? rn.doc : undefined,
    };

    nodes.set(id, node);

    if (file) {
      addToMapArray(fileIndex, file, id);
    }
    if (name && type !== "external") {
      addToMapArray(symbolIndex, name.toLowerCase(), id);
    }

    // Build cross-format aliasIndex (bidirectional compatibility with code-graph-nexus)
    if (type === "file" && file) {
      addToMapArray(aliasIndex, file, id);
      addToMapArray(aliasIndex, `file:${file}`, id);
    } else if (type === "module" && mod) {
      addToMapArray(aliasIndex, `module:${mod}`, id);
    } else if (file) {
      addToMapArray(aliasIndex, `${file}:${name}`, id);
      const qualSym = node.receiver ? `${node.receiver}.${name}` : name;
      if (node.receiver) {
        addToMapArray(aliasIndex, `${file}:${qualSym}`, id);
        addToMapArray(aliasIndex, `${type}:${file}:${qualSym}`, id);
      } else {
        addToMapArray(aliasIndex, `${type}:${file}:${name}`, id);
      }
      if (mod) {
        const nxType = type === "interface" || type === "type" ? "class" : type;
        addToMapArray(aliasIndex, `${nxType}:${mod}.${qualSym}`, id);
      }
    }
    if (node.qualname && node.qualname !== id) {
      addToMapArray(aliasIndex, node.qualname, id);
    }
  }

  // Deterministic ordering inside fileIndex: file node first, then by start_line, then id
  for (const [fPath, ids] of fileIndex.entries()) {
    ids.sort((a, b) => {
      const na = nodes.get(a);
      const nb = nodes.get(b);
      if (na?.type === "file" && nb?.type !== "file") return -1;
      if (nb?.type === "file" && na?.type !== "file") return 1;
      const la = na?.start_line ?? 0;
      const lb = nb?.start_line ?? 0;
      if (la !== lb) return la - lb;
      return a.localeCompare(b);
    });
    fileIndex.set(fPath, ids);
  }

  // Deterministic ordering inside symbolIndex
  for (const [sym, ids] of symbolIndex.entries()) {
    ids.sort((a, b) => {
      const pa = NODE_TYPE_PRIORITY[nodes.get(a)?.type] ?? 9;
      const pb = NODE_TYPE_PRIORITY[nodes.get(b)?.type] ?? 9;
      if (pa !== pb) return pa - pb;
      return a.localeCompare(b);
    });
    symbolIndex.set(sym, ids);
  }

  // Edges: support both `links` (code-graph-nexus) and `edges`
  const rawLinks = Array.isArray(raw.links)
    ? raw.links
    : Array.isArray(raw.edges)
      ? raw.edges
      : [];
  const edgeSeen = new Set();
  let edgeCount = 0;

  for (const rl of rawLinks) {
    if (!rl || typeof rl !== "object") continue;
    const source = typeof rl.source === "string" ? rl.source : typeof rl.from === "string" ? rl.from : "";
    const target = typeof rl.target === "string" ? rl.target : typeof rl.to === "string" ? rl.to : "";
    if (!source || !target || source === target) continue;
    if (!nodes.has(source) || !nodes.has(target)) continue;
    const type = normalizeEdgeType(rl.type);
    const dedupKey = `${source}\0${target}\0${type}`;
    if (edgeSeen.has(dedupKey)) continue;
    edgeSeen.add(dedupKey);

    const edge = { source, target, type };
    let outArr = outEdges.get(source);
    if (!outArr) {
      outArr = [];
      outEdges.set(source, outArr);
    }
    outArr.push(edge);

    let inArr = inEdges.get(target);
    if (!inArr) {
      inArr = [];
      inEdges.set(target, inArr);
    }
    inArr.push(edge);
    edgeCount++;
  }

  // Deterministic ordering for adjacency lists
  for (const arr of outEdges.values()) {
    arr.sort((a, b) => {
      const pa = EDGE_PRIORITY[a.type] ?? 9;
      const pb = EDGE_PRIORITY[b.type] ?? 9;
      if (pa !== pb) return pa - pb;
      return a.target.localeCompare(b.target);
    });
  }
  for (const arr of inEdges.values()) {
    arr.sort((a, b) => {
      const pa = EDGE_PRIORITY[a.type] ?? 9;
      const pb = EDGE_PRIORITY[b.type] ?? 9;
      if (pa !== pb) return pa - pb;
      return a.source.localeCompare(b.source);
    });
  }

  const fileMtimes = new Map();
  if (raw.file_mtimes && typeof raw.file_mtimes === "object" && !Array.isArray(raw.file_mtimes)) {
    for (const [k, v] of Object.entries(raw.file_mtimes)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        fileMtimes.set(normalizeRelPath(k, wsAbs), v);
      }
    }
  }

  const fileSizes = new Map();
  if (raw.file_sizes && typeof raw.file_sizes === "object" && !Array.isArray(raw.file_sizes)) {
    for (const [k, v] of Object.entries(raw.file_sizes)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        fileSizes.set(normalizeRelPath(k, wsAbs), v);
      }
    }
  }

  const meta = raw.meta && typeof raw.meta === "object" ? raw.meta : {};
  const generator = typeof meta.generator === "string" ? meta.generator : null;
  const generatedAt =
    typeof raw.generated_at === "string"
      ? raw.generated_at
      : typeof meta.generated_at === "string"
        ? meta.generated_at
        : null;
  const version = typeof raw.version === "number" ? raw.version : 0;

  return {
    exists: true,
    workspaceDir: wsAbs,
    sourcePath,
    generator,
    version,
    generatedAt,
    meta,
    fileMtimes,
    fileSizes,
    nodes,
    outEdges,
    inEdges,
    fileIndex,
    symbolIndex,
    aliasIndex,
    stats: {
      files: fileIndex.size,
      nodes: nodes.size,
      edges: edgeCount,
    },
  };
}

/**
 * Load `.agents/code_graph.json` into memory and build 5+1 indices with mtime/size/ino LRU cache.
 * - Returns `null` when `.agents/code_graph.json` does not exist (`ENOENT`).
 * - Throws Error with `err.code = "GRAPH_CORRUPTED"` when file is oversized, unreadable, or malformed JSON.
 * @param {string} workspaceDir
 * @returns {ReturnType<typeof buildCodeGraphIndex> | null}
 */
export function loadCodeGraph(workspaceDir) {
  if (!workspaceDir || typeof workspaceDir !== "string") {
    return null;
  }
  const wsAbs = path.resolve(workspaceDir);
  const { codeGraphFile } = getOraPaths(wsAbs);

  let stat;
  try {
    stat = fs.statSync(codeGraphFile);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      graphCache.delete(wsAbs);
      return null;
    }
    console.error(`[ora:graph-loader] Failed to stat ${codeGraphFile}: ${err?.message || err}`);
    graphCache.delete(wsAbs);
    throw createCodedError(
      "GRAPH_CORRUPTED",
      `Unable to access code graph file: ${err?.message || String(err)}`,
      { path: codeGraphFile }
    );
  }

  if (!stat.isFile()) {
    graphCache.delete(wsAbs);
    throw createCodedError("GRAPH_CORRUPTED", `Code graph path is not a regular file: ${codeGraphFile}`, {
      path: codeGraphFile,
    });
  }

  if (stat.size > MAX_GRAPH_JSON_BYTES) {
    graphCache.delete(wsAbs);
    console.error(
      `[ora:graph-loader] Refusing to parse oversized code_graph.json (${stat.size} bytes > ${MAX_GRAPH_JSON_BYTES})`
    );
    throw createCodedError(
      "GRAPH_CORRUPTED",
      `GRAPH_TOO_LARGE: code_graph.json exceeds ${MAX_GRAPH_JSON_BYTES} bytes (${stat.size} bytes)`,
      { path: codeGraphFile, size: stat.size }
    );
  }

  const fingerprint = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  const cached = graphCache.get(wsAbs);
  if (cached && cached.fingerprint === fingerprint) {
    // Refresh LRU position
    graphCache.delete(wsAbs);
    graphCache.set(wsAbs, cached);
    return cached.graph;
  }

  let rawText;
  try {
    rawText = fs.readFileSync(codeGraphFile, "utf8");
  } catch (err) {
    graphCache.delete(wsAbs);
    console.error(`[ora:graph-loader] Failed to read ${codeGraphFile}: ${err?.message || err}`);
    throw createCodedError(
      "GRAPH_CORRUPTED",
      `Failed to read code_graph.json: ${err?.message || String(err)}`,
      { path: codeGraphFile }
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    graphCache.delete(wsAbs);
    console.error(`[ora:graph-loader] Malformed JSON in ${codeGraphFile}: ${err?.message || err}`);
    throw createCodedError(
      "GRAPH_CORRUPTED",
      `Malformed JSON in .agents/code_graph.json: ${err?.message || String(err)}`,
      { path: codeGraphFile }
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.nodes)) {
    graphCache.delete(wsAbs);
    console.error(`[ora:graph-loader] Invalid graph schema in ${codeGraphFile}: missing nodes array`);
    throw createCodedError(
      "GRAPH_CORRUPTED",
      "Invalid .agents/code_graph.json schema: root must be an object containing a 'nodes' array",
      { path: codeGraphFile }
    );
  }

  const indexed = buildCodeGraphIndex(parsed, wsAbs, codeGraphFile);
  setCachedGraph(wsAbs, fingerprint, indexed);
  return indexed;
}

/**
 * Fast freshness check for hooks (`session-boot.mjs`) or callers.
 * Checks recorded `file_mtimes` against disk mtimes with an upper bound on stat calls.
 * @param {string} workspaceDir
 * @param {number} [maxCheckFiles=200]
 */
export function checkGraphFreshness(workspaceDir, maxCheckFiles = 200) {
  const wsAbs = path.resolve(workspaceDir);
  let graph;
  try {
    graph = loadCodeGraph(wsAbs);
  } catch (err) {
    return {
      exists: true,
      stale: true,
      stale_count: 0,
      checked_files: 0,
      reason: err?.code || "GRAPH_CORRUPTED",
    };
  }
  if (!graph) {
    return {
      exists: false,
      stale: true,
      stale_count: 0,
      checked_files: 0,
      reason: "graph_missing",
    };
  }

  let staleCount = 0;
  let checked = 0;
  const limit = Math.max(1, maxCheckFiles);

  if (graph.fileMtimes.size > 0) {
    for (const [rel, recordedMtime] of graph.fileMtimes.entries()) {
      if (checked >= limit) break;
      checked++;
      const abs = path.join(wsAbs, rel);
      try {
        const st = fs.statSync(abs);
        const recSize = graph.fileSizes.get(rel);
        if (Math.trunc(st.mtimeMs) !== recordedMtime || (recSize !== undefined && st.size !== recSize)) {
          staleCount++;
        }
      } catch {
        staleCount++;
      }
    }
    return {
      exists: true,
      stale: staleCount > 0,
      stale_count: staleCount,
      checked_files: checked,
      reason: staleCount > 0 ? "files_modified" : "fresh",
    };
  }

  // Fallback for external `code-graph-nexus` graph without `file_mtimes`: compare against `generatedAt`
  const genMs = graph.generatedAt ? Date.parse(graph.generatedAt) : 0;
  for (const rel of graph.fileIndex.keys()) {
    if (checked >= limit) break;
    checked++;
    try {
      const st = fs.statSync(path.join(wsAbs, rel));
      if (!genMs || st.mtimeMs > genMs + 1000) staleCount++;
    } catch {
      staleCount++;
    }
  }
  return {
    exists: true,
    stale: staleCount > 0,
    stale_count: staleCount,
    checked_files: checked,
    reason: staleCount > 0 ? "files_modified" : "fresh",
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Lightweight Zero-Dependency Glob Matcher (Linear Regex, ReDoS-Free)
// ═══════════════════════════════════════════════════════════════════════════

function expandSingleLevelBraces(pattern) {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  const close = pattern.indexOf("}", open + 1);
  if (close === -1) return [pattern];
  const inner = pattern.slice(open + 1, close);
  if (inner.includes("{") || inner.includes("}")) return [pattern];
  const parts = inner.split(",");
  if (parts.length <= 1 || parts.length > 32) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  return parts.map((p) => prefix + p + suffix);
}

function globSegmentToRegexSource(pat) {
  let out = "^";
  let i = 0;
  const n = pat.length;
  while (i < n) {
    const ch = pat[i];
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        // Consume consecutive `*`
        while (pat[i] === "*") i++;
        if (pat[i] === "/") {
          // Leading `**/` or middle `/**/`
          if (out === "^") {
            out += "(?:[^/]+/)*";
          } else if (out.endsWith("/")) {
            out = out.slice(0, -1) + "(?:/|/(?:[^/]+/)+)";
          } else {
            out += "(?:.*/)?";
          }
          i++;
        } else if (i === n && out.endsWith("/")) {
          // Trailing `/**`
          out = out.slice(0, -1) + "(?:/.*)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
        i++;
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i++;
      continue;
    }
    if (ch === "[") {
      const close = pat.indexOf("]", i + 1);
      if (close > i + 1) {
        let content = pat.slice(i + 1, close);
        if (content.startsWith("!") || content.startsWith("^")) {
          content = "^" + content.slice(1);
        }
        // Escape backslashes inside char class
        content = content.replaceAll("\\", "\\\\");
        out += `[${content}]`;
        i = close + 1;
        continue;
      }
      out += "\\[";
      i++;
      continue;
    }
    if (".+^$()|\\{}".includes(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
    i++;
  }
  out += "$";
  return out;
}

function compileGlobList(rawPatterns) {
  if (!Array.isArray(rawPatterns) || rawPatterns.length === 0) {
    return null;
  }
  const positives = [];
  const negatives = [];
  const explicitHiddenPrefixes = new Set();

  for (const raw of rawPatterns) {
    if (typeof raw !== "string") continue;
    let p = raw.trim().replaceAll("\\", "/");
    if (!p) continue;
    let isNeg = false;
    if (p.startsWith("!")) {
      isNeg = true;
      p = p.slice(1).trim();
    }
    while (p.startsWith("./")) p = p.slice(2);
    if (!p) continue;

    if (!isNeg && p.startsWith(".")) {
      const firstSeg = p.split("/")[0];
      if (firstSeg && firstSeg !== "." && firstSeg !== "..") {
        explicitHiddenPrefixes.add(firstSeg);
      }
    }

    const expanded = expandSingleLevelBraces(p);
    for (const ep of expanded) {
      const re = new RegExp(globSegmentToRegexSource(ep));
      if (isNeg) negatives.push(re);
      else positives.push(re);
    }
  }

  if (positives.length === 0 && negatives.length === 0) return null;
  return {
    explicitHiddenPrefixes,
    match(relPath) {
      if (positives.length > 0 && !positives.some((re) => re.test(relPath))) {
        return false;
      }
      if (negatives.length > 0 && negatives.some((re) => re.test(relPath))) {
        return false;
      }
      return true;
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Multi-Language Lexical Masker (Preserves Exact Line & Column Layout)
// ═══════════════════════════════════════════════════════════════════════════

function getPrevIdentifier(src, endIdx) {
  let i = endIdx;
  while (i >= 0 && (src[i] === " " || src[i] === "\t")) i--;
  if (i < 0) return { ch: "", word: "" };
  const ch = src[i];
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let start = i;
    while (start > 0 && /[A-Za-z0-9_$]/.test(src[start - 1])) start--;
    return { ch, word: src.slice(start, i + 1) };
  }
  return { ch, word: "" };
}

function isRegexStart(src, slashIdx) {
  let i = slashIdx - 1;
  while (i >= 0 && (src[i] === " " || src[i] === "\t" || src[i] === "\r")) i--;
  if (i < 0) return true;
  const ch = src[i];
  if ("=([,!|&?:;{}\n~+-*%^<>".includes(ch)) return true;
  const { word } = getPrevIdentifier(src, i);
  if (word && REGEX_PREV_KEYWORDS.has(word)) return true;
  return false;
}

/**
 * Single-pass O(N) lexical masker for TS/JS, Go, and Python.
 * Returns:
 * - `masked`: comments AND string/regex contents replaced with spaces (preserving `\n` 1:1)
 * - `commentStripped`: only comments replaced with spaces (preserving strings for `import` parsing)
 * @param {string} src
 * @param {"ts" | "js" | "go" | "python"} lang
 */
function maskSourcePreservingLayout(src, lang) {
  const n = src.length;
  const masked = new Array(n);
  const commentStripped = new Array(n);

  if (lang === "python") {
    let i = 0;
    while (i < n) {
      const ch = src[i];
      // Line comment `# ...`
      if (ch === "#") {
        while (i < n && src[i] !== "\n") {
          masked[i] = " ";
          commentStripped[i] = " ";
          i++;
        }
        continue;
      }
      // String literals (with optional r/f/b/u prefixes)
      let quoteStart = i;
      if (ch === "'" || ch === '"') {
        // direct quote
      } else if (
        "rRfFbBuU".includes(ch) &&
        (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]))
      ) {
        let j = i;
        while (j < n && j < i + 2 && "rRfFbBuU".includes(src[j])) j++;
        if (j < n && (src[j] === "'" || src[j] === '"')) {
          for (let k = i; k < j; k++) {
            masked[k] = " ";
            commentStripped[k] = src[k];
          }
          quoteStart = j;
        } else {
          masked[i] = ch;
          commentStripped[i] = ch;
          i++;
          continue;
        }
      } else {
        masked[i] = ch;
        commentStripped[i] = ch;
        i++;
        continue;
      }

      const q = src[quoteStart];
      const isTriple = src[quoteStart + 1] === q && src[quoteStart + 2] === q;
      const delimLen = isTriple ? 3 : 1;
      for (let k = quoteStart; k < quoteStart + delimLen && k < n; k++) {
        masked[k] = " ";
        commentStripped[k] = src[k];
      }
      i = quoteStart + delimLen;

      while (i < n) {
        const c = src[i];
        if (c === "\\") {
          masked[i] = " ";
          commentStripped[i] = c;
          i++;
          if (i < n) {
            masked[i] = src[i] === "\n" ? "\n" : " ";
            commentStripped[i] = src[i];
            i++;
          }
          continue;
        }
        if (isTriple) {
          if (c === q && src[i + 1] === q && src[i + 2] === q) {
            for (let k = 0; k < 3; k++) {
              masked[i + k] = " ";
              commentStripped[i + k] = src[i + k];
            }
            i += 3;
            break;
          }
          masked[i] = c === "\n" ? "\n" : " ";
          commentStripped[i] = c;
          i++;
        } else {
          if (c === q) {
            masked[i] = " ";
            commentStripped[i] = c;
            i++;
            break;
          }
          if (c === "\n") {
            masked[i] = "\n";
            commentStripped[i] = "\n";
            i++;
            break;
          }
          masked[i] = " ";
          commentStripped[i] = c;
          i++;
        }
      }
    }
    return { masked: masked.join(""), commentStripped: commentStripped.join("") };
  }

  if (lang === "go") {
    let i = 0;
    while (i < n) {
      const ch = src[i];
      const next = src[i + 1];
      if (ch === "/" && next === "/") {
        while (i < n && src[i] !== "\n") {
          masked[i] = " ";
          commentStripped[i] = " ";
          i++;
        }
        continue;
      }
      if (ch === "/" && next === "*") {
        masked[i] = " ";
        masked[i + 1] = " ";
        commentStripped[i] = " ";
        commentStripped[i + 1] = " ";
        i += 2;
        while (i < n) {
          if (src[i] === "*" && src[i + 1] === "/") {
            masked[i] = " ";
            masked[i + 1] = " ";
            commentStripped[i] = " ";
            commentStripped[i + 1] = " ";
            i += 2;
            break;
          }
          const keep = src[i] === "\n" ? "\n" : " ";
          masked[i] = keep;
          commentStripped[i] = keep;
          i++;
        }
        continue;
      }
      if (ch === "`") {
        // Go raw string literal (no escapes, may span lines)
        masked[i] = " ";
        commentStripped[i] = ch;
        i++;
        while (i < n) {
          const c = src[i];
          commentStripped[i] = c;
          masked[i] = c === "\n" ? "\n" : " ";
          i++;
          if (c === "`") break;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = ch;
        masked[i] = " ";
        commentStripped[i] = ch;
        i++;
        while (i < n) {
          const c = src[i];
          if (c === "\\") {
            masked[i] = " ";
            commentStripped[i] = c;
            i++;
            if (i < n) {
              masked[i] = src[i] === "\n" ? "\n" : " ";
              commentStripped[i] = src[i];
              i++;
            }
            continue;
          }
          commentStripped[i] = c;
          masked[i] = c === "\n" ? "\n" : " ";
          i++;
          if (c === q || c === "\n") break;
        }
        continue;
      }
      masked[i] = ch;
      commentStripped[i] = ch;
      i++;
    }
    return { masked: masked.join(""), commentStripped: commentStripped.join("") };
  }

  // TS / TSX / JS / JSX / MJS / CJS
  let i = 0;
  let braceDepth = 0;
  /** @type {number[]} */
  const templateBraceStack = [];
  let inTemplate = false;

  while (i < n) {
    if (inTemplate) {
      const c = src[i];
      if (c === "\\") {
        masked[i] = " ";
        commentStripped[i] = c;
        i++;
        if (i < n) {
          masked[i] = src[i] === "\n" ? "\n" : " ";
          commentStripped[i] = src[i];
          i++;
        }
        continue;
      }
      if (c === "`") {
        masked[i] = " ";
        commentStripped[i] = c;
        i++;
        inTemplate = false;
        continue;
      }
      if (c === "$" && src[i + 1] === "{") {
        // Enter template expression interpolation
        templateBraceStack.push(braceDepth);
        braceDepth++;
        masked[i] = " ";
        masked[i + 1] = " ";
        commentStripped[i] = "$";
        commentStripped[i + 1] = "{";
        i += 2;
        inTemplate = false;
        continue;
      }
      masked[i] = c === "\n" ? "\n" : " ";
      commentStripped[i] = c;
      i++;
      continue;
    }

    const ch = src[i];
    const next = src[i + 1];

    if (ch === "/" && next === "/") {
      while (i < n && src[i] !== "\n") {
        masked[i] = " ";
        commentStripped[i] = " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      masked[i] = " ";
      masked[i + 1] = " ";
      commentStripped[i] = " ";
      commentStripped[i + 1] = " ";
      i += 2;
      while (i < n) {
        if (src[i] === "*" && src[i + 1] === "/") {
          masked[i] = " ";
          masked[i + 1] = " ";
          commentStripped[i] = " ";
          commentStripped[i + 1] = " ";
          i += 2;
          break;
        }
        const keep = src[i] === "\n" ? "\n" : " ";
        masked[i] = keep;
        commentStripped[i] = keep;
        i++;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      masked[i] = " ";
      commentStripped[i] = ch;
      i++;
      while (i < n) {
        const c = src[i];
        if (c === "\\") {
          masked[i] = " ";
          commentStripped[i] = c;
          i++;
          if (i < n) {
            masked[i] = src[i] === "\n" ? "\n" : " ";
            commentStripped[i] = src[i];
            i++;
          }
          continue;
        }
        commentStripped[i] = c;
        masked[i] = c === "\n" ? "\n" : " ";
        i++;
        if (c === q || c === "\n") break;
      }
      continue;
    }
    if (ch === "`") {
      masked[i] = " ";
      commentStripped[i] = ch;
      i++;
      inTemplate = true;
      continue;
    }
    if (ch === "/" && isRegexStart(src, i)) {
      masked[i] = " ";
      commentStripped[i] = ch;
      i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === "\n") {
          // Unterminated regex fallback
          masked[i] = "\n";
          commentStripped[i] = "\n";
          i++;
          break;
        }
        if (c === "\\") {
          masked[i] = " ";
          commentStripped[i] = c;
          i++;
          if (i < n && src[i] !== "\n") {
            masked[i] = " ";
            commentStripped[i] = src[i];
            i++;
          }
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        masked[i] = " ";
        commentStripped[i] = c;
        i++;
        if (c === "/" && !inClass) {
          // Consume regex flags
          while (i < n && /[a-z]/i.test(src[i])) {
            masked[i] = " ";
            commentStripped[i] = src[i];
            i++;
          }
          break;
        }
      }
      continue;
    }

    if (ch === "{") {
      braceDepth++;
      masked[i] = ch;
      commentStripped[i] = ch;
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (
        templateBraceStack.length > 0 &&
        braceDepth === templateBraceStack[templateBraceStack.length - 1]
      ) {
        templateBraceStack.pop();
        masked[i] = " ";
        commentStripped[i] = ch;
        i++;
        inTemplate = true;
        continue;
      }
      masked[i] = ch;
      commentStripped[i] = ch;
      i++;
      continue;
    }

    masked[i] = ch;
    commentStripped[i] = ch;
    i++;
  }

  return { masked: masked.join(""), commentStripped: commentStripped.join("") };
}

// ═══════════════════════════════════════════════════════════════════════════
// Multi-Language Parsers (TS/JS, Go, Python)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Find the closing `}` line (1-based) starting from a 0-based line index and optional column.
 * Returns `{ openLine, endLine }` (1-based) or `null` if no `{` found within `maxSearchLines`.
 */
function findBraceBlockRange(maskedLines, startIdx, startCol = 0, maxSearchLines = 12) {
  let openLineIdx = -1;
  let openCol = -1;
  const searchEnd = Math.min(maskedLines.length - 1, startIdx + maxSearchLines);

  for (let i = startIdx; i <= searchEnd; i++) {
    const line = maskedLines[i];
    const from = i === startIdx ? startCol : 0;
    for (let c = from; c < line.length; c++) {
      if (line[c] === "{") {
        openLineIdx = i;
        openCol = c;
        break;
      }
      // Stop searching if we hit a statement terminator before `{` (e.g. overload signature)
      if (line[c] === ";" && openLineIdx === -1) {
        return null;
      }
    }
    if (openLineIdx !== -1) break;
  }

  if (openLineIdx === -1) return null;

  let depth = 0;
  for (let i = openLineIdx; i < maskedLines.length; i++) {
    const line = maskedLines[i];
    const from = i === openLineIdx ? openCol : 0;
    for (let c = from; c < line.length; c++) {
      const ch = line[c];
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          return { openLine: openLineIdx + 1, endLine: i + 1 };
        }
      }
    }
  }
  return { openLine: openLineIdx + 1, endLine: maskedLines.length };
}

/**
 * Find end line (1-based) for expression-bodied arrow functions / TS type aliases.
 */
function findExpressionEndLine(maskedLines, startIdx, startCol = 0, maxLines = 80) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  const limit = Math.min(maskedLines.length - 1, startIdx + maxLines);

  for (let i = startIdx; i <= limit; i++) {
    const line = maskedLines[i];
    const from = i === startIdx ? startCol : 0;
    let sawContent = false;
    for (let c = from; c < line.length; c++) {
      const ch = line[c];
      if (ch === "(") paren++;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket++;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "{") brace++;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === ";" && paren === 0 && bracket === 0 && brace === 0) {
        return i + 1;
      }
      if (ch !== " " && ch !== "\t" && ch !== "\r") sawContent = true;
    }
    if (paren === 0 && bracket === 0 && brace === 0 && (sawContent || i > startIdx)) {
      const trimmed = line.trim();
      const continues =
        trimmed.endsWith("=>") ||
        trimmed.endsWith("=") ||
        trimmed.endsWith("|") ||
        trimmed.endsWith("&") ||
        trimmed.endsWith(",") ||
        trimmed.endsWith("?") ||
        trimmed.endsWith(":") ||
        trimmed.endsWith("+") ||
        trimmed.endsWith("&&") ||
        trimmed.endsWith("||");
      if (!continues) return i + 1;
    }
  }
  return startIdx + 1;
}

function parseArgList(rawArgs) {
  if (!rawArgs) return [];
  const cleaned = rawArgs.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const parts = [];
  let depth = 0;
  let buf = "";
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      if (buf.trim()) parts.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts.slice(0, 12);
}

function splitBaseTypes(rawBases) {
  if (!rawBases) return [];
  const cleaned = rawBases.replace(/<[^>]*>/g, "");
  return cleaned
    .split(",")
    .map((s) => s.trim().split(/\s+/)[0])
    .filter((s) => s && /^[A-Za-z_$][\w$.]*$/.test(s));
}

function extractCallsFromLines(maskedLines, startLine, endLine, selfName, bodyStartCol = 0) {
  const calls = [];
  const seen = new Set();
  const reCall = /\b(?:([A-Za-z_$][\w$]*)\.)?([A-Za-z_$][\w$]*)\s*\(/g;

  for (let lineNo = startLine; lineNo <= endLine && lineNo <= maskedLines.length; lineNo++) {
    let line = maskedLines[lineNo - 1];
    if (lineNo === startLine && bodyStartCol > 0) {
      line = line.slice(bodyStartCol);
    }
    reCall.lastIndex = 0;
    let m;
    while ((m = reCall.exec(line)) !== null) {
      const obj = m[1] || "";
      const callee = m[2];
      if (!callee) continue;
      if (!obj && CALL_NOISE_NAMES.has(callee)) continue;
      if (obj && CALL_NOISE_NAMES.has(obj) && obj !== "this" && obj !== "self" && obj !== "cls") {
        continue;
      }
      // Skip self-declaration match on declaration line
      if (lineNo === startLine && !obj && callee === selfName && bodyStartCol === 0) {
        continue;
      }
      const key = `${obj}\0${callee}`;
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push({ obj, callee });
    }
  }
  return calls;
}

function parseJsTsImports(commentStripped) {
  const imports = [];
  const bindings = new Map(); // localName -> { spec, importedName, isNamespace, isDefault }
  const seenSpecs = new Set();

  // 1. Static `import ... from '...'` and `export ... from '...'` (supports multi-line)
  const reStatic =
    /(?:^|[;\n])\s*(import|export)\s+(?:type\s+)?([\s\S]*?)\s+from\s*['"]([^'"]+)['"]/g;
  let m;
  while ((m = reStatic.exec(commentStripped)) !== null) {
    const clause = m[2].trim();
    const spec = m[3].trim();
    if (!spec) continue;
    if (!seenSpecs.has(spec)) {
      seenSpecs.add(spec);
      imports.push({ spec });
    }
    if (m[1] === "import") {
      // Namespace: `* as ns`
      const nsMatch = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
      if (nsMatch) {
        bindings.set(nsMatch[1], { spec, importedName: "*", isNamespace: true, isDefault: false });
      }
      // Named: `{ a, b as c }`
      const namedMatch = clause.match(/\{([\s\S]*?)\}/);
      if (namedMatch) {
        for (const item of namedMatch[1].split(",")) {
          const t = item.replace(/\btype\s+/, "").trim();
          if (!t) continue;
          const asMatch = t.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
          if (asMatch) {
            bindings.set(asMatch[2], {
              spec,
              importedName: asMatch[1],
              isNamespace: false,
              isDefault: false,
            });
          } else if (/^[A-Za-z_$][\w$]*$/.test(t)) {
            bindings.set(t, { spec, importedName: t, isNamespace: false, isDefault: false });
          }
        }
      }
      // Default import before `,` or alone
      const beforeBraceOrStar = clause.split(/[{*]/)[0].replace(/,/g, "").trim();
      if (beforeBraceOrStar && /^[A-Za-z_$][\w$]*$/.test(beforeBraceOrStar)) {
        bindings.set(beforeBraceOrStar, {
          spec,
          importedName: beforeBraceOrStar,
          isNamespace: false,
          isDefault: true,
        });
      }
    }
  }

  // 2. Side-effect `import '...'`
  const reSideEffect = /(?:^|[;\n])\s*import\s+['"]([^'"]+)['"]/g;
  while ((m = reSideEffect.exec(commentStripped)) !== null) {
    const spec = m[1].trim();
    if (spec && !seenSpecs.has(spec)) {
      seenSpecs.add(spec);
      imports.push({ spec });
    }
  }

  // 3. CommonJS `const foo = require('...')` / `const { a, b: c } = require('...')`
  const reRequireBind =
    /(?:const|let|var)\s+(\{[^}]+\}|[A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = reRequireBind.exec(commentStripped)) !== null) {
    const lhs = m[1].trim();
    const spec = m[2].trim();
    if (!spec) continue;
    if (!seenSpecs.has(spec)) {
      seenSpecs.add(spec);
      imports.push({ spec });
    }
    if (lhs.startsWith("{")) {
      for (const item of lhs.slice(1, -1).split(",")) {
        const t = item.trim();
        const colonMatch = t.match(/^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)$/);
        if (colonMatch) {
          bindings.set(colonMatch[2], {
            spec,
            importedName: colonMatch[1],
            isNamespace: false,
            isDefault: false,
          });
        } else if (/^[A-Za-z_$][\w$]*$/.test(t)) {
          bindings.set(t, { spec, importedName: t, isNamespace: false, isDefault: false });
        }
      }
    } else if (/^[A-Za-z_$][\w$]*$/.test(lhs)) {
      bindings.set(lhs, { spec, importedName: "*", isNamespace: true, isDefault: true });
    }
  }

  // 4. Bare `require('...')` or dynamic `import('...')`
  const reDyn = /\b(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = reDyn.exec(commentStripped)) !== null) {
    const spec = m[1].trim();
    if (spec && !seenSpecs.has(spec)) {
      seenSpecs.add(spec);
      imports.push({ spec });
    }
  }

  return { imports, bindings };
}

function parseJsTsFile(relPath, src, lang) {
  const { masked, commentStripped } = maskSourcePreservingLayout(src, lang);
  const maskedLines = masked.split("\n");
  const { imports, bindings } = parseJsTsImports(commentStripped);

  const symbols = [];
  const symbolByKey = new Map();

  const registerSymbol = (sym) => {
    const key = sym.receiver ? `${sym.type}:${sym.receiver}.${sym.name}` : `${sym.type}:${sym.name}`;
    const existing = symbolByKey.get(key);
    if (existing) {
      // Overload handling: prefer symbol with larger body range (real implementation over signature)
      if (sym.end_line - sym.start_line > existing.end_line - existing.start_line) {
        Object.assign(existing, sym);
      }
      return existing;
    }
    symbolByKey.set(key, sym);
    symbols.push(sym);
    return sym;
  };

  // Scope stack tracks active `{}` blocks so methods bind strictly to enclosing class
  const reClass =
    /^\s*(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?(?:\s+extends\s+([A-Za-z_$][\w$.]*))?(?:\s+implements\s+([^{]+))?/;
  const reInterface =
    /^\s*(export\s+)?interface\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?(?:\s+extends\s+([^{]+))?/;
  const reTypeAlias = /^\s*(export\s+)?type\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?\s*=/;
  const reFunction =
    /^\s*(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(([^)]*)/;
  const reVarDecl = /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/;
  const reClassMethod =
    /^\s*(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*\*?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(([^)]*)\)\s*(?::[^{;]+)?\{/;
  const reClassArrowProp =
    /^\s*(?:(?:public|private|protected|static|readonly|override)\s+)*([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*(?::[^=>{]+)?=>/;

  /** @type {Array<{ kind: "class", name: string, openDepth: number, endLine: number }>} */
  const classStack = [];
  let braceDepth = 0;

  for (let i = 0; i < maskedLines.length; i++) {
    const lineNo = i + 1;
    const line = maskedLines[i];
    const trimmed = line.trim();

    // Pop any classes whose block already ended before this line
    while (classStack.length > 0 && lineNo > classStack[classStack.length - 1].endLine) {
      classStack.pop();
    }

    const activeClass =
      classStack.length > 0 && braceDepth === classStack[classStack.length - 1].openDepth
        ? classStack[classStack.length - 1]
        : null;

    if (trimmed) {
      if (braceDepth === 0) {
        let m;
        if ((m = reClass.exec(line))) {
          const exported = Boolean(m[1]);
          const name = m[2];
          const bases = [...splitBaseTypes(m[3] || ""), ...splitBaseTypes(m[4] || "")];
          const range = findBraceBlockRange(maskedLines, i, m.index + m[0].length - 1);
          const endLine = range ? range.endLine : lineNo;
          registerSymbol({
            type: "class",
            kind: "class",
            name,
            start_line: lineNo,
            end_line: endLine,
            exported,
            bases,
            calls: [],
          });
          if (range) {
            classStack.push({ kind: "class", name, openDepth: braceDepth + 1, endLine });
          }
        } else if ((m = reInterface.exec(line))) {
          const exported = Boolean(m[1]);
          const name = m[2];
          const bases = splitBaseTypes(m[3] || "");
          const range = findBraceBlockRange(maskedLines, i, m.index + m[0].length - 1);
          registerSymbol({
            type: "interface",
            kind: "interface",
            name,
            start_line: lineNo,
            end_line: range ? range.endLine : lineNo,
            exported,
            bases,
            calls: [],
          });
        } else if ((m = reTypeAlias.exec(line))) {
          const exported = Boolean(m[1]);
          const name = m[2];
          const eqIdx = line.indexOf("=", m.index);
          const endLine = findExpressionEndLine(maskedLines, i, Math.max(0, eqIdx + 1));
          registerSymbol({
            type: "type",
            kind: "type",
            name,
            start_line: lineNo,
            end_line: endLine,
            exported,
            bases: [],
            calls: [],
          });
        } else if ((m = reFunction.exec(line))) {
          const exported = Boolean(m[1]);
          const name = m[2];
          const args = parseArgList(m[3]);
          const range = findBraceBlockRange(maskedLines, i, m.index + m[0].length);
          const endLine = range ? range.endLine : lineNo;
          const bodyCol = range && range.openLine === lineNo ? line.indexOf("{", m.index) + 1 : 0;
          const calls = range
            ? extractCallsFromLines(maskedLines, range.openLine, endLine, name, bodyCol)
            : [];
          registerSymbol({
            type: "function",
            kind: /\basync\s+function\b/.test(line) ? "async_function" : "function",
            name,
            start_line: lineNo,
            end_line: endLine,
            exported,
            args,
            bases: [],
            calls,
          });
        } else if ((m = reVarDecl.exec(line))) {
          // Check single-line or multi-line arrow function / function expression (up to 8 lines lookahead)
          const exported = Boolean(m[1]);
          const name = m[2];
          const chunkEnd = Math.min(maskedLines.length - 1, i + 7);
          const snippet = maskedLines.slice(i, chunkEnd + 1).join("\n");
          const eqPos = snippet.indexOf("=");
          if (eqPos !== -1 && snippet[eqPos + 1] !== "=") {
            const rhs = snippet.slice(eqPos + 1);
            const fnExprMatch = rhs.match(
              /^\s*(?:async\s+)?function\s*\*?(?:\s+[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)/
            );
            const arrowMatch = rhs.match(
              /^\s*(?:async\s+)?(?:<[^>]*>\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*(?::[\s\S]{0,120}?)?=>/
            );
            if (fnExprMatch || arrowMatch) {
              const matchedLen = eqPos + 1 + (fnExprMatch ? fnExprMatch[0].length : arrowMatch[0].length);
              const prefix = snippet.slice(0, matchedLen);
              const lineOffset = (prefix.match(/\n/g) || []).length;
              const lastNl = prefix.lastIndexOf("\n");
              const colAfterHeader = lastNl === -1 ? prefix.length : prefix.length - lastNl - 1;
              const headerLineIdx = i + lineOffset;
              const restAfterHeader = maskedLines[headerLineIdx].slice(colAfterHeader).trimStart();

              let endLine;
              let bodyStartLine = headerLineIdx + 1;
              let bodyCol = colAfterHeader;
              if (fnExprMatch || restAfterHeader.startsWith("{") || (!restAfterHeader && (maskedLines[headerLineIdx + 1] || "").trimStart().startsWith("{"))) {
                const range = findBraceBlockRange(maskedLines, headerLineIdx, colAfterHeader, 3);
                endLine = range ? range.endLine : headerLineIdx + 1;
                bodyStartLine = range ? range.openLine : headerLineIdx + 1;
                if (range && range.openLine === headerLineIdx + 1) {
                  bodyCol = maskedLines[headerLineIdx].indexOf("{", colAfterHeader) + 1;
                } else {
                  bodyCol = 0;
                }
              } else {
                endLine = findExpressionEndLine(maskedLines, headerLineIdx, colAfterHeader);
              }

              const rawArgs = fnExprMatch ? fnExprMatch[1] : arrowMatch[1] || arrowMatch[2] || "";
              const calls = extractCallsFromLines(maskedLines, bodyStartLine, endLine, name, bodyCol);
              registerSymbol({
                type: "function",
                kind: arrowMatch ? "arrow_function" : "function",
                name,
                start_line: lineNo,
                end_line: endLine,
                exported,
                args: parseArgList(rawArgs),
                bases: [],
                calls,
              });
            }
          }
        }
      } else if (activeClass) {
        let m;
        if ((m = reClassMethod.exec(line))) {
          const name = m[1];
          if (!CALL_NOISE_NAMES.has(name)) {
            const braceCol = line.indexOf("{", m.index);
            const range = findBraceBlockRange(maskedLines, i, braceCol, 2);
            const endLine = range ? range.endLine : lineNo;
            const calls = range
              ? extractCallsFromLines(maskedLines, range.openLine, endLine, name, braceCol + 1)
              : [];
            registerSymbol({
              type: "method",
              kind: "method",
              name,
              receiver: activeClass.name,
              start_line: lineNo,
              end_line: endLine,
              args: parseArgList(m[2]),
              bases: [],
              calls,
            });
          }
        } else if ((m = reClassArrowProp.exec(line))) {
          const name = m[1];
          if (!CALL_NOISE_NAMES.has(name)) {
            const arrowIdx = line.indexOf("=>", m.index);
            const afterArrow = line.slice(arrowIdx + 2).trimStart();
            let endLine;
            let bodyCol = arrowIdx + 2;
            if (afterArrow.startsWith("{")) {
              const range = findBraceBlockRange(maskedLines, i, arrowIdx + 2, 2);
              endLine = range ? range.endLine : lineNo;
              if (range && range.openLine === lineNo) {
                bodyCol = line.indexOf("{", arrowIdx + 2) + 1;
              }
            } else {
              endLine = findExpressionEndLine(maskedLines, i, arrowIdx + 2);
            }
            const calls = extractCallsFromLines(maskedLines, lineNo, endLine, name, bodyCol);
            registerSymbol({
              type: "method",
              kind: "arrow_method",
              name,
              receiver: activeClass.name,
              start_line: lineNo,
              end_line: endLine,
              args: parseArgList(m[2] || m[3] || ""),
              bases: [],
              calls,
            });
          }
        }
      }
    }

    // Advance braceDepth for this line
    for (let c = 0; c < line.length; c++) {
      if (line[c] === "{") braceDepth++;
      else if (line[c] === "}") braceDepth = Math.max(0, braceDepth - 1);
    }
  }

  return {
    relPath,
    lang,
    pkgName: path.posix.basename(path.posix.dirname(relPath)),
    loc: maskedLines.length,
    imports,
    bindings,
    symbols,
  };
}

function parseGoImports(commentStripped) {
  const imports = [];
  const bindings = new Map();
  const seen = new Set();

  const addImp = (alias, pkgPath) => {
    if (!pkgPath || alias === "_" || alias === ".") return;
    if (!seen.has(pkgPath)) {
      seen.add(pkgPath);
      imports.push({ spec: pkgPath, alias });
    }
    const local = alias || pkgPath.split("/").pop();
    if (local) {
      bindings.set(local, { spec: pkgPath, importedName: "*", isNamespace: true, isDefault: false });
    }
  };

  // Block imports: `import ( ... )`
  const reBlock = /(?:^|\n)\s*import\s*\(([\s\S]*?)\)/g;
  let m;
  while ((m = reBlock.exec(commentStripped)) !== null) {
    const lines = m[1].split("\n");
    for (const rawLine of lines) {
      const lm = rawLine.trim().match(/^(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"/);
      if (lm) addImp(lm[1] || "", lm[2]);
    }
  }

  // Single-line imports: `import [alias] "pkg"`
  const reSingle = /(?:^|\n)\s*import\s+(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"/g;
  while ((m = reSingle.exec(commentStripped)) !== null) {
    addImp(m[1] || "", m[2]);
  }

  return { imports, bindings };
}

function parseGoFile(relPath, src) {
  const { masked, commentStripped } = maskSourcePreservingLayout(src, "go");
  const maskedLines = masked.split("\n");
  const { imports, bindings } = parseGoImports(commentStripped);

  const pkgMatch = commentStripped.match(/(?:^|\n)\s*package\s+([A-Za-z_]\w*)/);
  const pkgName = pkgMatch ? pkgMatch[1] : path.posix.basename(path.posix.dirname(relPath));

  const symbols = [];
  const reStruct = /^\s*type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+struct\s*\{/;
  const reInterface = /^\s*type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+interface\s*\{/;
  const reTypeOther = /^\s*type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(?:=\s*)?[A-Za-z_*\[\]]/;
  const reMethod =
    /^\s*func\s*\(\s*(?:([A-Za-z_]\w*)\s+)?\*?([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(([^)]*)/;
  const reFunc = /^\s*func\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\(([^)]*)/;

  let braceDepth = 0;
  for (let i = 0; i < maskedLines.length; i++) {
    const lineNo = i + 1;
    const line = maskedLines[i];

    if (braceDepth === 0) {
      let m;
      if ((m = reStruct.exec(line))) {
        const name = m[1];
        const range = findBraceBlockRange(maskedLines, i, line.indexOf("{", m.index), 2);
        const endLine = range ? range.endLine : lineNo;
        const bases = [];
        // Scan direct struct lines for embedded types (single token line without field name)
        if (range) {
          for (let l = range.openLine + 1; l < endLine; l++) {
            const stLine = maskedLines[l - 1].trim();
            if (!stLine || stLine.startsWith("}")) continue;
            const emb = stLine.match(/^\*?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)(?:\[[^\]]*\])?\s*$/);
            if (emb && emb[1] !== name) bases.push(emb[1]);
          }
        }
        symbols.push({
          type: "class",
          kind: "struct",
          name,
          start_line: lineNo,
          end_line: endLine,
          exported: /^[A-Z]/.test(name),
          bases,
          calls: [],
        });
      } else if ((m = reInterface.exec(line))) {
        const name = m[1];
        const range = findBraceBlockRange(maskedLines, i, line.indexOf("{", m.index), 2);
        const endLine = range ? range.endLine : lineNo;
        const bases = [];
        if (range) {
          for (let l = range.openLine + 1; l < endLine; l++) {
            const ifLine = maskedLines[l - 1].trim();
            if (!ifLine || ifLine.includes("(") || ifLine.startsWith("}")) continue;
            const emb = ifLine.match(/^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)(?:\[[^\]]*\])?\s*$/);
            if (emb && emb[1] !== name) bases.push(emb[1]);
          }
        }
        symbols.push({
          type: "interface",
          kind: "interface",
          name,
          start_line: lineNo,
          end_line: endLine,
          exported: /^[A-Z]/.test(name),
          bases,
          calls: [],
        });
      } else if ((m = reTypeOther.exec(line))) {
        const name = m[1];
        symbols.push({
          type: "type",
          kind: "type",
          name,
          start_line: lineNo,
          end_line: lineNo,
          exported: /^[A-Z]/.test(name),
          bases: [],
          calls: [],
        });
      } else if ((m = reMethod.exec(line))) {
        const recvVar = m[1] || "";
        const receiver = m[2];
        const name = m[3];
        const range = findBraceBlockRange(maskedLines, i, m.index + m[0].length, 6);
        const endLine = range ? range.endLine : lineNo;
        const bodyCol = range && range.openLine === lineNo ? line.indexOf("{", m.index) + 1 : 0;
        const calls = range
          ? extractCallsFromLines(maskedLines, range.openLine, endLine, name, bodyCol)
          : [];
        symbols.push({
          type: "method",
          kind: "method",
          name,
          receiver,
          recvVar,
          start_line: lineNo,
          end_line: endLine,
          exported: /^[A-Z]/.test(name),
          args: parseArgList(m[4]),
          bases: [],
          calls,
        });
      } else if ((m = reFunc.exec(line))) {
        const name = m[1];
        const range = findBraceBlockRange(maskedLines, i, m.index + m[0].length, 6);
        const endLine = range ? range.endLine : lineNo;
        const bodyCol = range && range.openLine === lineNo ? line.indexOf("{", m.index) + 1 : 0;
        const calls = range
          ? extractCallsFromLines(maskedLines, range.openLine, endLine, name, bodyCol)
          : [];
        symbols.push({
          type: "function",
          kind: "function",
          name,
          start_line: lineNo,
          end_line: endLine,
          exported: /^[A-Z]/.test(name),
          args: parseArgList(m[2]),
          bases: [],
          calls,
        });
      }
    }

    for (let c = 0; c < line.length; c++) {
      if (line[c] === "{") braceDepth++;
      else if (line[c] === "}") braceDepth = Math.max(0, braceDepth - 1);
    }
  }

  return {
    relPath,
    lang: "go",
    pkgName,
    loc: maskedLines.length,
    imports,
    bindings,
    symbols,
  };
}

function measureIndent(line) {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") width += 1;
    else if (line[i] === "\t") width += 4;
    else break;
  }
  return width;
}

function parsePythonImports(commentStripped) {
  const imports = [];
  const bindings = new Map();
  const seen = new Set();

  // Flatten parenthesized multi-line `from x import (\n a,\n b\n)`
  const normalized = commentStripped
    .replace(/\\\r?\n/g, " ")
    .replace(/from\s+(\.*[A-Za-z0-9_.]*)\s+import\s*\(([\s\S]*?)\)/g, (_, mod, body) => {
      return `from ${mod} import ${body.replace(/\r?\n/g, " ")}`;
    });

  for (const rawLine of normalized.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const fromMatch = trimmed.match(/^from\s+(\.*[A-Za-z0-9_.]*)\s+import\s+(.+)$/);
    if (fromMatch) {
      const modSpec = fromMatch[1].trim();
      const itemsStr = fromMatch[2].trim();
      if (modSpec && !seen.has(modSpec)) {
        seen.add(modSpec);
        imports.push({ spec: modSpec });
      }
      if (itemsStr !== "*") {
        for (const item of itemsStr.split(",")) {
          const t = item.trim();
          if (!t) continue;
          const asM = t.match(/^([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)$/);
          if (asM) {
            bindings.set(asM[2], {
              spec: modSpec,
              importedName: asM[1],
              isNamespace: false,
              isDefault: false,
            });
          } else if (/^[A-Za-z_]\w*$/.test(t)) {
            bindings.set(t, { spec: modSpec, importedName: t, isNamespace: false, isDefault: false });
            // Could also be importing a submodule: `from pkg import submod`
            const subSpec = modSpec.endsWith(".") ? `${modSpec}${t}` : `${modSpec}.${t}`;
            if (!seen.has(subSpec)) {
              seen.add(subSpec);
              imports.push({ spec: subSpec, isSubmoduleHint: true });
            }
          }
        }
      }
      continue;
    }

    const impMatch = trimmed.match(/^import\s+(.+)$/);
    if (impMatch) {
      for (const item of impMatch[1].split(",")) {
        const t = item.trim();
        const asM = t.match(/^([A-Za-z_][\w.]*)\s+as\s+([A-Za-z_]\w*)$/);
        const spec = asM ? asM[1] : t.match(/^([A-Za-z_][\w.]*)$/)?.[1];
        const alias = asM ? asM[2] : spec?.split(".")[0];
        if (!spec) continue;
        if (!seen.has(spec)) {
          seen.add(spec);
          imports.push({ spec });
        }
        if (alias) {
          bindings.set(alias, { spec, importedName: "*", isNamespace: true, isDefault: false });
        }
      }
    }
  }

  return { imports, bindings };
}

function findPythonBlockEnd(maskedLines, rawLines, declIdx, baseIndent) {
  // 1. Find header colon accounting for multi-line signatures
  let parenDepth = 0;
  let headerEndIdx = declIdx;
  let colonCol = -1;

  for (let i = declIdx; i < Math.min(maskedLines.length, declIdx + 20); i++) {
    const line = maskedLines[i];
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (ch === "(" || ch === "[" || ch === "{") parenDepth++;
      else if (ch === ")" || ch === "]" || ch === "}") parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === ":" && parenDepth === 0) {
        headerEndIdx = i;
        colonCol = c;
        break;
      }
    }
    if (colonCol !== -1) break;
  }

  if (colonCol !== -1) {
    const trailing = maskedLines[headerEndIdx].slice(colonCol + 1).trim();
    if (trailing.length > 0) {
      return { headerEndLine: headerEndIdx + 1, endLine: headerEndIdx + 1, inlineBodyCol: colonCol + 1 };
    }
  }

  // 2. Track indented body lines
  let lastCodeLine = headerEndIdx + 1;
  let bodyParen = 0;
  for (let i = headerEndIdx + 1; i < maskedLines.length; i++) {
    const mLine = maskedLines[i];
    const mTrim = mLine.trim();
    const rawTrim = rawLines[i].trim();

    if (!mTrim) {
      // Blank, comment-only, or inside triple-quoted string: keep scanning, record if indented raw content
      if (rawTrim && !rawTrim.startsWith("#") && measureIndent(rawLines[i]) > baseIndent) {
        lastCodeLine = i + 1;
      }
      continue;
    }

    if (bodyParen === 0) {
      const ind = measureIndent(mLine);
      if (ind <= baseIndent) {
        break;
      }
    }

    lastCodeLine = i + 1;
    for (let c = 0; c < mLine.length; c++) {
      const ch = mLine[c];
      if (ch === "(" || ch === "[" || ch === "{") bodyParen++;
      else if (ch === ")" || ch === "]" || ch === "}") bodyParen = Math.max(0, bodyParen - 1);
    }
  }

  return { headerEndLine: headerEndIdx + 1, endLine: lastCodeLine, inlineBodyCol: 0 };
}

function parsePythonFile(relPath, src) {
  const { masked, commentStripped } = maskSourcePreservingLayout(src, "python");
  const maskedLines = masked.split("\n");
  const rawLines = src.split("\n");
  const { imports, bindings } = parsePythonImports(commentStripped);

  const symbols = [];
  const reClass = /^\s*class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/;
  const reDef = /^\s*(async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)/;

  /** @type {Array<{ kind: "class" | "def", name: string, indent: number, endLine: number }>} */
  const scopeStack = [];

  for (let i = 0; i < maskedLines.length; i++) {
    const lineNo = i + 1;
    const line = maskedLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    const indent = measureIndent(line);
    while (
      scopeStack.length > 0 &&
      (lineNo > scopeStack[scopeStack.length - 1].endLine ||
        indent <= scopeStack[scopeStack.length - 1].indent)
    ) {
      scopeStack.pop();
    }

    let m;
    if ((m = reClass.exec(line))) {
      const name = m[1];
      const bases = splitBaseTypes(m[2] || "").filter((b) => b !== "object" && b !== "ABC");
      const { endLine } = findPythonBlockEnd(maskedLines, rawLines, i, indent);
      if (scopeStack.length === 0) {
        symbols.push({
          type: "class",
          kind: "class",
          name,
          start_line: lineNo,
          end_line: endLine,
          exported: !name.startsWith("_"),
          bases,
          calls: [],
        });
      }
      scopeStack.push({ kind: "class", name, indent, endLine });
    } else if ((m = reDef.exec(line))) {
      const isAsync = Boolean(m[1]);
      const name = m[2];
      const args = parseArgList(m[3]);
      const { headerEndLine, endLine, inlineBodyCol } = findPythonBlockEnd(
        maskedLines,
        rawLines,
        i,
        indent
      );
      const topScope = scopeStack.length > 0 ? scopeStack[scopeStack.length - 1] : null;
      const bodyStart = inlineBodyCol > 0 ? headerEndLine : Math.min(endLine, headerEndLine + 1);
      const calls =
        endLine >= bodyStart
          ? extractCallsFromLines(maskedLines, bodyStart, endLine, name, inlineBodyCol)
          : [];

      if (!topScope && indent === 0) {
        symbols.push({
          type: "function",
          kind: isAsync ? "async_function" : "function",
          name,
          start_line: lineNo,
          end_line: endLine,
          exported: !name.startsWith("_"),
          args,
          bases: [],
          calls,
        });
      } else if (topScope && topScope.kind === "class") {
        symbols.push({
          type: "method",
          kind: isAsync ? "async_method" : "method",
          name,
          receiver: topScope.name,
          start_line: lineNo,
          end_line: endLine,
          exported: !name.startsWith("_") || (name.startsWith("__") && name.endsWith("__")),
          args,
          bases: [],
          calls,
        });
      }
      scopeStack.push({ kind: "def", name, indent, endLine });
    }
  }

  return {
    relPath,
    lang: "python",
    pkgName: path.posix.basename(path.posix.dirname(relPath)),
    loc: maskedLines.length,
    imports,
    bindings,
    symbols,
  };
}

function parseSourceFile(relPath, src, lang) {
  if (lang === "go") return parseGoFile(relPath, src);
  if (lang === "python") return parsePythonFile(relPath, src);
  return parseJsTsFile(relPath, src, lang);
}

// ═══════════════════════════════════════════════════════════════════════════
// Import Target Resolution & Workspace Linker
// ═══════════════════════════════════════════════════════════════════════════

function detectGoModulePath(wsAbs) {
  try {
    const content = fs.readFileSync(path.join(wsAbs, "go.mod"), "utf8");
    const m = content.match(/^\s*module\s+"?([^"\s]+)"?/m);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

function resolveJsImportToRelFile(fromRel, spec, knownFiles) {
  if (!spec) return null;
  if (!spec.startsWith(".") && !spec.startsWith("/")) {
    return null;
  }
  const baseDir = path.posix.dirname(fromRel);
  let candidate = spec.startsWith("/")
    ? normalizeRelPath(spec.slice(1))
    : path.posix.normalize(path.posix.join(baseDir === "." ? "" : baseDir, spec));
  if (candidate.startsWith("..")) return null;

  if (knownFiles.has(candidate)) return candidate;

  // TypeScript ESM convention: `.js` / `.mjs` / `.cjs` mapped back to `.ts` / `.tsx`
  const extMap = [
    [".js", [".ts", ".tsx", ".mjs"]],
    [".jsx", [".tsx", ".ts"]],
    [".mjs", [".mts", ".ts"]],
    [".cjs", [".cts", ".ts"]],
  ];
  for (const [fromExt, toExts] of extMap) {
    if (candidate.endsWith(fromExt)) {
      const stem = candidate.slice(0, -fromExt.length);
      for (const alt of toExts) {
        if (knownFiles.has(stem + alt)) return stem + alt;
      }
    }
  }

  for (const ext of JS_RESOLVE_EXTS) {
    if (knownFiles.has(candidate + ext)) return candidate + ext;
  }
  for (const ext of JS_RESOLVE_EXTS) {
    const idxFile = candidate ? `${candidate}/index${ext}` : `index${ext}`;
    if (knownFiles.has(idxFile)) return idxFile;
  }
  return null;
}

function resolvePythonImportToRelFile(fromRel, spec, knownFiles) {
  if (!spec) return null;
  let baseDir = path.posix.dirname(fromRel);
  if (baseDir === ".") baseDir = "";

  let relSpec = spec;
  if (spec.startsWith(".")) {
    let dots = 0;
    while (dots < spec.length && spec[dots] === ".") dots++;
    relSpec = spec.slice(dots);
    let parts = baseDir ? baseDir.split("/") : [];
    for (let k = 1; k < dots; k++) {
      if (parts.length > 0) parts.pop();
    }
    const targetPrefix = [...parts, ...(relSpec ? relSpec.split(".") : [])].filter(Boolean).join("/");
    if (!targetPrefix) return null;
    if (knownFiles.has(`${targetPrefix}.py`)) return `${targetPrefix}.py`;
    if (knownFiles.has(`${targetPrefix}/__init__.py`)) return `${targetPrefix}/__init__.py`;
    return null;
  }

  const slashPath = spec.replaceAll(".", "/");
  if (knownFiles.has(`${slashPath}.py`)) return `${slashPath}.py`;
  if (knownFiles.has(`${slashPath}/__init__.py`)) return `${slashPath}/__init__.py`;
  return null;
}

function resolveGoImportToModule(spec, goModulePath, knownModules) {
  if (!spec) return null;
  if (goModulePath && (spec === goModulePath || spec.startsWith(goModulePath + "/"))) {
    const sub = spec === goModulePath ? "__root__" : spec.slice(goModulePath.length + 1);
    if (knownModules.has(sub)) return sub;
  }
  if (knownModules.has(spec)) return spec;
  return null;
}

function makeSymbolNodeId(relPath, sym) {
  if (sym.type === "method" && sym.receiver) {
    return `method:${relPath}:${sym.receiver}.${sym.name}`;
  }
  return `${sym.type}:${relPath}:${sym.name}`;
}

function buildNodesForParsedFile(parsed) {
  const rel = parsed.relPath;
  const mod = moduleOfRel(rel);
  const fileNodeId = `file:${rel}`;
  const nodes = [
    {
      id: fileNodeId,
      type: "file",
      name: path.posix.basename(rel),
      qualname: rel,
      module: mod,
      file: rel,
      line: 1,
      start_line: 1,
      end_line: parsed.loc,
      loc: parsed.loc,
      lang: parsed.lang,
    },
  ];

  const seenIds = new Set([fileNodeId]);
  for (const sym of parsed.symbols) {
    const id = makeSymbolNodeId(rel, sym);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const qualSym = sym.receiver ? `${sym.receiver}.${sym.name}` : sym.name;
    const node = {
      id,
      type: sym.type,
      kind: sym.kind,
      name: sym.name,
      qualname: `${rel}:${qualSym}`,
      module: mod,
      file: rel,
      line: sym.start_line,
      start_line: sym.start_line,
      end_line: sym.end_line,
    };
    if (sym.receiver) node.receiver = sym.receiver;
    if (typeof sym.exported === "boolean") node.exported = sym.exported;
    if (sym.args && sym.args.length > 0) node.args = sym.args;
    if (sym.bases && sym.bases.length > 0) node.bases = sym.bases;
    nodes.push(node);
  }
  return nodes;
}

function computeStats(nodes, links) {
  const stats = {
    files: 0,
    modules: 0,
    classes: 0,
    functions: 0,
    methods: 0,
    externals: 0,
    nodes: nodes.length,
    edges: links.length,
    edge_contains: 0,
    edge_imports: 0,
    edge_calls: 0,
    edge_inherits: 0,
  };
  const fileSet = new Set();
  for (const n of nodes) {
    if (n.file) fileSet.add(n.file);
    switch (n.type) {
      case "module":
        stats.modules++;
        break;
      case "class":
      case "interface":
      case "type":
        stats.classes++;
        break;
      case "function":
        stats.functions++;
        break;
      case "method":
        stats.methods++;
        break;
      case "external":
        stats.externals++;
        break;
    }
  }
  stats.files = fileSet.size;
  for (const l of links) {
    switch (l.type) {
      case "contains":
        stats.edge_contains++;
        break;
      case "imports":
        stats.edge_imports++;
        break;
      case "calls":
        stats.edge_calls++;
        break;
      case "inherits":
        stats.edge_inherits++;
        break;
    }
  }
  return stats;
}

function buildLookupTables(nodeMap) {
  const byFileName = new Map(); // `${file}\0${name}` -> id
  const byFileRecvMethod = new Map(); // `${file}\0${recv}.${name}` -> id
  const byModuleName = new Map(); // `${mod}\0${name}` -> id[]
  const byModuleRecvMethod = new Map(); // `${mod}\0${recv}.${name}` -> id
  const byGlobalName = new Map(); // name -> id[]
  const byGlobalMethod = new Map(); // methodName -> id[]

  for (const n of nodeMap.values()) {
    if (n.type === "file" || n.type === "module" || n.type === "external") continue;
    if (n.type === "method" && n.receiver) {
      if (n.file) byFileRecvMethod.set(`${n.file}\0${n.receiver}.${n.name}`, n.id);
      if (n.module) byModuleRecvMethod.set(`${n.module}\0${n.receiver}.${n.name}`, n.id);
      addToMapArray(byGlobalMethod, n.name, n.id);
    } else {
      if (n.file && !byFileName.has(`${n.file}\0${n.name}`)) {
        byFileName.set(`${n.file}\0${n.name}`, n.id);
      }
      if (n.module) addToMapArray(byModuleName, `${n.module}\0${n.name}`, n.id);
      addToMapArray(byGlobalName, n.name, n.id);
    }
  }

  return {
    byFileName,
    byFileRecvMethod,
    byModuleName,
    byModuleRecvMethod,
    byGlobalName,
    byGlobalMethod,
  };
}

function linkParsedFiles(parsedFiles, nodeMap, knownFiles, knownModules, goModulePath, includeExternal) {
  const lookups = buildLookupTables(nodeMap);
  const edges = [];
  const edgeSet = new Set();

  const addEdge = (source, target, type) => {
    if (!source || !target || source === target) return;
    if (!nodeMap.has(source) || !nodeMap.has(target)) return;
    const key = `${source}\0${target}\0${type}`;
    if (edgeSet.has(key)) return;
    edgeSet.add(key);
    edges.push({ source, target, type });
  };

  for (const parsed of parsedFiles) {
    const rel = parsed.relPath;
    const mod = moduleOfRel(rel);
    const modId = `module:${mod}`;
    const fileId = `file:${rel}`;

    addEdge(modId, fileId, "contains");

    // Resolve imports for this file
    const specToTarget = new Map(); // spec -> { kind: "file" | "module", id, key }
    for (const imp of parsed.imports) {
      let resolvedFile = null;
      let resolvedMod = null;
      if (parsed.lang === "go") {
        resolvedMod = resolveGoImportToModule(imp.spec, goModulePath, knownModules);
      } else if (parsed.lang === "python") {
        resolvedFile = resolvePythonImportToRelFile(rel, imp.spec, knownFiles);
      } else {
        resolvedFile = resolveJsImportToRelFile(rel, imp.spec, knownFiles);
      }

      if (resolvedFile) {
        const tgtId = `file:${resolvedFile}`;
        specToTarget.set(imp.spec, { kind: "file", id: tgtId, key: resolvedFile });
        addEdge(fileId, tgtId, "imports");
      } else if (resolvedMod) {
        const tgtId = `module:${resolvedMod}`;
        specToTarget.set(imp.spec, { kind: "module", id: tgtId, key: resolvedMod });
        addEdge(fileId, tgtId, "imports");
      } else if (includeExternal && !imp.isSubmoduleHint) {
        const extId = `external:${imp.spec}`;
        if (!nodeMap.has(extId)) {
          nodeMap.set(extId, {
            id: extId,
            type: "external",
            name: imp.spec,
            qualname: imp.spec,
            module: "external",
          });
        }
        addEdge(fileId, extId, "imports");
      }
    }

    // Helper: resolve a symbol name via import bindings
    const resolveViaBinding = (localName, memberName) => {
      const bind = parsed.bindings.get(localName);
      if (!bind) return null;
      const target = specToTarget.get(bind.spec);
      if (!target) {
        // Python `from pkg import submod` submodule fallback
        if (parsed.lang === "python" && memberName) {
          const subSpec = bind.spec.endsWith(".")
            ? `${bind.spec}${bind.importedName}`
            : `${bind.spec}.${bind.importedName}`;
          const subTarget = specToTarget.get(subSpec);
          if (subTarget && subTarget.kind === "file") {
            return lookups.byFileName.get(`${subTarget.key}\0${memberName}`) || null;
          }
        }
        return null;
      }
      const lookupName = memberName || bind.importedName;
      if (target.kind === "file") {
        if (lookupName && lookupName !== "*") {
          const exact = lookups.byFileName.get(`${target.key}\0${lookupName}`);
          if (exact) return exact;
        }
        if (bind.isDefault) {
          const byLocal = lookups.byFileName.get(`${target.key}\0${localName}`);
          if (byLocal) return byLocal;
        }
        return null;
      }
      if (target.kind === "module" && lookupName && lookupName !== "*") {
        const cands = lookups.byModuleName.get(`${target.key}\0${lookupName}`);
        if (cands && cands.length > 0) return cands[0];
      }
      return null;
    };

    for (const sym of parsed.symbols) {
      const symId = makeSymbolNodeId(rel, sym);
      if (!nodeMap.has(symId)) continue;

      // 1. Contains
      if (sym.type === "method" && sym.receiver) {
        const sameFileClass = lookups.byFileName.get(`${rel}\0${sym.receiver}`);
        const sameModClasses = lookups.byModuleName.get(`${mod}\0${sym.receiver}`);
        const ownerId =
          sameFileClass ||
          (sameModClasses && sameModClasses.length > 0 ? sameModClasses[0] : fileId);
        addEdge(ownerId, symId, "contains");
      } else {
        addEdge(fileId, symId, "contains");
      }

      // 2. Inherits
      if (sym.bases && sym.bases.length > 0) {
        for (const base of sym.bases) {
          const parts = base.split(".");
          let baseTarget = null;
          if (parts.length === 2) {
            baseTarget = resolveViaBinding(parts[0], parts[1]);
          } else {
            baseTarget =
              resolveViaBinding(base, null) ||
              lookups.byFileName.get(`${rel}\0${base}`) ||
              (lookups.byModuleName.get(`${mod}\0${base}`)?.length === 1
                ? lookups.byModuleName.get(`${mod}\0${base}`)[0]
                : null) ||
              (lookups.byGlobalName.get(base)?.length === 1
                ? lookups.byGlobalName.get(base)[0]
                : null);
          }
          if (baseTarget) addEdge(symId, baseTarget, "inherits");
        }
      }

      // 3. Calls
      if (sym.calls && sym.calls.length > 0) {
        for (const call of sym.calls) {
          let targetId = null;
          if (call.obj) {
            // `this.fn()`, `self.fn()`, `cls.fn()`, or Go receiver `r.fn()`
            if (
              (call.obj === "this" ||
                call.obj === "self" ||
                call.obj === "cls" ||
                (sym.recvVar && call.obj === sym.recvVar)) &&
              sym.receiver
            ) {
              targetId =
                lookups.byFileRecvMethod.get(`${rel}\0${sym.receiver}.${call.callee}`) ||
                lookups.byModuleRecvMethod.get(`${mod}\0${sym.receiver}.${call.callee}`) ||
                null;
            }
            // Imported module/namespace alias: `alias.fn()`
            if (!targetId) {
              targetId = resolveViaBinding(call.obj, call.callee);
            }
            // Static class method in same file: `ClassName.fn()`
            if (!targetId) {
              targetId = lookups.byFileRecvMethod.get(`${rel}\0${call.obj}.${call.callee}`) || null;
            }
            // Conservative unique method fallback (skip generic noise names)
            if (!targetId && !GENERIC_METHOD_NOISE.has(call.callee)) {
              const globalMethods = lookups.byGlobalMethod.get(call.callee);
              if (globalMethods && globalMethods.length === 1) {
                targetId = globalMethods[0];
              }
            }
          } else {
            // Bare call `fn()`
            targetId = resolveViaBinding(call.callee, null);
            if (!targetId) {
              targetId = lookups.byFileName.get(`${rel}\0${call.callee}`) || null;
            }
            if (!targetId && parsed.lang === "go") {
              const modCands = lookups.byModuleName.get(`${mod}\0${call.callee}`);
              if (modCands && modCands.length === 1) targetId = modCands[0];
            }
            if (!targetId && !GENERIC_METHOD_NOISE.has(call.callee)) {
              const globalCands = lookups.byGlobalName.get(call.callee);
              if (globalCands && globalCands.length === 1) {
                targetId = globalCands[0];
              }
            }
          }
          if (targetId && targetId !== symId) {
            addEdge(symId, targetId, "calls");
          }
        }
      }
    }
  }

  return edges;
}

// ═══════════════════════════════════════════════════════════════════════════
// Workspace Scanner (`scanWorkspaceFallback`)
// ═══════════════════════════════════════════════════════════════════════════

async function walkWorkspaceFiles(wsAbs, globMatcher, maxFiles) {
  const collected = [];
  let truncated = false;
  let skipped = 0;

  async function walk(dirAbs) {
    if (truncated) return;
    let entries;
    try {
      entries = await fsp.readdir(dirAbs, { withFileTypes: true });
    } catch {
      skipped++;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (truncated) return;
      if (entry.isSymbolicLink()) continue; // Prevent symlink loops & workspace escape

      const fullAbs = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (isExcludedDirName(entry.name)) continue;
        if (
          entry.name.startsWith(".") &&
          !(globMatcher && globMatcher.explicitHiddenPrefixes.has(entry.name))
        ) {
          continue;
        }
        await walk(fullAbs);
        continue;
      }

      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (/\.(min|bundle)\.(js|mjs|cjs)$/.test(lower)) {
        skipped++;
        continue;
      }
      const ext = path.extname(lower);
      const lang = EXT_TO_LANG[ext];
      if (!lang) continue;

      const rel = toPosixRelPath(wsAbs, fullAbs);
      if (!rel || rel.startsWith("..")) continue;
      if (globMatcher && !globMatcher.match(rel)) continue;

      if (collected.length >= maxFiles) {
        truncated = true;
        return;
      }

      let st;
      try {
        st = await fsp.stat(fullAbs);
      } catch {
        skipped++;
        continue;
      }

      collected.push({
        abs: fullAbs,
        rel,
        lang,
        mtimeMs: Math.trunc(st.mtimeMs),
        size: st.size,
      });
    }
  }

  await walk(wsAbs);
  return { files: collected, truncated, skipped };
}

async function readAndParseBatch(entries, maxFileBytes) {
  const parsed = [];
  let skipped = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < entries.length) {
      const idx = cursor++;
      const item = entries[idx];
      if (item.size > maxFileBytes) {
        skipped++;
        continue;
      }
      let buf;
      try {
        buf = await fsp.readFile(item.abs);
      } catch {
        skipped++;
        continue;
      }
      // Binary guard: check first 8192 bytes for NUL byte
      const probeLen = Math.min(buf.length, 8192);
      let isBinary = false;
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) {
          isBinary = true;
          break;
        }
      }
      if (isBinary) {
        skipped++;
        continue;
      }

      const src = buf.toString("utf8");
      // Minified single-line file guard
      if (src.length > 8192 && !src.slice(0, 4096).includes("\n")) {
        skipped++;
        continue;
      }

      try {
        const res = parseSourceFile(item.rel, src, item.lang);
        parsed.push({ item, parsed: res });
      } catch (err) {
        console.error(`[ora:graph-loader] Failed to parse ${item.rel}: ${err?.message || err}`);
        skipped++;
      }
    }
  }

  const workers = [];
  const workerCount = Math.min(READ_CONCURRENCY, Math.max(1, entries.length));
  for (let w = 0; w < workerCount; w++) workers.push(worker());
  await Promise.all(workers);

  parsed.sort((a, b) => a.item.rel.localeCompare(b.item.rel));
  return { parsed, skipped };
}

function sameStringArray(a, b) {
  const aa = Array.isArray(a) ? a : [];
  const bb = Array.isArray(b) ? b : [];
  if (aa.length !== bb.length) return false;
  for (let i = 0; i < aa.length; i++) {
    if (aa[i] !== bb[i]) return false;
  }
  return true;
}

function sortNodesDeterministically(nodes) {
  nodes.sort((a, b) => {
    const pa = NODE_TYPE_PRIORITY[a.type] ?? 9;
    const pb = NODE_TYPE_PRIORITY[b.type] ?? 9;
    if (pa !== pb) return pa - pb;
    return a.id.localeCompare(b.id);
  });
  return nodes;
}

function sortLinksDeterministically(links) {
  links.sort((a, b) => {
    if (a.source !== b.source) return a.source.localeCompare(b.source);
    if (a.target !== b.target) return a.target.localeCompare(b.target);
    return a.type.localeCompare(b.type);
  });
  return links;
}

function rebuildModuleNodes(nodeMap, filePkgNames) {
  // Remove stale module nodes and recompute from current file nodes
  for (const [id, n] of Array.from(nodeMap.entries())) {
    if (n.type === "module") nodeMap.delete(id);
  }
  const modLoc = new Map();
  const modPkg = new Map();
  for (const n of nodeMap.values()) {
    if (n.type === "file" && n.file) {
      const mod = moduleOfRel(n.file);
      modLoc.set(mod, (modLoc.get(mod) || 0) + (n.loc || n.end_line || 0));
      const pkg = filePkgNames.get(n.file);
      if (pkg) modPkg.set(mod, pkg);
    }
  }
  for (const [mod, loc] of modLoc.entries()) {
    const disp = modPkg.get(mod) || (mod === "__root__" ? "." : path.posix.basename(mod));
    nodeMap.set(`module:${mod}`, {
      id: `module:${mod}`,
      type: "module",
      name: disp,
      qualname: mod,
      module: mod,
      loc,
      is_package: true,
    });
  }
  return new Set(modLoc.keys());
}

/**
 * Zero-dependency multi-language workspace scanner (TS/TSX/JS/JSX/MJS/CJS, Go, Python).
 * Supports `incremental` and `full` modes, `include_globs`, and atomic persistence to `.agents/code_graph.json`.
 * @param {string} workspaceDir
 * @param {{
 *   mode?: "incremental" | "full",
 *   include_globs?: string[],
 *   include_external?: boolean,
 *   max_file_bytes?: number,
 *   max_files?: number,
 *   write_disk?: boolean,
 * }} [opts]
 */
function escapeRegExpLiteral(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MAX_INCOMING_RELINK_SCAN_FILES = 500;
const MAX_RELINK_TOKENS = 200;

/**
 * Find unchanged workspace files whose text references newly introduced file stems or symbol names,
 * so incremental sync re-parses and re-links incoming cross-file edges without forcing a full rebuild.
 */
async function findUnchangedReferrers(
  unchangedFiles,
  addedTokens,
  maxFileBytes,
  maxScanFiles = MAX_INCOMING_RELINK_SCAN_FILES
) {
  if (!unchangedFiles.length || addedTokens.size === 0) {
    return { matched: [], skipped: false };
  }
  if (unchangedFiles.length > maxScanFiles) {
    return { matched: [], skipped: true };
  }

  const tokens = [...addedTokens]
    .filter((t) => typeof t === "string" && t.length >= 2)
    .slice(0, MAX_RELINK_TOKENS);
  if (tokens.length === 0) {
    return { matched: [], skipped: false };
  }

  const pattern = new RegExp(`\\b(?:${tokens.map(escapeRegExpLiteral).join("|")})\\b`);
  const matched = [];

  for (let i = 0; i < unchangedFiles.length; i += READ_CONCURRENCY) {
    const chunk = unchangedFiles.slice(i, i + READ_CONCURRENCY);
    const results = await Promise.all(
      chunk.map(async (item) => {
        if (item.size > maxFileBytes) return null;
        try {
          const text = await fsp.readFile(item.abs, "utf8");
          return pattern.test(text) ? item : null;
        } catch {
          return null;
        }
      })
    );
    for (const hit of results) {
      if (hit) matched.push(hit);
    }
  }
  return { matched, skipped: false };
}

export async function scanWorkspaceFallback(workspaceDir, opts = {}) {
  const wsAbs = path.resolve(workspaceDir);
  const writeDisk = opts.write_disk !== false;
  if (!writeDisk) {
    return scanWorkspaceFallbackCore(wsAbs, opts);
  }
  const oraPaths = getOraPaths(wsAbs);
  const lockPath = path.join(oraPaths.runtimeDir, "locks", "code_graph_sync.lock");
  return withFileLockAsync(
    lockPath,
    async () => {
      const result = await scanWorkspaceFallbackCore(wsAbs, opts);
      if (typeof opts.afterWrite === "function") {
        await opts.afterWrite(result);
      }
      return result;
    },
    { timeoutMs: 15_000, staleMs: 60_000 }
  );
}

async function scanWorkspaceFallbackCore(wsAbs, opts = {}) {
  const t0 = performance.now();
  const { codeGraphFile } = getOraPaths(wsAbs);

  const requestedMode = opts.mode === "full" ? "full" : "incremental";
  const includeGlobs = Array.isArray(opts.include_globs)
    ? opts.include_globs.filter((g) => typeof g === "string" && g.trim()).map((g) => g.trim())
    : [];
  const includeExternal = opts.include_external === true;
  const maxFileBytes = Number.isInteger(opts.max_file_bytes) && opts.max_file_bytes > 0
    ? opts.max_file_bytes
    : DEFAULT_MAX_FILE_BYTES;
  const maxFiles = Number.isInteger(opts.max_files) && opts.max_files > 0
    ? opts.max_files
    : DEFAULT_MAX_FILES;
  const maxRelinkScanFiles =
    Number.isInteger(opts.max_relink_scan_files) && opts.max_relink_scan_files >= 0
      ? opts.max_relink_scan_files
      : MAX_INCOMING_RELINK_SCAN_FILES;
  const writeDisk = opts.write_disk !== false;
  let incomingRelinkSkipped = false;

  const globMatcher = compileGlobList(includeGlobs);
  const walked = await walkWorkspaceFiles(wsAbs, globMatcher, maxFiles);
  let filesSkipped = walked.skipped;

  // Attempt to load existing graph for incremental diff
  let existingGraph = null;
  if (requestedMode === "incremental") {
    try {
      existingGraph = loadCodeGraph(wsAbs);
    } catch (err) {
      console.error(
        `[ora:graph-loader] Existing graph unreadable/corrupted during incremental sync, upgrading to full rebuild: ${err?.message || err}`
      );
      existingGraph = null;
    }
  }

  const canIncremental =
    requestedMode === "incremental" &&
    existingGraph !== null &&
    existingGraph.generator === ORA_GENERATOR &&
    existingGraph.fileMtimes.size > 0 &&
    sameStringArray(existingGraph.meta?.include_globs, includeGlobs);

  let modeExecuted = canIncremental ? "incremental" : "full";

  const currentFileMap = new Map();
  for (const f of walked.files) currentFileMap.set(f.rel, f);

  let filesToParse = walked.files;
  let deletedFiles = [];

  if (canIncremental) {
    const changed = [];
    for (const f of walked.files) {
      const prevMtime = existingGraph.fileMtimes.get(f.rel);
      const prevSize = existingGraph.fileSizes.get(f.rel);
      if (prevMtime !== f.mtimeMs || (prevSize !== undefined && prevSize !== f.size)) {
        changed.push(f);
      }
    }
    for (const oldRel of existingGraph.fileMtimes.keys()) {
      if (!currentFileMap.has(oldRel)) {
        deletedFiles.push(oldRel);
      }
    }

    // Zero-change fast path: skip parsing & disk write
    if (changed.length === 0 && deletedFiles.length === 0) {
      return {
        files_scanned: 0,
        files_total: existingGraph.stats.files,
        files_removed: 0,
        files_skipped: filesSkipped,
        nodes_count: existingGraph.stats.nodes,
        edges_count: existingGraph.stats.edges,
        mode_executed: "incremental",
        truncated: walked.truncated,
        graph_path: codeGraphFile,
        duration_ms: Math.max(0, Math.round(performance.now() - t0)),
        graph: existingGraph,
      };
    }

    // Upgrade to full when > 50% of files changed to guarantee spotless cross-file edges
    if (walked.files.length > 0 && changed.length > walked.files.length * 0.5) {
      modeExecuted = "full";
      filesToParse = walked.files;
      deletedFiles = [];
    } else {
      filesToParse = changed;
    }
  }

  const batch = await readAndParseBatch(filesToParse, maxFileBytes);
  filesSkipped += batch.skipped;

  const goModulePath = detectGoModulePath(wsAbs);
  const nodeMap = new Map();
  const filePkgNames = new Map();
  const fileMtimesObj = {};
  const fileSizesObj = {};

  /** @type {Array<{ source: string, target: string, type: string }>} */
  let preservedLinks = [];

  if (modeExecuted === "incremental" && existingGraph) {
    const invalidatedFiles = new Set(deletedFiles);
    for (const f of filesToParse) invalidatedFiles.add(f.rel);

    // Collect newly introduced file stems & symbol names to re-link incoming edges from unchanged files
    const addedTokens = new Set();
    for (const { item, parsed } of batch.parsed) {
      if (!existingGraph.fileMtimes.has(item.rel)) {
        const stem = path.posix.basename(item.rel, path.posix.extname(item.rel));
        if (stem && stem.length >= 2 && stem !== "index") {
          addedTokens.add(stem);
        }
      }
      for (const n of buildNodesForParsedFile(parsed)) {
        if (n.type === "file" || n.type === "module" || n.type === "external") continue;
        if (
          !existingGraph.nodes.has(n.id) &&
          typeof n.name === "string" &&
          n.name.length >= 2 &&
          !CALL_NOISE_NAMES.has(n.name) &&
          !GENERIC_METHOD_NOISE.has(n.name)
        ) {
          addedTokens.add(n.name);
        }
      }
    }

    if (addedTokens.size > 0) {
      const unchangedCandidates = walked.files.filter((f) => !invalidatedFiles.has(f.rel));
      const relinkSearch = await findUnchangedReferrers(
        unchangedCandidates,
        addedTokens,
        maxFileBytes,
        maxRelinkScanFiles
      );
      if (relinkSearch.skipped) {
        incomingRelinkSkipped = true;
      } else if (relinkSearch.matched.length > 0) {
        const relinkBatch = await readAndParseBatch(relinkSearch.matched, maxFileBytes);
        filesSkipped += relinkBatch.skipped;
        for (const entry of relinkBatch.parsed) {
          invalidatedFiles.add(entry.item.rel);
          batch.parsed.push(entry);
        }
      }
    }

    // Keep unchanged nodes
    for (const [id, n] of existingGraph.nodes.entries()) {
      if (n.type === "module") continue;
      if (n.file && invalidatedFiles.has(n.file)) continue;
      // Preserve unchanged file/symbol/external nodes
      nodeMap.set(id, { ...n });
    }

    // Keep unchanged file mtimes/sizes
    for (const [rel, mtime] of existingGraph.fileMtimes.entries()) {
      if (!invalidatedFiles.has(rel) && currentFileMap.has(rel)) {
        fileMtimesObj[rel] = mtime;
        const sz = existingGraph.fileSizes.get(rel);
        if (sz !== undefined) fileSizesObj[rel] = sz;
      }
    }

    // Add newly parsed nodes
    for (const { item, parsed } of batch.parsed) {
      fileMtimesObj[item.rel] = item.mtimeMs;
      fileSizesObj[item.rel] = item.size;
      if (parsed.pkgName) filePkgNames.set(item.rel, parsed.pkgName);
      for (const n of buildNodesForParsedFile(parsed)) {
        nodeMap.set(n.id, n);
      }
    }

    const knownModules = rebuildModuleNodes(nodeMap, filePkgNames);
    const knownFiles = new Set(Object.keys(fileMtimesObj));

    // Preserve edges whose source belongs to an unchanged file (or module->unchanged file)
    // and whose target still exists in the updated nodeMap
    for (const edgeArr of existingGraph.outEdges.values()) {
      for (const e of edgeArr) {
        const srcNode = existingGraph.nodes.get(e.source);
        if (!srcNode) continue;
        if (srcNode.file && invalidatedFiles.has(srcNode.file)) continue;
        if (nodeMap.has(e.source) && nodeMap.has(e.target)) {
          preservedLinks.push({ source: e.source, target: e.target, type: e.type });
        }
      }
    }

    // Link newly parsed files against full merged nodeMap
    const newLinks = linkParsedFiles(
      batch.parsed.map((b) => b.parsed),
      nodeMap,
      knownFiles,
      knownModules,
      goModulePath,
      includeExternal
    );

    const mergedLinkSet = new Set();
    const mergedLinks = [];
    for (const l of [...preservedLinks, ...newLinks]) {
      if (!nodeMap.has(l.source) || !nodeMap.has(l.target)) continue;
      const key = `${l.source}\0${l.target}\0${l.type}`;
      if (mergedLinkSet.has(key)) continue;
      mergedLinkSet.add(key);
      mergedLinks.push(l);
    }
    preservedLinks = mergedLinks;
  } else {
    // Full scan
    for (const { item, parsed } of batch.parsed) {
      fileMtimesObj[item.rel] = item.mtimeMs;
      fileSizesObj[item.rel] = item.size;
      if (parsed.pkgName) filePkgNames.set(item.rel, parsed.pkgName);
      for (const n of buildNodesForParsedFile(parsed)) {
        nodeMap.set(n.id, n);
      }
    }
    const knownModules = rebuildModuleNodes(nodeMap, filePkgNames);
    const knownFiles = new Set(Object.keys(fileMtimesObj));
    preservedLinks = linkParsedFiles(
      batch.parsed.map((b) => b.parsed),
      nodeMap,
      knownFiles,
      knownModules,
      goModulePath,
      includeExternal
    );
  }

  // Sort deterministic output arrays and mtime maps
  const finalNodes = sortNodesDeterministically(Array.from(nodeMap.values()));
  const finalLinks = sortLinksDeterministically(preservedLinks);

  const sortedMtimes = {};
  const sortedSizes = {};
  for (const rel of Object.keys(fileMtimesObj).sort()) {
    sortedMtimes[rel] = fileMtimesObj[rel];
    if (fileSizesObj[rel] !== undefined) sortedSizes[rel] = fileSizesObj[rel];
  }

  const generatedAt = new Date().toISOString();
  const stats = computeStats(finalNodes, finalLinks);
  const rawGraphDoc = {
    version: GRAPH_VERSION,
    generated_at: generatedAt,
    meta: {
      project: path.basename(wsAbs),
      root: wsAbs,
      generated_at: generatedAt,
      generator: ORA_GENERATOR,
      include_globs: includeGlobs,
      stats,
    },
    file_mtimes: sortedMtimes,
    file_sizes: sortedSizes,
    nodes: finalNodes,
    links: finalLinks,
  };

  if (writeDisk) {
    atomicWriteJson(codeGraphFile, rawGraphDoc, { compact: true });
    invalidateGraphCache(wsAbs);
  }

  const indexed = buildCodeGraphIndex(rawGraphDoc, wsAbs, codeGraphFile);
  if (writeDisk) {
    try {
      const st = fs.statSync(codeGraphFile);
      setCachedGraph(wsAbs, `${st.mtimeMs}:${st.size}:${st.ino}`, indexed);
    } catch {
      // Ignore stat error after write
    }
  }

  return {
    files_scanned: batch.parsed.length,
    files_total: indexed.stats.files,
    files_removed: deletedFiles.length,
    files_skipped: filesSkipped,
    nodes_count: indexed.stats.nodes,
    edges_count: indexed.stats.edges,
    mode_executed: modeExecuted,
    truncated: walked.truncated,
    ...(incomingRelinkSkipped ? { incoming_relink_skipped: true } : {}),
    graph_path: codeGraphFile,
    duration_ms: Math.max(0, Math.round(performance.now() - t0)),
    graph: indexed,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Shared Anchor Resolution Contract (`resolveAnchor` for feature-store.mjs)
// ═══════════════════════════════════════════════════════════════════════════

function isKnownPrefixedAnchor(anchor) {
  return KNOWN_ANCHOR_PREFIXES.some((p) => anchor.startsWith(p));
}

function hasUnsafePathTraversal(str) {
  if (!str || str.includes("\0")) return true;
  const norm = str.replaceAll("\\", "/");
  if (norm.startsWith("/") || /^[A-Za-z]:\//.test(norm)) return true;
  return norm.split("/").includes("..");
}

/**
 * Validate and normalize a feature anchor against an indexed code graph.
 * Supports 6 anchor forms bidirectionally across Ora & `code-graph-nexus` graphs:
 *   1. Exact Ora canonical ID (`function:src/auth.ts:verify`)
 *   2. Legacy `code-graph-nexus` ID (`function:src.verify`)
 *   3. File-prefixed anchor (`file:src/auth.ts`)
 *   4. Bare relative file path (`src/auth.ts`)
 *   5. Shorthand `file:symbol` (`src/auth.ts:verify` / `src/auth.ts:Auth.login`)
 *   6. Module anchor (`module:src/auth`)
 *
 * @param {ReturnType<typeof buildCodeGraphIndex> | null} graph
 * @param {string} anchor
 */
export function resolveAnchor(graph, anchor) {
  const input = typeof anchor === "string" ? anchor : "";
  const trimmed = input.trim();

  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    return {
      valid: false,
      input,
      normalized_anchor: "",
      canonical_ids: [],
      files: [],
      reason: "invalid_anchor_format",
    };
  }

  let normalized = trimmed.replaceAll("\\", "/");
  let isFileLike = false;

  if (normalized.startsWith("file:")) {
    isFileLike = true;
    const pathPart = normalized.slice(5);
    if (hasUnsafePathTraversal(pathPart)) {
      return {
        valid: false,
        input,
        normalized_anchor: normalized,
        canonical_ids: [],
        files: [],
        reason: "invalid_anchor_format",
      };
    }
    normalized = `file:${normalizeRelPath(pathPart)}`;
  } else if (!isKnownPrefixedAnchor(normalized)) {
    // Could be bare relative path `src/auth.ts` or shorthand `src/auth.ts:symbol`
    const colonIdx = normalized.lastIndexOf(":");
    if (colonIdx > 0) {
      const left = normalized.slice(0, colonIdx);
      const right = normalized.slice(colonIdx + 1);
      if (hasUnsafePathTraversal(left) || !right) {
        return {
          valid: false,
          input,
          normalized_anchor: normalized,
          canonical_ids: [],
          files: [],
          reason: "invalid_anchor_format",
        };
      }
      normalized = `${normalizeRelPath(left)}:${right}`;
    } else {
      isFileLike = true;
      if (hasUnsafePathTraversal(normalized)) {
        return {
          valid: false,
          input,
          normalized_anchor: normalized,
          canonical_ids: [],
          files: [],
          reason: "invalid_anchor_format",
        };
      }
      normalized = normalizeRelPath(normalized);
    }
  }

  if (!graph || !(graph.nodes instanceof Map) || graph.exists === false) {
    return {
      valid: false,
      input,
      normalized_anchor: normalized,
      canonical_ids: [],
      files: [],
      reason: "code_graph_missing",
    };
  }

  // 1. Exact node ID
  if (graph.nodes.has(normalized)) {
    const node = graph.nodes.get(normalized);
    const files = node.file ? [node.file] : [];
    if (node.type === "module" && node.module) {
      for (const f of graph.fileIndex.keys()) {
        if (moduleOfRel(f) === node.module) files.push(f);
      }
    }
    return {
      valid: true,
      input,
      normalized_anchor: normalized,
      canonical_ids: [normalized],
      files,
    };
  }

  // 2. Alias index (cross-format nexus <-> Ora IDs & `file:symbol`)
  if (graph.aliasIndex && graph.aliasIndex.has(normalized)) {
    const ids = [...graph.aliasIndex.get(normalized)];
    const fileSet = new Set();
    for (const id of ids) {
      const f = graph.nodes.get(id)?.file;
      if (f) fileSet.add(f);
    }
    return {
      valid: true,
      input,
      normalized_anchor: normalized,
      canonical_ids: ids,
      files: Array.from(fileSet),
    };
  }

  // 3. File path anchor (`file:<rel>` or `<rel>`) — works even on nexus graphs without `file:` nodes
  const relCandidate = normalized.startsWith("file:") ? normalized.slice(5) : normalized;
  if (graph.fileIndex.has(relCandidate)) {
    const ids = [...graph.fileIndex.get(relCandidate)];
    const fileNodeId = `file:${relCandidate}`;
    const canonical = graph.nodes.has(fileNodeId) ? [fileNodeId] : ids;
    return {
      valid: true,
      input,
      normalized_anchor: normalized,
      canonical_ids: canonical,
      files: [relCandidate],
    };
  }

  // 4. Module anchor fallback (`module:<dir>` against fileIndex directories)
  if (normalized.startsWith("module:")) {
    const targetMod = normalized.slice(7);
    const matchedFiles = [];
    const matchedIds = [];
    for (const [f, ids] of graph.fileIndex.entries()) {
      if (moduleOfRel(f) === targetMod) {
        matchedFiles.push(f);
        if (ids.length > 0) matchedIds.push(ids[0]);
      }
    }
    if (matchedFiles.length > 0) {
      return {
        valid: true,
        input,
        normalized_anchor: normalized,
        canonical_ids: matchedIds,
        files: matchedFiles,
      };
    }
  }

  return {
    valid: false,
    input,
    normalized_anchor: normalized,
    canonical_ids: [],
    files: [],
    reason: isFileLike ? "file_not_found" : "node_not_found",
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Deterministic K-Hop Subgraph Extraction & Token Budget Control
// ═══════════════════════════════════════════════════════════════════════════

function projectCompactNode(node) {
  const out = {
    id: node.id,
    type: node.type,
    name: node.name,
  };
  if (node.file) out.file = node.file;
  if (node.start_line) out.start_line = node.start_line;
  if (node.end_line) out.end_line = node.end_line;
  return out;
}

function projectCompactNeighbor(node, edgeType, hop, via) {
  const out = projectCompactNode(node);
  out.edge = edgeType;
  out.hop = hop;
  if (hop >= 2 && via) out.via = via;
  return out;
}

function resolveTargetSeeds(graph, rawTarget) {
  const trimmed = typeof rawTarget === "string" ? rawTarget.trim() : "";
  if (!trimmed) return { matchedBy: "not_found", seedIds: [] };

  const q = trimmed.replaceAll("\\", "/");
  const normRel = normalizeRelPath(q);

  // Tier 1: Exact node.id (or prefixed cross-format node ID via aliasIndex)
  if (graph.nodes.has(q)) {
    return { matchedBy: "exact_id", seedIds: [q] };
  }
  if (isKnownPrefixedAnchor(q) && !q.startsWith("file:") && graph.aliasIndex && graph.aliasIndex.has(q)) {
    return { matchedBy: "exact_id", seedIds: graph.aliasIndex.get(q).slice(0, 8) };
  }

  // Tier 2: Relative file path (supports `file:a/b.ts` and `a/b.ts`)
  const pathKey = q.startsWith("file:") ? normalizeRelPath(q.slice(5)) : normRel;
  if (pathKey && graph.fileIndex.has(pathKey)) {
    const fileNodeId = `file:${pathKey}`;
    if (graph.nodes.has(fileNodeId)) {
      return { matchedBy: "file_path", seedIds: [fileNodeId] };
    }
    return { matchedBy: "file_path", seedIds: graph.fileIndex.get(pathKey).slice(0, 12) };
  }

  // Tier 3: `file:symbol` or `file#symbol`
  let sepIdx = q.lastIndexOf("#");
  if (sepIdx === -1 && !isKnownPrefixedAnchor(q)) {
    const colon = q.lastIndexOf(":");
    if (colon > 0) {
      const left = q.slice(0, colon);
      if (left.includes("/") || left.includes(".")) {
        sepIdx = colon;
      }
    }
  }
  if (sepIdx > 0) {
    const filePart = normalizeRelPath(q.slice(0, sepIdx));
    const symPart = q.slice(sepIdx + 1).trim();
    if (filePart && symPart) {
      let candidateFiles = [];
      if (graph.fileIndex.has(filePart)) {
        candidateFiles = [filePart];
      } else {
        const suffix = `/${filePart}`;
        for (const f of graph.fileIndex.keys()) {
          if (f === filePart || f.endsWith(suffix)) candidateFiles.push(f);
        }
        candidateFiles.sort();
      }

      const exactMatches = [];
      const ciMatches = [];
      const symLower = symPart.toLowerCase();
      for (const f of candidateFiles) {
        for (const id of graph.fileIndex.get(f) || []) {
          const n = graph.nodes.get(id);
          if (!n || n.type === "file") continue;
          const fullSym = n.receiver ? `${n.receiver}.${n.name}` : n.name;
          if (n.name === symPart || fullSym === symPart) {
            exactMatches.push(id);
          } else if (n.name.toLowerCase() === symLower || fullSym.toLowerCase() === symLower) {
            ciMatches.push(id);
          }
        }
      }
      const chosen = exactMatches.length > 0 ? exactMatches : ciMatches;
      if (chosen.length > 0) {
        return { matchedBy: "file_symbol", seedIds: chosen.slice(0, 8) };
      }
    }
  }

  // Tier 4: Exact symbol name (including `Class.method`)
  const qLower = q.toLowerCase();
  const exactSymIds = [];
  if (graph.symbolIndex.has(qLower)) {
    exactSymIds.push(...graph.symbolIndex.get(qLower));
  }
  if (q.includes(".") && exactSymIds.length === 0) {
    for (const n of graph.nodes.values()) {
      if (n.type === "method" && n.receiver) {
        if (`${n.receiver}.${n.name}`.toLowerCase() === qLower) {
          exactSymIds.push(n.id);
        }
      }
    }
  }
  if (exactSymIds.length > 0) {
    const sorted = Array.from(new Set(exactSymIds)).sort((a, b) => {
      const na = graph.nodes.get(a);
      const nb = graph.nodes.get(b);
      const caseA = na?.name === q ? 0 : 1;
      const caseB = nb?.name === q ? 0 : 1;
      if (caseA !== caseB) return caseA - caseB;
      const pa = NODE_TYPE_PRIORITY[na?.type] ?? 9;
      const pb = NODE_TYPE_PRIORITY[nb?.type] ?? 9;
      if (pa !== pb) return pa - pb;
      return a.localeCompare(b);
    });
    return { matchedBy: "exact_symbol", seedIds: sorted.slice(0, 8) };
  }

  // Tier 5: Fuzzy substring match (deterministic ranking)
  const scored = [];
  for (const n of graph.nodes.values()) {
    if (n.type === "external") continue;
    const nameLower = n.name.toLowerCase();
    const pathOrQual = (n.file || n.qualname || "").toLowerCase();
    let score = 0;
    if (nameLower.startsWith(qLower)) score = 3;
    else if (nameLower.includes(qLower)) score = 2;
    else if (pathOrQual.includes(qLower)) score = 1;
    if (score > 0) {
      scored.push({ id: n.id, score, len: n.name.length, typePrio: NODE_TYPE_PRIORITY[n.type] ?? 9 });
    }
  }
  if (scored.length > 0) {
    scored.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      if (a.typePrio !== b.typePrio) return a.typePrio - b.typePrio;
      if (a.len !== b.len) return a.len - b.len;
      return a.id.localeCompare(b.id);
    });
    return { matchedBy: "fuzzy_substring", seedIds: scored.slice(0, 5).map((s) => s.id) };
  }

  return { matchedBy: "not_found", seedIds: [] };
}

function expandDirectionalBfs(graph, seedIds, direction, maxHops) {
  const seedSet = new Set(seedIds);
  const visited = new Set(seedIds);
  /** @type {Array<{ node: any, edge: string, hop: number, via?: string }>} */
  const hop1 = [];
  /** @type {Array<{ node: any, edge: string, hop: number, via?: string }>} */
  const hop2 = [];

  const depTypes = new Set(["calls", "imports", "inherits"]);

  // Build hop-1 queue sources; if a seed is a `file:` node, also inspect cross-file dep edges of its symbols
  const hop1Pairs = []; // { fromId, allowContains, ignoreSameFile }
  for (const sid of seedIds) {
    const sNode = graph.nodes.get(sid);
    if (!sNode) continue;
    const isContainer = sNode.type === "file" || sNode.type === "class" || sNode.type === "module";
    hop1Pairs.push({
      fromId: sid,
      allowContains: direction === "out" && isContainer,
      ignoreSameFile: null,
    });
    if (sNode.type === "file" && sNode.file) {
      for (const childId of graph.fileIndex.get(sNode.file) || []) {
        if (childId === sid) continue;
        hop1Pairs.push({
          fromId: childId,
          allowContains: false,
          ignoreSameFile: sNode.file,
        });
      }
    }
  }

  const hop1Candidates = new Map(); // peerId -> { node, edge, via }
  for (const item of hop1Pairs) {
    const edges =
      direction === "in"
        ? graph.inEdges.get(item.fromId) || []
        : graph.outEdges.get(item.fromId) || [];
    for (const e of edges) {
      const allowed = depTypes.has(e.type) || (item.allowContains && e.type === "contains");
      if (!allowed) continue;
      const peerId = direction === "in" ? e.source : e.target;
      if (seedSet.has(peerId)) continue;
      const peerNode = graph.nodes.get(peerId);
      if (!peerNode) continue;
      if (item.ignoreSameFile && peerNode.file === item.ignoreSameFile) continue;

      const prev = hop1Candidates.get(peerId);
      if (!prev || (EDGE_PRIORITY[e.type] ?? 9) < (EDGE_PRIORITY[prev.edge] ?? 9)) {
        hop1Candidates.set(peerId, { node: peerNode, edge: e.type, hop: 1, via: item.fromId });
      }
    }
  }

  for (const entry of hop1Candidates.values()) {
    visited.add(entry.node.id);
    hop1.push(entry);
  }
  hop1.sort((a, b) => {
    const pa = EDGE_PRIORITY[a.edge] ?? 9;
    const pb = EDGE_PRIORITY[b.edge] ?? 9;
    if (pa !== pb) return pa - pb;
    return a.node.id.localeCompare(b.node.id);
  });

  if (maxHops >= 2) {
    const hop2Candidates = new Map();
    for (const h1 of hop1) {
      // Never expand 2nd hop through a `contains` edge (prevents directory/module blow-up)
      if (h1.edge === "contains") continue;
      const edges =
        direction === "in"
          ? graph.inEdges.get(h1.node.id) || []
          : graph.outEdges.get(h1.node.id) || [];
      for (const e of edges) {
        if (!depTypes.has(e.type)) continue;
        const peerId = direction === "in" ? e.source : e.target;
        if (visited.has(peerId)) continue;
        const peerNode = graph.nodes.get(peerId);
        if (!peerNode) continue;

        const prev = hop2Candidates.get(peerId);
        if (!prev || (EDGE_PRIORITY[e.type] ?? 9) < (EDGE_PRIORITY[prev.edge] ?? 9)) {
          hop2Candidates.set(peerId, { node: peerNode, edge: e.type, hop: 2, via: h1.node.id });
        }
      }
    }
    for (const entry of hop2Candidates.values()) {
      visited.add(entry.node.id);
      hop2.push(entry);
    }
    hop2.sort((a, b) => {
      const pa = EDGE_PRIORITY[a.edge] ?? 9;
      const pb = EDGE_PRIORITY[b.edge] ?? 9;
      if (pa !== pb) return pa - pb;
      return a.node.id.localeCompare(b.node.id);
    });
  }

  return { hop1, hop2 };
}

/**
 * Extract a deterministic, token-budgeted k-hop subgraph around `target`.
 * @param {ReturnType<typeof buildCodeGraphIndex> | null} graph
 * @param {string} target
 * @param {number} [hops=1]
 * @param {number} [maxTokens=800]
 */
export function extractKHopSubgraph(graph, target, hops = 1, maxTokens = 800) {
  const clampedHops = Math.min(2, Math.max(1, Math.trunc(Number(hops) || 1)));
  const budgetLimit = Math.min(4000, Math.max(120, Math.trunc(Number(maxTokens) || 800)));

  if (!graph || !(graph.nodes instanceof Map) || graph.nodes.size === 0) {
    return {
      target: String(target || ""),
      matched_by: "empty_graph",
      hops: clampedHops,
      matched_nodes: [],
      callers: [],
      callees: [],
      involved_node_ids: [],
      involved_files: [],
      budget: {
        max_tokens: budgetLimit,
        estimated_tokens: 20,
        truncated: false,
        omitted_matched: 0,
        omitted_callers: 0,
        omitted_callees: 0,
      },
    };
  }

  const { matchedBy, seedIds } = resolveTargetSeeds(graph, target);
  if (seedIds.length === 0) {
    return {
      target: String(target || ""),
      matched_by: matchedBy,
      hops: clampedHops,
      matched_nodes: [],
      callers: [],
      callees: [],
      involved_node_ids: [],
      involved_files: [],
      budget: {
        max_tokens: budgetLimit,
        estimated_tokens: 24,
        truncated: false,
        omitted_matched: 0,
        omitted_callers: 0,
        omitted_callees: 0,
      },
    };
  }

  const callersBfs = expandDirectionalBfs(graph, seedIds, "in", clampedHops);
  const calleesBfs = expandDirectionalBfs(graph, seedIds, "out", clampedHops);

  const matchedCandidates = seedIds
    .map((id) => graph.nodes.get(id))
    .filter(Boolean)
    .map((n) => projectCompactNode(n));

  const callersHop1 = callersBfs.hop1.map((x) => projectCompactNeighbor(x.node, x.edge, 1));
  const calleesHop1 = calleesBfs.hop1.map((x) => projectCompactNeighbor(x.node, x.edge, 1));
  const callersHop2 = callersBfs.hop2.map((x) => projectCompactNeighbor(x.node, x.edge, 2, x.via));
  const calleesHop2 = calleesBfs.hop2.map((x) => projectCompactNeighbor(x.node, x.edge, 2, x.via));

  const hasNeighbors =
    callersHop1.length + calleesHop1.length + callersHop2.length + calleesHop2.length > 0;

  // Deterministic 4-stage token budget packing
  const matchedOut = [];
  const callersOut = [];
  const calleesOut = [];
  let omittedMatched = 0;
  let omittedCallers = 0;
  let omittedCallees = 0;

  // Shell overhead (~32 tokens for keys & outer envelope)
  let usedTokens = 32;

  // Stage 1: Matched nodes (1st matched node guaranteed; cap extra seeds at 45% if neighbors exist)
  const matchedSoftCap = hasNeighbors ? Math.floor(budgetLimit * 0.45) : budgetLimit;
  for (let i = 0; i < matchedCandidates.length; i++) {
    const item = matchedCandidates[i];
    const cost = estimateTokens(item) + 1;
    if (i === 0 || usedTokens + cost <= matchedSoftCap) {
      matchedOut.push(item);
      usedTokens += cost;
    } else {
      omittedMatched++;
    }
  }

  // Helper for balanced Round-Robin packing of caller & callee lists at a given hop level
  const packRoundRobin = (cList, dList) => {
    let ci = 0;
    let di = 0;
    let cStopped = false;
    let dStopped = false;

    while ((ci < cList.length && !cStopped) || (di < dList.length && !dStopped)) {
      if (ci < cList.length && !cStopped) {
        const item = cList[ci];
        const cost = estimateTokens(item) + 1;
        if (usedTokens + cost <= budgetLimit) {
          callersOut.push(item);
          usedTokens += cost;
          ci++;
        } else {
          cStopped = true;
        }
      }
      if (di < dList.length && !dStopped) {
        const item = dList[di];
        const cost = estimateTokens(item) + 1;
        if (usedTokens + cost <= budgetLimit) {
          calleesOut.push(item);
          usedTokens += cost;
          di++;
        } else {
          dStopped = true;
        }
      }
    }

    const cOmit = cList.length - ci;
    const dOmit = dList.length - di;
    omittedCallers += cOmit;
    omittedCallees += dOmit;
    return cOmit === 0 && dOmit === 0;
  };

  // Stage 2: 1-hop callers & callees (balanced)
  const hop1Complete = packRoundRobin(callersHop1, calleesHop1);

  // Stage 3: 2-hop callers & callees (only when hops===2 and hop-1 fit cleanly)
  if (clampedHops >= 2) {
    if (hop1Complete && usedTokens < budgetLimit) {
      packRoundRobin(callersHop2, calleesHop2);
    } else {
      omittedCallers += callersHop2.length;
      omittedCallees += calleesHop2.length;
    }
  }

  // Stage 4: Collect involved node IDs & file paths for feature-store reverse lookup
  const involvedNodeSet = new Set();
  const involvedFileSet = new Set();
  for (const list of [matchedOut, callersOut, calleesOut]) {
    for (const item of list) {
      involvedNodeSet.add(item.id);
      if (item.file) involvedFileSet.add(item.file);
    }
  }
  // If a matched node is a `file:` node, also include its contained symbol IDs for feature recall
  for (const mNode of matchedOut) {
    if (mNode.type === "file" && mNode.file) {
      for (const symId of graph.fileIndex.get(mNode.file) || []) {
        involvedNodeSet.add(symId);
      }
    }
  }

  const finalPayloadEst = estimateTokens({
    matched_nodes: matchedOut,
    callers: callersOut,
    callees: calleesOut,
  });

  return {
    target: String(target || ""),
    matched_by: matchedBy,
    hops: clampedHops,
    matched_nodes: matchedOut,
    callers: callersOut,
    callees: calleesOut,
    involved_node_ids: Array.from(involvedNodeSet),
    involved_files: Array.from(involvedFileSet),
    budget: {
      max_tokens: budgetLimit,
      estimated_tokens: finalPayloadEst,
      truncated: omittedMatched > 0 || omittedCallers > 0 || omittedCallees > 0,
      omitted_matched: omittedMatched,
      omitted_callers: omittedCallers,
      omitted_callees: omittedCallees,
    },
  };
}
