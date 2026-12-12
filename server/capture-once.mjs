/**
 * Ora (`antigravity-ora`) — CaptureOnce Output Compression Firewall
 *
 * 負責：
 * 1. executeAndCapture: 安全執行子行程、雙路串流即時脫敏落盤（含 PEM 多行狀態機與 10MB 截斷防死鎖）、
 *    POSIX Process Group / Windows taskkill 逾時清理、以及 ~2MB 硬上限的三區記憶體壓縮緩衝。
 * 2. compressOutput: 兩階段自動偵測 7 種常見開發工具，進行確定性結構化解析、錯誤指紋去重與 Token 節省估算。
 * 3. readBlobSlice: 嚴格防路徑穿越與 symlink 逃逸，以 createReadStream + readline 零整檔載入方式切片或安全 grep。
 * 4. pruneOldBlobs / maybePruneOldBlobs: 依保存天數、檔案數與總容量清理舊 blob，靜默容錯不影響主流程。
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";

import { resolveSafePath } from "./fs-utils.mjs";
import { createStreamRedactor, redactSecrets } from "./redact.mjs";

// ============================================================================
// 常數與安全正則
// ============================================================================

export const TRACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/;

const DEFAULT_TIMEOUT_SEC = 60;
const MIN_TIMEOUT_SEC = 1;
const MAX_TIMEOUT_SEC = 600;
const KILL_GRACE_MS = 2000;
const POST_EXIT_IDLE_MS = 3000;
const POST_EXIT_MAX_MS = 5000;

const DEFAULT_MAX_BLOB_BYTES = 10 * 1024 * 1024; // 10 MiB
const MIN_MAX_BLOB_BYTES = 1024;
const MAX_SINGLE_LINE_CHARS = 64 * 1024; // 64 KiB 單行防爆保護
const LINE_SPLIT_OVERLAP_CHARS = 256;

const HEAD_MAX_LINES = 2000;
const HEAD_MAX_CHARS = 512 * 1024;
const MIDDLE_MAX_LINES = 2000;
const MIDDLE_MAX_CHARS = 512 * 1024;
const TAIL_MAX_LINES = 2000;
const TAIL_MAX_CHARS = 512 * 1024;

const MAX_ERROR_GROUPS = 15;
const MAX_SNIPPET_LINES = 15;
const MAX_SNIPPET_LINE_CHARS = 300;
const MAX_LOCATIONS_PER_GROUP = 5;
const MAX_SIGNATURE_CHARS = 180;
const MAX_FILES_LIST = 30;
const MAX_DIFF_FILES = 30;
const MAX_DIFF_HUNKS_PER_FILE = 10;

const DEFAULT_SLICE_MAX_LINES = 200;
const MAX_SLICE_LINES = 500;
const DEFAULT_SLICE_MAX_CHARS = 32_000;
const MAX_SLICE_LINE_CHARS = 2000;
const DEFAULT_GREP_CONTEXT = 2;
const MAX_GREP_CONTEXT = 10;
const MAX_REGEX_GREP_LENGTH = 128;

const DEFAULT_PRUNE_MAX_AGE_DAYS = 7;
const DEFAULT_PRUNE_MAX_FILES = 500;
const DEFAULT_PRUNE_MAX_TOTAL_BYTES = 200 * 1024 * 1024; // 200 MiB
const DEFAULT_PRUNE_INTERVAL_MS = 10 * 60 * 1000; // 10 分鐘節流
const MAX_TRACKED_PRUNE_DIRS = 64;

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_BODY_OR_HEADER_RE =
  /^(?:[A-Za-z0-9+/=]{16,}|(?:Proc-Type|DEK-Info|Version|Comment|Hash):.*)$/;
const MAX_PEM_SUPPRESSED_LINES = 256;

// 線性時間 ANSI/OSC 序列清除（無回溯 ReDoS 風險）
const ANSI_RE =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

const FAST_ERROR_HINT_RE =
  /error|fail|exception|panic|fatal|not ok|✖|✕|✗|❯|traceback|assertion|TS\d{4,5}/i;

const GENERIC_ERROR_RE =
  /\b(?:ERROR|FAIL(?:ED)?|FATAL|PANIC|CRITICAL|Exception|SyntaxError|TypeError|ReferenceError|RangeError|AssertionError|AggregateError|UnhandledPromiseRejection|EACCES|ENOENT|ECONNREFUSED|EADDRINUSE|ETIMEDOUT|Segmentation fault|Command failed)\b|Traceback \(most recent call last\)/i;

// 偵測危險巢狀量詞與反向引用，防止使用者開啟 regex grep 時造成 ReDoS
const UNSAFE_REGEX_BACKREF_RE = /\\[1-9]/;
const UNSAFE_REGEX_NESTED_QUANTIFIER_RE =
  /(?:\([^)]*[+*?][^)]*\)|\[[^\]]*\][+*?]|[+*?}])[+*?{]/;

const PATH_TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

const SIGNAL_NUMBERS = Object.freeze({
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
});

// 追蹤活躍子行程 PID（方便診斷與清理，避免洩漏）
const activeChildPids = new Set();
// 背景清理節流紀錄（workspace runtimeDir -> lastPruneMs）
const lastPruneByDir = new Map();

// ============================================================================
// 通用小工具
// ============================================================================

function createCodedError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function stripAnsiAndCr(line) {
  if (typeof line !== "string") return "";
  let s = line.includes("\x1B") ? line.replace(ANSI_RE, "") : line;
  if (s.includes("\r")) {
    const parts = s.split("\r");
    let chosen = "";
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (parts[i].length > 0) {
        chosen = parts[i];
        break;
      }
    }
    s = chosen;
  }
  return s;
}

function truncateLine(text, maxChars) {
  if (typeof text !== "string") return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 3)}...`;
}

export function estimateTokensFromBytes(utf8Bytes) {
  if (!Number.isFinite(utf8Bytes) || utf8Bytes <= 0) return 0;
  return Math.ceil(utf8Bytes / 4);
}

// ============================================================================
// trace_id 與路徑安全驗證
// ============================================================================

export function isValidTraceId(traceId) {
  return (
    typeof traceId === "string" &&
    !traceId.includes("\0") &&
    !traceId.includes("..") &&
    TRACE_ID_RE.test(traceId)
  );
}

export function generateTraceId(now = new Date()) {
  const pad2 = (n) => String(n).padStart(2, "0");
  const stamp = [
    now.getUTCFullYear(),
    pad2(now.getUTCMonth() + 1),
    pad2(now.getUTCDate()),
    pad2(now.getUTCHours()),
    pad2(now.getUTCMinutes()),
    pad2(now.getUTCSeconds()),
  ].join("");
  const randHex = crypto.randomBytes(4).toString("hex");
  return `tr_${stamp}_${randHex}`;
}

/**
 * 將 trace_id 安全解析為 `.agents/runtime/blobs/<trace_id>.log` 或 `<runtimeDir>/blobs/<trace_id>.log`。
 *
 * @param {string} runtimeDirOrWorkspaceDir
 * @param {string} traceId
 * @param {{ isWorkspace?: boolean }} [opts]
 * @returns {{ blobPath: string, blobsDir: string, traceId: string }}
 */
export function resolveBlobPath(runtimeDirOrWorkspaceDir, traceId, opts = {}) {
  if (
    typeof runtimeDirOrWorkspaceDir !== "string" ||
    runtimeDirOrWorkspaceDir.trim().length === 0 ||
    runtimeDirOrWorkspaceDir.includes("\0")
  ) {
    throw createCodedError(
      "INVALID_BLOB_PATH",
      "Base directory must be a non-empty valid path"
    );
  }
  if (!isValidTraceId(traceId)) {
    throw createCodedError(
      "INVALID_TRACE_ID",
      `Invalid trace_id "${String(traceId)}": must match ${TRACE_ID_RE}`
    );
  }

  const baseDir = path.resolve(runtimeDirOrWorkspaceDir);
  const blobsDir = opts.isWorkspace
    ? path.resolve(baseDir, ".agents", "runtime", "blobs")
    : path.resolve(baseDir, "blobs");

  const candidate = path.resolve(blobsDir, `${traceId}.log`);
  const prefix = blobsDir.endsWith(path.sep) ? blobsDir : blobsDir + path.sep;
  if (!candidate.startsWith(prefix)) {
    throw createCodedError(
      "INVALID_TRACE_ID",
      `Resolved blob path escapes blobs directory for trace_id "${traceId}"`
    );
  }

  return { blobPath: candidate, blobsDir, traceId };
}

// ============================================================================
// 串流逐行遮罩與三區混合記憶體緩衝
// ============================================================================

/**
 * 雙模式串流逐行遮罩器：
 * - 預設（使用內建 redactSecrets 時）直接複用 redact.mjs 的 createStreamRedactor()
 * - 注入自訂 redactFn 時使用獨立 StringDecoder + 逐行緩衝 + 輕量 PEM 狀態機
 */
