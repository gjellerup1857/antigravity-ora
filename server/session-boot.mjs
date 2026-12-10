#!/usr/bin/env node
/**
 * Ora SessionStart Hook (source for scripts/session-boot.mjs)
 * 1. Records active workspace & conversationId to `${PLUGIN_DATA}/active-session.json`
 * 2. Fast time-bounded staleness check on `.agents/code_graph.json` + debounced background
 *    `--sync-graph` trigger (default enabled, disable via `ORA_BOOT_BG_SYNC=0`)
 * 3. Inspects `.agents/runtime/dag_state.json` or `.agents/runtime/exploration.jsonl`
 *    (Phase 2 reservation) and emits 0-token single-line `metadata.user_markdown` if an
 *    unfinished DAG exists; otherwise outputs `{}`.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_IGNORE_DIRS,
  atomicWriteJson,
  ensureDir,
  getOraPaths,
  isMainModule,
  isPlainObject,
  readJsonStrict,
  readStdinBounded,
  recordActiveSession,
  resolveSafePath,
} from "./fs-utils.mjs";

const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".py"]);
const FAST_GRAPH_PARSE_BYTES = 512 * 1024; // Avoid blocking SessionStart on multi-MB JSON.parse
const MAX_EXPLORATION_BYTES = 2 * 1024 * 1024;
const MTIME_EPSILON_MS = 1000;
const STALE_CHECK_BUDGET_MS = 400;
const MAX_STAT_CHECKS = 400;
const MAX_DIR_DEPTH = 3;
const BG_LOCK_TTL_MS = 60_000;

const DONE_STATUSES = new Set(["completed", "done", "verified", "skipped", "archived", "cancelled"]);
const READY_STATUSES = new Set(["ready", "running", "in_progress", "active"]);
const FAILED_STATUSES = new Set(["failed", "error", "needs_hint", "blocked"]);

function defaultPluginRoot() {
  if (process.env.PLUGIN_ROOT && process.env.PLUGIN_ROOT.trim()) {
    return path.resolve(process.env.PLUGIN_ROOT.trim());
  }
  try {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  } catch {
    return "";
  }
}

function sanitizeSingleLine(raw, maxLen = 80) {
  return String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[`*_~<>[\]()\\|]/g, "")
    .trim()
    .slice(0, maxLen);
}

/**
 * Fast, time-bounded staleness check for `.agents/code_graph.json`.
 * Never throws; never creates `.agents/` in non-Ora projects.
 */
