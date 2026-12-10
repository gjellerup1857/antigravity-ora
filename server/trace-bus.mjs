/**
 * Cross-subagent shared Trace Bus backed by append-only `.agents/runtime/traces.jsonl`
 * with mandatory secret redaction, 4-stage size budget enforcement, rolling-window tail loading,
 * corrupted-line tolerance, file-fingerprint caching, and bilingual BM25F search.
 *
 * Compatible with Phase 1 (`capture_once`) and Phase 2 (`post_tool_hook`) trace records.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BM25Index, TRACE_STOPWORDS } from "./bm25.mjs";
import { ensureDir, getOraPaths, toPosixRelPath } from "./fs-utils.mjs";
import { redactObject, redactSecrets } from "./redact.mjs";

export const TRACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/;
const SAFE_SHORT_TRACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const MAX_RECORD_BYTES = 16 * 1024;
export const DEFAULT_MAX_RECORDS = 2000;
export const DEFAULT_MAX_TAIL_BYTES = 16 * 1024 * 1024;

const VALID_SOURCES = new Set(["capture_once", "post_tool_hook"]);
const MAX_CACHED_WORKSPACES = 8;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const DEFAULT_RECENCY_WEIGHT = 0.15;

// LRU cache keyed by resolved traces.jsonl path -> { ino, size, mtimeMs, maxRecords, maxTailBytes, data, bm25 }
const traceCache = new Map();

function generateFallbackTraceId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp =
    String(d.getUTCFullYear()) +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds());
  const hex = crypto.randomBytes(4).toString("hex");
  return `tr_${stamp}_${hex}`;
}

function sanitizeTraceId(rawId) {
  if (typeof rawId === "string") {
    const trimmed = rawId.trim();
    if (SAFE_SHORT_TRACE_ID_RE.test(trimmed)) {
      return trimmed;
    }
    const cleaned = trimmed.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^[_-]+/, "");
    if (TRACE_ID_RE.test(cleaned)) {
      return cleaned;
    }
  }
  return generateFallbackTraceId();
}

function toNonNegInt(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function toSignedInt(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.trunc(n);
}

function normalizeTimestamp(rawTs) {
  if (typeof rawTs === "string" && rawTs.trim()) {
    const parsed = Date.parse(rawTs);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

function parseTimestampMs(ts) {
  if (typeof ts !== "string" || !ts) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeCwd(workspaceDir, rawCwd) {
  if (typeof rawCwd !== "string" || !rawCwd.trim()) return ".";
  const trimmed = rawCwd.trim();
  if (path.isAbsolute(trimmed) && workspaceDir) {
    const wsResolved = path.resolve(workspaceDir);
    const rel = path.relative(wsResolved, path.resolve(trimmed));
    if (rel === "") return ".";
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, "/");
    }
  }
  return trimmed.replace(/\\/g, "/").slice(0, 512);
}

function extractFilePathFromLocation(loc, workspaceDir) {
  if (typeof loc !== "string") return null;
  let s = loc.trim();
  if (!s) return null;

  // Strip trailing (line,col) or :line:col or :line
  s = s.replace(/\(\d+(?:,\d+)?\)$/, "").replace(/:\d+(?::\d+)?$/, "").trim();
  if (!s) return null;

  if (path.isAbsolute(s) && workspaceDir) {
    const wsResolved = path.resolve(workspaceDir);
    const rel = path.relative(wsResolved, path.resolve(s));
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return toPosixRelPath(wsResolved, path.resolve(s));
    }
  }
  return s.replace(/\\/g, "/").replace(/^\.\//, "");
}

function dedupeStrings(items, maxCount, maxItemLen) {
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const s = raw.trim();
    if (!s) continue;
    const bounded = s.length > maxItemLen ? s.slice(0, maxItemLen) : s;
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    out.push(bounded);
    if (out.length >= maxCount) break;
  }
  return out;
}

/**
 * Recursively apply a custom string redaction function across nested objects/arrays
 * with cycle and depth protection.
 */
function deepRedactValue(value, redactStrFn, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === "string") return redactStrFn(value);
  if (t === "number" || t === "boolean") return value;
  if (t !== "object") return undefined;

  if (depth > 12) return "[TRUNCATED_DEPTH]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const arr = [];
      for (let i = 0; i < value.length; i++) {
        const cleaned = deepRedactValue(value[i], redactStrFn, seen, depth + 1);
        if (cleaned !== undefined) arr.push(cleaned);
      }
      return arr;
    }

    const obj = {};
    for (const [k, v] of Object.entries(value)) {
      const cleaned = deepRedactValue(v, redactStrFn, seen, depth + 1);
      if (cleaned !== undefined) {
        obj[k] = cleaned;
      }
    }
    return obj;
  } finally {
    seen.delete(value);
  }
}