function createLineRedactorPipeline(redactFn, onRedactedLine) {
  const useBuiltinStream = redactFn === redactSecrets;
  const decoder = new StringDecoder("utf8");

  if (useBuiltinStream) {
    const streamRedactor = createStreamRedactor({
      maxLineBufferBytes: MAX_SINGLE_LINE_CHARS,
    });
    let emittedPending = "";

    const drainEmitted = (isFinal) => {
      if (!emittedPending) return;
      let start = 0;
      while (true) {
        const nl = emittedPending.indexOf("\n", start);
        if (nl === -1) break;
        let line = emittedPending.slice(start, nl);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        onRedactedLine(line);
        start = nl + 1;
      }
      emittedPending = start > 0 ? emittedPending.slice(start) : emittedPending;
      if (emittedPending.length === 0) return;

      // streamRedactor.push() 正常按行輸出皆以 '\n' 結尾；
      // 僅在無換行超長單行觸發 maxLineBufferBytes 強制切段時才會吐出不含 '\n' 的片段，
      // 必須立即切段送出（不堆積在 emittedPending），讓 maxBlobBytes 與 BoundedCaptureBuffer 即時生效。
      while (emittedPending.length > MAX_SINGLE_LINE_CHARS) {
        const segment = emittedPending.slice(0, MAX_SINGLE_LINE_CHARS);
        emittedPending = emittedPending.slice(MAX_SINGLE_LINE_CHARS);
        onRedactedLine(`${segment} [ORA_LINE_SPLIT]`);
      }
      if (!isFinal) {
        const segment = emittedPending;
        emittedPending = "";
        onRedactedLine(`${segment} [ORA_LINE_SPLIT]`);
      } else {
        let last = emittedPending;
        if (last.endsWith("\r")) last = last.slice(0, -1);
        emittedPending = "";
        onRedactedLine(last);
      }
    };

    return {
      push(chunk) {
        const text =
          typeof chunk === "string" ? chunk : decoder.write(chunk);
        if (!text) return;
        const out = streamRedactor.push(text);
        if (out) {
          emittedPending += out;
          drainEmitted(false);
        }
      },
      flush() {
        const tailText = decoder.end();
        if (tailText) {
          const out = streamRedactor.push(tailText);
          if (out) emittedPending += out;
        }
        const finalOut = streamRedactor.flush();
        if (finalOut) emittedPending += finalOut;
        drainEmitted(true);
      },
    };
  }

  // 自訂 redactFn 路徑（保留 DI 可測試性，並同步具備跨 chunk 與多行 PEM 防護）
  let pending = "";
  let inPemBlock = false;
  let pemSuppressed = 0;

  const processSingleLine = (rawLine) => {
    if (inPemBlock) {
      if (PEM_END_RE.test(rawLine)) {
        inPemBlock = false;
        pemSuppressed = 0;
        return;
      }
      if (
        pemSuppressed < MAX_PEM_SUPPRESSED_LINES &&
        PEM_BODY_OR_HEADER_RE.test(rawLine.trim())
      ) {
        pemSuppressed += 1;
        return;
      }
      inPemBlock = false;
      pemSuppressed = 0;
    }

    if (PEM_BEGIN_RE.test(rawLine)) {
      if (!PEM_END_RE.test(rawLine)) {
        inPemBlock = true;
        pemSuppressed = 0;
      }
      onRedactedLine("[REDACTED:PRIVATE_KEY]");
      return;
    }

    let safeLine;
    try {
      const res = redactFn(rawLine);
      safeLine = typeof res === "string" ? res : String(res ?? "");
    } catch {
      safeLine = "[REDACTED:ERROR]";
    }
    onRedactedLine(safeLine);
  };

  const splitOverflowLine = () => {
    while (pending.length >= MAX_SINGLE_LINE_CHARS) {
      const windowStart = Math.max(
        0,
        MAX_SINGLE_LINE_CHARS - LINE_SPLIT_OVERLAP_CHARS * 2
      );
      let cut = pending.lastIndexOf(" ", MAX_SINGLE_LINE_CHARS);
      if (cut < windowStart) {
        cut = MAX_SINGLE_LINE_CHARS - LINE_SPLIT_OVERLAP_CHARS;
      }
      const segment = pending.slice(0, cut);
      pending = pending.slice(cut);
      processSingleLine(`${segment} [ORA_LINE_SPLIT]`);
    }
  };

  const consumePending = (isFinal) => {
    let start = 0;
    while (true) {
      const nl = pending.indexOf("\n", start);
      if (nl === -1) break;
      let line = pending.slice(start, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      processSingleLine(line);
      start = nl + 1;
    }
    pending = start > 0 ? pending.slice(start) : pending;
    if (!isFinal) {
      splitOverflowLine();
    } else if (pending.length > 0) {
      let last = pending;
      if (last.endsWith("\r")) last = last.slice(0, -1);
      pending = "";
      processSingleLine(last);
    }
  };

  return {
    push(chunk) {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (!text) return;
      pending += text;
      consumePending(false);
    },
    flush() {
      const tailText = decoder.end();
      if (tailText) pending += tailText;
      consumePending(true);
    },
  };
}

/**
 * 三區混合記憶體緩衝（Head + Middle Error-Priority + Tail Ring Buffer）
 * 無論輸出多大，嚴格將記憶體上限鎖定在 ~2MB 以內。
 */
class BoundedCaptureBuffer {
  constructor() {
    this.head = [];
    this.headChars = 0;
    this.headFull = false;

    this.middle = [];
    this.middleChars = 0;
    this.middleCaptureRemaining = 0;

    this.tail = [];
    this.tailStart = 0;
    this.tailChars = 0;

    this.totalLines = 0;
  }

  push(line) {
    this.totalLines += 1;
    const lineNo = this.totalLines;
    const entryChars = line.length + 1;

    if (
      !this.headFull &&
      this.head.length < HEAD_MAX_LINES &&
      this.headChars + entryChars <= HEAD_MAX_CHARS
    ) {
      this.head.push({ lineNo, text: line });
      this.headChars += entryChars;
      return;
    }

    this.headFull = true;

    // Middle 錯誤優先採樣器
    if (FAST_ERROR_HINT_RE.test(line)) {
      this.middleCaptureRemaining = MAX_SNIPPET_LINES;
    }
    if (
      this.middleCaptureRemaining > 0 &&
      this.middle.length < MIDDLE_MAX_LINES &&
      this.middleChars + entryChars <= MIDDLE_MAX_CHARS
    ) {
      this.middle.push({ lineNo, text: line });
      this.middleChars += entryChars;
      this.middleCaptureRemaining -= 1;
    }

    // Tail 環形滑動緩衝（均攤 O(1)）
    this.tail.push({ lineNo, text: line });
    this.tailChars += entryChars;

    while (
      this.tail.length - this.tailStart > TAIL_MAX_LINES ||
      (this.tailChars > TAIL_MAX_CHARS && this.tail.length - this.tailStart > 1)
    ) {
      const dropped = this.tail[this.tailStart];
      this.tailChars -= dropped.text.length + 1;
      this.tailStart += 1;
    }

    // 定期壓實陣列釋放已彈出元素引用
    if (this.tailStart >= 1024 && this.tailStart * 2 >= this.tail.length) {
      this.tail = this.tail.slice(this.tailStart);
      this.tailStart = 0;
    }
  }

  toResult() {
    const lines = [];
    let lastEmitted = 0;
    let sampled = false;

    for (let i = 0; i < this.head.length; i += 1) {
      const item = this.head[i];
      lines.push(item.text);
      lastEmitted = item.lineNo;
    }

    const tailSlice =
      this.tailStart > 0 ? this.tail.slice(this.tailStart) : this.tail;
    const firstTailLineNo =
      tailSlice.length > 0 ? tailSlice[0].lineNo : Infinity;

    for (let i = 0; i < this.middle.length; i += 1) {
      const item = this.middle[i];
      if (item.lineNo <= lastEmitted || item.lineNo >= firstTailLineNo) {
        continue;
      }
      if (item.lineNo > lastEmitted + 1) sampled = true;
      lines.push(item.text);
      lastEmitted = item.lineNo;
    }

    for (let i = 0; i < tailSlice.length; i += 1) {
      const item = tailSlice[i];
      if (item.lineNo <= lastEmitted) continue;
      if (item.lineNo > lastEmitted + 1) sampled = true;
      lines.push(item.text);
      lastEmitted = item.lineNo;
    }

    if (lastEmitted < this.totalLines) sampled = true;
    return { lines, sampled };
  }
}

// ============================================================================
// 核心一：executeAndCapture(command, opts)
// ============================================================================

function killPidTree(pid, signal) {
  if (!pid) return;

  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    return;
  }

  // POSIX: 使用負 PID 終止整個 process group
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if (err && err.code === "EPERM") {
      try {
        process.kill(pid, signal);
      } catch {
        // ignore
      }
    }
    // ESRCH 代表行程已結束，靜默忽略
  }
}

function killProcessTree(child, signal) {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    return;
  }
  killPidTree(pid, signal);
}

/**
 * Terminate all tracked active child process groups (invoked on server close / SIGTERM / SIGINT / exit)
 * so abnormal shutdowns never leave orphan background builds/test runners behind.
 *
 * @param {string} [signal="SIGTERM"]
 * @returns {number} Number of child process groups signalled
 */
export function cleanupActiveChildren(signal = "SIGTERM") {
  if (activeChildPids.size === 0) return 0;
  const pids = [...activeChildPids];
  activeChildPids.clear();
  for (const pid of pids) {
    killPidTree(pid, signal);
  }
  return pids.length;
}

export function getActiveChildCount() {
  return activeChildPids.size;
}

function closeWriteStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.writableFinished || stream.destroyed) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      stream.off("finish", finish);
      stream.off("close", finish);
      stream.off("error", finish);
      resolve();
    };
    stream.once("finish", finish);
    stream.once("close", finish);
    stream.once("error", finish);
    try {
      stream.end();
    } catch {
      finish();
    }
  });
}

function openUniqueBlobFile(blobsDir) {
  fs.mkdirSync(blobsDir, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const traceId = generateTraceId();
    const blobPath = path.join(blobsDir, `${traceId}.log`);
    try {
      const fd = fs.openSync(blobPath, "wx", 0o600);
      return { traceId, blobPath, fd };
    } catch (err) {
      if (err && err.code === "EEXIST" && attempt < 2) {
        continue;
      }
      throw err;
    }
  }
  throw createCodedError("BLOB_CREATE_FAILED", "Unable to allocate unique blob file");
}

function computeExitCode({ spawnError, timedOut, code, signal }) {
  if (spawnError) return -1;
  if (timedOut) return 124;
  if (typeof code === "number") return code;
  if (signal && SIGNAL_NUMBERS[signal]) return 128 + SIGNAL_NUMBERS[signal];
  return 1;
}

/**
 * 執行子行程、即時脫敏寫入 `.agents/runtime/blobs/<trace_id>.log`，並維護 OOM 安全的壓縮緩衝。
 *
 * @param {string} command
 * @param {object} opts
 * @returns {Promise<object>}
 */