export function checkCodeGraphStaleness(
  workspaceDir,
  {
    nowMs = Date.now(),
    budgetMs = STALE_CHECK_BUDGET_MS,
    maxStatChecks = MAX_STAT_CHECKS,
    maxParseBytes = FAST_GRAPH_PARSE_BYTES,
  } = {}
) {
  const paths = getOraPaths(workspaceDir);
  let graphStat;
  try {
    graphStat = fs.statSync(paths.codeGraphFile);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return {
        status: "missing",
        checked_at: new Date(nowMs).toISOString(),
        graph_mtime_ms: null,
        stale_reason: "graph_not_found",
        sample_changed_files: [],
        checked_files: 0,
        budget_exhausted: false,
      };
    }
    return {
      status: "unreadable",
      checked_at: new Date(nowMs).toISOString(),
      graph_mtime_ms: null,
      stale_reason: err?.code || "stat_failed",
      sample_changed_files: [],
      checked_files: 0,
      budget_exhausted: false,
    };
  }

  const deadline = Date.now() + budgetMs;
  const graphMtimeMs = graphStat.mtimeMs;
  const changed = [];
  let checkedFiles = 0;
  let budgetExhausted = false;
  let staleReason = "";

  // Phase A: Inspect indexed files only when code_graph.json is compact (<= maxParseBytes)
  // For large monorepo graphs (> 512 KiB), skip synchronous JSON.parse to stay well inside 4s SessionStart budget
  let fastPathSkippedParse = false;
  if (graphStat.size <= maxParseBytes) {
    const parsed = readJsonStrict(paths.codeGraphFile, { requireObject: true });
    if (parsed.status === "invalid_json") {
      return {
        status: "corrupted",
        checked_at: new Date(nowMs).toISOString(),
        graph_mtime_ms: graphMtimeMs,
        stale_reason: "invalid_json",
        sample_changed_files: [],
        checked_files: 0,
        budget_exhausted: false,
      };
    }

    if (parsed.status === "ok" && parsed.data) {
      const fileMtimeMap = isPlainObject(parsed.data.file_mtimes) ? parsed.data.file_mtimes : null;
      const indexedEntries = [];

      if (fileMtimeMap) {
        for (const [rel, mtime] of Object.entries(fileMtimeMap)) {
          indexedEntries.push([rel, typeof mtime === "number" ? mtime : graphMtimeMs]);
        }
      } else if (Array.isArray(parsed.data.nodes)) {
        const seen = new Set();
        for (const node of parsed.data.nodes) {
          const f = typeof node?.file === "string" ? node.file : "";
          if (f && !seen.has(f)) {
            seen.add(f);
            indexedEntries.push([f, graphMtimeMs]);
          }
        }
      }

      for (const [relPath, baselineMtime] of indexedEntries) {
        if (checkedFiles >= maxStatChecks || Date.now() > deadline) {
          budgetExhausted = true;
          break;
        }
        checkedFiles++;
        let absPath;
        try {
          absPath = resolveSafePath(workspaceDir, relPath, {
            allowEqual: false,
            resolveSymlinks: false,
            label: "indexed_file",
          });
        } catch {
          continue;
        }
        try {
          const st = fs.statSync(absPath);
          if (st.mtimeMs > baselineMtime + MTIME_EPSILON_MS) {
            changed.push(relPath);
            staleReason = staleReason || "source_modified";
            if (changed.length >= 5) break;
          }
        } catch (err) {
          if (err && err.code === "ENOENT") {
            changed.push(relPath);
            staleReason = staleReason || "source_deleted";
            if (changed.length >= 5) break;
          }
        }
      }
    }
  } else {
    fastPathSkippedParse = true;
  }

  // Phase B: Shallow scan for newly added/edited source files if still fresh & within budget
  if (changed.length === 0 && !budgetExhausted) {
    const queue = [{ dir: workspaceDir, depth: 0 }];
    while (queue.length > 0) {
      if (checkedFiles >= maxStatChecks || Date.now() > deadline) {
        budgetExhausted = true;
        break;
      }
      const { dir, depth } = queue.shift();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (checkedFiles >= maxStatChecks || Date.now() > deadline) {
          budgetExhausted = true;
          break;
        }
        if (ent.isDirectory()) {
          if (depth < MAX_DIR_DEPTH && !DEFAULT_IGNORE_DIRS.has(ent.name)) {
            queue.push({ dir: path.join(dir, ent.name), depth: depth + 1 });
          }
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (!CODE_EXTS.has(ext)) continue;
          checkedFiles++;
          const full = path.join(dir, ent.name);
          try {
            const st = fs.statSync(full);
            if (st.mtimeMs > graphMtimeMs + MTIME_EPSILON_MS) {
              changed.push(path.relative(workspaceDir, full).split(path.sep).join("/"));
              staleReason = "source_newer_than_graph";
              break;
            }
          } catch {}
        }
      }
      if (changed.length > 0) break;
    }
  }

  return {
    status: changed.length > 0 ? "stale" : "fresh",
    checked_at: new Date(nowMs).toISOString(),
    graph_mtime_ms: graphMtimeMs,
    stale_reason: changed.length > 0 ? staleReason : null,
    sample_changed_files: changed,
    checked_files: checkedFiles,
    budget_exhausted: budgetExhausted,
    ...(fastPathSkippedParse ? { fast_path_skipped_parse: true } : {}),
  };
}

