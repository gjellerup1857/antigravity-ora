#!/usr/bin/env node
/**
 * Ora PostToolUse 0-Token Automatic Trace Capture Hook (source for scripts/hook-capture.mjs)
 *
 * Registered in `hooks.json` under `PostToolUse` with matcher:
 *   `run_command|execute|invoke_subagent|define_subagent`
 *
 * Contract:
 *  - Only captures on tool failure OR subagent completion (`invoke_subagent` / explicit subagent end).
 *  - Redacts all secrets via `redact.mjs` before appending with `fs.appendFileSync`
 *    (via `appendTraceRecord`) to `.agents/runtime/traces.jsonl`.
 *  - Strictly finishes well within 4 seconds and ALWAYS prints `{}` to stdout (exit 0)
 *    without interfering with permission decisions or tool outputs.
 */

import fs from "node:fs";
import path from "node:path";
import {
  isMainModule,
  isPlainObject,
  readStdinBounded,
  resolveWorkspaceDir,
} from "./fs-utils.mjs";
import { redactSecrets } from "./redact.mjs";
import { appendTraceRecord } from "./trace-bus.mjs";

const FAILED_STATUS_SET = new Set(["failed", "error", "failure", "timeout", "timed_out", "crashed"]);
const EXIT_CODE_RE = /(?:exit(?:ed)?(?:\s+with)?\s+(?:status|code)\s*[:=]?\s*|code\s*[:=]\s*)(-?\d+)/i;
const FILE_REF_RE =
  /(?:^|[\s"'`(])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:ts|tsx|js|jsx|mjs|cjs|go|py|rs|java|json|md))(?::\d+(?::\d+)?)?/g;

function isExistingDir(dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim() || dirPath.includes("\0")) return false;
  try {
    return fs.statSync(path.resolve(dirPath)).isDirectory();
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

function pickWorkspace(payload, { dataDir = "" } = {}) {
  const rawCandidates = [];
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) rawCandidates.push(p);
  }
  if (typeof payload.workspace === "string") rawCandidates.push(payload.workspace);
  if (typeof payload.workspacePath === "string") rawCandidates.push(payload.workspacePath);
  if (typeof payload.cwd === "string") rawCandidates.push(payload.cwd);

  for (const raw of rawCandidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    if (resolved === path.parse(resolved).root) continue;
    if (isScratchOrBrainDir(resolved)) continue;
    if (isExistingDir(resolved)) return resolved;
  }

  const conversationId = String(payload.conversationId || payload.conversation_id || "").trim();
  const resolved = resolveWorkspaceDir({
    conversationId,
    dataDir,
    allowCwdFallback: false,
  });
  if (resolved?.workspaceDir && !isScratchOrBrainDir(resolved.workspaceDir)) {
    return resolved.workspaceDir;
  }
  return "";
}

function stringifyReason(val, maxLen = 600) {
  if (val === null || val === undefined) return "";
  let s = "";
  if (typeof val === "string") {
    s = val;
  } else if (isPlainObject(val)) {
    s = typeof val.message === "string" ? val.message : JSON.stringify(val);
  } else {
    s = String(val);
  }
  const clean = redactSecrets(s).replace(/\r\n/g, "\n").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

function parseArgsObject(raw) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function extractToolInfo(payload) {
  const toolCall = isPlainObject(payload.toolCall)
    ? payload.toolCall
    : isPlainObject(payload.tool_call)
      ? payload.tool_call
      : null;
  const toolName = String(
    toolCall?.name || payload.toolName || payload.tool_name || payload.tool || ""
  ).trim();
  const toolCallId = String(
    toolCall?.id || payload.toolCallId || payload.tool_call_id || ""
  ).trim();
  const rawArgs =
    toolCall?.args ?? payload.toolArgs ?? payload.tool_input ?? payload.args ?? {};
  const args = parseArgsObject(rawArgs);
  const response = isPlainObject(payload.toolResponse)
    ? payload.toolResponse
    : isPlainObject(payload.tool_response)
      ? payload.tool_response
      : isPlainObject(payload.result)
        ? payload.result
        : isPlainObject(payload.output)
          ? payload.output
          : null;
  const rawOutputText =
    typeof payload.toolResponse === "string"
      ? payload.toolResponse
      : typeof payload.result === "string"
        ? payload.result
        : typeof payload.output === "string"
          ? payload.output
          : typeof response?.output === "string"
            ? response.output
            : typeof response?.stdout === "string" || typeof response?.stderr === "string"
              ? `${response?.stderr || ""}\n${response?.stdout || ""}`.trim()
              : "";

  return { toolName, toolCallId, args, response, rawOutputText };
}

function detectFailure(payload, response, rawOutputText) {
  const rawExit =
    payload.exit_code ??
    payload.exitCode ??
    response?.exit_code ??
    response?.exitCode ??
    null;
  const parsedNumericExit =
    typeof rawExit === "number" && Number.isFinite(rawExit) ? Math.trunc(rawExit) : null;

  const rawError = payload.error ?? response?.error ?? null;
  const errorText = stringifyReason(rawError, 600);

  const statusStr = String(payload.status ?? response?.status ?? "").trim().toLowerCase();
  const explicitFailed =
    payload.isError === true ||
    payload.is_error === true ||
    response?.isError === true ||
    response?.is_error === true ||
    payload.ok === false ||
    payload.success === false ||
    response?.ok === false ||
    response?.success === false ||
    FAILED_STATUS_SET.has(statusStr) ||
    errorText.length > 0 ||
    (parsedNumericExit !== null && parsedNumericExit !== 0);

  let inferredExitCode = parsedNumericExit;
  let outputExitFailed = false;

  if (!explicitFailed && rawOutputText) {
    const firstLine = rawOutputText.split(/\r?\n/, 1)[0] || "";
    const m = firstLine.match(/^Command exited with code (-?\d+)/i);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n) && n !== 0) {
        inferredExitCode = n;
        outputExitFailed = true;
      }
    }
  }

  const isFailed = explicitFailed || outputExitFailed;

  if (isFailed && (inferredExitCode === null || inferredExitCode === 0)) {
    const match = errorText.match(EXIT_CODE_RE);
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isFinite(n) && n !== 0) inferredExitCode = n;
    }
    if (inferredExitCode === null || inferredExitCode === 0) {
      inferredExitCode = 1;
    }
  }

  return {
    isFailed,
    exitCode: isFailed ? inferredExitCode : parsedNumericExit ?? 0,
    errorText: errorText || (outputExitFailed ? stringifyReason(rawOutputText, 400) : ""),
  };
}