export async function executeAndCapture(command, opts = {}) {
  if (typeof command !== "string" || command.trim().length === 0) {
    throw createCodedError(
      "INVALID_COMMAND",
      "command must be a non-empty string"
    );
  }

  const workspaceDir = opts.workspaceDir;
  if (
    typeof workspaceDir !== "string" ||
    workspaceDir.trim().length === 0 ||
    workspaceDir.includes("\0")
  ) {
    throw createCodedError(
      "INVALID_WORKSPACE",
      "opts.workspaceDir must be a non-empty valid directory path"
    );
  }

  const resolvedWorkspace = path.resolve(workspaceDir);
  let wsStat;
  try {
    wsStat = fs.statSync(resolvedWorkspace);
  } catch {
    throw createCodedError(
      "INVALID_WORKSPACE",
      `workspaceDir does not exist: ${resolvedWorkspace}`
    );
  }
  if (!wsStat.isDirectory()) {
    throw createCodedError(
      "INVALID_WORKSPACE",
      `workspaceDir is not a directory: ${resolvedWorkspace}`
    );
  }

  // 驗證 cwd（嚴格限制在 workspaceDir 內部並防 symlink 逃逸）
  const rawCwd = opts.cwd;
  let resolvedCwd = resolvedWorkspace;
  if (rawCwd !== undefined && rawCwd !== null && rawCwd !== "") {
    if (typeof rawCwd !== "string" || rawCwd.includes("\0")) {
      throw createCodedError("INVALID_CWD", "opts.cwd must be a valid path string");
    }
    try {
      resolvedCwd = resolveSafePath(resolvedWorkspace, rawCwd, {
        allowEqual: true,
        resolveSymlinks: true,
        label: "cwd",
      });
    } catch (err) {
      throw createCodedError(
        "INVALID_CWD",
        err ? err.message : `cwd escapes workspaceDir: ${rawCwd}`
      );
    }
    let cwdStat;
    try {
      cwdStat = fs.statSync(resolvedCwd);
    } catch {
      throw createCodedError("INVALID_CWD", `cwd does not exist: ${resolvedCwd}`);
    }
    if (!cwdStat.isDirectory()) {
      throw createCodedError("INVALID_CWD", `cwd is not a directory: ${resolvedCwd}`);
    }
  }

  // 驗證 timeout_sec
  const rawTimeout = opts.timeout_sec ?? DEFAULT_TIMEOUT_SEC;
  if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
    throw createCodedError(
      "INVALID_TIMEOUT",
      `timeout_sec must be a positive finite number, got ${String(rawTimeout)}`
    );
  }
  const timeoutSec = Math.min(MAX_TIMEOUT_SEC, Math.max(MIN_TIMEOUT_SEC, rawTimeout));
  const timeoutMs = Math.round(timeoutSec * 1000);

  // 驗證 maxBlobBytes
  const rawMaxBlob = opts.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
  const maxBlobBytes =
    typeof rawMaxBlob === "number" && Number.isFinite(rawMaxBlob)
      ? Math.max(MIN_MAX_BLOB_BYTES, Math.trunc(rawMaxBlob))
      : DEFAULT_MAX_BLOB_BYTES;

  const redactFn = typeof opts.redactFn === "function" ? opts.redactFn : redactSecrets;
  const intentId =
    typeof opts.intent_id === "string" && opts.intent_id.length > 0
      ? opts.intent_id
      : null;

  const safeCommand = (() => {
    try {
      const r = redactFn(command);
      return typeof r === "string" ? r : command;
    } catch {
      return redactSecrets(command);
    }
  })();

  const relCwd = (() => {
    const realWs = fs.realpathSync(resolvedWorkspace);
    const realCwd = fs.realpathSync(resolvedCwd);
    const rel = path.relative(realWs, realCwd);
    if (!rel) return ".";
    return rel.split(path.sep).join("/");
  })();

  const blobsDir = path.join(resolvedWorkspace, ".agents", "runtime", "blobs");
  const { traceId, blobPath, fd } = openUniqueBlobFile(blobsDir);
  const blobStream = fs.createWriteStream(blobPath, {
    fd,
    autoClose: true,
    encoding: "utf8",
  });

  let blobWriteError = null;
  let activeChild = null;
  let backpressured = false;

  const resumeChildStreams = () => {
    if (!backpressured) return;
    backpressured = false;
    try {
      activeChild?.stdout?.resume();
      activeChild?.stderr?.resume();
    } catch {
      // ignore
    }
  };

  const applyBackpressure = () => {
    if (backpressured || !activeChild) return;
    backpressured = true;
    try {
      activeChild.stdout?.pause();
      activeChild.stderr?.pause();
    } catch {
      backpressured = false;
      return;
    }
    blobStream.once("drain", resumeChildStreams);
  };

  blobStream.on("error", (err) => {
    blobWriteError = err ? err.message : "WriteStream error";
    resumeChildStreams();
  });

  const buffer = new BoundedCaptureBuffer();
  let rawLines = 0;
  let rawBytes = 0;
  let blobLines = 0;
  let blobBytes = 0;
  let truncated = false;

  const writeLineToBlobAndBuffer = (safeLine, countAsRaw = true) => {
    const lineWithNl = `${safeLine}\n`;
    const lineByteLen = Buffer.byteLength(lineWithNl, "utf8");

    if (countAsRaw) {
      rawLines += 1;
      rawBytes += lineByteLen;
    }

    buffer.push(safeLine);

    if (truncated || blobWriteError) {
      return;
    }

    if (blobBytes + lineByteLen <= maxBlobBytes) {
      try {
        const ok = blobStream.write(lineWithNl);
        blobBytes += lineByteLen;
        blobLines += 1;
        if (ok === false) applyBackpressure();
      } catch (err) {
        blobWriteError = err ? err.message : "Write error";
        resumeChildStreams();
      }
    } else {
      truncated = true;
      const marker = `--- [ORA_TRUNCATED: output exceeded ${maxBlobBytes} bytes] ---\n`;
      try {
        const ok = blobStream.write(marker);
        blobBytes += Buffer.byteLength(marker, "utf8");
        blobLines += 1;
        if (ok === false) applyBackpressure();
      } catch (err) {
        blobWriteError = err ? err.message : "Write error";
        resumeChildStreams();
      }
    }
  };

  const stdoutPipeline = createLineRedactorPipeline(redactFn, (line) =>
    writeLineToBlobAndBuffer(line, true)
  );
  const stderrPipeline = createLineRedactorPipeline(redactFn, (line) =>
    writeLineToBlobAndBuffer(line, true)
  );

  const isWin = process.platform === "win32";
  const childEnv = {
    ...process.env,
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    CI: process.env.CI ?? "true",
    GIT_TERMINAL_PROMPT: "0",
    ...(opts.env || {}),
  };

  const startedAt = Date.now();

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, {
        cwd: resolvedCwd,
        shell: true,
        detached: !isWin,
        windowsHide: isWin,
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
      });
    } catch (err) {
      const msg = err ? err.message : "Failed to spawn child process";
      writeLineToBlobAndBuffer(`[ORA_SPAWN_ERROR] ${msg}`, true);
      void closeWriteStream(blobStream).then(() => {
        const { lines, sampled } = buffer.toResult();
        resolve({
          trace_id: traceId,
          intent_id: intentId,
          blob_path: blobPath,
          command: safeCommand,
          cwd: relCwd,
          exit_code: -1,
          signal: null,
          timed_out: false,
          spawn_error: msg,
          duration_ms: Math.max(0, Date.now() - startedAt),
          timestamp: new Date().toISOString(),
          raw_lines: rawLines,
          blob_lines: blobLines,
          raw_bytes: rawBytes,
          blob_bytes: blobBytes,
          truncated,
          buffer_sampled: sampled,
          blob_write_error: blobWriteError,
          lines,
        });
      });
      return;
    }

    activeChild = child;
    if (child.pid) {
      activeChildPids.add(child.pid);
    }

    let settled = false;
    let timedOut = false;
    let spawnError = null;
    let exited = false;
    let exitCodeSeen = null;
    let exitSignalSeen = null;
    let exitedAt = 0;

    let mainTimer = null;
    let killGraceTimer = null;
    let forceCloseTimer = null;
    let postExitTimer = null;

    const clearAllTimers = () => {
      if (mainTimer) clearTimeout(mainTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      if (postExitTimer) clearTimeout(postExitTimer);
      mainTimer = null;
      killGraceTimer = null;
      forceCloseTimer = null;
      postExitTimer = null;
    };

    const finalize = async (code, signal) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      blobStream.off("drain", resumeChildStreams);
      resumeChildStreams();
      activeChild = null;
      if (child.pid) {
        activeChildPids.delete(child.pid);
      }

      stdoutPipeline.flush();
      stderrPipeline.flush();

      await closeWriteStream(blobStream);

      const finalCode = computeExitCode({
        spawnError,
        timedOut,
        code: code ?? exitCodeSeen,
        signal: signal ?? exitSignalSeen,
      });

      const { lines, sampled } = buffer.toResult();
      resolve({
        trace_id: traceId,
        intent_id: intentId,
        blob_path: blobPath,
        command: safeCommand,
        cwd: relCwd,
        exit_code: finalCode,
        signal: signal ?? exitSignalSeen ?? null,
        timed_out: timedOut,
        spawn_error: spawnError,
        duration_ms: Math.max(0, Date.now() - startedAt),
        timestamp: new Date().toISOString(),
        raw_lines: rawLines,
        blob_lines: blobLines,
        raw_bytes: rawBytes,
        blob_bytes: blobBytes,
        truncated,
        buffer_sampled: sampled,
        blob_write_error: blobWriteError,
        lines,
      });
    };

    const schedulePostExitGuard = () => {
      if (settled || !exited) return;
      if (postExitTimer) clearTimeout(postExitTimer);
      const elapsedAfterExit = Date.now() - exitedAt;
      const remaining = Math.max(200, POST_EXIT_MAX_MS - elapsedAfterExit);
      const waitMs = Math.min(POST_EXIT_IDLE_MS, remaining);

      postExitTimer = setTimeout(() => {
        if (settled) return;
        // 若孫行程遺留開啟 stdout/stderr FD 導致 close 遲不觸發，主動清理行程群組
        killProcessTree(child, "SIGTERM");
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // ignore
        }
        void finalize(exitCodeSeen, exitSignalSeen);
      }, waitMs);
      postExitTimer.unref();
    };

    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        stdoutPipeline.push(chunk);
        if (exited) schedulePostExitGuard();
      });
      child.stdout.on("error", () => {
        // destroy() 觸發之串流錯誤靜默處理
      });
    }

    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        stderrPipeline.push(chunk);
        if (exited) schedulePostExitGuard();
      });
      child.stderr.on("error", () => {
        // ignore
      });
    }

    mainTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      writeLineToBlobAndBuffer(
        `--- [ORA_TIMEOUT: exceeded ${timeoutSec}s, sending SIGTERM] ---`,
        false
      );
      killProcessTree(child, "SIGTERM");

      killGraceTimer = setTimeout(() => {
        if (settled) return;
        killProcessTree(child, "SIGKILL");
        forceCloseTimer = setTimeout(() => {
          if (settled) return;
          try {
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {
            // ignore
          }
          void finalize(124, "SIGKILL");
        }, 250);
        forceCloseTimer.unref();
      }, KILL_GRACE_MS);
      killGraceTimer.unref();
    }, timeoutMs);
    mainTimer.unref();

    child.on("error", (err) => {
      if (settled) return;
      spawnError = err ? err.message : "Child process spawn error";
      writeLineToBlobAndBuffer(`[ORA_SPAWN_ERROR] ${spawnError}`, true);
      void finalize(-1, null);
    });

    child.on("exit", (code, signal) => {
      exited = true;
      exitCodeSeen = code;
      exitSignalSeen = signal;
      exitedAt = Date.now();
      schedulePostExitGuard();
    });

    child.on("close", (code, signal) => {
      void finalize(code, signal);
    });
  });
}

// ============================================================================
// 核心二：compressOutput(rawTextOrLines, exitCode, command, meta?)
// ============================================================================

/**
 * 錯誤指紋正規化：消除動態雜訊（時間戳、UUID、記憶體位址、暫存路徑、耗時、埠號、行號偏移），
 * 同時保護錯誤碼（TSxxxx、ERR_*、E*、HTTP 狀態碼）不被過度泛化錯併。
 */
export function normalizeErrorSignature(rawHeadline) {
  if (typeof rawHeadline !== "string") return "unknown error";
  let sig = stripAnsiAndCr(rawHeadline).replace(/\s+/g, " ").trim();
  if (!sig) return "unknown error";

  // 1. ISO / 日誌時間戳
  sig = sig.replace(
    /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g,
    "<TS>"
  );
  // 2. UUID
  sig = sig.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    "<UUID>"
  );
  // 3. 記憶體位址與長 Hex
  sig = sig.replace(/\b0x[0-9a-f]{4,}\b/gi, "<HEX>");
  sig = sig.replace(/\b[0-9a-f]{16,}\b/gi, "<HEX>");
  // 4. 常見暫存目錄隨機前綴
  sig = sig.replace(
    /(?:\/tmp|\/var\/folders\/[^/\s]+\/[^/\s]+\/T|[A-Z]:\\Users\\[^\\\s]+\\AppData\\Local\\Temp)[\\/][^\s:/\\]+/g,
    "<TMP>"
  );
  // 5. 耗時數值
  sig = sig.replace(/\b\d+(?:\.\d+)?\s*(?:ms|µs|us|ns|s)\b/g, "<DUR>");
  // 6. 本機動態埠號
  sig = sig.replace(/\b(localhost|127\.0\.0\.1|::1):\d{2,5}\b/gi, "$1:<PORT>");
  // 7. 檔名後附帶的行號/列號偏移（保留檔名本身）
  sig = sig.replace(
    /([A-Za-z0-9_.-]+\.[A-Za-z]{1,6})(?::\d+(?::\d+)?|\(\d+,\d+\))/g,
    "$1:<L>"
  );

  sig = sig.replace(/\s+/g, " ").trim();
  if (sig.length > MAX_SIGNATURE_CHARS) {
    sig = sig.slice(0, MAX_SIGNATURE_CHARS);
  }
  return sig || "unknown error";
}

