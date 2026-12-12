/**
 * Ora Control Panel — Zero-CDN DOM-Safe MCP App UI (`ui/panel.mjs`)
 *
 * Uses `@modelcontextprotocol/ext-apps` App Bridge and strict DOM creation APIs
 * (createElement, createElementNS, textContent, replaceChildren, setAttribute).
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const SVG_NS = "http://www.w3.org/2000/svg";
const VALID_TABS = new Set(["dag", "graph", "traces"]);
const DEFAULT_SLICE_END_LINE = 120;

const app = new App({ name: "Ora Control Panel", version: "0.1.0" }, {});

const state = {
  connected: false,
  connecting: true,
  connectionError: "",
  hostSupportsServerTools: true,
  receivedInitialResult: false,
  receivedToolInput: false,

  activeTab: "dag",
  workspaceArg: "",
  snapshot: null,

  awaitingHostResult: false,
  loadingSnapshot: false,
  pendingRefresh: false,
  pendingRefreshSilent: true,
  banner: null, // { kind: "error" | "success" | "info" | "warning", text: string }

  // Tab 1: DAG Hint form states
  hintDrafts: new Map(), // intentId -> draft string
  hintSubmitting: new Set(), // intentId currently submitting

  // Tab 2: Graph sync & context query states
  syncingGraph: false,
  syncSummary: "",
  queryTarget: "",
  queryHops: 1,
  queryLoading: false,
  querySeq: 0,
  queryResult: null,
  queryLastTarget: "",

  // Tab 3: Trace BM25 search & slice viewer states
  traceQuery: "",
  traceOnlyErrors: false,
  traceLimit: 10,
  traceSearching: false,
  traceSearchSeq: 0,
  traceSearchActive: false,
  traceSearchHits: null,

  selectedTraceId: "",
  selectedTraceItem: null,
  sliceStartLine: "1",
  sliceEndLine: String(DEFAULT_SLICE_END_LINE),
  sliceGrep: "",
  sliceLoading: false,
  sliceSeq: 0,
  sliceResult: null,
  sliceError: "",
};

// Active DAG DOM references for SVG edge redrawing
let dagResizeObserver = null;
let dagRedrawRaf = 0;
let dagRenderContext = null; // { stageEl, svgEl, nodeElMap, edges, nodeMap }
let activeRefreshPromise = null;

// ============================================================================
// Pure DOM Construction Helpers (Strict XSS-Safe)
// ============================================================================

function appendChildren(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(parent, child);
    } else if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }
}

function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs && typeof attrs === "object") {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === "className") {
        node.setAttribute("class", String(val));
      } else if (key === "text") {
        node.textContent = String(val);
      } else if (key === "value" && ("value" in node)) {
        node.value = String(val);
      } else if (key === "checked" && ("checked" in node)) {
        node.checked = Boolean(val);
      } else if (key === "disabled" && ("disabled" in node)) {
        node.disabled = Boolean(val);
      } else if (key === "hidden") {
        node.hidden = Boolean(val);
      } else if (key.startsWith("on") && typeof val === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (val === true) {
        node.setAttribute(key, "");
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

function svgEl(tag, attrs = null, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs && typeof attrs === "object") {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      node.setAttribute(key, String(val));
    }
  }
  appendChildren(node, children);
  return node;
}

// ============================================================================
// Formatting & Safe Data Extraction Helpers
// ============================================================================

function normalizeTab(raw) {
  if (typeof raw !== "string") return "";
  const t = raw.trim().toLowerCase();
  return VALID_TABS.has(t) ? t : "";
}

function sanitizeStatusClass(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function formatNumber(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "0";
  return Math.trunc(num).toLocaleString();
}

function formatTimestamp(iso) {
  if (typeof iso !== "string" || !iso.trim()) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    const d = new Date(ms);
    const pad = (x) => String(x).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return iso;
  }
}

function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(2)}s`;
}

function getEffectiveWorkspaceArg() {
  if (typeof state.workspaceArg === "string" && state.workspaceArg.trim()) {
    return state.workspaceArg.trim();
  }
  const snapWs = state.snapshot?.workspace;
  if (typeof snapWs === "string" && snapWs.trim()) {
    return snapWs.trim();
  }
  return "";
}

function extractTextFromContent(content) {
  if (!Array.isArray(content)) return "";
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      return block.text;
    }
  }
  return "";
}

function tryJsonParse(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Safely parse MCP CallToolResult.
 * Priority: structuredContent -> JSON.parse(content[0].text), handling isError cleanly.
 */
function parseToolResult(res) {
  if (!res || typeof res !== "object") {
    return { ok: false, data: null, error: "收到空白或無效的工具回應" };
  }

  let parsed = null;
  if (isPlainObject(res.structuredContent)) {
    parsed = res.structuredContent;
  } else {
    const rawText = extractTextFromContent(res.content);
    const jsonObj = tryJsonParse(rawText);
    if (jsonObj) {
      parsed = jsonObj;
    } else if (rawText) {
      if (res.isError) {
        return { ok: false, data: null, error: rawText };
      }
      return { ok: true, data: { text: rawText }, error: "" };
    }
  }

  if (res.isError || parsed?.ok === false) {
    const code = typeof parsed?.code === "string" && parsed.code ? `[${parsed.code}] ` : "";
    const msg =
      (typeof parsed?.error === "string" && parsed.error) ||
      (typeof parsed?.message === "string" && parsed.message) ||
      extractTextFromContent(res.content) ||
      "工具執行發生未知錯誤";
    return { ok: false, data: parsed, error: `${code}${msg}` };
  }

  if (!parsed) {
    return { ok: false, data: null, error: "無法解析工具回傳的結構化內容" };
  }

  return { ok: true, data: parsed, error: "" };
}

function extractTraceHeadline(item) {
  if (typeof item?.headline === "string" && item.headline.trim()) {
    return item.headline.trim();
  }
  const summary = item?.summary;
  if (typeof summary === "string" && summary.trim()) {
    const firstLine = summary
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLine) return firstLine;
  } else if (isPlainObject(summary)) {
    if (typeof summary.headline === "string" && summary.headline.trim()) {
      return summary.headline.trim();
    }
    if (typeof summary.message === "string" && summary.message.trim()) {
      return summary.message.trim();
    }
    if (
      Array.isArray(summary.error_groups) &&
      typeof summary.error_groups[0]?.signature === "string" &&
      summary.error_groups[0].signature.trim()
    ) {
      return summary.error_groups[0].signature.trim();
    }
    if (typeof summary.status === "string" && summary.status.trim()) {
      return summary.status.trim();
    }
  }
  if (Array.isArray(item?.error_signatures) && item.error_signatures[0]) {
    return String(item.error_signatures[0]);
  }
  return "";
}

function extractTraceErrorSignatures(item) {
  const out = [];
  const seen = new Set();
  const pushUnique = (s) => {
    if (typeof s !== "string") return;
    const t = s.trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  if (Array.isArray(item?.error_signatures)) {
    for (const s of item.error_signatures) pushUnique(s);
  }
  if (isPlainObject(item?.summary) && Array.isArray(item.summary.error_groups)) {
    for (const g of item.summary.error_groups) {
      if (isPlainObject(g)) pushUnique(g.signature);
    }
  }
  return out;
}

function normalizeTraceItem(raw) {
  if (!isPlainObject(raw)) return null;
  const traceId = typeof raw.trace_id === "string" ? raw.trace_id : "";
  if (!traceId) return null;
  const hasExitCode =
    raw.exit_code !== null &&
    raw.exit_code !== undefined &&
    raw.exit_code !== "" &&
    Number.isFinite(Number(raw.exit_code));
  const exitCode = hasExitCode ? Math.trunc(Number(raw.exit_code)) : null;
  const errorSignatures = extractTraceErrorSignatures(raw);
  const summaryObj = isPlainObject(raw.summary) ? raw.summary : null;
  const failedCount =
    Number(summaryObj?.failed ?? summaryObj?.stats?.failed ?? summaryObj?.counts?.failed ?? 0) || 0;
  const isError =
    typeof raw.is_error === "boolean"
      ? raw.is_error
      : (exitCode !== null && exitCode !== 0) || errorSignatures.length > 0 || failedCount > 0;

  return {
    trace_id: traceId,
    intent_id: typeof raw.intent_id === "string" && raw.intent_id ? raw.intent_id : null,
    timestamp: typeof raw.timestamp === "string" ? raw.timestamp : "",
    source: typeof raw.source === "string" ? raw.source : "capture_once",
    tool_name: typeof raw.tool_name === "string" && raw.tool_name ? raw.tool_name : null,
    command: typeof raw.command === "string" ? raw.command : "",
    exit_code: exitCode,
    duration_ms: Number.isFinite(Number(raw.duration_ms)) ? Number(raw.duration_ms) : 0,
    raw_lines: Number.isFinite(Number(raw.raw_lines)) ? Number(raw.raw_lines) : 0,
    blob_lines:
      raw.blob_lines === null || raw.blob_lines === undefined
        ? null
        : Number.isFinite(Number(raw.blob_lines))
          ? Number(raw.blob_lines)
          : 0,
    saved_tokens_est: Number.isFinite(Number(raw.saved_tokens_est)) ? Number(raw.saved_tokens_est) : 0,
    score: typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : null,
    headline: extractTraceHeadline(raw),
    is_error: isError,
    error_signatures: errorSignatures,
    files: Array.isArray(raw.files) ? raw.files.filter((f) => typeof f === "string") : [],
    summary: raw.summary ?? null,
  };
}

function setBanner(kind, text) {
  state.banner = text ? { kind, text: String(text) } : null;
}

// ============================================================================
// MCP Server Tool Invocation Layer
// ============================================================================

async function callServerToolSafe(name, args = {}) {
  if (!state.connected) {
    return {
      ok: false,
      data: null,
      error: "尚未與主機完成連線，請等待主機握手完成後再試。",
    };
  }
  if (!state.hostSupportsServerTools) {
    return {
      ok: false,
      data: null,
      error: "目前主機介面未提供 serverTools 呼叫能力。",
    };
  }

  try {
    const res = await app.callServerTool({ name, arguments: args });
    return parseToolResult(res);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, data: null, error: `${name} 呼叫失敗：${msg}` };
  }
}

