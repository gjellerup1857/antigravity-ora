/**
 * Ora Shared Filesystem, Path Security & Workspace Resolution Utilities
 * Zero external dependencies — Node >= 18 ESM builtins only.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const ORA_PLUGIN_NAME = "ora";

export const ORA_REL_PATHS = Object.freeze({
  agentsDir: ".agents",
  runtimeDir: ".agents/runtime",
  blobsDir: ".agents/runtime/blobs",
  codeGraphFile: ".agents/code_graph.json",
  featureGraphFile: ".agents/feature_graph.json",
  tracesFile: ".agents/runtime/traces.jsonl",
  graphStatusFile: ".agents/runtime/graph-status.json",
  graphSyncLockFile: ".agents/runtime/.graph-sync.lock",
  dagStateFile: ".agents/runtime/dag_state.json",
  explorationFile: ".agents/runtime/exploration.jsonl",
  handoffSnapshotFile: ".agents/runtime/handoff-snapshot.md",
});

export const DEFAULT_IGNORE_DIRS = Object.freeze(
  new Set([
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "dist",
    "build",
    "out",
    "coverage",
    ".agents",
    ".agent",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    "vendor",
    "target",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".venv",
    "venv",
    ".tox",
    ".idea",
    ".vscode",
  ])
);

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

export function createCodedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function getOraPaths(workspaceDir) {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) {
    throw createCodedError("ERR_INVALID_WORKSPACE", "workspaceDir must be a non-empty string.");
  }
  const root = path.resolve(workspaceDir);
  return {
    workspaceDir: root,
    agentsDir: path.join(root, ".agents"),
    runtimeDir: path.join(root, ".agents", "runtime"),
    blobsDir: path.join(root, ".agents", "runtime", "blobs"),
    codeGraphFile: path.join(root, ".agents", "code_graph.json"),
    featureGraphFile: path.join(root, ".agents", "feature_graph.json"),
    tracesFile: path.join(root, ".agents", "runtime", "traces.jsonl"),
    graphStatusFile: path.join(root, ".agents", "runtime", "graph-status.json"),
    graphSyncLockFile: path.join(root, ".agents", "runtime", ".graph-sync.lock"),
    dagStateFile: path.join(root, ".agents", "runtime", "dag_state.json"),
    explorationFile: path.join(root, ".agents", "runtime", "exploration.jsonl"),
    handoffSnapshotFile: path.join(root, ".agents", "runtime", "handoff-snapshot.md"),
  };
}

export function ensureDir(dirPath, dirMode = null) {
  fs.mkdirSync(dirPath, dirMode ? { recursive: true, mode: dirMode } : { recursive: true });
  if (dirMode && process.platform !== "win32") {
    try {
      fs.chmodSync(dirPath, dirMode);
    } catch {}
  }
  return dirPath;
}

/**
 * Atomically write text or binary content via same-directory temp file + rename.
 * Cleans up temp file on any error; retries transient Windows rename locks briefly.
 */