function normalizeFileLocation(rawLoc) {
  if (!rawLoc || typeof rawLoc !== "string") return null;
  let loc = rawLoc.trim();
  if (loc.startsWith("file://")) {
    loc = loc.slice("file://".length);
  }
  // 去掉開頭括號或尾端括號/標點
  loc = loc.replace(/^[("'[]+/, "").replace(/[)"'\].,;]+$/, "");
  if (!loc) return null;
  return loc;
}

function extractFileFromLocation(fileLine) {
  if (!fileLine || typeof fileLine !== "string") return null;
  const m = fileLine.match(/^(.+?)(?::\d+(?::\d+)?|\(\d+,\d+\))?$/);
  const f = m ? m[1] : fileLine;
  if (!f || f.startsWith("node:")) return null;
  return f;
}

const GENERIC_LOCATION_RE =
  /(?:file:\/\/)?((?:[A-Za-z]:\\|\/|\.\.?\/)?[A-Za-z0-9_.@/-]+\.(?:[cm]?[jt]sx?|go|py|rs|java|rb|php|sh|json|yaml|yml|css|scss|html|md))(?::(\d+)(?::(\d+))?|\((\d+),(\d+)\))/;

function findFirstLocationInLines(snippetLines) {
  let fallbackLoc = null;
  for (let i = 0; i < snippetLines.length; i += 1) {
    const line = snippetLines[i];
    const m = line.match(GENERIC_LOCATION_RE);
    if (!m) continue;
    const file = m[1];
    const lineNum = m[2] || m[4];
    const colNum = m[3] || m[5];
    const loc = normalizeFileLocation(
      colNum ? `${file}:${lineNum}:${colNum}` : `${file}:${lineNum}`
    );
    if (!loc) continue;
    if (!file.includes("node_modules") && !file.includes("node:internal")) {
      return loc;
    }
    if (!fallbackLoc) fallbackLoc = loc;
  }
  return fallbackLoc;
}

/**
 * 將候選錯誤物件陣列依指紋去重合併，控制 snippet（<=15 行單一字串）與群組上限（<=15 組）。
 */
function dedupeErrorGroups(rawErrors) {
  const bySig = new Map();

  for (let i = 0; i < rawErrors.length; i += 1) {
    const item = rawErrors[i];
    const snippetLines = (Array.isArray(item.snippetLines) ? item.snippetLines : [])
      .map((l) => truncateLine(stripAnsiAndCr(l), MAX_SNIPPET_LINE_CHARS))
      .slice(0, MAX_SNIPPET_LINES);

    const headline =
      item.headline || snippetLines.find((l) => l.trim().length > 0) || "error";
    const signature = normalizeErrorSignature(headline);
    const fileLine =
      normalizeFileLocation(item.file_line) ||
      findFirstLocationInLines(snippetLines);

    let group = bySig.get(signature);
    if (!group) {
      group = {
        signature,
        count: 0,
        file_line: fileLine,
        locations: [],
        snippet: snippetLines.join("\n"),
        order: bySig.size,
      };
      bySig.set(signature, group);
    }

    group.count += item.count && item.count > 0 ? item.count : 1;
    if (!group.file_line && fileLine) {
      group.file_line = fileLine;
    }
    if (
      fileLine &&
      group.locations.length < MAX_LOCATIONS_PER_GROUP &&
      !group.locations.includes(fileLine)
    ) {
      group.locations.push(fileLine);
    }
    if (!group.snippet && snippetLines.length > 0) {
      group.snippet = snippetLines.join("\n");
    }
  }

  const allGroups = Array.from(bySig.values()).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.order - b.order;
  });

  const omitted = Math.max(0, allGroups.length - MAX_ERROR_GROUPS);
  const groups = allGroups.slice(0, MAX_ERROR_GROUPS).map((g) => {
    const out = {
      signature: g.signature,
      count: g.count,
      file_line: g.file_line,
      snippet: g.snippet,
    };
    if (g.locations.length > 1) {
      out.locations = g.locations;
    }
    return out;
  });

  const totalOccurrences = allGroups.reduce((acc, g) => acc + g.count, 0);
  return { groups, omitted, totalOccurrences };
}

function collectFilesFromGroups(groups, extraFiles = []) {
  const seen = new Set();
  const out = [];
  const add = (f) => {
    if (!f || typeof f !== "string") return;
    const clean = f.replace(/\\/g, "/").trim();
    if (!clean || clean.startsWith("node:") || seen.has(clean)) return;
    seen.add(clean);
    if (out.length < MAX_FILES_LIST) out.push(clean);
  };

  for (let i = 0; i < extraFiles.length; i += 1) {
    add(extraFiles[i]);
  }
  for (let i = 0; i < groups.length; i += 1) {
    add(extractFileFromLocation(groups[i].file_line));
    if (Array.isArray(groups[i].locations)) {
      for (let j = 0; j < groups[i].locations.length; j += 1) {
        add(extractFileFromLocation(groups[i].locations[j]));
      }
    }
  }
  return out;
}

// ----------------------------------------------------------------------------
// 兩階段工具偵測器（Stage A 輸出高置信特徵優先 -> Stage B 命令詞元輔助）
// ----------------------------------------------------------------------------

function detectParserFromCommandSegment(segment) {
  if (!segment) return null;
  if (/\bgit\s+(?:diff|show)\b/.test(segment)) return "git_diff";
  if (/\bpytest\b|\bpython3?\s+-m\s+pytest\b/.test(segment)) return "pytest";
  if (/\bgo\s+test\b/.test(segment)) return "go_test";
  if (/\b(?:vitest|jest)\b/.test(segment)) return "vitest_jest";
  if (/\bnode\b[^\n]*--test\b/.test(segment)) return "node_test";
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/.test(segment)) return "generic";
  if (/\b(?:tsc|eslint)\b/.test(segment)) return "tsc_eslint";
  return null;
}