function applySnapshotData(data, { respectActiveTab = false } = {}) {
  if (!isPlainObject(data)) return;
  state.snapshot = data;
  state.receivedInitialResult = true;

  if (typeof data.workspace === "string" && data.workspace.trim() && !state.workspaceArg) {
    state.workspaceArg = data.workspace.trim();
  }

  if (respectActiveTab) {
    const incomingTab = normalizeTab(data.active_tab ?? data.tab);
    if (incomingTab) {
      state.activeTab = incomingTab;
    }
  }

  // Refresh selectedTraceItem reference if it exists in updated recent traces
  if (state.selectedTraceId && Array.isArray(data.traces?.recent)) {
    const found = data.traces.recent.find((t) => t?.trace_id === state.selectedTraceId);
    if (found) {
      state.selectedTraceItem = normalizeTraceItem(found);
    }
  }
}

async function refreshSnapshot({ silentSuccess = true } = {}) {
  if (state.loadingSnapshot) {
    state.pendingRefresh = true;
    if (!silentSuccess) {
      state.pendingRefreshSilent = false;
    }
    return activeRefreshPromise || undefined;
  }

  state.loadingSnapshot = true;
  state.pendingRefresh = false;
  state.pendingRefreshSilent = true;
  let currentSilent = silentSuccess;
  render();

  const runLoop = (async () => {
    try {
      do {
        state.pendingRefresh = false;
        const runSilent = currentSilent;
        currentSilent = true;

        const ws = getEffectiveWorkspaceArg();
        const args = {
          tab: state.activeTab,
          ...(ws ? { workspace: ws } : {}),
        };

        const res = await callServerToolSafe("open_ora_panel", args);
        if (!res.ok) {
          setBanner("error", res.error);
        } else {
          applySnapshotData(res.data, { respectActiveTab: false });
          if (!runSilent) {
            setBanner("success", "面板快照已更新。");
          } else if (state.banner?.kind === "error") {
            state.banner = null;
          }
        }

        if (state.pendingRefresh) {
          currentSilent = state.pendingRefreshSilent;
          state.pendingRefreshSilent = true;
          render();
        }
      } while (state.pendingRefresh);
    } finally {
      state.loadingSnapshot = false;
      state.pendingRefresh = false;
      state.pendingRefreshSilent = true;
      activeRefreshPromise = null;
      render();
    }
  })();

  activeRefreshPromise = runLoop;
  return runLoop;
}

async function submitHumanHint(intentId) {
  if (!intentId || state.hintSubmitting.has(intentId)) return;
  const draft = String(state.hintDrafts.get(intentId) ?? "").trim();
  if (!draft) {
    setBanner("warning", `請先為節點 ${intentId} 輸入解鎖指引（Human Hint）。`);
    render();
    return;
  }

  state.hintSubmitting.add(intentId);
  setBanner("info", `正在送出節點 ${intentId} 的 Human Hint...`);
  render();

  const ws = getEffectiveWorkspaceArg();
  const res = await callServerToolSafe("ora_record_fact", {
    intent_id: intentId,
    status: "hint",
    summary: draft,
    ...(ws ? { workspace: ws } : {}),
  });

  state.hintSubmitting.delete(intentId);

  if (!res.ok) {
    setBanner("error", res.error);
    render();
    return;
  }

  state.hintDrafts.delete(intentId);
  setBanner("success", `已送出節點 ${intentId} 的 Human Hint 並解除阻塞，正在刷新看板...`);
  render();
  await refreshSnapshot({ silentSuccess: true });
}

async function syncCodeGraph() {
  if (state.syncingGraph) return;
  state.syncingGraph = true;
  state.syncSummary = "";
  setBanner("info", "正在增量同步 Code Graph...");
  render();

  const ws = getEffectiveWorkspaceArg();
  const res = await callServerToolSafe("ora_sync_code_graph", {
    mode: "incremental",
    ...(ws ? { workspace: ws } : {}),
  });

  state.syncingGraph = false;

  if (!res.ok) {
    setBanner("error", res.error);
    render();
    return;
  }

  const d = res.data || {};
  const staleCount = Array.isArray(d.stale_anchors) ? d.stale_anchors.length : 0;
  state.syncSummary = `已掃描 ${formatNumber(d.files_scanned)} 檔｜${formatNumber(d.nodes_count)} 節點｜${formatNumber(d.edges_count)} 邊｜過期錨點 ${staleCount}｜${formatDuration(d.duration_ms)}`;
  setBanner("success", `代碼圖同步完成：${state.syncSummary}`);
  render();
  await refreshSnapshot({ silentSuccess: true });
}

async function runContextQuery(targetOverride, hopsOverride) {
  const target = String(targetOverride ?? state.queryTarget).trim();
  const hops = Number(hopsOverride ?? state.queryHops) === 2 ? 2 : 1;
  state.queryTarget = target;
  state.queryHops = hops;

  if (!target) {
    setBanner("warning", "請輸入欲查詢的符號名稱、檔案路徑或節點 ID。");
    render();
    return;
  }

  const seq = ++state.querySeq;
  state.queryLoading = true;
  render();

  const ws = getEffectiveWorkspaceArg();
  const res = await callServerToolSafe("ora_query_context", {
    target,
    hops,
    include_features: true,
    ...(ws ? { workspace: ws } : {}),
  });

  if (seq !== state.querySeq) return; // Discard stale response
  state.queryLoading = false;

  if (!res.ok) {
    setBanner("error", res.error);
  } else {
    state.queryResult = res.data;
    state.queryLastTarget = target;
    if (state.banner?.kind === "error") state.banner = null;
  }
  render();
}

async function runTraceSearch() {
  const seq = ++state.traceSearchSeq;
  state.traceSearching = true;
  render();

  const ws = getEffectiveWorkspaceArg();
  const limit = Math.max(1, Math.min(20, Math.trunc(Number(state.traceLimit) || 10)));
  const res = await callServerToolSafe("ora_search_traces", {
    query: state.traceQuery.trim(),
    only_errors: Boolean(state.traceOnlyErrors),
    limit,
    ...(ws ? { workspace: ws } : {}),
  });

  if (seq !== state.traceSearchSeq) return;
  state.traceSearching = false;

  if (!res.ok) {
    setBanner("error", res.error);
  } else {
    const rawHits = Array.isArray(res.data?.hits) ? res.data.hits : [];
    state.traceSearchHits = rawHits.map(normalizeTraceItem).filter(Boolean);
    state.traceSearchActive = true;
    if (state.banner?.kind === "error") state.banner = null;
  }
  render();
}

function resetTraceSearch() {
  state.traceQuery = "";
  state.traceOnlyErrors = false;
  state.traceSearchActive = false;
  state.traceSearchHits = null;
  render();
}

function selectTraceItem(traceItem, { autoLoadSlice = true } = {}) {
  const normalized = normalizeTraceItem(traceItem);
  if (!normalized) return;

  state.selectedTraceId = normalized.trace_id;
  state.selectedTraceItem = normalized;
  state.sliceStartLine = "1";
  state.sliceEndLine = String(
    typeof normalized.blob_lines === "number" && normalized.blob_lines > 0
      ? Math.min(normalized.blob_lines, DEFAULT_SLICE_END_LINE)
      : DEFAULT_SLICE_END_LINE
  );
  state.sliceGrep = "";
  state.sliceResult = null;
  state.sliceError = "";
  render();

  if (autoLoadSlice && normalized.blob_lines !== 0) {
    void loadTraceSlice();
  }
}

function jumpToTraceById(traceId) {
  if (!traceId) return;
  state.activeTab = "traces";

  const recent = Array.isArray(state.snapshot?.traces?.recent)
    ? state.snapshot.traces.recent
    : [];
  const found = recent.find((item) => item?.trace_id === traceId);

  if (found) {
    selectTraceItem(found, { autoLoadSlice: true });
    return;
  }

  // Fallback synthetic item when trace is older than recent 30 (exit_code is unknown)
  selectTraceItem(
    {
      trace_id: traceId,
      command: "(歷史 Trace)",
      exit_code: null,
      blob_lines: null,
      headline: "從 DAG 事蹟跳轉檢視",
    },
    { autoLoadSlice: true }
  );
}

async function loadTraceSlice() {
  const traceId = state.selectedTraceId;
  if (!traceId) return;

  const rawStart = state.sliceStartLine.trim();
  const rawEnd = state.sliceEndLine.trim();
  const grep = state.sliceGrep.trim();

  let startLine;
  let endLine;
  if (rawStart) {
    const n = Number(rawStart);
    if (!Number.isInteger(n) || n < 1) {
      state.sliceError = "start_line 必須為大於等於 1 的正整數。";
      render();
      return;
    }
    startLine = n;
  }
  if (rawEnd) {
    const n = Number(rawEnd);
    if (!Number.isInteger(n) || n < 1) {
      state.sliceError = "end_line 必須為大於等於 1 的正整數。";
      render();
      return;
    }
    endLine = n;
  }
  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    state.sliceError = "end_line 必須大於或等於 start_line。";
    render();
    return;
  }

  const seq = ++state.sliceSeq;
  state.sliceLoading = true;
  state.sliceError = "";
  render();

  const ws = getEffectiveWorkspaceArg();
  const args = {
    trace_id: traceId,
    ...(startLine !== undefined ? { start_line: startLine } : {}),
    ...(endLine !== undefined ? { end_line: endLine } : {}),
    ...(grep ? { grep } : {}),
    ...(ws ? { workspace: ws } : {}),
  };

  const res = await callServerToolSafe("ora_read_trace_slice", args);
  if (seq !== state.sliceSeq) return;
  state.sliceLoading = false;

  if (!res.ok) {
    state.sliceError = res.error;
    state.sliceResult = null;
  } else {
    state.sliceResult = res.data;
    state.sliceError = "";
    if (
      state.selectedTraceItem &&
      state.selectedTraceItem.trace_id === traceId &&
      Number.isFinite(Number(res.data?.total_lines))
    ) {
      state.selectedTraceItem = {
        ...state.selectedTraceItem,
        blob_lines: Number(res.data.total_lines),
      };
    }
  }
  render();
}