function isSubagentCompletion(toolName, payload) {
  const lower = toolName.toLowerCase();
  if (lower === "invoke_subagent") return true;
  if (payload.subagentFinished === true || payload.subagent_finished === true) return true;
  return false;
}

function extractCandidateFiles(texts) {
  const files = [];
  const seen = new Set();
  for (const text of texts) {
    if (typeof text !== "string" || !text) continue;
    FILE_REF_RE.lastIndex = 0;
    let m;
    while ((m = FILE_REF_RE.exec(text)) !== null) {
      const fp = m[1];
      if (!fp || fp.includes("..") || seen.has(fp)) continue;
      seen.add(fp);
      files.push(fp);
      if (files.length >= 10) return files;
    }
  }
  return files;
}

function extractErrorSignatures(errorText, rawOutputText) {
  const out = [];
  const seen = new Set();
  const combined = [errorText, rawOutputText].filter(Boolean).join("\n");
  if (!combined) return out;

  for (const rawLine of combined.split(/\r?\n/)) {
    const line = redactSecrets(rawLine).trim();
    if (!line) continue;
    if (
      out.length === 0 ||
      /(?:error|fail|exception|panic|fatal|ts\d{4,5}|econnrefused|enoent|eacces|timeout|exit status)/i.test(
        line
      )
    ) {
      const sig = line.length > 220 ? `${line.slice(0, 217)}...` : line;
      if (!seen.has(sig)) {
        seen.add(sig);
        out.push(sig);
      }
      if (out.length >= 5) break;
    }
  }
  return out;
}

function buildCommandLabel(toolName, args) {
  const lower = toolName.toLowerCase();
  if (lower === "run_command" || lower === "execute") {
    const cmd = args.CommandLine || args.command || args.cmd || "";
    if (typeof cmd === "string" && cmd.trim()) {
      return redactSecrets(cmd.trim()).slice(0, 1024);
    }
  }
  if (lower === "invoke_subagent" || lower === "define_subagent") {
    const typeName = String(args.TypeName || args.typeName || args.Name || args.name || "").trim();
    const role = String(args.Role || args.role || "").trim();
    const parts = [toolName, typeName, role].filter(Boolean);
    return redactSecrets(parts.join(":")).slice(0, 512);
  }
  return redactSecrets(toolName || "unknown_tool").slice(0, 256);
}