function tryAcquireSyncDebounceLock(lockPath, nowMs) {
  ensureDir(path.dirname(lockPath));
  const payload = JSON.stringify({ pid: process.pid, started_at: new Date(nowMs).toISOString() }) + "\n";

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, payload, "utf8");
      return true;
    } catch (err) {
      if (!err || err.code !== "EEXIST") return false;
      try {
        const lockStat = fs.statSync(lockPath);
        if (nowMs - lockStat.mtimeMs < BG_LOCK_TTL_MS) {
          return false; // Another sync recently acquired the debounce lock
        }
        // Stale debounce lock expired; unlink and compete atomically once more
        fs.unlinkSync(lockPath);
      } catch {
        return false;
      }
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }
  return false;
}

/**
 * Safely spawn detached incremental graph sync with atomic O_EXCL (`wx`) 60s lockfile debounce.
 * Invokes `dist/server.mjs --sync-graph <workspaceDir>`.
 */
export function triggerBackgroundGraphSync(
  workspaceDir,
  { pluginRoot = defaultPluginRoot(), nowMs = Date.now(), spawnFn = spawn } = {}
) {
  if (!pluginRoot) return false;
  const serverEntry = path.join(pluginRoot, "dist", "server.mjs");
  if (!fs.existsSync(serverEntry)) return false;

  const paths = getOraPaths(workspaceDir);
  if (!tryAcquireSyncDebounceLock(paths.graphSyncLockFile, nowMs)) {
    return false;
  }

  try {
    const child = spawnFn(process.execPath, [serverEntry, "--sync-graph", workspaceDir], {
      cwd: workspaceDir,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, ORA_BG_SYNC: "1" },
    });
    child.unref?.();
    return true;
  } catch {
    try {
      fs.unlinkSync(paths.graphSyncLockFile);
    } catch {}
    return false;
  }
}

function formatDagNotice(labelRaw, statuses) {
  if (!Array.isArray(statuses) || statuses.length === 0) return null;
  let doneCount = 0;
  let readyCount = 0;
  let failedCount = 0;
  let pendingCount = 0;

  for (const raw of statuses) {
    const st = String(raw || "pending").toLowerCase();
    if (DONE_STATUSES.has(st)) doneCount++;
    else if (READY_STATUSES.has(st)) readyCount++;
    else if (FAILED_STATUSES.has(st)) failedCount++;
    else pendingCount++;
  }

  const remaining = statuses.length - doneCount;
  if (remaining <= 0) return null;

  const label = sanitizeSingleLine(labelRaw || "active-plan", 60) || "active-plan";
  const parts = [`${doneCount}/${statuses.length} done`];
  if (readyCount > 0) parts.push(`${readyCount} ready`);
  if (failedCount > 0) parts.push(`${failedCount} failed`);
  if (pendingCount > 0 && readyCount === 0 && failedCount === 0) {
    parts.push(`${pendingCount} pending`);
  }

  return `> **Ora** · Unfinished DAG \`${label}\` (${parts.join(", ")}) — run \`/ora\` to resume`;
}

function inspectDagStateFile(dagStateFile) {
  const res = readJsonStrict(dagStateFile, { requireObject: true });
  if (res.status !== "ok" || !res.data) return null;

  const dag = res.data;
  const topStatus = String(dag.status || "").toLowerCase();
  if (DONE_STATUSES.has(topStatus)) return null;

  const nodes = Array.isArray(dag.nodes) ? dag.nodes : [];
  if (nodes.length === 0) return null;

  return formatDagNotice(
    dag.title || dag.plan_id || dag.dag_id || "active-plan",
    nodes.map((n) => n?.status || "pending")
  );
}