function detectParser(command, lines) {
  const cmd = typeof command === "string" ? command : "";

  let hasGitDiff = false;
  let hasPytest = false;
  let hasGoTest = false;
  let hasVitestJest = false;
  let hasFailPrefix = false;
  let hasVitestMarker = false;
  let hasNodeTest = false;
  let hasTapLine = false;
  let hasTapSummary = false;
  let hasTscEslint = false;

  const inspectLine = (l) => {
    if (!l) return;

    if (!hasGitDiff && /^diff --git a\/.+ b\/.+/.test(l)) {
      hasGitDiff = true;
    }
    if (
      !hasPytest &&
      (/^=+ test session starts =+/.test(l) ||
        /^=+ short test summary info =+/.test(l) ||
        /^FAILED\s+\S+::\S+/.test(l) ||
        /^=+\s*\d+\s+(?:failed|passed|errors?)\b.*\bin\s+[\d.]+s\s*=+$/.test(l))
    ) {
      hasPytest = true;
    }
    if (
      !hasGoTest &&
      (/^--- (?:FAIL|PASS|SKIP):\s+\S+/.test(l) ||
        /^=== RUN\s+\S+/.test(l) ||
        /^(?:FAIL|ok)\t\S+\t/.test(l) ||
        /^FAIL\t\S+\s+\[build failed\]/.test(l))
    ) {
      hasGoTest = true;
    }
    if (!hasVitestJest) {
      if (
        /^\s*Test Files\s+\d+/.test(l) ||
        /^\s*Test Suites:\s+\d+/.test(l) ||
        /^\s*Tests\s+\d+\s+(?:failed|passed)/.test(l) ||
        /^\s*(?:stderr|stdout)\s+\|\s+\S+\.(?:[cm]?[jt]sx?)\s+>\s+/.test(l) ||
        /^\s*RUN\s+v\d+\.\d+\.\d+\s+/.test(l)
      ) {
        hasVitestJest = true;
      } else if (/^\s*FAIL\s+\S+/.test(l)) {
        hasFailPrefix = true;
      } else if (/^\s*(?:❯|●|×)\s+/.test(l)) {
        hasVitestMarker = true;
      }
    }
    if (!hasNodeTest) {
      if (
        l === "TAP version 13" ||
        /^[#ℹi]\s+tests\s+\d+$/.test(l) ||
        /^✖ failing tests:$/.test(l)
      ) {
        hasNodeTest = true;
      } else if (/^\s*(?:not )?ok \d+ - /.test(l)) {
        hasTapLine = true;
      } else if (/^#\s+(?:pass|fail)\s+\d+$/.test(l)) {
        hasTapSummary = true;
      }
    }
    if (
      !hasTscEslint &&
      (/^.+\(\d+,\d+\):\s*(?:error|warning)\s+TS\d{4,5}:/.test(l) ||
        /^.+:\d+:\d+\s*-\s*(?:error|warning)\s+TS\d{4,5}:/.test(l) ||
        /^\s+\d+:\d+\s+(?:error|warning)\s+.+\s{2,}[@a-z0-9_/-]+$/.test(l) ||
        /^✖\s+\d+\s+problems?\s+\(\d+\s+errors?,\s+\d+\s+warnings?\)/.test(l) ||
        /^.+:\s+line\s+\d+,\s+col\s+\d+,\s+(?:Error|Warning)\s+-/.test(l))
    ) {
      hasTscEslint = true;
    }
  };

  // Stage A: 同時掃描 Head（前 2000 行）與 Tail（後 2000 行），避免長日誌遺漏尾部測試總結
  if (lines.length <= 4000) {
    for (let i = 0; i < lines.length; i += 1) {
      inspectLine(lines[i]);
    }
  } else {
    for (let i = 0; i < 2000; i += 1) {
      inspectLine(lines[i]);
    }
    for (let i = lines.length - 2000; i < lines.length; i += 1) {
      inspectLine(lines[i]);
    }
  }

  if (hasGitDiff) return "git_diff";
  if (hasPytest) return "pytest";
  if (hasGoTest) return "go_test";
  if (hasVitestJest || (hasFailPrefix && hasVitestMarker)) return "vitest_jest";
  if (hasNodeTest || (hasTapLine && hasTapSummary)) return "node_test";
  if (hasTscEslint) return "tsc_eslint";

  // Stage B: 命令詞元輔助（複合指令優先以最後一段為主，避免 `tsc && npm test` 誤判為 tsc_eslint）
  const segments = cmd
    .split(/\s*(?:&&|\|\||;)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const matched = detectParserFromCommandSegment(segments[i]);
    if (matched) return matched;
  }

  return "generic";
}

// ----------------------------------------------------------------------------
// 解析器 1: node --test (相容 Node 20+ spec 與 Node 18 / TAP 13)
// ----------------------------------------------------------------------------

function parseNodeTest(lines, exitCode) {
  const stats = {
    tests: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
    todo: 0,
  };
  let durationMs = null;
  let sawSummaryStats = false;

  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i].trim();
    const statM = l.match(
      /^[ℹi#]\s+(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)$/
    );
    if (statM) {
      sawSummaryStats = true;
      const key = statM[1];
      const val = Number(statM[2]);
      if (key === "tests") stats.tests = val;
      else if (key === "pass") stats.passed = val;
      else if (key === "fail") stats.failed = val;
      else if (key === "skipped") stats.skipped = val;
      else if (key === "cancelled") stats.cancelled = val;
      else if (key === "todo") stats.todo = val;
      continue;
    }
    const durM = l.match(/^[ℹi#]\s+duration_ms\s+([\d.]+)$/);
    if (durM) {
      durationMs = Math.round(Number(durM[1]));
    }
  }

  const rawErrors = [];

  // Spec 模式：✖ failing tests: 區段
  const failingIdx = lines.findIndex((l) => /^✖ failing tests:\s*$/.test(l.trim()));
  if (failingIdx !== -1) {
    let i = failingIdx + 1;
    while (i < lines.length) {
      const line = lines[i];
      const testAtM = line.match(/^test at (.+:\d+:\d+)\s*$/);
      const failTitleM = line.match(/^✖ (.+?)(?:\s+\([\d.]+m?s\))?$/);
      if (testAtM || failTitleM) {
        const block = [];
        let fileLine = testAtM ? testAtM[1] : null;
        let testTitle = failTitleM ? failTitleM[1] : null;
        let headline = null;

        block.push(line);
        i += 1;
        while (i < lines.length) {
          const cur = lines[i];
          if (/^test at .+:\d+:\d+\s*$/.test(cur)) break;
          if (!testAtM && /^✖ /.test(cur)) break;
          if (testAtM && !testTitle) {
            const subTitleM = cur.match(/^✖ (.+?)(?:\s+\([\d.]+m?s\))?$/);
            if (subTitleM) {
              testTitle = subTitleM[1];
              block.push(cur);
              i += 1;
              continue;
            }
          } else if (/^✖ /.test(cur) && block.length > 2) {
            break;
          }
          if (!headline && /^\s+\S/.test(cur)) {
            const trimmed = cur.trim();
            if (
              /Error|AssertionError|Expected|FAIL/i.test(trimmed) ||
              block.length >= 2
            ) {
              headline = trimmed;
            }
          }
          if (block.length < MAX_SNIPPET_LINES) {
            block.push(cur);
          }
          i += 1;
        }
        rawErrors.push({
          headline: headline || (testTitle ? `FAIL ${testTitle}` : block[0]),
          file_line: fileLine,
          snippetLines: block,
        });
        continue;
      }
      i += 1;
    }
  }

  // TAP 模式：not ok N - <name> + YAML 塊
  if (rawErrors.length === 0) {
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(/^\s*not ok \d+ - (.+)$/);
      if (!m) continue;
      const testName = m[1].trim();
      const block = [lines[i]];
      let fileLine = null;
      let errHeadline = null;
      let j = i + 1;
      if (j < lines.length && /^\s*---\s*$/.test(lines[j])) {
        j += 1;
        while (j < lines.length && !/^\s*\.\.\.\s*$/.test(lines[j])) {
          const cur = lines[j];
          const locM = cur.match(/^\s*location:\s*['"]?(.+?)['"]?\s*$/);
          if (locM && !fileLine) fileLine = locM[1];
          const errM = cur.match(/^\s*error:\s*['"]?(.+?)['"]?\s*$/);
          if (errM && !errHeadline) errHeadline = errM[1];
          if (block.length < MAX_SNIPPET_LINES) block.push(cur);
          j += 1;
        }
        i = j;
      }
      rawErrors.push({
        headline: errHeadline || `not ok: ${testName}`,
        file_line: fileLine,
        snippetLines: block,
      });
    }
  }

  // 若未輸出總結行，從行內 ✔ / ✖ 粗估計數
  if (!sawSummaryStats) {
    for (let i = 0; i < lines.length; i += 1) {
      const t = lines[i].trim();
      if (/^✔ /.test(t) || /^ok \d+ - /.test(t)) stats.passed += 1;
      else if (/^✖ /.test(t) && t !== "✖ failing tests:") stats.failed += 1;
      else if (/^not ok \d+ - /.test(t)) stats.failed += 1;
    }
    stats.tests = stats.passed + stats.failed + stats.skipped;
  }

  // 若非零退出但未命中任何結構化失敗（例如測試檔語法錯直接 crash），退回通用錯誤擷取
  if (rawErrors.length === 0 && exitCode !== 0) {
    rawErrors.push(...extractGenericErrors(lines));
  }

  const deduped = dedupeErrorGroups(rawErrors);
  const failedCount = Math.max(
    stats.failed,
    exitCode !== 0 ? Math.max(1, deduped.totalOccurrences) : deduped.totalOccurrences
  );
  stats.failed = failedCount;
  if (durationMs !== null) stats.duration_ms = durationMs;

  const durText = durationMs !== null ? ` (${durationMs}ms)` : "";
  const headline = `node --test: ${failedCount} failed, ${stats.passed} passed${stats.skipped ? `, ${stats.skipped} skipped` : ""}${durText}`;

  return {
    passed: stats.passed,
    failed: failedCount,
    stats,
    headline,
    deduped,
    extraFiles: [],
  };
}

// ----------------------------------------------------------------------------
// 解析器 2: vitest / jest
// ----------------------------------------------------------------------------

function parseVitestJest(lines, exitCode) {
  const stats = {
    suites_passed: 0,
    suites_failed: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
  };
  let durationText = null;
  let currentFailFile = null;
  const rawErrors = [];
  const extraFiles = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    // 跳過純裝飾分隔線
    if (/^[⎯─═-]{10,}$/.test(trimmed)) continue;

    // Vitest / Jest 統計行
    const suitesM = trimmed.match(/^(?:Test Files|Test Suites:)\s+(.+)$/);
    if (suitesM) {
      const fM = suitesM[1].match(/(\d+)\s+failed/);
      const pM = suitesM[1].match(/(\d+)\s+passed/);
      if (fM) stats.suites_failed = Number(fM[1]);
      if (pM) stats.suites_passed = Number(pM[1]);
      continue;
    }

    const testsM = trimmed.match(/^Tests:?\s+(.+)$/);
    if (testsM && /\d+\s+(?:failed|passed|skipped|total)/.test(testsM[1])) {
      const fM = testsM[1].match(/(\d+)\s+failed/);
      const pM = testsM[1].match(/(\d+)\s+passed/);
      const sM = testsM[1].match(/(\d+)\s+(?:skipped|todo)/);
      if (fM) stats.failed = Number(fM[1]);
      if (pM) stats.passed = Number(pM[1]);
      if (sM) stats.skipped = Number(sM[1]);
      continue;
    }

    const durM = trimmed.match(/^(?:Duration|Time:)\s+([\d.]+\s*m?s)/);
    if (durM) {
      durationText = durM[1];
      continue;
    }

    // FAIL file 標記
    const failFileM = trimmed.match(/^FAIL\s+(\S+)(?:\s+>\s+(.+))?$/);
    if (failFileM) {
      currentFailFile = failFileM[1];
      extraFiles.push(currentFailFile);
      if (failFileM[2]) {
        // Vitest 單個失敗區塊頭 `FAIL src/a.test.ts > suite > test`
        const block = [trimmed];
        let fileLine = null;
        let errHeadline = null;
        let j = i + 1;
        while (j < lines.length && block.length < MAX_SNIPPET_LINES) {
          const cur = lines[j];
          const ct = cur.trim();
          if (/^[⎯─═]{10,}$/.test(ct)) {
            j += 1;
            continue;
          }
          if (/^FAIL\s+\S+/.test(ct) || /^Test Files\s+/.test(ct)) break;
          if (!ct && block.length > 4) {
            j += 1;
            continue;
          }
          const locM = ct.match(/^❯\s+(.+?:\d+:\d+)/);
          if (locM && !fileLine) fileLine = locM[1];
          if (!errHeadline && /Error:|AssertionError|FAIL|Expected/i.test(ct)) {
            errHeadline = ct;
          }
          block.push(cur);
          j += 1;
        }
        rawErrors.push({
          headline: errHeadline || `FAIL ${failFileM[2]}`,
          file_line: fileLine || currentFailFile,
          snippetLines: block,
        });
        i = j - 1;
      }
      continue;
    }

    // Jest `● suite › test` 或 Vitest `× test`
    const jestBulletM = trimmed.match(/^[●×]\s+(.+)$/);
    if (jestBulletM) {
      const block = [trimmed];
      let fileLine = null;
      let errHeadline = null;
      let j = i + 1;
      while (j < lines.length && block.length < MAX_SNIPPET_LINES) {
        const cur = lines[j];
        const ct = cur.trim();
        if (
          /^[●×]\s+/.test(ct) ||
          /^FAIL\s+\S+/.test(ct) ||
          /^(?:Test Files|Test Suites:|Tests:?)\s+/.test(ct)
        ) {
          break;
        }
        if (/^[⎯─═]{10,}$/.test(ct)) {
          j += 1;
          continue;
        }
        const locM = ct.match(/^❯\s+(.+?:\d+:\d+)/);
        if (locM && !fileLine) fileLine = locM[1];
        if (!errHeadline && ct && !/^at\s+/.test(ct) && /Error|expect\(|Received|Expected/i.test(ct)) {
          errHeadline = ct;
        }
        if (ct.length > 0) block.push(cur);
        j += 1;
      }
      rawErrors.push({
        headline: errHeadline || jestBulletM[1],
        file_line: fileLine || currentFailFile,
        snippetLines: block,
      });
      i = j - 1;
    }
  }

  if (rawErrors.length === 0 && exitCode !== 0) {
    rawErrors.push(...extractGenericErrors(lines));
  }

  const deduped = dedupeErrorGroups(rawErrors);
  const failedCount = Math.max(
    stats.failed,
    exitCode !== 0 ? Math.max(1, deduped.totalOccurrences) : deduped.totalOccurrences
  );
  stats.failed = failedCount;
  if (durationText) stats.duration = durationText;

  const headline = `vitest/jest: ${failedCount} failed, ${stats.passed} passed${stats.skipped ? `, ${stats.skipped} skipped` : ""}${durationText ? ` (${durationText})` : ""}`;

  return {
    passed: stats.passed,
    failed: failedCount,
    stats,
    headline,
    deduped,
    extraFiles,
  };
}

// ----------------------------------------------------------------------------
// 解析器 3: tsc / eslint
// ----------------------------------------------------------------------------

function parseTscEslint(lines, exitCode) {
  const rawErrors = [];
  const highlights = [];
  const extraFiles = [];
  let warningCount = 0;
  let errorCount = 0;
  let currentEslintFile = null;

  const TSC_STD_RE = /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d{4,5}):\s*(.+)$/;
  const TSC_PRETTY_RE = /^(.+?):(\d+):(\d+)\s*-\s*(error|warning)\s+(TS\d{4,5}):\s*(.+)$/;
  const ESLINT_STYLISH_RE = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)\s{2,}([@a-z0-9_/-]+)$/;
  const ESLINT_COMPACT_RE =
    /^(.+?):\s+line\s+(\d+),\s+col\s+(\d+),\s+(Error|Warning)\s+-\s+(.+?)\s+\(([^)]+)\)$/;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    // 1. TypeScript (標準或 pretty 格式)
    const tscM = line.match(TSC_STD_RE) || line.match(TSC_PRETTY_RE);
    if (tscM) {
      const [, file, ln, col, severity, code, msg] = tscM;
      const loc = `${file}:${ln}:${col}`;
      extraFiles.push(file);
      const snippetLines = [line];
      let j = i + 1;
      while (j < lines.length && snippetLines.length < 6) {
        const next = lines[j];
        if (!next.trim() || !/^\s{2,}/.test(next)) break;
        if (TSC_STD_RE.test(next) || TSC_PRETTY_RE.test(next)) break;
        snippetLines.push(next);
        j += 1;
      }
      i = j - 1;

      if (severity === "warning") {
        warningCount += 1;
        if (highlights.length < 5) highlights.push(`${loc} warning ${code}: ${msg}`);
      } else {
        errorCount += 1;
        rawErrors.push({
          headline: `${code}: ${msg}`,
          file_line: loc,
          snippetLines,
        });
      }
      continue;
    }

    // 2. ESLint compact 格式
    const compactM = line.match(ESLINT_COMPACT_RE);
    if (compactM) {
      const [, file, ln, col, sev, msg, rule] = compactM;
      const loc = `${file}:${ln}:${col}`;
      extraFiles.push(file);
      if (sev.toLowerCase() === "warning") {
        warningCount += 1;
        if (highlights.length < 5) highlights.push(`${loc} warning ${rule}: ${msg}`);
      } else {
        errorCount += 1;
        rawErrors.push({
          headline: `${rule}: ${msg}`,
          file_line: loc,
          snippetLines: [line],
        });
      }
      continue;
    }

    // 3. ESLint stylish 檔名行
    if (
      line.length > 0 &&
      !/^\s/.test(line) &&
      !line.startsWith("✖") &&
      /(?:[/\\]|\.[a-z]{1,6}$)/i.test(line.trim())
    ) {
      currentEslintFile = line.trim();
      continue;
    }

    // 4. ESLint stylish 診斷行
    const stylishM = line.match(ESLINT_STYLISH_RE);
    if (stylishM) {
      const [, ln, col, sev, msg, rule] = stylishM;
      const loc = currentEslintFile ? `${currentEslintFile}:${ln}:${col}` : null;
      if (currentEslintFile) extraFiles.push(currentEslintFile);
      if (sev === "warning") {
        warningCount += 1;
        if (highlights.length < 5) {
          highlights.push(`${loc || `${ln}:${col}`} warning ${rule}: ${msg}`);
        }
      } else {
        errorCount += 1;
        rawErrors.push({
          headline: `${rule}: ${msg}`,
          file_line: loc,
          snippetLines: [
            loc ? `${loc} error ${msg} (${rule})` : `${ln}:${col} error ${msg} (${rule})`,
          ],
        });
      }
      continue;
    }

    // 5. ESLint 摘要行
    const sumM = line.match(
      /^✖\s+\d+\s+problems?\s+\((\d+)\s+errors?,\s+(\d+)\s+warnings?\)/
    );
    if (sumM) {
      errorCount = Math.max(errorCount, Number(sumM[1]));
      warningCount = Math.max(warningCount, Number(sumM[2]));
    }
  }

  if (rawErrors.length === 0 && exitCode !== 0) {
    rawErrors.push(...extractGenericErrors(lines));
  }

  const deduped = dedupeErrorGroups(rawErrors);
  const failedCount = Math.max(
    errorCount,
    exitCode !== 0 ? Math.max(1, deduped.totalOccurrences) : deduped.totalOccurrences
  );
  const passedCount = exitCode === 0 && failedCount === 0 ? 1 : 0;

  const stats = {
    errors: failedCount,
    warnings: warningCount,
  };
  const headline = `tsc/eslint: ${failedCount} errors, ${warningCount} warnings`;

  return {
    passed: passedCount,
    failed: failedCount,
    stats,
    headline,
    deduped,
    extraFiles,
    highlights: failedCount === 0 && highlights.length > 0 ? highlights : undefined,
  };
}

// ----------------------------------------------------------------------------
// 解析器 4: go test
// ----------------------------------------------------------------------------

function parseGoTest(lines, exitCode) {
  const stats = {
    passed: 0,
    failed: 0,
    skipped: 0,
    packages_ok: 0,
    packages_failed: 0,
  };
  const rawErrors = [];
  const extraFiles = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (/^--- PASS:\s+/.test(line)) {
      stats.passed += 1;
      continue;
    }
    if (/^--- SKIP:\s+/.test(line)) {
      stats.skipped += 1;
      continue;
    }
    if (/^ok\t/.test(line)) {
      stats.packages_ok += 1;
      continue;
    }
    if (/^FAIL\t/.test(line)) {
      stats.packages_failed += 1;
      continue;
    }

    // 測試失敗 `--- FAIL: TestName (0.01s)`
    const failM = line.match(/^--- FAIL:\s+(\S+)\s+\(([\d.]+s)\)/);
    if (failM) {
      stats.failed += 1;
      const testName = failM[1];
      const block = [line];
      let fileLine = null;
      let detailHeadline = null;

      let j = i + 1;
      while (j < lines.length && block.length < MAX_SNIPPET_LINES) {
        const cur = lines[j];
        if (/^(?:=== RUN|--- (?:PASS|FAIL|SKIP):|FAIL\t|ok\t|PASS$)/.test(cur)) {
          break;
        }
        const goLocM = cur.match(/^\s+([A-Za-z0-9_./-]+\.go:\d+):\s*(.+)$/);
        if (goLocM) {
          if (!fileLine) fileLine = goLocM[1];
          if (!detailHeadline) detailHeadline = `${testName}: ${goLocM[2]}`;
        }
        block.push(cur);
        j += 1;
      }
      rawErrors.push({
        headline: detailHeadline || `FAIL ${testName}`,
        file_line: fileLine,
        snippetLines: block,
      });
      i = j - 1;
      continue;
    }

    // Go panic
    if (/^panic:\s+/.test(line)) {
      const block = [line];
      let j = i + 1;
      while (j < lines.length && block.length < MAX_SNIPPET_LINES) {
        if (/^FAIL\t/.test(lines[j])) break;
        block.push(lines[j]);
        j += 1;
      }
      rawErrors.push({
        headline: line,
        file_line: null,
        snippetLines: block,
      });
      i = j - 1;
      continue;
    }

    // Go 編譯錯誤 `path/file.go:12:5: undefined: foo`
    const buildErrM = line.match(
      /^(\.?[A-Za-z0-9_./-]+\.go:\d+(?::\d+)?):\s*(.+)$/
    );
    if (buildErrM) {
      extraFiles.push(extractFileFromLocation(buildErrM[1]));
      rawErrors.push({
        headline: buildErrM[2],
        file_line: buildErrM[1],
        snippetLines: [line],
      });
    }
  }

  if (rawErrors.length === 0 && exitCode !== 0) {
    rawErrors.push(...extractGenericErrors(lines));
  }

  const deduped = dedupeErrorGroups(rawErrors);
  const failedCount = Math.max(
    stats.failed,
    stats.packages_failed,
    exitCode !== 0 ? Math.max(1, deduped.totalOccurrences) : deduped.totalOccurrences
  );
  stats.failed = failedCount;
  const passedCount = Math.max(stats.passed, stats.packages_ok);

  const headline = `go test: ${failedCount} failed, ${passedCount} passed${stats.skipped ? `, ${stats.skipped} skipped` : ""}`;

  return {
    passed: passedCount,
    failed: failedCount,
    stats,
    headline,
    deduped,
    extraFiles,
  };
}