/**
 * Process a PostToolUse hook payload.
 * Never throws; always returns `{}` for Antigravity stdout contract.
 *
 * @param {object} payload
 * @param {{ dataDir?: string, nowMs?: number, onCaptured?: (info: object) => void }} [opts]
 * @returns {{}}
 */
export function runHookCapture(payload = {}, opts = {}) {
  try {
    if (!isPlainObject(payload)) return {};

    const { toolName, toolCallId, args, response, rawOutputText } = extractToolInfo(payload);
    if (!toolName) return {};

    const failure = detectFailure(payload, response, rawOutputText);
    const subagentDone = isSubagentCompletion(toolName, payload);

    // Strictly capture ONLY on tool failure or subagent completion
    if (!failure.isFailed && !subagentDone) {
      return {};
    }

    const workspaceDir = pickWorkspace(payload, { dataDir: opts.dataDir || "" });
    if (!workspaceDir) {
      return {};
    }

    const command = buildCommandLabel(toolName, args);
    const intentId = String(
      args.intent_id ||
        args.intentId ||
        payload.intent_id ||
        payload.intentId ||
        payload.conversationId ||
        payload.conversation_id ||
        ""
    ).trim();

    const cwd = String(args.Cwd || args.cwd || payload.cwd || ".").trim();
    const durationMs = Number(payload.durationMs ?? payload.duration_ms ?? 0) || 0;
    const stepIdx =
      typeof payload.stepIdx === "number" && Number.isFinite(payload.stepIdx)
        ? Math.trunc(payload.stepIdx)
        : undefined;

    const lowerTool = toolName.toLowerCase();
    const subagentMeta =
      lowerTool === "invoke_subagent" || lowerTool === "define_subagent"
        ? {
            ...(args.TypeName || args.typeName || args.Name || args.name
              ? {
                  type: redactSecrets(
                    String(args.TypeName || args.typeName || args.Name || args.name)
                  ).slice(0, 120),
                }
              : {}),
            ...(args.Role || args.role
              ? { role: redactSecrets(String(args.Role || args.role)).slice(0, 120) }
              : {}),
            ...(args.Prompt || args.prompt
              ? { prompt_preview: redactSecrets(String(args.Prompt || args.prompt)).slice(0, 240) }
              : {}),
          }
        : undefined;

    const headline = failure.isFailed
      ? `${toolName} failed: ${failure.errorText || `exit ${failure.exitCode}`}`.slice(0, 300)
      : `${toolName} completed${subagentMeta?.role ? ` (${subagentMeta.role})` : ""}`.slice(0, 300);

    const errorSignatures = failure.isFailed
      ? extractErrorSignatures(failure.errorText, rawOutputText)
      : [];
    const files = extractCandidateFiles([command, failure.errorText, rawOutputText]);

    const summary = {
      tool: toolName,
      status: failure.isFailed ? "failed" : "completed",
      headline: redactSecrets(headline),
      ...(stepIdx !== undefined ? { step_idx: stepIdx } : {}),
      ...(toolCallId ? { tool_call_id: toolCallId.slice(0, 120) } : {}),
      ...(failure.errorText ? { error: failure.errorText } : {}),
      ...(subagentMeta && Object.keys(subagentMeta).length > 0 ? { subagent: subagentMeta } : {}),
      ...(rawOutputText
        ? { tail_preview: redactSecrets(rawOutputText).slice(0, 500) }
        : {}),
    };

    const traceResult = appendTraceRecord(workspaceDir, {
      timestamp:
        typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs)
          ? new Date(opts.nowMs).toISOString()
          : new Date().toISOString(),
      source: "post_tool_hook",
      tool_name: toolName,
      intent_id: intentId || null,
      command,
      cwd,
      exit_code: failure.exitCode,
      duration_ms: durationMs,
      raw_lines: rawOutputText ? rawOutputText.split(/\r?\n/).length : 0,
      blob_lines: 0,
      saved_tokens_est: 0,
      summary,
      error_signatures: errorSignatures,
      files,
    });

    if (typeof opts.onCaptured === "function") {
      opts.onCaptured(traceResult);
    }
  } catch {
    // Best-effort sidecar only; never fail or disrupt Antigravity tool execution
  }

  return {};
}

async function main() {
  // Hard budget well below hooks.json timeout (4s)
  const watchdog = setTimeout(() => {
    process.stdout.write("{}\n");
    process.exit(0);
  }, 2800);
  watchdog.unref?.();

  try {
    const raw = await readStdinBounded(process.stdin, 800);
    const payload = raw.trim() ? JSON.parse(raw) : {};
    runHookCapture(payload);
    process.stdout.write("{}\n");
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