function serializeJsonLine(obj) {
  return (
    JSON.stringify(obj)
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029") + "\n"
  );
}

function truncateTextLines(val, maxLines, maxChars) {
  if (typeof val === "string") {
    const lines = val.split(/\r?\n/);
    let clipped = lines.length > maxLines ? lines.slice(0, maxLines).join("\n") : val;
    if (clipped.length > maxChars) {
      clipped = `${clipped.slice(0, maxChars)}...[truncated]`;
    }
    return clipped;
  }
  if (Array.isArray(val)) {
    return val
      .slice(0, maxLines)
      .map((line) => {
        const s = String(line ?? "");
        return s.length > 200 ? `${s.slice(0, 200)}...` : s;
      });
  }
  return val;
}

function extractSummaryCounts(summary) {
  let passed = null;
  let failed = null;
  if (summary && typeof summary === "object") {
    if (typeof summary.passed === "number" && Number.isFinite(summary.passed)) {
      passed = summary.passed;
    } else if (
      summary.stats &&
      typeof summary.stats.passed === "number" &&
      Number.isFinite(summary.stats.passed)
    ) {
      passed = summary.stats.passed;
    } else if (
      summary.counts &&
      typeof summary.counts.passed === "number" &&
      Number.isFinite(summary.counts.passed)
    ) {
      passed = summary.counts.passed;
    }

    if (typeof summary.failed === "number" && Number.isFinite(summary.failed)) {
      failed = summary.failed;
    } else if (
      summary.stats &&
      typeof summary.stats.failed === "number" &&
      Number.isFinite(summary.stats.failed)
    ) {
      failed = summary.stats.failed;
    } else if (
      summary.counts &&
      typeof summary.counts.failed === "number" &&
      Number.isFinite(summary.counts.failed)
    ) {
      failed = summary.counts.failed;
    }
  }
  return { passed, failed };
}

/**
 * 4-stage progressive record size budget enforcement so every appended JSONL line
 * remains valid JSON and strictly <= maxBytes (default 16 KiB).
 */