// ----------------------------------------------------------------------------
// 解析器 5: pytest
// ----------------------------------------------------------------------------

function parsePytest(lines, exitCode) {
  const stats = {
    passed: 0,
    failed: 0,
    skipped: 0,
    errors: 0,
  };
  let durationText = null;

  // 解析底部總結行 `=== 2 failed, 10 passed in 0.42s ===`
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 20); i -= 1) {
    const m = lines[i].match(/^=+\s*(.+?)\s+in\s+([\d.]+s)\s*=+$/);
    if (!m) continue;
    durationText = m[2];
    const body = m[1];
    const pM = body.match(/(\d+)\s+passed/);
    const fM = body.match(/(\d+)\s+failed/);
    const sM = body.match(/(\d+)\s+skipped/);
    const eM = body.match(/(\d+)\s+errors?/);
    if (pM) stats.passed = Number(pM[1]);
    if (fM) stats.failed = Number(fM[1]);
    if (sM) stats.skipped = Number(sM[1]);
    if (eM) stats.errors = Number(eM[1]);
    break;
  }

  // 解析 === FAILURES === 內每個測試的關鍵斷言 (E ...) 與定位行 (file.py:line:)
  const detailByTestName = new Map();
  const failuresIdx = lines.findIndex((l) => /^=+ FAILURES =+$/.test(l.trim()));
  if (failuresIdx !== -1) {
    let i = failuresIdx + 1;
    while (i < lines.length) {
      const l = lines[i];
      if (/^=+ (?:short test summary info|WARNINGS|ERRORS|\d+)/.test(l)) break;
      const headM = l.match(/^_{3,}\s+(.+?)\s+_{3,}$/);
      if (headM) {
        const name = headM[1].trim();
        const keyLines = [l];
        let fileLine = null;
        i += 1;
        while (i < lines.length) {
          const cur = lines[i];
          if (
            /^_{3,}\s+.+?\s+_{3,}$/.test(cur) ||
            /^=+ (?:short test summary info|WARNINGS|ERRORS|\d+)/.test(cur)
          ) {
            break;
          }
          const pyLocM = cur.match(/^([A-Za-z0-9_./-]+\.py:\d+):\s*(.*)$/);
          if (pyLocM) {
            fileLine = pyLocM[1];
            if (keyLines.length < MAX_SNIPPET_LINES) keyLines.push(cur);
          } else if (/^E\s+/.test(cur)) {
            if (keyLines.length < MAX_SNIPPET_LINES) keyLines.push(cur);
          }
          i += 1;
        }
        detailByTestName.set(name, { fileLine, keyLines });
        continue;
      }
      i += 1;
    }
  }

  const rawErrors = [];
  const extraFiles = [];

  // 優先使用 === short test summary info ===
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^(FAILED|ERROR)\s+(\S+::\S+|\S+\.py)(?:\s+-\s+(.+))?$/);
    if (!m) continue;
    const [, kind, nodeId, reason] = m;
    const filePart = nodeId.split("::")[0];
    if (filePart) extraFiles.push(filePart);
    const shortName = nodeId.includes("::")
      ? nodeId.slice(nodeId.lastIndexOf("::") + 2)
      : nodeId;
    const detail =
      detailByTestName.get(shortName) ||
      detailByTestName.get(nodeId.replace(/::/g, ".")) ||
      null;

    const snippetLines = [lines[i]];
    if (detail && detail.keyLines.length > 0) {
      for (let k = 0; k < detail.keyLines.length && snippetLines.length < MAX_SNIPPET_LINES; k += 1) {
        snippetLines.push(detail.keyLines[k]);
      }
    }

    rawErrors.push({
      headline: reason ? `${kind} ${nodeId} - ${reason}` : `${kind} ${nodeId}`,
      file_line: detail?.fileLine || filePart,
      snippetLines,
    });
  }

  // 若無 short summary 但有 FAILURES 明細
  if (rawErrors.length === 0 && detailByTestName.size > 0) {
    for (const [name, detail] of detailByTestName.entries()) {
      const eLine = detail.keyLines.find((l) => /^E\s+/.test(l));
      rawErrors.push({
        headline: eLine ? `${name}: ${eLine.replace(/^E\s+/, "")}` : `FAILED ${name}`,
        file_line: detail.fileLine,
        snippetLines: detail.keyLines,
      });
    }
  }

  if (rawErrors.length === 0 && exitCode !== 0) {
    rawErrors.push(...extractGenericErrors(lines));
  }

  const deduped = dedupeErrorGroups(rawErrors);
  const failedCount = Math.max(
    stats.failed + stats.errors,
    exitCode !== 0 ? Math.max(1, deduped.totalOccurrences) : deduped.totalOccurrences
  );
  stats.failed = failedCount;
  if (durationText) stats.duration = durationText;

  const headline = `pytest: ${failedCount} failed, ${stats.passed} passed${stats.skipped ? `, ${stats.skipped} skipped` : ""}${durationText ? ` (${durationText})` : ""}`;

  return {
    passed: stats.passed,
    failed: failedCount,
    stats,
    headline,
    deduped,
    extraFiles,
  };
}

// ----------------------------------------------------------------------------
// 解析器 6: git diff（純結構化檔案與 hunk 摘要，絕不倒出千行程式碼）
// ----------------------------------------------------------------------------

function parseGitDiff(lines, exitCode) {
  if (exitCode !== 0) {
    const rawErrors = extractGenericErrors(lines);
    const deduped = dedupeErrorGroups(rawErrors);
    return {
      passed: 0,
      failed: Math.max(1, deduped.totalOccurrences),
      stats: { files_changed: 0, insertions: 0, deletions: 0 },
      headline: `git diff failed (exit ${exitCode})`,
      deduped,
      extraFiles: [],
    };
  }

  const fileChanges = [];
  let current = null;
  let totalInsertions = 0;
  let totalDeletions = 0;
  let binaryFiles = 0;

  const commitCurrent = () => {
    if (!current) return;
    fileChanges.push(current);
    current = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    const diffHeadM = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (diffHeadM) {
      commitCurrent();
      current = {
        file: diffHeadM[2],
        status: "modified",
        insertions: 0,
        deletions: 0,
        hunks: [],
        omitted_hunks: 0,
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith("new file mode")) {
      current.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      current.status = "deleted";
      continue;
    }
    if (line.startsWith("rename to ")) {
      current.status = "renamed";
      current.file = line.slice("rename to ".length).trim();
      continue;
    }
    if (/^Binary files .* differ$/.test(line)) {
      current.status = "binary";
      binaryFiles += 1;
      continue;
    }

    if (line.startsWith("@@ ")) {
      if (current.hunks.length < MAX_DIFF_HUNKS_PER_FILE) {
        current.hunks.push(truncateLine(line, 160));
      } else {
        current.omitted_hunks += 1;
      }
      continue;
    }

    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      current.insertions += 1;
      totalInsertions += 1;
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      current.deletions += 1;
      totalDeletions += 1;
    }
  }
  commitCurrent();

  // 按異動量降序排列並限幅 30 檔
  const sorted = fileChanges.sort(
    (a, b) => b.insertions + b.deletions - (a.insertions + a.deletions)
  );
  const omittedFiles = Math.max(0, sorted.length - MAX_DIFF_FILES);
  const topChanges = sorted.slice(0, MAX_DIFF_FILES).map((fc) => {
    const item = {
      file: fc.file,
      status: fc.status,
      insertions: fc.insertions,
      deletions: fc.deletions,
      hunks: fc.hunks,
    };
    if (fc.omitted_hunks > 0) item.omitted_hunks = fc.omitted_hunks;
    return item;
  });

  const stats = {
    files_changed: fileChanges.length,
    insertions: totalInsertions,
    deletions: totalDeletions,
  };
  if (binaryFiles > 0) stats.binary_files = binaryFiles;

  const headline = `git diff: ${fileChanges.length} files changed, +${totalInsertions} -${totalDeletions}`;
  const deduped = { groups: [], omitted: 0, totalOccurrences: 0 };

  return {
    passed: 1,
    failed: 0,
    stats,
    headline,
    deduped,
    extraFiles: topChanges.map((fc) => fc.file),
    fileChanges: topChanges,
    omittedFiles,
  };
}

// ----------------------------------------------------------------------------
// 解析器 7: 通用 Fallback 錯誤擷取
// ----------------------------------------------------------------------------