function inspectExplorationJsonl(explorationFile) {
  let stat;
  try {
    stat = fs.statSync(explorationFile);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_EXPLORATION_BYTES) {
    return null;
  }

  let raw;
  try {
    raw = fs.readFileSync(explorationFile, "utf8");
  } catch {
    return null;
  }

  const nodeStatusMap = new Map();
  let planLabel = "";
  let completedOverall = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainObject(rec)) continue;

    if (typeof rec.title === "string" && rec.title.trim()) planLabel = rec.title.trim();
    else if (typeof rec.plan_id === "string" && rec.plan_id.trim()) planLabel = rec.plan_id.trim();
    else if (typeof rec.dag_id === "string" && rec.dag_id.trim()) planLabel = rec.dag_id.trim();

    const evType = String(rec.type || rec.event || "").toLowerCase();
    if (
      evType === "dag_completed" ||
      evType === "plan_completed" ||
      evType === "dag_archived" ||
      evType === "dag_cancelled"
    ) {
      completedOverall = true;
      continue;
    }
    if (evType === "dag_plan" || evType === "plan_created") {
      if (String(rec.mode || "replace").toLowerCase() !== "append") {
        nodeStatusMap.clear();
      }
      completedOverall = false;
    }

    if (Array.isArray(rec.nodes)) {
      completedOverall = DONE_STATUSES.has(String(rec.status || "").toLowerCase());
      for (const n of rec.nodes) {
        const nid = String(n?.id || n?.node_id || n?.intent_id || "").trim();
        if (nid) nodeStatusMap.set(nid, String(n?.status || "pending").toLowerCase());
      }
      continue;
    }

    const nid = String(rec.node_id || rec.intent_id || rec.id || "").trim();
    if (nid && typeof rec.status === "string") {
      const st = rec.status.toLowerCase();
      nodeStatusMap.set(nid, st);
      if (!DONE_STATUSES.has(st)) completedOverall = false;
    }
  }

  if (completedOverall || nodeStatusMap.size === 0) return null;
  return formatDagNotice(planLabel || "exploration", Array.from(nodeStatusMap.values()));
}

/**
 * Inspect `.agents/runtime/dag_state.json` or `.agents/runtime/exploration.jsonl`
 * (Phase 2 reservation). Returns a single-line 0-token user_markdown string if an
 * unfinished DAG exists, else null.
 */
export function buildUnfinishedDagNotice(workspaceDir) {
  const paths = getOraPaths(workspaceDir);
  return inspectDagStateFile(paths.dagStateFile) || inspectExplorationJsonl(paths.explorationFile);
}

export function runSessionBoot(
  payload = {},
  {
    dataDir = "",
    pluginRoot = defaultPluginRoot(),
    enableBackgroundSync = process.env.ORA_BOOT_BG_SYNC !== "0",
    nowMs = Date.now(),
    spawnFn = spawn,
  } = {}
) {
  // 1. Always record active workspace & conversationId (no throttle on SessionStart)
  let workspaceDir = "";
  try {
    const rec = recordActiveSession(payload, { dataDir, nowMs, throttleMs: 0 });
    workspaceDir = rec.entry?.workspace || "";
  } catch {
    return {};
  }

  if (!workspaceDir) return {};

  // 2. Check code graph staleness; only persist graph-status.json if Ora is active in this workspace
  try {
    const status = checkCodeGraphStaleness(workspaceDir, { nowMs });
    if (status.status !== "missing") {
      let bgTriggered = false;
      if (status.status === "stale" && enableBackgroundSync) {
        bgTriggered = triggerBackgroundGraphSync(workspaceDir, { pluginRoot, nowMs, spawnFn });
      }
      const paths = getOraPaths(workspaceDir);
      atomicWriteJson(paths.graphStatusFile, {
        version: 1,
        ...status,
        bg_sync_triggered: bgTriggered,
      });
    }
  } catch {
    // Non-fatal; never disrupt SessionStart
  }

  // 3. Emit 0-token single-line user_markdown if an unfinished DAG exists (Phase 2 hook interface)
  try {
    const notice = buildUnfinishedDagNotice(workspaceDir);
    if (notice) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: "",
              metadata: {
                user_markdown: notice,
              },
            },
          },
        ],
      };
    }
  } catch {
    // Non-fatal
  }

  return {};
}

async function main() {
  const watchdog = setTimeout(() => {
    process.stdout.write("{}\n");
    process.exit(0);
  }, 2500);
  watchdog.unref?.();

  try {
    const raw = await readStdinBounded(process.stdin, 800);
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const out = runSessionBoot(payload);
    process.stdout.write(JSON.stringify(out || {}) + "\n");
  } catch {
    process.stdout.write("{}\n");
  } finally {
    clearTimeout(watchdog);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch(() => {
    process.stdout.write("{}\n");
    process.exit(0);
  });
}