function enforceRecordSizeBudget(record, maxBytes) {
  const work = { ...record };
  let line = serializeJsonLine(work);
  if (Buffer.byteLength(line, "utf8") <= maxBytes) {
    return { line, truncated: false };
  }

  // Stage A: shrink snippets, tail_preview/tail_lines, highlights, and string summaries
  if (typeof work.summary === "string") {
    if (work.summary.length > 4000) {
      work.summary = `${work.summary.slice(0, 4000)}...[truncated]`;
    }
  } else if (work.summary && typeof work.summary === "object") {
    const s = { ...work.summary };
    if (Array.isArray(s.error_groups)) {
      s.error_groups = s.error_groups.slice(0, 15).map((g) => {
        if (!g || typeof g !== "object") return g;
        const copy = { ...g };
        if (copy.snippet !== undefined) {
          copy.snippet = truncateTextLines(copy.snippet, 5, 400);
        }
        if (Array.isArray(copy.locations) && copy.locations.length > 3) {
          copy.locations = copy.locations.slice(0, 3);
        }
        return copy;
      });
    }
    if (s.tail_lines !== undefined) {
      s.tail_lines = truncateTextLines(s.tail_lines, 5, 800);
    }
    if (s.tail_preview !== undefined) {
      s.tail_preview = truncateTextLines(s.tail_preview, 5, 800);
    }
    if (Array.isArray(s.highlights) && s.highlights.length > 5) {
      s.highlights = s.highlights.slice(0, 5).map((h) => String(h).slice(0, 200));
    }
    if (Array.isArray(s.file_changes) && s.file_changes.length > 15) {
      s.file_changes = s.file_changes.slice(0, 15);
    }
    work.summary = s;
  }

  line = serializeJsonLine(work);
  if (Buffer.byteLength(line, "utf8") <= maxBytes) {
    return { line, truncated: true };
  }

  // Stage B: further cap error_groups and drop tails/highlights
  if (typeof work.summary === "string") {
    work.summary = `${work.summary.slice(0, 2000)}...[truncated]`;
  } else if (work.summary && typeof work.summary === "object") {
    const s = { ...work.summary };
    if (Array.isArray(s.error_groups)) {
      s.error_groups = s.error_groups.slice(0, 8).map((g) => {
        if (!g || typeof g !== "object") return g;
        return {
          signature: typeof g.signature === "string" ? g.signature.slice(0, 240) : "",
          count: toNonNegInt(g.count, 1),
          ...(typeof g.file_line === "string"
            ? { file_line: g.file_line.slice(0, 200) }
            : {}),
          ...(g.snippet !== undefined
            ? { snippet: truncateTextLines(g.snippet, 2, 180) }
            : {}),
        };
      });
    }
    delete s.tail_lines;
    delete s.tail_preview;
    delete s.highlights;
    if (Array.isArray(s.file_changes) && s.file_changes.length > 8) {
      s.file_changes = s.file_changes.slice(0, 8);
    }
    work.summary = s;
  }

  line = serializeJsonLine(work);
  if (Buffer.byteLength(line, "utf8") <= maxBytes) {
    return { line, truncated: true };
  }

  // Stage C: minimal structured summary preserving error status & counts
  const origSummary = work.summary;
  const { passed, failed } = extractSummaryCounts(origSummary);
  const origHeadline =
    typeof origSummary === "string"
      ? origSummary
      : typeof origSummary?.headline === "string"
        ? origSummary.headline
        : typeof origSummary?.message === "string"
          ? origSummary.message
          : "";
  const origErrorCount = Array.isArray(origSummary?.error_groups)
    ? origSummary.error_groups.length
    : work.error_signatures.length;

  work.summary = {
    truncated: true,
    ...(typeof origSummary?.status === "string" ? { status: origSummary.status } : {}),
    ...(passed !== null ? { passed } : {}),
    ...(failed !== null ? { failed } : {}),
    headline: origHeadline.slice(0, 300),
    error_count: origErrorCount,
    note: "summary truncated to fit trace record size limit",
  };
  work.error_signatures = work.error_signatures.slice(0, 10).map((s) => s.slice(0, 200));
  work.files = work.files.slice(0, 20).map((s) => s.slice(0, 180));

  line = serializeJsonLine(work);
  if (Buffer.byteLength(line, "utf8") <= maxBytes) {
    return { line, truncated: true };
  }

  // Stage D: hard floor clamp for extreme metadata sizes
  work.command = String(work.command || "").slice(0, 256);
  work.cwd = String(work.cwd || ".").slice(0, 128);
  work.error_signatures = work.error_signatures.slice(0, 5).map((s) => s.slice(0, 120));
  work.files = work.files.slice(0, 5).map((s) => s.slice(0, 120));
  if (work.summary && typeof work.summary === "object") {
    work.summary = {
      truncated: true,
      ...(passed !== null ? { passed } : {}),
      ...(failed !== null ? { failed } : {}),
      headline: origHeadline.slice(0, 120),
      error_count: origErrorCount,
    };
  }

  line = serializeJsonLine(work);
  while (Buffer.byteLength(line, "utf8") > maxBytes && work.error_signatures.length > 0) {
    work.error_signatures.pop();
    line = serializeJsonLine(work);
  }
  while (Buffer.byteLength(line, "utf8") > maxBytes && work.files.length > 0) {
    work.files.pop();
    line = serializeJsonLine(work);
  }
  if (Buffer.byteLength(line, "utf8") > maxBytes) {
    work.summary = "truncated";
    work.command = work.command.slice(0, 64);
    line = serializeJsonLine(work);
  }
  return { line, truncated: true };
}

function collectLeafStrings(value, parts, depth, budgetRef) {
  if (budgetRef.remaining <= 0 || depth > 6 || value === null || value === undefined) {
    return;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    const take = trimmed.slice(0, budgetRef.remaining);
    parts.push(take);
    budgetRef.remaining -= take.length;
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && budgetRef.remaining > 0; i++) {
      collectLeafStrings(value[i], parts, depth + 1, budgetRef);
    }
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value)) {
      if (budgetRef.remaining <= 0) break;
      collectLeafStrings(v, parts, depth + 1, budgetRef);
    }
  }
}

/**
 * Resolve `.agents/runtime/traces.jsonl` path for a workspace.
 * @param {string} workspaceDir
 * @returns {string}
 */
export function getTracesFilePath(workspaceDir) {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) {
    throw new TypeError("workspaceDir must be a non-empty string");
  }
  return getOraPaths(workspaceDir).tracesFile;
}