function extractGenericErrors(lines) {
  const errors = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!GENERIC_ERROR_RE.test(line)) continue;

    const isPythonTraceback = /Traceback \(most recent call last\)/i.test(line);
    const block = [line];
    let blankStreak = 0;
    let j = i + 1;
    while (j < lines.length && block.length < MAX_SNIPPET_LINES) {
      const cur = lines[j];
      if (!cur.trim()) {
        blankStreak += 1;
        if (blankStreak >= 2) break;
      } else {
        blankStreak = 0;
        if (!/^\s/.test(cur) && GENERIC_ERROR_RE.test(cur)) {
          if (isPythonTraceback) {
            // Python Traceback 的最後一行通常是無縮排的實際異常類型與訊息，納入後即收尾
            block.push(cur);
            j += 1;
            break;
          }
          // 遇到下一個無縮排的新獨立錯誤頭立即切斷（不截斷縮排的 `  at ...` stack trace）
          break;
        }
      }
      block.push(cur);
      j += 1;
    }

    const headline =
      isPythonTraceback && block.length > 1
        ? block[block.length - 1]
        : line;
    errors.push({
      headline,
      file_line: findFirstLocationInLines(block),
      snippetLines: block,
    });
    i = j - 1;
  }

  // 若非零退出但未命中任何英文錯誤關鍵字（例如純中文 CLI 訊息），保留最後 15 行非空內容作兜底
  if (errors.length === 0) {
    const nonEmpty = [];
    for (let i = lines.length - 1; i >= 0 && nonEmpty.length < MAX_SNIPPET_LINES; i -= 1) {
      if (lines[i].trim().length > 0) {
        nonEmpty.push(lines[i]);
      }
    }
    nonEmpty.reverse();
    if (nonEmpty.length > 0) {
      errors.push({
        headline: nonEmpty[nonEmpty.length - 1],
        file_line: findFirstLocationInLines(nonEmpty),
        snippetLines: nonEmpty,
      });
    }
  }

  return errors;
}

function buildTailPreview(lines) {
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return [];
  if (nonEmpty.length <= 15) {
    return nonEmpty.map((l) => truncateLine(l, 240));
  }
  const head = nonEmpty.slice(0, 5).map((l) => truncateLine(l, 240));
  const tail = nonEmpty.slice(-10).map((l) => truncateLine(l, 240));
  const omitted = nonEmpty.length - 15;
  return [...head, `... (${omitted} lines omitted) ...`, ...tail];
}

function parseGeneric(lines, exitCode, rawLineCount, timedOut) {
  if (exitCode === 0 && !timedOut) {
    const preview = buildTailPreview(lines);
    return {
      passed: 1,
      failed: 0,
      stats: { lines: rawLineCount },
      headline: `command succeeded (${rawLineCount} lines)`,
      deduped: { groups: [], omitted: 0, totalOccurrences: 0 },
      extraFiles: [],
      tailPreview: preview,
    };
  }

  const rawErrors = extractGenericErrors(lines);
  const deduped = dedupeErrorGroups(rawErrors);
  const failedCount = Math.max(1, deduped.totalOccurrences);
  const headline = timedOut
    ? `command timed out (exit 124, ${rawLineCount} lines)`
    : `command failed (exit ${exitCode}, ${deduped.groups.length} error groups)`;

  return {
    passed: 0,
    failed: failedCount,
    stats: { lines: rawLineCount, errors: failedCount },
    headline,
    deduped,
    extraFiles: [],
  };
}

/**
 * 確定性壓縮命令輸出，產出結構化摘要、去重錯誤群組與 Token 節省估算。
 *
 * @param {string | string[]} rawTextOrLines
 * @param {number} exitCode
 * @param {string} [command='']
 * @param {object} [meta]
 * @returns {object}
 */
export function compressOutput(rawTextOrLines, exitCode, command = "", meta = {}) {
  let rawLinesArr;
  let computedRawBytes = 0;

  if (typeof rawTextOrLines === "string") {
    computedRawBytes = Buffer.byteLength(rawTextOrLines, "utf8");
    const normalized = rawTextOrLines.replace(/\r\n/g, "\n");
    rawLinesArr = normalized.length === 0 ? [] : normalized.split("\n");
    if (rawLinesArr.length > 0 && rawLinesArr[rawLinesArr.length - 1] === "") {
      rawLinesArr.pop();
    }
  } else if (Array.isArray(rawTextOrLines)) {
    rawLinesArr = rawTextOrLines.map((l) => (typeof l === "string" ? l : String(l ?? "")));
    if (typeof meta.rawBytes !== "number") {
      for (let i = 0; i < rawLinesArr.length; i += 1) {
        computedRawBytes += Buffer.byteLength(rawLinesArr[i], "utf8") + 1;
      }
    }
  } else {
    rawLinesArr = [];
  }

  const cleanLines = rawLinesArr.map(stripAnsiAndCr);
  const rawLineCount =
    typeof meta.rawLines === "number" && Number.isFinite(meta.rawLines)
      ? Math.max(0, Math.trunc(meta.rawLines))
      : cleanLines.length;
  const rawBytes =
    typeof meta.rawBytes === "number" && Number.isFinite(meta.rawBytes)
      ? Math.max(0, Math.trunc(meta.rawBytes))
      : computedRawBytes;

  const timedOut = Boolean(meta.timedOut || exitCode === 124);
  const parser = detectParser(command, cleanLines);

  let parsed;
  switch (parser) {
    case "node_test":
      parsed = parseNodeTest(cleanLines, exitCode);
      break;
    case "vitest_jest":
      parsed = parseVitestJest(cleanLines, exitCode);
      break;
    case "tsc_eslint":
      parsed = parseTscEslint(cleanLines, exitCode);
      break;
    case "go_test":
      parsed = parseGoTest(cleanLines, exitCode);
      break;
    case "pytest":
      parsed = parsePytest(cleanLines, exitCode);
      break;
    case "git_diff":
      parsed = parseGitDiff(cleanLines, exitCode);
      break;
    default:
      parsed = parseGeneric(cleanLines, exitCode, rawLineCount, timedOut);
      break;
  }

  const status = timedOut
    ? "timed_out"
    : exitCode === 0 && parsed.failed === 0
      ? "passed"
      : exitCode < 0
        ? "error"
        : "failed";

  const errorGroups = parsed.deduped.groups;
  const errorSignatures = errorGroups.map((g) => g.signature);
  const files = collectFilesFromGroups(errorGroups, parsed.extraFiles);

  // 統一 summary 頂層必直接暴露 passed / failed（#15 跨模組契約）
  const summary = {
    tool: parser,
    parser,
    status,
    headline: timedOut && !parsed.headline.includes("timed out")
      ? `${parsed.headline} [TIMED OUT]`
      : parsed.headline,
    passed: Number(parsed.passed) || 0,
    failed: Number(parsed.failed) || 0,
    stats: parsed.stats,
    error_groups: errorGroups,
    omitted_error_groups: parsed.deduped.omitted,
  };

  if (parsed.fileChanges) {
    summary.file_changes = parsed.fileChanges;
    if (parsed.omittedFiles > 0) summary.omitted_files = parsed.omittedFiles;
  }
  if (parsed.highlights && parsed.highlights.length > 0) {
    summary.highlights = parsed.highlights;
  }
  if (
    errorGroups.length === 0 &&
    !parsed.fileChanges &&
    parsed.tailPreview &&
    parsed.tailPreview.length > 0
  ) {
    summary.tail_preview = parsed.tailPreview;
  }
  if (meta.truncated) {
    summary.truncated_blob = true;
  }

  const summaryBytes = Buffer.byteLength(JSON.stringify(summary), "utf8");
  const rawTokensEst = estimateTokensFromBytes(rawBytes);
  const summaryTokensEst = estimateTokensFromBytes(summaryBytes);
  const savedTokensEst = Math.max(0, rawTokensEst - summaryTokensEst);

  return {
    parser,
    summary,
    error_signatures: errorSignatures,
    files,
    raw_lines: rawLineCount,
    raw_tokens_est: rawTokensEst,
    summary_tokens_est: summaryTokensEst,
    saved_tokens_est: savedTokensEst,
  };
}

// ============================================================================
// 核心三：readBlobSlice(blobPath, opts)
// ============================================================================

function buildSafeGrepMatcher(grep, useRegex) {
  if (!useRegex) {
    const needle = grep.toLowerCase();
    return (line) => line.toLowerCase().includes(needle);
  }
  if (grep.length > MAX_REGEX_GREP_LENGTH) {
    throw createCodedError(
      "UNSAFE_GREP_PATTERN",
      `Regex grep pattern exceeds max length (${MAX_REGEX_GREP_LENGTH})`
    );
  }
  if (
    UNSAFE_REGEX_BACKREF_RE.test(grep) ||
    UNSAFE_REGEX_NESTED_QUANTIFIER_RE.test(grep)
  ) {
    throw createCodedError(
      "UNSAFE_GREP_PATTERN",
      "Regex grep pattern rejected to prevent catastrophic backtracking (ReDoS)"
    );
  }
  try {
    const re = new RegExp(grep, "i");
    return (line) => re.test(line);
  } catch (err) {
    throw createCodedError(
      "UNSAFE_GREP_PATTERN",
      `Invalid regex grep pattern: ${err ? err.message : String(err)}`
    );
  }
}

function formatSliceLine(lineNo, rawText, isContext = false) {
  const text =
    rawText.length > MAX_SLICE_LINE_CHARS
      ? `${rawText.slice(0, MAX_SLICE_LINE_CHARS)}... [LINE_TRUNCATED]`
      : rawText;
  return isContext ? `L${lineNo}- ${text}` : `L${lineNo}: ${text}`;
}

/**
 * 串流讀取 `.agents/runtime/blobs/<trace_id>.log` 指定行號切片或安全 grep（絕不整檔讀入記憶體）。
 *
 * @param {string} blobPath
 * @param {object} [opts]
 * @returns {Promise<{ trace_id: string, total_lines: number, range: { start_line: number, end_line: number }, content: string, truncated: boolean, matched_lines?: number }>}
 */