// ============================================================================
// DAG SVG Bezier Edge Renderer + ResizeObserver
// ============================================================================

function disconnectDagObserver() {
  if (dagResizeObserver) {
    dagResizeObserver.disconnect();
    dagResizeObserver = null;
  }
  if (dagRedrawRaf) {
    cancelAnimationFrame(dagRedrawRaf);
    dagRedrawRaf = 0;
  }
}

function createArrowMarker(id, colorCssVar) {
  return svgEl(
    "marker",
    {
      id,
      viewBox: "0 0 10 10",
      refX: "8.5",
      refY: "5",
      markerWidth: "6",
      markerHeight: "6",
      orient: "auto-start-reverse",
    },
    svgEl("path", {
      d: "M 0 1.2 L 9 5 L 0 8.8 z",
      fill: colorCssVar,
    })
  );
}

function drawDagEdges() {
  if (!dagRenderContext) return;
  const { stageEl, svgEl: svgNode, nodeElMap, edges, nodeMap } = dagRenderContext;
  if (!stageEl.isConnected || !svgNode.isConnected) return;

  const stageRect = stageEl.getBoundingClientRect();
  if (stageRect.width === 0 && stageRect.height === 0) return;

  const width = Math.max(Math.ceil(stageEl.scrollWidth), Math.ceil(stageRect.width));
  const height = Math.max(Math.ceil(stageEl.scrollHeight), Math.ceil(stageRect.height));

  svgNode.setAttribute("width", String(width));
  svgNode.setAttribute("height", String(height));
  svgNode.setAttribute("viewBox", `0 0 ${width} ${height}`);

  const defs = svgEl(
    "defs",
    null,
    createArrowMarker("ora-arrow-default", "var(--ora-border-primary)"),
    createArrowMarker("ora-arrow-satisfied", "var(--ora-success)"),
    createArrowMarker("ora-arrow-blocked", "var(--ora-danger)")
  );

  const group = svgEl("g");

  for (const edge of edges) {
    const fromId = edge?.from ?? edge?.source;
    const toId = edge?.to ?? edge?.target;
    if (!fromId || !toId) continue;

    const fromEl = nodeElMap.get(fromId);
    const toEl = nodeElMap.get(toId);
    if (!fromEl || !toEl) continue;

    const fromRect = fromEl.getBoundingClientRect();
    const toRect = toEl.getBoundingClientRect();

    const fromNode = nodeMap.get(fromId);
    const toNode = nodeMap.get(toId);

    const isSatisfied = fromNode?.status === "done";
    const isBlocked =
      toNode?.status === "blocked" || Boolean(toNode?.require_human_hint);

    let edgeClass = "dag-edge-path";
    let markerId = "ora-arrow-default";
    if (isBlocked) {
      edgeClass += " is-blocked";
      markerId = "ora-arrow-blocked";
    } else if (isSatisfied) {
      edgeClass += " is-satisfied";
      markerId = "ora-arrow-satisfied";
    }

    let d;
    if (fromRect.right <= toRect.left + 4) {
      const x1 = fromRect.right - stageRect.left;
      const y1 = fromRect.top + fromRect.height / 2 - stageRect.top;
      const x2 = toRect.left - stageRect.left - 3;
      const y2 = toRect.top + toRect.height / 2 - stageRect.top;
      const dx = Math.max(22, Math.min(90, Math.abs(x2 - x1) * 0.48));
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    } else {
      // Fallback vertical/same-layer curve
      const x1 = fromRect.left + fromRect.width / 2 - stageRect.left;
      const y1 = fromRect.bottom - stageRect.top;
      const x2 = toRect.left + toRect.width / 2 - stageRect.left;
      const y2 = toRect.top - stageRect.top - 3;
      const dy = Math.max(18, Math.abs(y2 - y1) * 0.45);
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${(y1 + dy).toFixed(1)}, ${x2.toFixed(1)} ${(y2 - dy).toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    }

    group.appendChild(
      svgEl("path", {
        d,
        class: edgeClass,
        "marker-end": `url(#${markerId})`,
      })
    );
  }

  svgNode.replaceChildren(defs, group);
}

function scheduleDagEdgeRedraw() {
  if (dagRedrawRaf) cancelAnimationFrame(dagRedrawRaf);
  dagRedrawRaf = requestAnimationFrame(() => {
    dagRedrawRaf = 0;
    drawDagEdges();
  });
}

function bindDagObserver(stageEl, layersEl) {
  disconnectDagObserver();
  if (typeof ResizeObserver === "function") {
    dagResizeObserver = new ResizeObserver(() => {
      scheduleDagEdgeRedraw();
    });
    dagResizeObserver.observe(stageEl);
    if (layersEl) dagResizeObserver.observe(layersEl);
  }
  scheduleDagEdgeRedraw();
}

// ============================================================================
// UI Section Builders
// ============================================================================

function renderBadge(text, statusKey = "") {
  const safeKey = sanitizeStatusClass(statusKey);
  const cls = safeKey ? `ora-badge status-${safeKey}` : "ora-badge";
  return el("span", { className: cls, text });
}

function renderExitCodeBadge(item) {
  if (item.exit_code === null || item.exit_code === undefined) {
    return renderBadge("exit ?", item.is_error ? "error" : "pending");
  }
  return renderBadge(
    `exit ${item.exit_code}`,
    item.is_error || item.exit_code !== 0 ? "error" : "done"
  );
}

function renderHeader() {
  const snap = state.snapshot;
  const wsName =
    snap?.workspace_name ||
    (state.workspaceArg ? state.workspaceArg.split(/[\\/]/).filter(Boolean).pop() : "") ||
    "未偵測工作區";

  const dagStats = snap?.dag?.stats || {};
  const staleCount = Array.isArray(snap?.feature_graph?.stale_anchors)
    ? snap.feature_graph.stale_anchors.length
    : 0;
  const blockedCount = Number(dagStats.blocked ?? 0);
  const traceErrCount = Number(snap?.traces?.error_count ?? 0);

  let statusText = "等待載入快照...";
  if (state.connectionError) {
    statusText = `獨立預覽模式（${state.connectionError}）`;
  } else if (state.loadingSnapshot || state.awaitingHostResult) {
    statusText = "正在同步控制面板快照...";
  } else if (snap) {
    const parts = [];
    if (snap.has_workspace && !snap.ora_initialized) {
      parts.push("此工作區尚未初始化 .agents/");
    } else {
      parts.push(`DAG: ${snap.dag?.status || "empty"}`);
      parts.push(`Graph: ${snap.code_graph?.status || "missing"}`);
      parts.push(`Traces: ${formatNumber(snap.traces?.total_records ?? 0)}`);
    }
    if (snap.generated_at) {
      parts.push(`更新 ${formatTimestamp(snap.generated_at)}`);
    }
    statusText = parts.join(" · ");
  } else if (!state.connected && state.connecting) {
    statusText = "正在與主機建立 MCP App 連線...";
  }

  const refreshBtn = el("button", {
    type: "button",
    className: "ora-btn",
    disabled: state.loadingSnapshot || !state.connected,
    text: state.loadingSnapshot ? "刷新中..." : "Refresh",
    onClick: () => {
      void refreshSnapshot({ silentSuccess: false });
    },
  });

  const makeTabBtn = (tabId, label, badgeCount, isAlert = false) => {
    const selected = state.activeTab === tabId;
    const countNode =
      badgeCount !== null && badgeCount !== undefined
        ? el("span", {
            className: isAlert ? "ora-tab-count is-alert" : "ora-tab-count",
            text: String(badgeCount),
          })
        : null;
    return el(
      "button",
      {
        type: "button",
        role: "tab",
        id: `tab-${tabId}`,
        className: "ora-tab-btn",
        "aria-selected": selected ? "true" : "false",
        "aria-controls": `panel-${tabId}`,
        onClick: () => {
          if (state.activeTab === tabId) return;
          state.activeTab = tabId;
          render();
          if (tabId === "dag") {
            scheduleDagEdgeRedraw();
          }
        },
      },
      label,
      countNode
    );
  };

function renderOraLogoSvg() {
  return svgEl(
    "svg",
    {
      viewBox: "0 0 128 128",
      width: "26",
      height: "26",
      fill: "none",
      "aria-hidden": "true",
    },
    svgEl(
      "defs",
      null,
      svgEl(
        "linearGradient",
        { id: "ora-h-bg", x1: "12", y1: "12", x2: "116", y2: "116", gradientUnits: "userSpaceOnUse" },
        svgEl("stop", { offset: "0%", "stop-color": "#7c3aed" }),
        svgEl("stop", { offset: "52%", "stop-color": "#2563eb" }),
        svgEl("stop", { offset: "100%", "stop-color": "#06b6d4" })
      ),
      svgEl(
        "linearGradient",
        { id: "ora-h-core", x1: "22", y1: "22", x2: "106", y2: "106", gradientUnits: "userSpaceOnUse" },
        svgEl("stop", { offset: "0%", "stop-color": "#0b1120" }),
        svgEl("stop", { offset: "100%", "stop-color": "#172038" })
      ),
      svgEl(
        "linearGradient",
        { id: "ora-h-ring", x1: "34", y1: "34", x2: "94", y2: "94", gradientUnits: "userSpaceOnUse" },
        svgEl("stop", { offset: "0%", "stop-color": "#c084fc" }),
        svgEl("stop", { offset: "50%", "stop-color": "#38bdf8" }),
        svgEl("stop", { offset: "100%", "stop-color": "#34d399" })
      )
    ),
    svgEl("rect", { x: "6", y: "6", width: "116", height: "116", rx: "28", fill: "url(#ora-h-bg)" }),
    svgEl("rect", {
      x: "16",
      y: "16",
      width: "96",
      height: "96",
      rx: "20",
      fill: "url(#ora-h-core)",
      stroke: "#ffffff",
      "stroke-opacity": "0.18",
      "stroke-width": "2",
    }),
    svgEl("circle", { cx: "64", cy: "64", r: "27", stroke: "url(#ora-h-ring)", "stroke-width": "8" }),
    svgEl("path", { d: "M37 64 H60", stroke: "#7dd3fc", "stroke-width": "5", "stroke-linecap": "round" }),
    svgEl("path", { d: "M60 64 C68 64, 71 45, 83 45", stroke: "#34d399", "stroke-width": "5", "stroke-linecap": "round" }),
    svgEl("path", { d: "M60 64 C68 64, 71 83, 83 83", stroke: "#fbbf24", "stroke-width": "5", "stroke-linecap": "round" }),
    svgEl("circle", { cx: "37", cy: "64", r: "8", fill: "#38bdf8", stroke: "#0b1120", "stroke-width": "3" }),
    svgEl("circle", { cx: "60", cy: "64", r: "6", fill: "#ffffff", stroke: "#0b1120", "stroke-width": "2.5" }),
    svgEl("circle", { cx: "83", cy: "45", r: "8", fill: "#34d399", stroke: "#0b1120", "stroke-width": "3" }),
    svgEl("circle", { cx: "83", cy: "83", r: "8", fill: "#fbbf24", stroke: "#0b1120", "stroke-width": "3" })
  );
}

  return el(
    "header",
    { className: "ora-header" },
    el(
      "div",
      { className: "ora-header-top" },
      el(
        "div",
        { className: "ora-brand" },
        el("div", { className: "ora-logo", "aria-hidden": "true" }, renderOraLogoSvg()),
        el(
          "div",
          { className: "ora-title-group" },
          el(
            "div",
            { className: "ora-title-row" },
            el("h1", { className: "ora-title", text: "Ora Control Panel" }),
            el("span", {
              className: "ora-workspace-pill",
              title: snap?.workspace || state.workspaceArg || wsName,
              text: wsName,
            })
          ),
          el("div", { className: "ora-status-summary", text: statusText })
        )
      ),
      el("div", { className: "ora-header-actions" }, refreshBtn)
    ),
    el(
      "nav",
      { className: "ora-tabs", role: "tablist", "aria-label": "Ora 控制頁籤" },
      makeTabBtn(
        "dag",
        "DAG Autopilot",
        blockedCount > 0 ? `!${blockedCount}` : snap?.dag?.nodes?.length ?? null,
        blockedCount > 0
      ),
      makeTabBtn(
        "graph",
        "雙圖譜檢視",
        staleCount > 0 ? `!${staleCount}` : snap?.feature_graph?.total ?? null,
        staleCount > 0
      ),
      makeTabBtn(
        "traces",
        "Trace 檢視",
        traceErrCount > 0 ? `!${traceErrCount}` : snap?.traces?.recent_count ?? null,
        traceErrCount > 0
      )
    )
  );
}

function renderBanners() {
  const nodes = [];

  if (state.banner?.text) {
    const kind = state.banner.kind || "info";
    nodes.push(
      el(
        "div",
        { className: `ora-banner is-${kind}`, role: kind === "error" ? "alert" : "status" },
        el("div", { className: "ora-banner-text", text: state.banner.text }),
        el("button", {
          type: "button",
          className: "ora-btn ora-btn-ghost ora-btn-sm",
          "aria-label": "關閉通知",
          text: "×",
          onClick: () => {
            state.banner = null;
            render();
          },
        })
      )
    );
  }

  const snapWarnings = Array.isArray(state.snapshot?.warnings) ? state.snapshot.warnings : [];
  if (snapWarnings.length > 0) {
    nodes.push(
      el(
        "div",
        { className: "ora-banner is-warning", role: "status" },
        el("div", {
          className: "ora-banner-text",
          text: `快照警示：${snapWarnings.join(" ｜ ")}`,
        })
      )
    );
  }

  return nodes;
}

// ============================================================================
// Tab 1: DAG Autopilot
// ============================================================================

function computeFallbackLayers(nodes) {
  const byId = new Map();
  for (const n of nodes) {
    if (n?.id) byId.set(n.id, n);
  }
  const memo = new Map();
  const visiting = new Set();

  function getLayer(id) {
    if (memo.has(id)) return memo.get(id);
    const n = byId.get(id);
    if (!n) return 0;
    if (typeof n.layer === "number" && Number.isFinite(n.layer) && n.layer >= 0) {
      const fixed = Math.trunc(n.layer);
      memo.set(id, fixed);
      return fixed;
    }
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const prereqs = Array.isArray(n.prereqs) ? n.prereqs : [];
    let maxP = -1;
    for (const p of prereqs) {
      if (byId.has(p) && p !== id) {
        const pl = getLayer(p);
        if (pl > maxP) maxP = pl;
      }
    }
    visiting.delete(id);
    const layer = maxP + 1;
    memo.set(id, layer);
    return layer;
  }

  for (const n of nodes) {
    if (n?.id) getLayer(n.id);
  }
  return memo;
}

function renderDagNodeCard(node) {
  const status = String(node.status || "pending");
  const needsHint =
    status === "blocked" || Boolean(node.require_human_hint || node.needs_human_hint);
  const scopeFiles = Array.isArray(node.scope_files) ? node.scope_files : [];
  const hints = Array.isArray(node.hints) ? node.hints : [];
  const failures = Number(node.failures ?? 0);

  const cardChildren = [
    el(
      "div",
      { className: "dag-node-top" },
      el("span", { className: "dag-node-id", title: node.id, text: node.id }),
      renderBadge(status, status)
    ),
    el("div", { className: "dag-node-title", text: node.title || node.id }),
  ];

  // Metadata row (failures / attempts / prereqs)
  const metaParts = [];
  if (failures > 0) {
    metaParts.push(
      el("span", {
        className: "ora-badge status-failed",
        text: `failures: ${failures}`,
      })
    );
  }
  if (node.blocked_reason) {
    metaParts.push(el("span", { className: "ora-muted", text: node.blocked_reason }));
  }
  if (node.last_trace_id) {
    metaParts.push(
      el("button", {
        type: "button",
        className: "ora-chip ora-chip-btn",
        title: `檢視 Trace ${node.last_trace_id}`,
        text: `trace: ${node.last_trace_id.slice(-10)}`,
        onClick: () => jumpToTraceById(node.last_trace_id),
      })
    );
  }
  if (metaParts.length > 0) {
    cardChildren.push(el("div", { className: "dag-node-meta-row" }, ...metaParts));
  }

  // Scope files
  if (scopeFiles.length > 0) {
    cardChildren.push(
      el(
        "div",
        { className: "ora-chip-list" },
        ...scopeFiles.map((f) =>
          el("span", { className: "ora-chip", title: f, text: f })
        )
      )
    );
  }

  // Last error
  if (typeof node.last_error === "string" && node.last_error.trim()) {
    cardChildren.push(
      el("div", { className: "dag-node-error", text: node.last_error.trim() })
    );
  }

  // Existing hints
  if (hints.length > 0) {
    cardChildren.push(
      el(
        "div",
        { className: "dag-node-hints" },
        el("strong", { text: `Human Hints (${hints.length})` }),
        ...hints.map((h) => el("div", { text: `• ${h}` }))
      )
    );
  }

  // Built-in Human Hint unlock form for blocked / require_human_hint nodes
  if (needsHint) {
    const isSubmitting = state.hintSubmitting.has(node.id);
    const draftVal = state.hintDrafts.get(node.id) ?? "";

    const textarea = el("textarea", {
      className: "ora-textarea",
      rows: "2",
      placeholder: "輸入指引或排除方向以解鎖此節點...",
      value: draftVal,
      disabled: isSubmitting,
      "data-focus-key": `hint:${node.id}`,
      "aria-label": `為節點 ${node.id} 輸入 Human Hint`,
      onInput: (ev) => {
        state.hintDrafts.set(node.id, ev.target.value);
      },
    });

    const form = el(
      "form",
      {
        className: "dag-hint-form",
        onSubmit: (ev) => {
          ev.preventDefault();
          void submitHumanHint(node.id);
        },
      },
      el("div", {
        className: "dag-hint-form-label",
        text: "需要人工介入（送出 Human Hint 解鎖）",
      }),
      textarea,
      el(
        "div",
        { className: "dag-hint-form-actions" },
        el("button", {
          type: "submit",
          className: "ora-btn ora-btn-primary ora-btn-sm",
          disabled: isSubmitting || !state.connected,
          text: isSubmitting ? "送出中..." : "送出 Hint 解鎖",
        })
      )
    );

    cardChildren.push(form);
  }

  return el(
    "article",
    {
      className: `dag-node-card status-${sanitizeStatusClass(status) || "pending"}`,
      "data-node-id": node.id,
    },
    ...cardChildren
  );
}

function renderDagTab() {
  const snap = state.snapshot;
  const dag = snap?.dag || {};
  const stats = dag.stats || {};
  const nodes = Array.isArray(dag.nodes) ? dag.nodes : [];
  const rawEdges = Array.isArray(dag.edges) ? dag.edges : [];
  const recentFacts = Array.isArray(dag.recent_facts) ? dag.recent_facts : [];

  const doneCount = Number(stats.done ?? 0);
  const totalCount = Number(stats.total ?? nodes.length);
  const skippedCount = Number(stats.skipped ?? 0);
  const readyCount = Number(stats.ready ?? 0);
  const blockedCount = Number(stats.blocked ?? 0);
  const savedTokens = Number(snap?.traces?.cumulative_saved_tokens_est ?? 0);

  // KPI Summary Bar
  const kpiBar = el(
    "section",
    { className: "ora-kpi-grid", "aria-label": "DAG 摘要指標" },
    el(
      "div",
      { className: doneCount > 0 && doneCount === totalCount ? "ora-kpi-card is-success" : "ora-kpi-card" },
      el("div", { className: "ora-kpi-label", text: "Verified / Total" }),
      el("div", { className: "ora-kpi-value", text: `${doneCount} / ${totalCount}` }),
      el("div", {
        className: "ora-kpi-sub",
        text: skippedCount > 0 ? `已略過 ${skippedCount}` : totalCount > 0 ? `完成率 ${Math.round((doneCount / totalCount) * 100)}%` : "尚未建立計畫",
      })
    ),
    el(
      "div",
      { className: readyCount > 0 ? "ora-kpi-card is-info" : "ora-kpi-card" },
      el("div", { className: "ora-kpi-label", text: "Ready" }),
      el("div", { className: "ora-kpi-value", text: formatNumber(readyCount) }),
      el("div", { className: "ora-kpi-sub", text: `待執行 ${Number(stats.pending ?? 0)}` })
    ),
    el(
      "div",
      { className: blockedCount > 0 ? "ora-kpi-card is-danger" : "ora-kpi-card" },
      el("div", { className: "ora-kpi-label", text: "Blocked" }),
      el("div", { className: "ora-kpi-value", text: formatNumber(blockedCount) }),
      el("div", {
        className: "ora-kpi-sub",
        text:
          Number(stats.needs_human_hint ?? 0) > 0
            ? `需 Human Hint: ${stats.needs_human_hint}`
            : "無阻塞節點",
      })
    ),
    el(
      "div",
      { className: savedTokens > 0 ? "ora-kpi-card is-success" : "ora-kpi-card" },
      el("div", { className: "ora-kpi-label", text: "Saved Tokens" }),
      el("div", { className: "ora-kpi-value", text: formatNumber(savedTokens) }),
      el("div", {
        className: "ora-kpi-sub",
        text: `累計 ${formatNumber(snap?.traces?.total_records ?? 0)} 筆 Traces`,
      })
    )
  );

  // Topological Canvas Section
  let topoBody;
  dagRenderContext = null;

  if (!snap) {
    topoBody = el("div", {
      className: "ora-empty",
      text: state.loadingSnapshot ? "正在載入 DAG 拓撲快照..." : "尚未載入快照，請點擊上方 Refresh 取得資料。",
    });
  } else if (nodes.length === 0) {
    topoBody = el("div", {
      className: "ora-empty",
      text: "目前尚無進行中的 DAG 探索計畫。使用 ora_plan_dag 建立意圖拓撲後即可於此監控進度。",
    });
  } else {
    const layerMap = computeFallbackLayers(nodes);
    const columns = new Map(); // layer -> node[]
    const nodeMap = new Map();
    for (const node of nodes) {
      nodeMap.set(node.id, node);
      const layer = layerMap.get(node.id) ?? 0;
      if (!columns.has(layer)) columns.set(layer, []);
      columns.get(layer).push(node);
    }

    // Derive edges if snapshot omitted explicit edges
    const edges =
      rawEdges.length > 0
        ? rawEdges
        : nodes.flatMap((n) =>
            (Array.isArray(n.prereqs) ? n.prereqs : [])
              .filter((p) => nodeMap.has(p) && p !== n.id)
              .map((p) => ({ from: p, to: n.id }))
          );

    const sortedLayerKeys = [...columns.keys()].sort((a, b) => a - b);
    const nodeElMap = new Map();

    const layerCols = sortedLayerKeys.map((layerIdx) => {
      const colNodes = columns.get(layerIdx) || [];
      const cards = colNodes.map((n) => {
        const card = renderDagNodeCard(n);
        nodeElMap.set(n.id, card);
        return card;
      });
      return el(
        "div",
        { className: "dag-layer-col" },
        el(
          "div",
          { className: "dag-layer-head" },
          el("span", { text: `Layer ${layerIdx}` }),
          el("span", { text: `${colNodes.length}` })
        ),
        ...cards
      );
    });

    const svgNode = svgEl("svg", {
      class: "dag-edges-svg",
      "aria-hidden": "true",
    });
    const layersEl = el("div", { className: "dag-layers" }, ...layerCols);
    const stageEl = el("div", { className: "dag-stage" }, svgNode, layersEl);
    topoBody = el("div", { className: "dag-canvas-scroll" }, stageEl);

    dagRenderContext = { stageEl, svgEl: svgNode, nodeElMap, edges, nodeMap };
  }

  const planMeta =
    dag.plan_id || dag.goal
      ? el(
          "div",
          { className: "dag-plan-meta" },
          el(
            "div",
            { className: "ora-section-header" },
            el(
              "h2",
              { className: "ora-section-title" },
              dag.title || "DAG 拓撲看板",
              dag.plan_id ? renderBadge(dag.plan_id) : null,
              renderBadge(dag.status || "empty", dag.status || "empty")
            ),
            dag.updated_at
              ? el("span", {
                  className: "ora-section-meta",
                  text: `更新於 ${formatTimestamp(dag.updated_at)}`,
                })
              : null
          ),
          dag.goal ? el("div", { className: "dag-plan-goal", text: dag.goal }) : null
        )
      : el(
          "div",
          { className: "ora-section-header" },
          el("h2", { className: "ora-section-title", text: "DAG 拓撲看板" }),
          renderBadge(dag.status || "empty", dag.status || "empty")
        );

  const topoSection = el("section", { className: "ora-card" }, planMeta, topoBody);

  // Recent Facts Section
  const factsBody =
    recentFacts.length === 0
      ? el("div", { className: "ora-empty", text: "尚無已驗證或失敗的事蹟紀錄。" })
      : el(
          "div",
          { className: "ora-list" },
          ...recentFacts.map((f) => {
            const traceId = f.trace_id || f.evidence_trace_id || "";
            return el(
              "div",
              { className: "ora-fact-row" },
              el(
                "div",
                { className: "ora-fact-top" },
                el(
                  "div",
                  { className: "ora-fact-left" },
                  renderBadge(f.status || "verified", f.status || "verified"),
                  el("span", { className: "ora-mono", text: f.intent_id || "(general)" }),
                  traceId
                    ? el("button", {
                        type: "button",
                        className: "ora-chip ora-chip-btn",
                        text: `Trace ${traceId}`,
                        onClick: () => jumpToTraceById(traceId),
                      })
                    : null
                ),
                f.timestamp
                  ? el("span", {
                      className: "ora-muted ora-mono",
                      text: formatTimestamp(f.timestamp),
                    })
                  : null
              ),
              el("div", { className: "ora-fact-summary", text: f.summary || "" }),
              f.hint
                ? el("div", { className: "ora-muted", text: `Hint: ${f.hint}` })
                : null
            );
          })
        );

  const factsSection = el(
    "section",
    { className: "ora-card" },
    el(
      "div",
      { className: "ora-section-header" },
      el("h2", { className: "ora-section-title", text: "最近事蹟（Recent Facts）" }),
      el("span", { className: "ora-section-meta", text: `顯示最近 ${recentFacts.length} 筆` })
    ),
    factsBody
  );

  return el(
    "div",
    {
      id: "panel-dag",
      role: "tabpanel",
      "aria-labelledby": "tab-dag",
      className: "ora-tab-panel",
      hidden: state.activeTab !== "dag",
    },
    kpiBar,
    topoSection,
    factsSection
  );
}

// ============================================================================
// Tab 2: Dual Graph Viewer
// ============================================================================

function renderCodeNodeItem(item, { showEdge = false } = {}) {
  const loc = item.file
    ? `${item.file}${item.start_line ? `:${item.start_line}${item.end_line && item.end_line !== item.start_line ? `-${item.end_line}` : ""}` : ""}`
    : "";

  return el(
    "div",
    { className: "graph-node-item" },
    el(
      "div",
      { className: "graph-node-head" },
      item.type ? renderBadge(item.type) : null,
      showEdge && item.edge ? renderBadge(`${item.edge}${item.hop ? ` · h${item.hop}` : ""}`, "ready") : null,
      el("button", {
        type: "button",
        className: "graph-node-name-btn",
        title: `以 ${item.id || item.name} 重新查詢上下文`,
        text: item.name || item.id || "(unknown)",
        onClick: () => {
          void runContextQuery(item.id || item.name, state.queryHops);
        },
      })
    ),
    loc ? el("div", { className: "ora-muted ora-mono", text: loc }) : null,
    item.via ? el("div", { className: "ora-muted ora-mono", text: `via: ${item.via}` }) : null
  );
}

function renderFeatureRuleItem(entry) {
  if (typeof entry === "string") {
    return el("li", { text: entry });
  }
  if (!isPlainObject(entry)) return null;
  return el(
    "li",
    null,
    entry.feature_id ? renderBadge(entry.feature_id, entry.status || "active") : null,
    entry.feature_id ? " " : "",
    entry.text || entry.title || ""
  );
}

function renderQueryResults() {
  if (state.queryLoading) {
    return el("div", { className: "ora-empty", text: `正在查詢「${state.queryTarget}」的 k-hop 上下文...` });
  }
  if (!state.queryResult) {
    return el("div", {
      className: "ora-empty",
      text: "輸入符號、檔案路徑或點擊下方 Feature Anchor，以查詢 Callers / Callees 與綁定約束。",
    });
  }

  const r = state.queryResult;
  const matched = Array.isArray(r.matched_nodes) ? r.matched_nodes : [];
  const callers = Array.isArray(r.callers) ? r.callers : [];
  const callees = Array.isArray(r.callees) ? r.callees : [];
  const invariants = Array.isArray(r.invariants) ? r.invariants : [];
  const rejected = Array.isArray(r.rejected_alternatives) ? r.rejected_alternatives : [];

  const metaBadges = [];
  if (r.auto_synced) metaBadges.push(renderBadge("auto_synced", "ready"));
  if (r.truncated) metaBadges.push(renderBadge("token_budget_truncated", "pending"));

  const matchedPanel = el(
    "div",
    { className: "graph-subpanel graph-subpanel-full" },
    el(
      "div",
      { className: "graph-subpanel-title" },
      el("span", { text: `Matched Nodes (${matched.length}) — ${state.queryLastTarget}` }),
      el("div", { className: "ora-chip-list" }, ...metaBadges)
    ),
    matched.length === 0
      ? el("div", { className: "ora-muted", text: "查無符合節點。" })
      : el("div", { className: "ora-list" }, ...matched.map((n) => renderCodeNodeItem(n)))
  );

  const callersPanel = el(
    "div",
    { className: "graph-subpanel" },
    el(
      "div",
      { className: "graph-subpanel-title" },
      el("span", { text: `Callers (${callers.length})` })
    ),
    callers.length === 0
      ? el("div", { className: "ora-muted", text: "無上游呼叫者。" })
      : el(
          "div",
          { className: "ora-list" },
          ...callers.map((n) => renderCodeNodeItem(n, { showEdge: true }))
        )
  );

  const calleesPanel = el(
    "div",
    { className: "graph-subpanel" },
    el(
      "div",
      { className: "graph-subpanel-title" },
      el("span", { text: `Callees (${callees.length})` })
    ),
    callees.length === 0
      ? el("div", { className: "ora-muted", text: "無下游依賴。" })
      : el(
          "div",
          { className: "ora-list" },
          ...callees.map((n) => renderCodeNodeItem(n, { showEdge: true }))
        )
  );

  const invariantsPanel = el(
    "div",
    { className: "graph-subpanel" },
    el(
      "div",
      { className: "graph-subpanel-title" },
      el("span", { text: `Bound Invariants (${invariants.length})` })
    ),
    invariants.length === 0
      ? el("div", { className: "ora-muted", text: "此範圍未綁定不變量。" })
      : el("ul", { className: "feature-sublist" }, ...invariants.map(renderFeatureRuleItem))
  );

  const rejectedPanel = el(
    "div",
    { className: "graph-subpanel" },
    el(
      "div",
      { className: "graph-subpanel-title" },
      el("span", { text: `Rejected Alternatives (${rejected.length})` })
    ),
    rejected.length === 0
      ? el("div", { className: "ora-muted", text: "此範圍未記錄淘汰方案。" })
      : el("ul", { className: "feature-sublist" }, ...rejected.map(renderFeatureRuleItem))
  );

  return el(
    "div",
    { className: "graph-result-grid" },
    matchedPanel,
    callersPanel,
    calleesPanel,
    invariantsPanel,
    rejectedPanel
  );
}

function renderGraphTab() {
  const snap = state.snapshot;
  const cg = snap?.code_graph || {};
  const cgStats = cg.stats || {};
  const fg = snap?.feature_graph || {};
  const features = Array.isArray(fg.features) ? fg.features : [];
  const staleAnchors = Array.isArray(fg.stale_anchors) ? fg.stale_anchors : [];

  const cgStatus = String(cg.status || "missing");

  // 1. Code Graph Stats Card + Incremental Sync Button
  const codeGraphCard = el(
    "section",
    { className: "ora-card" },
    el(
      "div",
      { className: "ora-section-header" },
      el(
        "h2",
        { className: "ora-section-title" },
        "Code Graph 狀態",
        renderBadge(cgStatus, cgStatus)
      ),
      el("button", {
        type: "button",
        className: "ora-btn ora-btn-primary",
        disabled: state.syncingGraph || !state.connected,
        text: state.syncingGraph ? "同步中..." : "同步代碼圖",
        onClick: () => {
          void syncCodeGraph();
        },
      })
    ),
    el(
      "div",
      { className: "graph-stats-grid" },
      el(
        "div",
        { className: "graph-stat-pill" },
        el("span", { className: "ora-kpi-label", text: "Files" }),
        el("span", { className: "ora-kpi-value", text: formatNumber(cgStats.files ?? 0) })
      ),
      el(
        "div",
        { className: "graph-stat-pill" },
        el("span", { className: "ora-kpi-label", text: "Nodes" }),
        el("span", { className: "ora-kpi-value", text: formatNumber(cgStats.nodes ?? 0) })
      ),
      el(
        "div",
        { className: "graph-stat-pill" },
        el("span", { className: "ora-kpi-label", text: "Edges" }),
        el("span", { className: "ora-kpi-value", text: formatNumber(cgStats.edges ?? 0) })
      ),
      el(
        "div",
        { className: "graph-stat-pill" },
        el("span", { className: "ora-kpi-label", text: "Status" }),
        el("span", { className: "ora-kpi-value", text: cgStatus })
      )
    ),
    state.syncSummary
      ? el("div", { className: "ora-muted", text: `最新同步：${state.syncSummary}` })
      : cg.generated_at
        ? el("div", {
            className: "ora-muted",
            text: `產生時間：${formatTimestamp(cg.generated_at)}${cg.generator ? ` · ${cg.generator}` : ""}`,
          })
        : null
  );

  // 2. Symbol / File Context Query Form (ora_query_context)
  const targetInput = el("input", {
    type: "text",
    className: "ora-input ora-input-grow",
    placeholder: "符號名、檔案路徑或 node ID（如 buildPanelSnapshot）",
    value: state.queryTarget,
    "data-focus-key": "graph-query-target",
    "aria-label": "查詢目標符號或檔案",
    onInput: (ev) => {
      state.queryTarget = ev.target.value;
    },
  });

  const hopsSelect = el(
    "select",
    {
      className: "ora-select",
      "data-focus-key": "graph-query-hops",
      "aria-label": "展開跳數",
      onChange: (ev) => {
        state.queryHops = Number(ev.target.value) === 2 ? 2 : 1;
      },
    },
    el("option", { value: "1", selected: state.queryHops === 1, text: "1 hop" }),
    el("option", { value: "2", selected: state.queryHops === 2, text: "2 hops" })
  );
  hopsSelect.value = String(state.queryHops);

  const queryForm = el(
    "form",
    {
      className: "ora-form-row",
      onSubmit: (ev) => {
        ev.preventDefault();
        void runContextQuery();
      },
    },
    targetInput,
    hopsSelect,
    el("button", {
      type: "submit",
      className: "ora-btn ora-btn-primary",
      disabled: state.queryLoading || !state.connected,
      text: state.queryLoading ? "查詢中..." : "查詢上下文",
    })
  );

  const queryCard = el(
    "section",
    { className: "ora-card" },
    el(
      "div",
      { className: "ora-section-header" },
      el("h2", { className: "ora-section-title", text: "符號／檔案 k-hop 查詢" }),
      el("span", { className: "ora-section-meta", text: "含綁定 Feature Invariants" })
    ),
    queryForm,
    renderQueryResults()
  );

  // 3. Stale Anchors Alert List
  const staleSection = el(
    "section",
    { className: "ora-card" },
    el(
      "div",
      { className: "ora-section-header" },
      el(
        "h2",
        { className: "ora-section-title" },
        "過期錨點告警（Stale Anchors）",
        renderBadge(
          String(staleAnchors.length),
          staleAnchors.length > 0 ? "blocked" : "done"
        )
      )
    ),
    staleAnchors.length === 0
      ? el("div", { className: "ora-empty", text: "所有 Feature 錨點皆有效，無過期告警。" })
      : el(
          "div",
          { className: "ora-list" },
          ...staleAnchors.map((item) =>
            el(
              "div",
              { className: "stale-item" },
              el(
                "div",
                { className: "ora-fact-top" },
                el(
                  "div",
                  { className: "ora-fact-left" },
                  renderBadge(item.feature_id || "feature", item.status || "active"),
                  el("span", { className: "ora-mono", text: item.anchor || "" })
                ),
                renderBadge(item.reason || "stale", "pending")
              ),
              item.title
                ? el("div", { className: "ora-muted", text: item.title })
                : null,
              item.hint
                ? el("div", { className: "ora-fact-summary", text: `建議：${item.hint}` })
                : null
            )
          )
        )
  );

  // 4. Persistent Feature Graph List
  const featureSection = el(
    "section",
    { className: "ora-card" },
    el(
      "div",
      { className: "ora-section-header" },
      el("h2", { className: "ora-section-title", text: "Feature Decision Graph" }),
      el("span", {
        className: "ora-section-meta",
        text: `總計 ${features.length}（active ${fg.active_count ?? 0} · planned ${fg.planned_count ?? 0} · deprecated ${fg.deprecated_count ?? 0}）`,
      })
    ),
    features.length === 0
      ? el("div", {
          className: "ora-empty",
          text: "尚未建立任何 Feature 決策節點。可透過 ora_upsert_feature 記錄架構不變量與淘汰方案。",
        })
      : el(
          "div",
          { className: "ora-list" },
          ...features.map((feat) => {
            const invList = Array.isArray(feat.invariants) ? feat.invariants : [];
            const rejList = Array.isArray(feat.rejected_alternatives)
              ? feat.rejected_alternatives
              : [];
            const anchors = Array.isArray(feat.code_graph_anchors)
              ? feat.code_graph_anchors
              : [];

            return el(
              "article",
              { className: "feature-card" },
              el(
                "div",
                { className: "ora-fact-top" },
                el(
                  "div",
                  { className: "ora-fact-left" },
                  el("strong", { text: feat.title || feat.feature_id }),
                  el("span", { className: "ora-chip", text: feat.feature_id })
                ),
                renderBadge(feat.status || "active", feat.status || "active")
              ),
              feat.spec_ref
                ? el("div", { className: "ora-muted ora-mono", text: `spec: ${feat.spec_ref}` })
                : null,
              invList.length > 0
                ? el(
                    "div",
                    null,
                    el("div", { className: "ora-kpi-label", text: "Invariants" }),
                    el(
                      "ul",
                      { className: "feature-sublist" },
                      ...invList.map((txt) => el("li", { text: txt }))
                    )
                  )
                : null,
              rejList.length > 0
                ? el(
                    "div",
                    null,
                    el("div", { className: "ora-kpi-label", text: "Rejected Alternatives" }),
                    el(
                      "ul",
                      { className: "feature-sublist" },
                      ...rejList.map((txt) => el("li", { text: txt }))
                    )
                  )
                : null,
              anchors.length > 0
                ? el(
                    "div",
                    { className: "ora-chip-list" },
                    ...anchors.map((anc) =>
                      el("button", {
                        type: "button",
                        className: "ora-chip ora-chip-btn",
                        title: `查詢錨點 ${anc}`,
                        text: anc,
                        onClick: () => {
                          void runContextQuery(anc, state.queryHops);
                        },
                      })
                    )
                  )
                : null
            );
          })
        )
  );

  return el(
    "div",
    {
      id: "panel-graph",
      role: "tabpanel",
      "aria-labelledby": "tab-graph",
      className: "ora-tab-panel",
      hidden: state.activeTab !== "graph",
    },
    codeGraphCard,
    queryCard,
    staleSection,
    featureSection
  );
}

// ============================================================================
// Tab 3: Trace Viewer
// ============================================================================

function renderSliceViewer() {
  const item = state.selectedTraceItem;
  if (!item) {
    return el(
      "section",
      { className: "ora-card trace-slice-panel" },
      el("h2", { className: "ora-section-title", text: "Trace 切片檢視器" }),
      el("div", {
        className: "ora-empty",
        text: "點擊左側任一 Trace 項目以展開摘要與原始日誌切片檢視。",
      })
    );
  }

  const hasBlob = item.blob_lines !== 0;
  const sigs = Array.isArray(item.error_signatures) ? item.error_signatures : [];

  const headerInfo = el(
    "div",
    { className: "ora-list" },
    el(
      "div",
      { className: "ora-section-header" },
      el(
        "h2",
        { className: "ora-section-title" },
        el("span", { className: "ora-mono", text: item.trace_id }),
        renderExitCodeBadge(item)
      ),
      el("button", {
        type: "button",
        className: "ora-btn ora-btn-ghost ora-btn-sm",
        text: "關閉",
        onClick: () => {
          state.selectedTraceId = "";
          state.selectedTraceItem = null;
          state.sliceResult = null;
          state.sliceError = "";
          render();
        },
      })
    ),
    el("div", {
      className: "ora-mono",
      text: item.command || item.tool_name || "(無指令資訊)",
    }),
    el(
      "div",
      { className: "trace-item-meta" },
      item.intent_id ? el("span", { text: `intent: ${item.intent_id}` }) : null,
      el("span", { text: `source: ${item.source}` }),
      el("span", {
        text: `blob_lines: ${item.blob_lines === null ? "未知" : item.blob_lines}`,
      }),
      item.raw_lines ? el("span", { text: `raw_lines: ${item.raw_lines}` }) : null,
      item.duration_ms ? el("span", { text: formatDuration(item.duration_ms) }) : null,
      item.timestamp ? el("span", { text: formatTimestamp(item.timestamp) }) : null
    ),
    item.headline
      ? el("div", { className: "ora-fact-summary", text: `Headline: ${item.headline}` })
      : null,
    sigs.length > 0
      ? el(
          "div",
          { className: "dag-node-error" },
          el("strong", { text: `Error Signatures (${sigs.length})` }),
          ...sigs.map((sig) => el("div", { text: `• ${sig}` }))
        )
      : null
  );

  // Hook / zero-blob friendly fallback
  if (!hasBlob) {
    let summaryFallback = null;
    if (item.summary) {
      const pretty =
        typeof item.summary === "string"
          ? item.summary
          : JSON.stringify(item.summary, null, 2);
      summaryFallback = el("pre", { className: "slice-pre", text: pretty });
    }

    return el(
      "section",
      { className: "ora-card trace-slice-panel" },
      headerInfo,
      el(
        "div",
        { className: "ora-banner is-info" },
        el("div", {
          className: "ora-banner-text",
          text: "此 Trace 無歸檔日誌檔（blob_lines = 0，通常為 Hook 輕量追蹤紀錄），已於上方顯示結構化 Headline 與錯誤指紋。",
        })
      ),
      summaryFallback
    );
  }

  // Blob Slice Controls
  const startInput = el("input", {
    type: "number",
    min: "1",
    className: "ora-input ora-input-num",
    placeholder: "start",
    value: state.sliceStartLine,
    "data-focus-key": "slice-start",
    "aria-label": "起始行號 start_line",
    onInput: (ev) => {
      state.sliceStartLine = ev.target.value;
    },
  });

  const endInput = el("input", {
    type: "number",
    min: "1",
    className: "ora-input ora-input-num",
    placeholder: "end",
    value: state.sliceEndLine,
    "data-focus-key": "slice-end",
    "aria-label": "結束行號 end_line",
    onInput: (ev) => {
      state.sliceEndLine = ev.target.value;
    },
  });

  const grepInput = el("input", {
    type: "text",
    maxlength: "200",
    className: "ora-input ora-input-grep",
    placeholder: "grep 關鍵字（選填）",
    value: state.sliceGrep,
    "data-focus-key": "slice-grep",
    "aria-label": "grep 過濾詞",
    onInput: (ev) => {
      state.sliceGrep = ev.target.value;
    },
  });

  const sliceForm = el(
    "form",
    {
      className: "trace-slice-controls",
      onSubmit: (ev) => {
        ev.preventDefault();
        void loadTraceSlice();
      },
    },
    startInput,
    endInput,
    grepInput,
    el("button", {
      type: "submit",
      className: "ora-btn ora-btn-primary",
      disabled: state.sliceLoading || !state.connected,
      text: state.sliceLoading ? "讀取中..." : "讀取切片",
    })
  );

  let sliceBody;
  if (state.sliceLoading) {
    sliceBody = el("div", { className: "ora-empty", text: "正在從歸檔日誌串流讀取切片..." });
  } else if (state.sliceError) {
    sliceBody = el(
      "div",
      { className: "ora-banner is-error", role: "alert" },
      el("div", { className: "ora-banner-text", text: state.sliceError })
    );
  } else if (state.sliceResult) {
    const sr = state.sliceResult;
    const rangeObj = isPlainObject(sr.range) ? sr.range : null;
    const rangeLabel =
      rangeObj && (rangeObj.start_line || rangeObj.end_line)
        ? `L${rangeObj.start_line}–L${rangeObj.end_line}`
        : typeof sr.range === "string"
          ? sr.range
          : "0 行";
    const metaParts = [`範圍 ${rangeLabel}`, `總行數 ${formatNumber(sr.total_lines ?? 0)}`];
    if (sr.matched_lines !== undefined) {
      metaParts.push(`符合 ${formatNumber(sr.matched_lines)} 行`);
    }
    if (sr.truncated) {
      metaParts.push("已依大小上限截斷");
    }

    const contentText = typeof sr.content === "string" ? sr.content : "";
    sliceBody = el(
      "div",
      { className: "ora-list" },
      el("div", { className: "ora-muted ora-mono", text: metaParts.join(" · ") }),
      contentText
        ? el("pre", { className: "slice-pre", text: contentText })
        : el("div", { className: "ora-empty", text: "指定範圍或 grep 條件無符合內容。" })
    );
  } else {
    sliceBody = el("div", {
      className: "ora-empty",
      text: "調整 start_line / end_line / grep 後點擊「讀取切片」。",
    });
  }

  return el(
    "section",
    { className: "ora-card trace-slice-panel" },
    headerInfo,
    sliceForm,
    sliceBody
  );
}

function renderTracesTab() {
  const snap = state.snapshot;
  const tracesSection = snap?.traces || {};
  const recentRaw = Array.isArray(tracesSection.recent) ? tracesSection.recent : [];
  const recentItems = recentRaw.map(normalizeTraceItem).filter(Boolean);

  const displayedItems = state.traceSearchActive
    ? state.traceSearchHits || []
    : recentItems;

  // 1. Summary KPI bar
  const summaryBar = el(
    "section",
    { className: "trace-kpi-grid", "aria-label": "Trace 統計摘要" },
    el(
      "div",
      { className: "ora-kpi-card" },
      el("div", { className: "ora-kpi-label", text: "Recent / Total" }),
      el("div", {
        className: "ora-kpi-value",
        text: `${recentItems.length} / ${formatNumber(tracesSection.total_records ?? recentItems.length)}`,
      }),
      el("div", { className: "ora-kpi-sub", text: "預設最近 30 筆" })
    ),
    el(
      "div",
      {
        className:
          Number(tracesSection.error_count ?? 0) > 0
            ? "ora-kpi-card is-danger"
            : "ora-kpi-card",
      },
      el("div", { className: "ora-kpi-label", text: "Errors" }),
      el("div", {
        className: "ora-kpi-value",
        text: formatNumber(tracesSection.error_count ?? 0),
      }),
      el("div", { className: "ora-kpi-sub", text: "非零退出或含錯誤" })
    ),
    el(
      "div",
      { className: "ora-kpi-card is-success" },
      el("div", { className: "ora-kpi-label", text: "Saved Tokens" }),
      el("div", {
        className: "ora-kpi-value",
        text: formatNumber(tracesSection.cumulative_saved_tokens_est ?? 0),
      }),
      el("div", { className: "ora-kpi-sub", text: "CaptureOnce 累計節省" })
    )
  );

  // 2. Bilingual BM25 Search Form
  const queryInput = el("input", {
    type: "text",
    className: "ora-input ora-input-grow",
    placeholder: "中英雙語 BM25 搜尋（錯誤碼、關鍵字、檔名）...",
    value: state.traceQuery,
    "data-focus-key": "trace-search-query",
    "aria-label": "Trace BM25 搜尋關鍵字",
    onInput: (ev) => {
      state.traceQuery = ev.target.value;
    },
  });

  const onlyErrCheckbox = el("input", {
    type: "checkbox",
    checked: state.traceOnlyErrors,
    "data-focus-key": "trace-search-only-errors",
    onChange: (ev) => {
      state.traceOnlyErrors = Boolean(ev.target.checked);
    },
  });

  const limitSelect = el(
    "select",
    {
      className: "ora-select",
      "data-focus-key": "trace-search-limit",
      "aria-label": "結果數量上限",
      onChange: (ev) => {
        state.traceLimit = Number(ev.target.value) || 10;
      },
    },
    el("option", { value: "5", text: "Top 5" }),
    el("option", { value: "10", text: "Top 10" }),
    el("option", { value: "20", text: "Top 20" })
  );
  limitSelect.value = String(state.traceLimit);

  const searchCard = el(
    "section",
    { className: "ora-card" },
    el(
      "form",
      {
        className: "ora-form-row",
        onSubmit: (ev) => {
          ev.preventDefault();
          void runTraceSearch();
        },
      },
      queryInput,
      el("label", { className: "ora-checkbox-label" }, onlyErrCheckbox, "僅錯誤"),
      limitSelect,
      el("button", {
        type: "submit",
        className: "ora-btn ora-btn-primary",
        disabled: state.traceSearching || !state.connected,
        text: state.traceSearching ? "搜尋中..." : "搜尋",
      }),
      state.traceSearchActive
        ? el("button", {
            type: "button",
            className: "ora-btn",
            text: "顯示最近 30 筆",
            onClick: resetTraceSearch,
          })
        : null
    )
  );

  // 3. Trace List + Slice Viewer Split Layout
  const listHeaderText = state.traceSearchActive
    ? `BM25 搜尋結果（${displayedItems.length} 筆）`
    : `最近 Traces（${displayedItems.length} 筆）`;

  const listBody =
    displayedItems.length === 0
      ? el("div", {
          className: "ora-empty",
          text: state.traceSearchActive
            ? "查無符合搜尋條件的 Trace。"
            : "此工作區尚無執行 Trace 紀錄。",
        })
      : el(
          "div",
          { className: "trace-list" },
          ...displayedItems.map((item) => {
            const isSelected = state.selectedTraceId === item.trace_id;
            let cls = "trace-item";
            if (item.is_error) cls += " is-error";
            if (isSelected) cls += " is-selected";

            return el(
              "button",
              {
                type: "button",
                className: cls,
                "aria-pressed": isSelected ? "true" : "false",
                onClick: () => selectTraceItem(item, { autoLoadSlice: true }),
              },
              el(
                "div",
                { className: "trace-item-top" },
                el(
                  "div",
                  { className: "ora-fact-left" },
                  renderExitCodeBadge(item),
                  item.intent_id ? renderBadge(item.intent_id) : null,
                  item.score !== null && item.score > 0
                    ? renderBadge(`BM25 ${item.score.toFixed(2)}`, "ready")
                    : null
                ),
                el("span", {
                  className: "ora-muted ora-mono",
                  text: formatTimestamp(item.timestamp),
                })
              ),
              el("div", {
                className: "trace-item-cmd",
                title: item.command || item.tool_name || item.trace_id,
                text: item.command || item.tool_name || item.trace_id,
              }),
              item.headline
                ? el("div", { className: "trace-item-headline", text: item.headline })
                : null,
              el(
                "div",
                { className: "trace-item-meta" },
                el("span", { text: item.trace_id }),
                el("span", {
                  text: `blob: ${item.blob_lines === null ? "?" : `${item.blob_lines}L`}`,
                }),
                item.saved_tokens_est > 0
                  ? el("span", { text: `省 ${formatNumber(item.saved_tokens_est)} tok` })
                  : null,
                item.duration_ms > 0
                  ? el("span", { text: formatDuration(item.duration_ms) })
                  : null
              )
            );
          })
        );

  const listCard = el(
    "section",
    { className: "ora-card" },
    el(
      "div",
      { className: "ora-section-header" },
      el("h2", { className: "ora-section-title", text: listHeaderText })
    ),
    listBody
  );

  const layout = el("div", { className: "trace-layout" }, listCard, renderSliceViewer());

  return el(
    "div",
    {
      id: "panel-traces",
      role: "tabpanel",
      "aria-labelledby": "tab-traces",
      className: "ora-tab-panel",
      hidden: state.activeTab !== "traces",
    },
    summaryBar,
    searchCard,
    layout
  );
}

// ============================================================================
// Root Render & Focus Preservation
// ============================================================================

const PRESERVED_SCROLL_SELECTORS = [
  ".dag-canvas-scroll",
  ".trace-list",
  ".slice-pre",
];

function escapeAttrSelector(value) {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return String(value).replace(/["\\]/g, "\\$&");
}

function captureUiState() {
  const active = document.activeElement;
  const focusKey =
    active && active instanceof HTMLElement && active.dataset?.focusKey
      ? active.dataset.focusKey
      : null;

  let selection = null;
  if (
    active &&
    active instanceof HTMLElement &&
    (active.tagName === "TEXTAREA" ||
      (active.tagName === "INPUT" && active.type !== "number" && active.type !== "checkbox"))
  ) {
    try {
      if (typeof active.selectionStart === "number" && typeof active.selectionEnd === "number") {
        selection = { start: active.selectionStart, end: active.selectionEnd };
      }
    } catch {
      selection = null;
    }
  }

  const scrolls = {};
  for (const sel of PRESERVED_SCROLL_SELECTORS) {
    const elNode = document.querySelector(sel);
    if (elNode) {
      scrolls[sel] = { top: elNode.scrollTop, left: elNode.scrollLeft };
    }
  }
  const pageScroll = document.scrollingElement
    ? { top: document.scrollingElement.scrollTop, left: document.scrollingElement.scrollLeft }
    : null;

  return { focusKey, selection, scrolls, pageScroll };
}

function restoreUiState(saved) {
  if (!saved) return;

  for (const [sel, pos] of Object.entries(saved.scrolls || {})) {
    const elNode = document.querySelector(sel);
    if (elNode) {
      elNode.scrollTop = pos.top;
      elNode.scrollLeft = pos.left;
    }
  }
  if (saved.pageScroll && document.scrollingElement) {
    document.scrollingElement.scrollTop = saved.pageScroll.top;
    document.scrollingElement.scrollLeft = saved.pageScroll.left;
  }

  if (saved.focusKey) {
    const selector = `[data-focus-key="${escapeAttrSelector(saved.focusKey)}"]`;
    const target = document.querySelector(selector);
    if (target && typeof target.focus === "function") {
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
      if (
        saved.selection &&
        typeof target.setSelectionRange === "function" &&
        target.type !== "number" &&
        target.type !== "checkbox"
      ) {
        try {
          target.setSelectionRange(saved.selection.start, saved.selection.end);
        } catch {
          // Ignore inputs that disallow selection ranges
        }
      }
    }
  }
}

function render() {
  const root = document.getElementById("ora-app");
  if (!root) return;

  const savedUi = captureUiState();
  disconnectDagObserver();

  const header = renderHeader();
  const banners = renderBanners();
  const dagTab = renderDagTab();
  const graphTab = renderGraphTab();
  const tracesTab = renderTracesTab();

  const main = el(
    "main",
    { className: "ora-main" },
    ...banners,
    dagTab,
    graphTab,
    tracesTab
  );

  root.replaceChildren(header, main);
  restoreUiState(savedUi);

  if (state.activeTab === "dag" && dagRenderContext) {
    const layersEl = dagRenderContext.stageEl.querySelector(".dag-layers");
    bindDagObserver(dagRenderContext.stageEl, layersEl);
  }
}

// ============================================================================
// Host Theme & MCP Apps SDK Lifecycle
// ============================================================================

function applyHostContextStyles(ctx) {
  if (!ctx || typeof ctx !== "object") return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

// Register all host/tool notification handlers before connecting
app.ontoolinput = (params) => {
  state.receivedToolInput = true;
  const args = isPlainObject(params?.arguments) ? params.arguments : {};
  const requestedTab = normalizeTab(args.tab);
  if (requestedTab) {
    state.activeTab = requestedTab;
  }
  if (typeof args.workspace === "string" && args.workspace.trim()) {
    state.workspaceArg = args.workspace.trim();
  }
  state.awaitingHostResult = true;
  render();
};

app.ontoolresult = (result) => {
  state.awaitingHostResult = false;
  const parsed = parseToolResult(result);
  if (!parsed.ok) {
    setBanner("error", parsed.error);
  } else {
    applySnapshotData(parsed.data, { respectActiveTab: !state.receivedInitialResult });
    if (state.banner?.kind === "error") {
      state.banner = null;
    }
  }
  render();
};

app.ontoolcancelled = (params) => {
  state.awaitingHostResult = false;
  const reason = typeof params?.reason === "string" && params.reason ? `：${params.reason}` : "";
  setBanner("warning", `工具執行已取消${reason}`);
  render();
};

app.onhostcontextchanged = (ctx) => {
  applyHostContextStyles(ctx);
  if (state.activeTab === "dag") {
    scheduleDagEdgeRedraw();
  }
};

window.addEventListener("resize", () => {
  if (state.activeTab === "dag") {
    scheduleDagEdgeRedraw();
  }
});

// Initial skeleton render before async handshake completes
render();

async function boot() {
  try {
    await app.connect();
    state.connected = true;
    state.connecting = false;
    state.connectionError = "";

    const hostCtx = app.getHostContext();
    applyHostContextStyles(hostCtx);

    const caps = app.getHostCapabilities();
    if (caps && typeof caps === "object" && "serverTools" in caps) {
      state.hostSupportsServerTools = Boolean(caps.serverTools);
    }

    render();

    // Cold-start fallback: if no initial tool input/result arrived shortly after connect,
    // pull snapshot via open_ora_panel automatically when serverTools is supported.
    setTimeout(() => {
      if (
        state.connected &&
        state.hostSupportsServerTools &&
        !state.receivedInitialResult &&
        !state.loadingSnapshot &&
        !state.awaitingHostResult
      ) {
        void refreshSnapshot({ silentSuccess: true });
      }
    }, 350);
  } catch (err) {
    state.connected = false;
    state.connecting = false;
    state.connectionError = err instanceof Error ? err.message : String(err);
    render();
  }
}

void boot();