/**
 * Determine whether a trace record represents an error/failure.
 * Compatible with `exit_code !== 0`, `error_signatures`, `summary.failed`,
 * `summary.stats.failed`, `summary.counts.failed`, and `summary.error_groups`.
 *
 * @param {any} record
 * @returns {boolean}
 */
export function isErrorTrace(record) {
  if (!record || typeof record !== "object") return false;
  if (typeof record.exit_code === "number" && record.exit_code !== 0) return true;
  if (Array.isArray(record.error_signatures) && record.error_signatures.length > 0) {
    return true;
  }
  const summary = record.summary;
  if (summary && typeof summary === "object") {
    if (typeof summary.failed === "number" && summary.failed > 0) return true;
    if (
      summary.stats &&
      typeof summary.stats.failed === "number" &&
      summary.stats.failed > 0
    ) {
      return true;
    }
    if (
      summary.counts &&
      typeof summary.counts.failed === "number" &&
      summary.counts.failed > 0
    ) {
      return true;
    }
    if (Array.isArray(summary.error_groups) && summary.error_groups.length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Extract pure searchable text values from a trace summary (string or structured object),
 * intentionally excluding JSON property key names to avoid false-positive token hits.
 * Supports `error_groups[].snippet` as either `string` or `string[]`, plus `tail_preview`/`tail_lines`.
 *
 * @param {any} summary
 * @returns {string}
 */
export function extractSummaryIndexText(summary) {
  if (summary === null || summary === undefined) return "";
  if (typeof summary === "string") return summary;
  if (typeof summary !== "object") return String(summary);

  const parts = [];
  for (const key of ["headline", "status", "tool", "parser", "message"]) {
    if (typeof summary[key] === "string" && summary[key].trim()) {
      parts.push(summary[key].trim());
    }
  }

  if (Array.isArray(summary.error_groups)) {
    for (const g of summary.error_groups.slice(0, 15)) {
      if (!g || typeof g !== "object") continue;
      if (typeof g.signature === "string" && g.signature.trim()) {
        parts.push(g.signature.trim());
      }
      if (typeof g.file_line === "string" && g.file_line.trim()) {
        parts.push(g.file_line.trim());
      }
      if (Array.isArray(g.locations)) {
        for (const loc of g.locations.slice(0, 5)) {
          if (typeof loc === "string" && loc.trim()) parts.push(loc.trim());
        }
      }
      if (typeof g.snippet === "string" && g.snippet.trim()) {
        parts.push(g.snippet.slice(0, 600));
      } else if (Array.isArray(g.snippet)) {
        parts.push(g.snippet.slice(0, 15).join("\n").slice(0, 600));
      }
    }
  }

  if (Array.isArray(summary.file_changes)) {
    for (const fc of summary.file_changes.slice(0, 30)) {
      if (typeof fc === "string" && fc.trim()) {
        parts.push(fc.trim());
      } else if (fc && typeof fc === "object") {
        if (typeof fc.file === "string") parts.push(fc.file);
        else if (typeof fc.path === "string") parts.push(fc.path);
        if (Array.isArray(fc.hunks)) {
          parts.push(fc.hunks.slice(0, 5).join(" "));
        }
      }
    }
  }

  if (Array.isArray(summary.highlights)) {
    for (const h of summary.highlights.slice(0, 10)) {
      if (typeof h === "string" && h.trim()) parts.push(h.trim().slice(0, 300));
    }
  }

  for (const tailKey of ["tail_preview", "tail_lines"]) {
    const tail = summary[tailKey];
    if (typeof tail === "string" && tail.trim()) {
      parts.push(tail.slice(0, 800));
    } else if (Array.isArray(tail)) {
      parts.push(tail.slice(0, 10).join("\n").slice(0, 800));
    }
  }

  if (parts.length === 0) {
    collectLeafStrings(summary, parts, 0, { remaining: 2000 });
  }

  return parts.join("\n");
}

/**
 * Clear in-memory trace & BM25 cache for one workspace or all workspaces.
 * @param {string} [workspaceDir]
 */
export function clearTraceCache(workspaceDir) {
  if (!workspaceDir) {
    traceCache.clear();
    return;
  }
  const tracesPath = path.resolve(getTracesFilePath(workspaceDir));
  traceCache.delete(tracesPath);
}

function touchLruCache(key, value) {
  if (traceCache.has(key)) {
    traceCache.delete(key);
  } else if (traceCache.size >= MAX_CACHED_WORKSPACES) {
    const oldestKey = traceCache.keys().next().value;
    if (oldestKey !== undefined) traceCache.delete(oldestKey);
  }
  traceCache.set(key, value);
}

function buildTraceBm25Index(records, timestampsMs) {
  return new BM25Index(records, {
    k1: 1.5,
    stopwords: TRACE_STOPWORDS,
    getId: (rec, idx) =>
      typeof rec.trace_id === "string" ? rec.trace_id : String(idx),
    getTimestampMs: (_rec, idx) => timestampsMs[idx] ?? null,
    fields: [
      {
        name: "error_signatures",
        weight: 4.0,
        b: 0.6,
        getValue: (rec) =>
          Array.isArray(rec.error_signatures) ? rec.error_signatures : [],
      },
      {
        name: "command",
        weight: 2.5,
        b: 0.65,
        getValue: (rec) =>
          [rec.tool_name, rec.command].filter(
            (v) => typeof v === "string" && v.trim()
          ),
      },
      {
        name: "summary",
        weight: 2.0,
        b: 0.75,
        getValue: (rec) => extractSummaryIndexText(rec.summary),
      },
      {
        name: "files",
        weight: 1.8,
        b: 0.5,
        getValue: (rec) => (Array.isArray(rec.files) ? rec.files : []),
      },
      {
        name: "intent_id",
        weight: 1.0,
        b: 0.5,
        getValue: (rec) => (typeof rec.intent_id === "string" ? rec.intent_id : ""),
      },
    ],
    boostFields: [
      {
        getValue: (rec) =>
          Array.isArray(rec.error_signatures) ? rec.error_signatures : [],
        exact: 8.0,
        substring: 4.0,
        minQueryLen: 2,
      },
      {
        getValue: (rec) => (Array.isArray(rec.files) ? rec.files : []),
        exact: 4.5,
        basenameExact: 4.5,
        substring: 2.5,
        minQueryLen: 2,
      },
      {
        getValue: (rec) =>
          [rec.tool_name, rec.command].filter(
            (v) => typeof v === "string" && v.trim()
          ),
        substring: 2.5,
        minQueryLen: 2,
      },
      {
        getValue: (rec) => extractSummaryIndexText(rec.summary),
        substring: 1.5,
        minQueryLen: 2,
      },
    ],
  });
}

/**
 * Normalize, deep-redact all string fields, enforce the single-record size budget,
 * and append one JSONL line atomically to `.agents/runtime/traces.jsonl`.
 *
 * @param {string} workspaceDir
 * @param {object} record
 * @param {(text: string) => string} [redactFn] - Defaults to `redactSecrets` (uses `redactObject` for key+value protection)
 * @param {{ maxRecordBytes?: number }} [opts]
 * @returns {{ written: true, trace_id: string, bytes: number, truncated: boolean, path: string }}
 */
export function appendTraceRecord(
  workspaceDir,
  record,
  redactFn = redactSecrets,
  opts = {}
) {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) {
    throw new TypeError("workspaceDir must be a non-empty string");
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError("record must be a plain object");
  }
  if (redactFn !== undefined && redactFn !== null && typeof redactFn !== "function") {
    throw new TypeError("redactFn must be a function");
  }

  const effectiveRedactFn = redactFn ?? redactSecrets;
  const maxRecordBytes =
    typeof opts.maxRecordBytes === "number" &&
    Number.isFinite(opts.maxRecordBytes) &&
    opts.maxRecordBytes >= 512
      ? Math.floor(opts.maxRecordBytes)
      : MAX_RECORD_BYTES;

  const oraPaths = getOraPaths(workspaceDir);
  ensureDir(oraPaths.runtimeDir);
  const tracesPath = oraPaths.tracesFile;

  // Auto-harvest error_signatures and files from structured summary.error_groups / file_changes
  const harvestedSignatures = [];
  const harvestedFiles = [];

  if (Array.isArray(record.error_signatures)) {
    harvestedSignatures.push(...record.error_signatures);
  }
  if (Array.isArray(record.files)) {
    for (const f of record.files) {
      const cleanFile = extractFilePathFromLocation(f, workspaceDir);
      if (cleanFile) harvestedFiles.push(cleanFile);
    }
  }

  if (record.summary && typeof record.summary === "object") {
    if (Array.isArray(record.summary.error_groups)) {
      for (const g of record.summary.error_groups) {
        if (!g || typeof g !== "object") continue;
        if (typeof g.signature === "string" && g.signature.trim()) {
          harvestedSignatures.push(g.signature.trim());
        }
        if (typeof g.file_line === "string") {
          const fp = extractFilePathFromLocation(g.file_line, workspaceDir);
          if (fp) harvestedFiles.push(fp);
        }
        if (Array.isArray(g.locations)) {
          for (const loc of g.locations) {
            const fp = extractFilePathFromLocation(loc, workspaceDir);
            if (fp) harvestedFiles.push(fp);
          }
        }
      }
    }
    if (Array.isArray(record.summary.file_changes)) {
      for (const fc of record.summary.file_changes) {
        const rawFile =
          typeof fc === "string"
            ? fc
            : fc && typeof fc === "object"
              ? fc.file || fc.path
              : null;
        if (typeof rawFile === "string") {
          const fp = extractFilePathFromLocation(rawFile, workspaceDir);
          if (fp) harvestedFiles.push(fp);
        }
      }
    }
  }

  const intentRaw =
    typeof record.intent_id === "string" && record.intent_id.trim()
      ? record.intent_id.trim().slice(0, 120)
      : null;

  const source = VALID_SOURCES.has(record.source) ? record.source : "capture_once";
  const normalized = {
    schema_version: 1,
    trace_id: sanitizeTraceId(record.trace_id),
    intent_id: intentRaw,
    timestamp: normalizeTimestamp(record.timestamp),
    source,
    ...(typeof record.tool_name === "string" && record.tool_name.trim()
      ? { tool_name: record.tool_name.trim().slice(0, 120) }
      : {}),
    command: String(record.command ?? "").slice(0, 1024),
    cwd: normalizeCwd(workspaceDir, record.cwd),
    exit_code: toSignedInt(record.exit_code, 0),
    duration_ms: toNonNegInt(record.duration_ms, 0),
    raw_lines: toNonNegInt(record.raw_lines, 0),
    blob_lines: toNonNegInt(record.blob_lines, 0),
    saved_tokens_est: toNonNegInt(record.saved_tokens_est, 0),
    summary:
      record.summary === undefined || record.summary === null
        ? ""
        : record.summary,
    error_signatures: dedupeStrings(harvestedSignatures, 20, 300),
    files: dedupeStrings(harvestedFiles, 50, 260),
  };

  // Mandatory deep redaction: use redactObject when default redactSecrets is active,
  // or apply custom injected redactFn recursively across all string fields.
  const redacted =
    effectiveRedactFn === redactSecrets
      ? redactObject(normalized)
      : deepRedactValue(normalized, effectiveRedactFn);

  // Re-dedupe string arrays after redaction & preserve sanitized trace_id
  redacted.trace_id = sanitizeTraceId(redacted.trace_id);
  redacted.error_signatures = dedupeStrings(
    Array.isArray(redacted.error_signatures) ? redacted.error_signatures : [],
    20,
    300
  );
  redacted.files = dedupeStrings(
    Array.isArray(redacted.files) ? redacted.files : [],
    50,
    260
  );

  const { line, truncated } = enforceRecordSizeBudget(redacted, maxRecordBytes);
  const buf = Buffer.from(line, "utf8");

  fs.appendFileSync(tracesPath, buf, { flag: "a" });
  traceCache.delete(path.resolve(tracesPath));

  return {
    written: true,
    trace_id: redacted.trace_id,
    bytes: buf.length,
    truncated,
    path: tracesPath,
  };
}

function readTailText(filePath, fileSize, maxTailBytes) {
  if (fileSize <= maxTailBytes) {
    return {
      text: fs.readFileSync(filePath, "utf8"),
      tailSliced: false,
    };
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxTailBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxTailBytes, fileSize - maxTailBytes);
    const raw = buf.subarray(0, bytesRead).toString("utf8");
    const firstNewline = raw.indexOf("\n");
    if (firstNewline === -1) {
      return { text: "", tailSliced: true };
    }
    return {
      text: raw.slice(firstNewline + 1),
      tailSliced: true,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeLoadedRecord(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  if (typeof obj.trace_id !== "string") return null;
  const traceId = obj.trace_id.trim();
  if (!traceId || traceId.includes("/") || traceId.includes("\\") || traceId.includes("..")) {
    return null;
  }

  return {
    schema_version: typeof obj.schema_version === "number" ? obj.schema_version : 1,
    trace_id: traceId,
    intent_id:
      typeof obj.intent_id === "string" && obj.intent_id.trim()
        ? obj.intent_id.trim()
        : null,
    timestamp:
      typeof obj.timestamp === "string" && obj.timestamp.trim()
        ? obj.timestamp.trim()
        : "",
    source: VALID_SOURCES.has(obj.source) ? obj.source : "capture_once",
    ...(typeof obj.tool_name === "string" && obj.tool_name.trim()
      ? { tool_name: obj.tool_name.trim() }
      : {}),
    command: typeof obj.command === "string" ? obj.command : "",
    cwd: typeof obj.cwd === "string" ? obj.cwd : ".",
    exit_code: toSignedInt(obj.exit_code, 0),
    duration_ms: toNonNegInt(obj.duration_ms, 0),
    raw_lines: toNonNegInt(obj.raw_lines, 0),
    blob_lines: toNonNegInt(obj.blob_lines, 0),
    saved_tokens_est: toNonNegInt(obj.saved_tokens_est, 0),
    summary: obj.summary === undefined || obj.summary === null ? "" : obj.summary,
    error_signatures: Array.isArray(obj.error_signatures)
      ? obj.error_signatures.filter((s) => typeof s === "string")
      : [],
    files: Array.isArray(obj.files)
      ? obj.files.filter((s) => typeof s === "string")
      : [],
  };
}

function loadTraceCacheEntry(workspaceDir, opts = {}) {
  const tracesPath = path.resolve(getTracesFilePath(workspaceDir));
  const maxRecords =
    typeof opts.maxRecords === "number" &&
    Number.isFinite(opts.maxRecords) &&
    opts.maxRecords > 0
      ? Math.floor(opts.maxRecords)
      : DEFAULT_MAX_RECORDS;
  const maxTailBytes =
    typeof opts.maxTailBytes === "number" &&
    Number.isFinite(opts.maxTailBytes) &&
    opts.maxTailBytes >= 1024
      ? Math.floor(opts.maxTailBytes)
      : DEFAULT_MAX_TAIL_BYTES;
  const bypassCache = Boolean(opts.bypassCache);

  let stat;
  try {
    stat = fs.statSync(tracesPath);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      traceCache.delete(tracesPath);
      return {
        records: [],
        timestampsMs: [],
        total_lines: 0,
        corrupted_lines: 0,
        dropped_old: 0,
        file_size: 0,
        from_cache: false,
        bm25: null,
      };
    }
    throw err;
  }

  if (!stat.isFile() || stat.size === 0) {
    traceCache.delete(tracesPath);
    return {
      records: [],
      timestampsMs: [],
      total_lines: 0,
      corrupted_lines: 0,
      dropped_old: 0,
      file_size: stat.size || 0,
      from_cache: false,
      bm25: null,
    };
  }

  const cached = traceCache.get(tracesPath);
  if (
    cached &&
    !bypassCache &&
    cached.ino === stat.ino &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.maxRecords === maxRecords &&
    cached.maxTailBytes === maxTailBytes
  ) {
    touchLruCache(tracesPath, cached);
    return {
      ...cached.data,
      from_cache: true,
      _cacheRef: cached,
    };
  }

  const { text, tailSliced } = readTailText(tracesPath, stat.size, maxTailBytes);
  const lines = text.split(/\r?\n/);

  let totalLines = 0;
  let corruptedLines = 0;
  const parsed = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    totalLines += 1;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      corruptedLines += 1;
      continue;
    }
    const normalized = normalizeLoadedRecord(obj);
    if (!normalized) {
      corruptedLines += 1;
      continue;
    }
    parsed.push(normalized);
  }

  let droppedOld = tailSliced ? 1 : 0;
  let records = parsed;
  if (parsed.length > maxRecords) {
    droppedOld += parsed.length - maxRecords;
    records = parsed.slice(-maxRecords);
  }

  const timestampsMs = records.map((r) => parseTimestampMs(r.timestamp));
  const data = {
    records,
    timestampsMs,
    total_lines: totalLines,
    corrupted_lines: corruptedLines,
    dropped_old: droppedOld,
    file_size: stat.size,
  };

  const entry = {
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    maxRecords,
    maxTailBytes,
    data,
    bm25: null,
  };

  if (!bypassCache) {
    touchLruCache(tracesPath, entry);
  }

  return {
    ...data,
    from_cache: false,
    _cacheRef: entry,
  };
}

/**
 * Load recent trace records from `.agents/runtime/traces.jsonl` with rolling window,
 * corrupted-line skipping, and file-fingerprint (`ino`, `size`, `mtimeMs`) caching.
 *
 * @param {string} workspaceDir
 * @param {{
 *   maxRecords?: number,
 *   maxTailBytes?: number,
 *   bypassCache?: boolean
 * }} [opts]
 * @returns {{
 *   records: Array<object>,
 *   total_lines: number,
 *   corrupted_lines: number,
 *   dropped_old: number,
 *   file_size: number,
 *   from_cache: boolean
 * }}
 */
export function loadTraceRecords(workspaceDir, opts = {}) {
  const loaded = loadTraceCacheEntry(workspaceDir, opts);
  return {
    records: loaded.records,
    total_lines: loaded.total_lines,
    corrupted_lines: loaded.corrupted_lines,
    dropped_old: loaded.dropped_old,
    file_size: loaded.file_size,
    from_cache: loaded.from_cache,
  };
}

function toSearchHit(rec, score) {
  return {
    trace_id: rec.trace_id,
    intent_id: rec.intent_id ?? null,
    timestamp: rec.timestamp || "",
    command: rec.command || "",
    exit_code: typeof rec.exit_code === "number" ? rec.exit_code : 0,
    summary: rec.summary ?? "",
    score,
    blob_lines: typeof rec.blob_lines === "number" ? rec.blob_lines : 0,
  };
}

/**
 * Search shared workspace traces using bilingual multi-field BM25F.
 * Output strictly matches `ora_search_traces` contract.
 *
 * @param {string} workspaceDir
 * @param {string} [query=""]
 * @param {{
 *   exclude_intent_id?: string | null,
 *   only_errors?: boolean,
 *   limit?: number,
 *   recency_weight?: number,
 *   now_ms?: number,
 *   maxRecords?: number,
 *   bypassCache?: boolean
 * }} [opts]
 * @returns {{
 *   hits: Array<{
 *     trace_id: string,
 *     intent_id: string | null,
 *     timestamp: string,
 *     command: string,
 *     exit_code: number,
 *     summary: object | string,
 *     score: number,
 *     blob_lines: number
 *   }>
 * }}
 */
export function searchTracesBm25(workspaceDir, query = "", opts = {}) {
  const loaded = loadTraceCacheEntry(workspaceDir, {
    maxRecords: opts.maxRecords,
    bypassCache: opts.bypassCache,
  });

  if (loaded.records.length === 0) {
    return { hits: [] };
  }

  const rawLimit = Number(opts.limit);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(MAX_LIMIT, Math.floor(rawLimit)))
    : DEFAULT_LIMIT;

  const excludeId =
    typeof opts.exclude_intent_id === "string" && opts.exclude_intent_id.trim()
      ? opts.exclude_intent_id.trim()
      : null;
  const onlyErrors = Boolean(opts.only_errors);

  const filterFn = (rec) => {
    if (excludeId !== null && rec.intent_id === excludeId) return false;
    if (onlyErrors && !isErrorTrace(rec)) return false;
    return true;
  };

  const q = String(query ?? "").trim();

  // Empty query: return most recent (filtered) traces deterministically with score: 0
  if (!q) {
    const candidates = [];
    for (let i = 0; i < loaded.records.length; i++) {
      const rec = loaded.records[i];
      if (!filterFn(rec)) continue;
      const ts = loaded.timestampsMs[i];
      candidates.push({
        rec,
        ts: ts === null ? -Infinity : ts,
        idx: i,
      });
    }
    candidates.sort(
      (a, b) =>
        b.ts - a.ts ||
        b.idx - a.idx ||
        a.rec.trace_id.localeCompare(b.rec.trace_id)
    );
    return {
      hits: candidates.slice(0, limit).map(({ rec }) => toSearchHit(rec, 0)),
    };
  }

  // Build or reuse cached BM25F index
  let bm25 = loaded._cacheRef?.bm25 || null;
  if (!bm25) {
    bm25 = buildTraceBm25Index(loaded.records, loaded.timestampsMs);
    if (loaded._cacheRef) {
      loaded._cacheRef.bm25 = bm25;
    }
  }

  const recencyWeight =
    typeof opts.recency_weight === "number" && Number.isFinite(opts.recency_weight)
      ? Math.max(0, opts.recency_weight)
      : DEFAULT_RECENCY_WEIGHT;

  const matches = bm25.search(q, {
    limit,
    filter: filterFn,
    recencyWeight,
    recencyHalfLifeHours: 72,
    nowMs: opts.now_ms,
  });

  return {
    hits: matches.map(({ doc, score }) => toSearchHit(doc, score)),
  };
}