export async function readBlobSlice(blobPath, opts = {}) {
  if (
    typeof blobPath !== "string" ||
    blobPath.trim().length === 0 ||
    blobPath.includes("\0")
  ) {
    throw createCodedError(
      "INVALID_BLOB_PATH",
      "blobPath must be a non-empty valid file path"
    );
  }

  // 第一層防線：拒絕原始字串中的 `..` 路徑穿越區段
  if (PATH_TRAVERSAL_SEGMENT_RE.test(blobPath)) {
    throw createCodedError(
      "INVALID_BLOB_PATH",
      "Path traversal ('..') is forbidden in blobPath"
    );
  }

  // 驗證副檔名與 trace_id 主幹
  if (path.extname(blobPath) !== ".log") {
    throw createCodedError(
      "INVALID_BLOB_PATH",
      "blobPath must point to a .log file"
    );
  }
  const stem = path.basename(blobPath, ".log");
  if (!isValidTraceId(stem)) {
    throw createCodedError(
      "INVALID_TRACE_ID",
      `Invalid trace_id in blobPath: "${stem}"`
    );
  }

  const explicitTraceId = opts.trace_id ?? opts.traceId;
  if (explicitTraceId !== undefined && explicitTraceId !== null) {
    if (!isValidTraceId(explicitTraceId) || explicitTraceId !== stem) {
      throw createCodedError(
        "INVALID_TRACE_ID",
        `trace_id mismatch or invalid format: "${String(explicitTraceId)}"`
      );
    }
  }

  const resolvedPath = path.resolve(blobPath);

  // 若提供 blobsDir，先於任何檔案系統探測前執行靜態目錄邊界校驗（防止存在性探測）
  const blobsDirOpt = opts.blobs_dir ?? opts.blobsDir;
  const resolvedBlobsDir =
    typeof blobsDirOpt === "string" && blobsDirOpt.trim().length > 0
      ? path.resolve(blobsDirOpt)
      : null;
  if (resolvedBlobsDir) {
    const staticPrefix = resolvedBlobsDir.endsWith(path.sep)
      ? resolvedBlobsDir
      : resolvedBlobsDir + path.sep;
    if (!resolvedPath.startsWith(staticPrefix)) {
      throw createCodedError(
        "INVALID_BLOB_PATH",
        "Resolved blob file escapes allowed blobs directory"
      );
    }
  }

  // 確認目標存在且非符號連結
  let lstat;
  try {
    lstat = await fsp.lstat(resolvedPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw createCodedError("BLOB_NOT_FOUND", `Trace blob not found: ${stem}`);
    }
    throw err;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw createCodedError(
      "INVALID_BLOB_PATH",
      "Trace blob must be a regular file (symlinks are forbidden)"
    );
  }

  // 若提供 blobsDir，透過 realpath 二次確認無 symlink 逃逸
  if (resolvedBlobsDir) {
    const [realDir, realFile] = await Promise.all([
      fsp.realpath(resolvedBlobsDir),
      fsp.realpath(resolvedPath),
    ]);
    const prefix = realDir.endsWith(path.sep) ? realDir : realDir + path.sep;
    if (!realFile.startsWith(prefix)) {
      throw createCodedError(
        "INVALID_BLOB_PATH",
        "Resolved blob file escapes allowed blobs directory"
      );
    }
  }

  // 解析切片與搜尋參數
  const maxLines = clampInt(
    opts.max_lines ?? opts.maxLines,
    1,
    MAX_SLICE_LINES,
    DEFAULT_SLICE_MAX_LINES
  );
  const maxChars = clampInt(
    opts.max_chars ?? opts.maxChars,
    256,
    256_000,
    DEFAULT_SLICE_MAX_CHARS
  );
  const startLine = clampInt(opts.start_line, 1, Number.MAX_SAFE_INTEGER, 1);

  const hasEndLine =
    opts.end_line !== undefined && opts.end_line !== null && opts.end_line !== "";
  let endLine = null;
  if (hasEndLine) {
    const parsedEnd = Number(opts.end_line);
    if (!Number.isFinite(parsedEnd) || Math.trunc(parsedEnd) < 1) {
      throw createCodedError(
        "INVALID_RANGE",
        `end_line must be a positive integer, got ${String(opts.end_line)}`
      );
    }
    endLine = Math.trunc(parsedEnd);
    if (endLine < startLine) {
      throw createCodedError(
        "INVALID_RANGE",
        `end_line (${endLine}) must be >= start_line (${startLine})`
      );
    }
  }

  const grepText =
    typeof opts.grep === "string" && opts.grep.length > 0 ? opts.grep : null;
  const matcher = grepText
    ? buildSafeGrepMatcher(grepText, Boolean(opts.regex))
    : null;
  const contextLines = clampInt(
    opts.context_lines ?? opts.contextLines,
    0,
    MAX_GREP_CONTEXT,
    DEFAULT_GREP_CONTEXT
  );

  // 空檔快速返回
  if (lstat.size === 0) {
    const emptyRes = {
      trace_id: stem,
      total_lines: 0,
      range: { start_line: 0, end_line: 0 },
      content: "",
      truncated: false,
    };
    if (matcher) emptyRes.matched_lines = 0;
    return emptyRes;
  }

  const stream = fs.createReadStream(resolvedPath, {
    encoding: "utf8",
    highWaterMark: 64 * 1024,
  });
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  const outLines = [];
  let emittedCount = 0;
  let emittedChars = 0;
  let totalLines = 0;
  let firstEmittedLine = 0;
  let lastEmittedLine = 0;
  let truncated = false;
  let matchedLines = 0;

  // grep 滑動上下文狀態
  const beforeBuf = [];
  let afterRemaining = 0;

  const tryEmit = (lineNo, text, isContext) => {
    const formatted = formatSliceLine(lineNo, text, isContext);
    const nextChars = emittedChars + formatted.length + (outLines.length > 0 ? 1 : 0);
    if (emittedCount >= maxLines || nextChars > maxChars) {
      truncated = true;
      return false;
    }
    outLines.push(formatted);
    emittedCount += 1;
    emittedChars = nextChars;
    if (firstEmittedLine === 0) firstEmittedLine = lineNo;
    lastEmittedLine = lineNo;
    return true;
  };

  const effectiveEnd = matcher
    ? (endLine ?? Infinity)
    : Math.min(endLine ?? startLine + maxLines - 1, startLine + maxLines - 1);

  try {
    for await (const line of rl) {
      totalLines += 1;

      if (!matcher) {
        // 模式 A: 行號切片
        if (totalLines < startLine) continue;
        if (totalLines <= effectiveEnd) {
          tryEmit(totalLines, line, false);
        } else if (
          (endLine !== null && totalLines <= endLine) ||
          (endLine === null && totalLines === effectiveEnd + 1)
        ) {
          truncated = true;
        }
        continue;
      }

      // 模式 B: grep 串流搜尋
      if (totalLines < startLine || totalLines > effectiveEnd) {
        continue;
      }

      if (matcher(line)) {
        matchedLines += 1;
        if (!truncated) {
          // 檢查是否需要插入區段分隔線 `--`
          const pendingBefore = beforeBuf.filter((b) => b.lineNo > lastEmittedLine);
          const firstToEmit =
            pendingBefore.length > 0 ? pendingBefore[0].lineNo : totalLines;
          if (outLines.length > 0 && firstToEmit > lastEmittedLine + 1) {
            if (emittedChars + 3 <= maxChars) {
              outLines.push("--");
              emittedChars += 3;
            }
          }
          for (let i = 0; i < pendingBefore.length; i += 1) {
            if (!tryEmit(pendingBefore[i].lineNo, pendingBefore[i].text, true)) {
              break;
            }
          }
          if (!truncated && tryEmit(totalLines, line, false)) {
            afterRemaining = contextLines;
          }
        }
      } else if (afterRemaining > 0 && !truncated) {
        if (tryEmit(totalLines, line, true)) {
          afterRemaining -= 1;
        } else {
          afterRemaining = 0;
        }
      }

      if (contextLines > 0) {
        beforeBuf.push({ lineNo: totalLines, text: line });
        if (beforeBuf.length > contextLines) {
          beforeBuf.shift();
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  const result = {
    trace_id: stem,
    total_lines: totalLines,
    range: {
      start_line: firstEmittedLine,
      end_line: lastEmittedLine,
    },
    content: outLines.join("\n"),
    truncated,
  };
  if (matcher) {
    result.matched_lines = matchedLines;
  }
  return result;
}

// ============================================================================
// 核心四：pruneOldBlobs(runtimeDir, maxAgeDays = 7, opts?) & maybePruneOldBlobs
// ============================================================================

/**
 * 清理 `runtimeDir/blobs/*.log` 中超過年齡或超出檔案數/總容量上限的舊檔案。
 * 靜默容錯，單檔 IO/併發 ENOENT 不會拋出中斷主執行流程。
 *
 * @param {string} runtimeDir - `.agents/runtime` 絕對路徑
 * @param {number} [maxAgeDays=7]
 * @param {object} [opts]
 * @returns {Promise<{ deleted: number, kept: number, freed_bytes: number, errors: number }>}
 */
export async function pruneOldBlobs(
  runtimeDir,
  maxAgeDays = DEFAULT_PRUNE_MAX_AGE_DAYS,
  opts = {}
) {
  const summary = { deleted: 0, kept: 0, freed_bytes: 0, errors: 0 };
  if (typeof runtimeDir !== "string" || runtimeDir.trim().length === 0) {
    return summary;
  }

  const blobsDir = path.join(path.resolve(runtimeDir), "blobs");
  let entries;
  try {
    entries = await fsp.readdir(blobsDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") return summary;
    summary.errors += 1;
    return summary;
  }

  const ageDays =
    typeof maxAgeDays === "number" && Number.isFinite(maxAgeDays) && maxAgeDays >= 0
      ? maxAgeDays
      : DEFAULT_PRUNE_MAX_AGE_DAYS;
  const maxFiles = clampInt(
    opts.maxFiles,
    1,
    100_000,
    DEFAULT_PRUNE_MAX_FILES
  );
  const maxTotalBytes = clampInt(
    opts.maxTotalBytes,
    1024,
    10 * 1024 * 1024 * 1024,
    DEFAULT_PRUNE_MAX_TOTAL_BYTES
  );
  const nowMs =
    typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs)
      ? opts.nowMs
      : Date.now();
  const cutoffMs = nowMs - ageDays * 86_400_000;

  const survivors = [];
  let totalSurvivingBytes = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const ent = entries[i];
    if (!ent.isFile() || !ent.name.endsWith(".log")) continue;
    const stem = ent.name.slice(0, -4);
    if (!isValidTraceId(stem)) continue;

    const fullPath = path.join(blobsDir, ent.name);
    let st;
    try {
      st = await fsp.lstat(fullPath);
    } catch (err) {
      if (err && err.code !== "ENOENT") summary.errors += 1;
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;

    const expired = ageDays === 0 ? st.mtimeMs <= nowMs : st.mtimeMs < cutoffMs;
    if (expired) {
      try {
        await fsp.unlink(fullPath);
        summary.deleted += 1;
        summary.freed_bytes += st.size;
      } catch (err) {
        if (err && err.code !== "ENOENT") summary.errors += 1;
      }
    } else {
      survivors.push({ fullPath, mtimeMs: st.mtimeMs, size: st.size });
      totalSurvivingBytes += st.size;
    }
  }

  // 第二階段：檔案總數與總容量上限保護（始終保留最新 1 檔）
  if (
    survivors.length > 1 &&
    (survivors.length > maxFiles || totalSurvivingBytes > maxTotalBytes)
  ) {
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remainingCount = survivors.length;
    for (let i = 0; i < survivors.length - 1; i += 1) {
      if (remainingCount <= maxFiles && totalSurvivingBytes <= maxTotalBytes) {
        break;
      }
      const item = survivors[i];
      try {
        await fsp.unlink(item.fullPath);
        summary.deleted += 1;
        summary.freed_bytes += item.size;
        remainingCount -= 1;
        totalSurvivingBytes -= item.size;
      } catch (err) {
        if (err && err.code === "ENOENT") {
          remainingCount -= 1;
          totalSurvivingBytes -= item.size;
        } else {
          summary.errors += 1;
        }
      }
    }
    summary.kept = remainingCount;
  } else {
    summary.kept = survivors.length;
  }

  return summary;
}

/**
 * 帶節流機制的非同步背景清理觸發器，供 `ora_run_captured` 呼叫而不阻塞主回應。
 *
 * @param {string} runtimeDir
 * @param {{ maxAgeDays?: number, intervalMs?: number, maxFiles?: number, maxTotalBytes?: number }} [opts]
 * @returns {boolean} 是否於本次觸發了背景清理
 */
export function maybePruneOldBlobs(runtimeDir, opts = {}) {
  if (typeof runtimeDir !== "string" || runtimeDir.trim().length === 0) {
    return false;
  }
  const key = path.resolve(runtimeDir);
  const intervalMs = clampInt(
    opts.throttleMs ?? opts.intervalMs,
    0,
    24 * 60 * 60 * 1000,
    DEFAULT_PRUNE_INTERVAL_MS
  );
  const now = Date.now();
  const prev = lastPruneByDir.get(key) ?? 0;

  if (intervalMs > 0 && now - prev < intervalMs) {
    return false;
  }

  if (lastPruneByDir.size >= MAX_TRACKED_PRUNE_DIRS && !lastPruneByDir.has(key)) {
    const oldestKey = lastPruneByDir.keys().next().value;
    if (oldestKey !== undefined) lastPruneByDir.delete(oldestKey);
  }
  lastPruneByDir.set(key, now);

  void pruneOldBlobs(key, opts.maxAgeDays ?? DEFAULT_PRUNE_MAX_AGE_DAYS, {
    maxFiles: opts.maxFiles,
    maxTotalBytes: opts.maxTotalBytes,
  }).catch(() => {
    // 背景清理永不拋出未處理拒絕
  });
  return true;
}