export function atomicWriteFile(
  filePath,
  content,
  { mode = null, dirMode = null, encoding = "utf8", fsync = false } = {}
) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  ensureDir(dir, dirMode);

  const tmpName = `.${path.basename(resolved)}.tmp-${process.pid}-${crypto
    .randomBytes(6)
    .toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);

  try {
    const isBinary = content instanceof Uint8Array || Buffer.isBuffer(content);
    const writeOpts = isBinary
      ? mode
        ? { mode }
        : undefined
      : mode
        ? { encoding, mode }
        : { encoding };

    if (fsync) {
      const fd = fs.openSync(tmpPath, "wx", mode ?? 0o666);
      try {
        if (isBinary) fs.writeFileSync(fd, content);
        else fs.writeFileSync(fd, String(content), encoding);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      fs.writeFileSync(tmpPath, isBinary ? content : String(content), writeOpts);
    }

    if (mode && process.platform !== "win32") {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {}
    }

    let lastRenameErr = null;
    const maxAttempts = process.platform === "win32" ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        fs.renameSync(tmpPath, resolved);
        lastRenameErr = null;
        break;
      } catch (err) {
        lastRenameErr = err;
        const retryable =
          process.platform === "win32" &&
          err &&
          (err.code === "EPERM" || err.code === "EACCES" || err.code === "EBUSY");
        if (!retryable || attempt === maxAttempts - 1) break;
        sleepSync(15 * (attempt + 1));
      }
    }
    if (lastRenameErr) throw lastRenameErr;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function atomicWriteJson(
  filePath,
  data,
  { mode = null, dirMode = null, compact = false, fsync = false } = {}
) {
  const serialized = (compact ? JSON.stringify(data) : JSON.stringify(data, null, 2)) + "\n";
  atomicWriteFile(filePath, serialized, { mode, dirMode, encoding: "utf8", fsync });
}

export function safeReadText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function safeReadJson(filePath, fallback = null) {
  const text = safeReadText(filePath);
  if (text == null) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function readJsonStrict(filePath, { requireObject = true } = {}) {
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return {
        status: "not_found",
        data: null,
        rawText: null,
        error: null,
        errorCode: "ENOENT",
      };
    }
    return {
      status: "unreadable",
      data: null,
      rawText: null,
      error: err instanceof Error ? err.message : String(err),
      errorCode: err?.code || "READ_ERROR",
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      status: "invalid_json",
      data: null,
      rawText,
      error: `Invalid JSON syntax: ${err instanceof Error ? err.message : String(err)}`,
      errorCode: "INVALID_JSON",
    };
  }

  if (requireObject && !isPlainObject(parsed)) {
    return {
      status: "invalid_json",
      data: null,
      rawText,
      error: "JSON root must be a plain object.",
      errorCode: "INVALID_JSON_ROOT",
    };
  }

  return {
    status: "ok",
    data: parsed,
    rawText,
    error: null,
    errorCode: null,
  };
}

/**
 * Advisory exclusive file lock using `O_CREAT | O_EXCL` (`wx`) with stale-lock recovery.
 * Designed for synchronous callbacks (`feature-store.mjs`, `dag-store.mjs`).
 * For async callbacks, ALWAYS use `withFileLockAsync` to avoid blocking the Node.js event loop.
 */
export function withFileLock(
  lockPath,
  fn,
  { timeoutMs = 2000, staleMs = 15_000, retryDelayMs = 20 } = {}
) {
  const resolved = path.resolve(lockPath);
  ensureDir(path.dirname(resolved));
  const deadline = Date.now() + timeoutMs;
  let fd = null;

  while (true) {
    try {
      fd = fs.openSync(resolved, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + "\n");
      break;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(resolved);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(resolved);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw createCodedError(
          "ERR_LOCK_TIMEOUT",
          `Timed out waiting for file lock: ${path.basename(resolved)}`
        );
      }
      sleepSync(retryDelayMs);
    }
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      if (fd !== null) fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(resolved);
    } catch {}
  };

  let result;
  try {
    result = fn();
  } catch (err) {
    release();
    throw err;
  }

  if (result && typeof result.then === "function") {
    result.catch?.(() => {});
    release();
    throw createCodedError(
      "ERR_SYNC_LOCK_ASYNC_CALLBACK",
      "withFileLock() does not allow async callbacks; use withFileLockAsync() instead."
    );
  }
  release();
  return result;
}

const inProcessLockQueues = new Map();

/**
 * Non-blocking advisory exclusive file lock for async callbacks.
 * Combines an in-process Promise queue (eliminating same-process event-loop deadlocks
 * and redundant disk polling) with cross-process `O_CREAT | O_EXCL` (`wx`) lockfile
 * acquisition using non-blocking `timers/promises` delay and stale-lock recovery.
 */
export async function withFileLockAsync(
  lockPath,
  fn,
  { timeoutMs = 15_000, staleMs = 60_000, retryDelayMs = 25 } = {}
) {
  const resolved = path.resolve(lockPath);
  const prev = inProcessLockQueues.get(resolved) || Promise.resolve();

  let releaseQueue;
  const current = new Promise((resolve) => {
    releaseQueue = resolve;
  });
  const tail = prev.then(
    () => current,
    () => current
  );
  inProcessLockQueues.set(resolved, tail);

  await prev.catch(() => {});

  try {
    ensureDir(path.dirname(resolved));
    const deadline = Date.now() + timeoutMs;
    let fd = null;

    while (true) {
      try {
        fd = fs.openSync(resolved, "wx", 0o600);
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + "\n"
        );
        break;
      } catch (err) {
        if (!err || err.code !== "EEXIST") throw err;
        try {
          const st = fs.statSync(resolved);
          if (Date.now() - st.mtimeMs > staleMs) {
            fs.unlinkSync(resolved);
            continue;
          }
        } catch {}
        if (Date.now() >= deadline) {
          throw createCodedError(
            "ERR_LOCK_TIMEOUT",
            `Timed out waiting for file lock: ${path.basename(resolved)}`
          );
        }
        await delay(retryDelayMs);
      }
    }

    try {
      return await fn();
    } finally {
      try {
        if (fd !== null) fs.closeSync(fd);
      } catch {}
      try {
        fs.unlinkSync(resolved);
      } catch {}
    }
  } finally {
    releaseQueue();
    if (inProcessLockQueues.get(resolved) === tail) {
      inProcessLockQueues.delete(resolved);
    }
  }
}

/**
 * Save a hash-deduped backup copy of a corrupted JSON/text file before recovery.
 */
export function backupCorruptedFile(backupRootDir, filePath, rawText, reason = "corrupted") {
  if (typeof rawText !== "string" || !backupRootDir) return "";
  try {
    const backupsDir = path.join(path.resolve(backupRootDir), "backups");
    ensureDir(backupsDir, 0o700);
    const base = path.basename(filePath).replace(/[^a-zA-Z0-9._-]/g, "_");
    const safeReason = String(reason || "corrupted").replace(/[^a-zA-Z0-9._-]/g, "_");
    const hash8 = crypto.createHash("sha256").update(rawText, "utf8").digest("hex").slice(0, 8);
    const backupPath = path.join(backupsDir, `${base}.${safeReason}.${hash8}.bak`);
    if (!fs.existsSync(backupPath)) {
      atomicWriteFile(backupPath, rawText, { mode: 0o600, dirMode: 0o700 });
    }
    return backupPath;
  } catch {
    return "";
  }
}

/**
 * Resolve realpath of existing target or its deepest existing ancestor + remaining tail.
 * Prevents symlink-escape traversal even for not-yet-created files.
 */
function resolveRealPathOrAncestor(inputPath) {
  const abs = path.resolve(inputPath);
  const tail = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err && err.code !== "ENOENT" && err.code !== "ENOTDIR") {
        return abs;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function isPathInside(
  baseDir,
  targetPath,
  { allowEqual = false, resolveSymlinks = true } = {}
) {
  if (typeof baseDir !== "string" || typeof targetPath !== "string") return false;
  if (!baseDir || !targetPath || baseDir.includes("\0") || targetPath.includes("\0")) return false;

  const normBase = resolveSymlinks ? resolveRealPathOrAncestor(baseDir) : path.resolve(baseDir);
  const normTarget = resolveSymlinks
    ? resolveRealPathOrAncestor(targetPath)
    : path.resolve(targetPath);

  const rel = path.relative(normBase, normTarget);
  if (rel === "") return allowEqual;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function resolveSafePath(
  baseDir,
  untrustedPath,
  { allowEqual = false, resolveSymlinks = true, label = "path" } = {}
) {
  if (typeof baseDir !== "string" || !baseDir.trim()) {
    throw createCodedError("ERR_INVALID_BASE_DIR", "Base directory must be non-empty.");
  }
  if (typeof untrustedPath !== "string" || !untrustedPath.trim()) {
    throw createCodedError("ERR_PATH_TRAVERSAL", `Invalid ${label}: path must be non-empty.`);
  }
  if (untrustedPath.includes("\0")) {
    throw createCodedError("ERR_PATH_TRAVERSAL", `Invalid ${label}: null byte not allowed.`);
  }

  const candidate = path.isAbsolute(untrustedPath)
    ? path.resolve(untrustedPath)
    : path.resolve(baseDir, untrustedPath);

  if (!isPathInside(baseDir, candidate, { allowEqual, resolveSymlinks })) {
    throw createCodedError(
      "ERR_PATH_TRAVERSAL",
      `Access denied: ${label} escapes allowed base directory.`
    );
  }
  return candidate;
}

export function assertSafeSegment(
  value,
  { label = "id", maxLength = 128, pattern = SAFE_SEGMENT_RE } = {}
) {
  if (typeof value !== "string") {
    throw createCodedError("ERR_INVALID_ID", `${label} must be a string.`);
  }
  const s = value.trim();
  if (
    !s ||
    s !== value ||
    s.length > maxLength ||
    s === "." ||
    s === ".." ||
    s.includes("..") ||
    s.includes("/") ||
    s.includes("\\") ||
    s.includes("\0") ||
    !pattern.test(s)
  ) {
    throw createCodedError(
      "ERR_INVALID_ID",
      `Invalid ${label}: must match ${pattern} with no path separators or '..'.`
    );
  }
  return s;
}

export function toPosixRelPath(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel.split(path.sep).join("/").replace(/^\.\//, "");
}

export function uriToFsPath(uriOrPath) {
  if (typeof uriOrPath !== "string") return "";
  const trimmed = uriOrPath.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return "";
    }
  }
  return trimmed;
}

export function resolvePluginDataDir(
  explicitDataDir = "",
  { env = process.env, homeDir = os.homedir() } = {}
) {
  const explicit = typeof explicitDataDir === "string" ? explicitDataDir.trim() : "";
  if (explicit) return path.resolve(explicit);
  const fromEnv = typeof env?.PLUGIN_DATA === "string" ? env.PLUGIN_DATA.trim() : "";
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(homeDir, ".gemini", "antigravity", "plugin_data", ORA_PLUGIN_NAME);
}

export function getActiveSessionPath(dataDir = "") {
  return path.join(resolvePluginDataDir(dataDir), "active-session.json");
}

export function readActiveSession(dataDir = "") {
  const res = readJsonStrict(getActiveSessionPath(dataDir), { requireObject: true });
  return res.status === "ok" ? res.data : null;
}

function isExistingDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return false;
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isScratchOrBrainDir(dirPath) {
  if (!dirPath) return false;
  const posix = path.resolve(dirPath).split(path.sep).join("/").toLowerCase();
  return (
    posix.includes("/.gemini/antigravity/brain/") ||
    posix.includes("/.gemini/antigravity-cli/brain/") ||
    posix.includes("/.gemini/antigravity/scratch/")
  );
}

/**
 * Record active workspace and conversationId into `${PLUGIN_DATA}/active-session.json`.
 * Supports multi-window isolation via `sessions[conversationId]` + top-level `workspace`
 * compatibility, with write throttling to reduce PreInvocation disk churn.
 */
export function recordActiveSession(
  payload = {},
  { dataDir = "", nowMs = Date.now(), throttleMs = 3000, maxSessions = 40 } = {}
) {
  const rawWs =
    (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
    payload.cwd ||
    "";
  const resolvedWs = rawWs && isExistingDirectory(rawWs) ? path.resolve(rawWs) : "";
  const conversationId = String(payload.conversationId || payload.conversation_id || "").trim();
  const transcriptPath = String(payload.transcriptPath || payload.transcript_path || "").trim();
  const hookEvent = String(payload.hookEventName || payload.hook_event_name || "PreInvocation");

  if (!resolvedWs && !conversationId) {
    return { written: false, skippedReason: "empty_payload", entry: null };
  }

  const resolvedDataDir = resolvePluginDataDir(dataDir);
  const sessionPath = path.join(resolvedDataDir, "active-session.json");
  const existing = readJsonStrict(sessionPath, { requireObject: true });
  const prevState = existing.status === "ok" && existing.data ? existing.data : {};
  const prevSessions = isPlainObject(prevState.sessions) ? { ...prevState.sessions } : {};
  const prevEntry =
    conversationId && isPlainObject(prevSessions[conversationId])
      ? prevSessions[conversationId]
      : null;

  const effectiveWorkspace = resolvedWs || prevEntry?.workspace || "";
  const effectiveTranscript = transcriptPath || prevEntry?.transcriptPath || "";
  const isScratch = isScratchOrBrainDir(effectiveWorkspace);

  // Throttle redundant writes during rapid PreInvocation loops within a single turn
  if (throttleMs > 0 && prevState.updatedAt) {
    const prevMs = Date.parse(prevState.updatedAt);
    const sameTop =
      prevState.workspace === effectiveWorkspace &&
      prevState.conversationId === conversationId;
    const sameSession =
      !conversationId ||
      (prevEntry &&
        prevEntry.workspace === effectiveWorkspace &&
        prevEntry.transcriptPath === effectiveTranscript);
    if (Number.isFinite(prevMs) && nowMs - prevMs < throttleMs && sameTop && sameSession) {
      return { written: false, skippedReason: "throttled", entry: prevEntry };
    }
  }

  const nowIso = new Date(nowMs).toISOString();
  const entry = {
    workspace: effectiveWorkspace,
    conversationId,
    transcriptPath: effectiveTranscript,
    hookEvent,
    updatedAt: nowIso,
  };

  if (conversationId) {
    prevSessions[conversationId] = entry;
    const keys = Object.keys(prevSessions);
    if (keys.length > maxSessions) {
      keys
        .sort((a, b) =>
          String(prevSessions[b]?.updatedAt || "").localeCompare(
            String(prevSessions[a]?.updatedAt || "")
          )
        )
        .slice(maxSessions)
        .forEach((k) => delete prevSessions[k]);
    }
  }

  // Scratch/brain dirs do not hijack top-level active workspace if a real workspace is already set
  const keepPrevTop =
    isScratch &&
    prevState.workspace &&
    !isScratchOrBrainDir(prevState.workspace) &&
    isExistingDirectory(prevState.workspace);

  const nextState = {
    version: 1,
    workspace: keepPrevTop ? prevState.workspace : effectiveWorkspace || prevState.workspace || "",
    conversationId: keepPrevTop
      ? prevState.conversationId || conversationId
      : conversationId || prevState.conversationId || "",
    transcriptPath: keepPrevTop
      ? prevState.transcriptPath || effectiveTranscript
      : effectiveTranscript || prevState.transcriptPath || "",
    hookEvent,
    updatedAt: nowIso,
    sessions: prevSessions,
  };

  atomicWriteJson(sessionPath, nextState, { mode: 0o600, dirMode: 0o700 });
  return { written: true, entry };
}

export function extractHostHints(extra) {
  const out = { conversationId: "", workspace: "", artifactsDir: "", projectId: "" };
  if (!isPlainObject(extra)) return out;
  const sources = [
    extra._meta,
    extra._meta?.["com.google.antigravity/context"],
    extra._meta?.["com.google.antigravity"],
    extra._meta?.antigravity,
    extra.requestInfo,
  ].filter(isPlainObject);

  for (const s of sources) {
    if (!out.conversationId) {
      const cid =
        s["antigravity.google/conversation_id"] ||
        s["com.google.antigravity/conversation_id"] ||
        s.conversationId ||
        s.conversation_id ||
        s.cascadeId ||
        s.cascade_id ||
        "";
      if (typeof cid === "string" && cid.trim()) out.conversationId = cid.trim();
    }
    if (!out.workspace) {
      const ws =
        s["antigravity.google/workspace"] ||
        s.workspace ||
        s.workspacePath ||
        s.workspace_path ||
        s.cwd ||
        "";
      if (typeof ws === "string" && ws.trim()) out.workspace = ws.trim();
    }
    if (!out.artifactsDir) {
      const ad =
        s["antigravity.google/artifacts_dir"] ||
        s["com.google.antigravity/artifacts_dir"] ||
        s.artifactsDir ||
        s.artifactDirectoryPath ||
        "";
      if (typeof ad === "string" && ad.trim()) out.artifactsDir = ad.trim();
    }
    if (!out.projectId) {
      const pid =
        s["antigravity.google/project_id"] ||
        s["com.google.antigravity/project_id"] ||
        s.projectId ||
        s.project_id ||
        "";
      if (typeof pid === "string" && pid.trim()) out.projectId = pid.trim();
    }
  }
  return out;
}

function isUnsafeCwdFallback(candidateDir, pluginRoot = "", homeDir = os.homedir()) {
  const resolved = path.resolve(candidateDir);
  if (resolved === path.parse(resolved).root) return true;
  if (homeDir && resolved === path.resolve(homeDir)) return true;
  if (pluginRoot && isPathInside(pluginRoot, resolved, { allowEqual: true })) return true;
  return false;
}

/**
 * Deterministic 7-tier workspace resolution for multi-window Antigravity environments.
 * If an explicit `workspace` is provided but invalid/missing, throws ERR_WORKSPACE_NOT_FOUND
 * instead of silently falling back to another workspace.
 */
export function resolveWorkspaceDir({
  workspace = "",
  hostWorkspace = "",
  conversationId = "",
  mcpRoots = [],
  dataDir = "",
  env = process.env,
  cwd = process.cwd(),
  pluginRoot = "",
  homeDir = os.homedir(),
  allowCwdFallback = true,
} = {}) {
  // 1. Explicit workspace parameter — fail loudly if invalid (never silently target another repo)
  if (typeof workspace === "string" && workspace.trim()) {
    const explicitPath = uriToFsPath(workspace);
    if (!explicitPath || explicitPath.includes("\0")) {
      throw createCodedError(
        "ERR_WORKSPACE_NOT_FOUND",
        `Invalid explicit workspace path: ${workspace}`
      );
    }
    const resolved = path.resolve(explicitPath);
    if (!isExistingDirectory(resolved)) {
      throw createCodedError(
        "ERR_WORKSPACE_NOT_FOUND",
        `Explicit workspace directory does not exist: ${resolved}`
      );
    }
    return { workspaceDir: resolved, source: "explicit" };
  }

  const candidates = [];

  // 2. Host request _meta workspace hint
  if (typeof hostWorkspace === "string" && hostWorkspace.trim()) {
    candidates.push({ dir: uriToFsPath(hostWorkspace), source: "host_meta" });
  }

  // 3. MCP protocol roots
  for (const root of mcpRoots || []) {
    const raw = typeof root === "string" ? root : root?.uri || "";
    const fsPath = uriToFsPath(raw);
    if (fsPath) candidates.push({ dir: fsPath, source: "mcp_roots" });
  }

  // 4. Multi-window active-session lookup by conversationId
  const activeSession = readActiveSession(resolvePluginDataDir(dataDir, { env, homeDir }));
  const cid = String(conversationId || env?.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (
    cid &&
    isPlainObject(activeSession?.sessions?.[cid]) &&
    activeSession.sessions[cid].workspace
  ) {
    candidates.push({
      dir: activeSession.sessions[cid].workspace,
      source: "session_by_conversation",
    });
  }

  // 5. Latest active-session top-level workspace
  if (typeof activeSession?.workspace === "string" && activeSession.workspace.trim()) {
    candidates.push({ dir: activeSession.workspace, source: "active_session" });
  }

  // 6. Environment variables
  for (const key of ["ORA_WORKSPACE", "WORKSPACE_ROOT", "ANTIGRAVITY_WORKSPACE"]) {
    const val = typeof env?.[key] === "string" ? env[key].trim() : "";
    if (val) candidates.push({ dir: uriToFsPath(val), source: `env:${key}` });
  }

  // 7. CWD fallback (guarded against pluginRoot, filesystem root, and $HOME)
  if (allowCwdFallback && typeof cwd === "string" && cwd.trim()) {
    if (!isUnsafeCwdFallback(cwd, pluginRoot, homeDir)) {
      candidates.push({ dir: cwd, source: "cwd" });
    }
  }

  for (const c of candidates) {
    if (!c.dir || c.dir.includes("\0")) continue;
    const resolved = path.resolve(c.dir);
    if (isExistingDirectory(resolved)) {
      return { workspaceDir: resolved, source: c.source };
    }
  }

  return { workspaceDir: "", source: "none" };
}

export function isMainModule(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(importMetaUrl));
    const entryPath = fs.realpathSync(path.resolve(argv1));
    return selfPath === entryPath;
  } catch {
    return path.resolve(fileURLToPath(importMetaUrl)) === path.resolve(argv1);
  }
}

const DEFAULT_MAX_STDIN_BYTES = 1024 * 1024;

export async function readStdinBounded(
  stream = process.stdin,
  timeoutMs = 800,
  maxBytes = DEFAULT_MAX_STDIN_BYTES
) {
  return new Promise((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks = [];
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(Buffer.concat(chunks).toString("utf8")), timeoutMs);
    timer.unref?.();

    stream.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalBytes + buf.length > maxBytes) {
        finish("");
        return;
      }
      totalBytes += buf.length;
      chunks.push(buf);
    });
    stream.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", () => finish(""));
  });
}
