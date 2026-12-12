import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  ORA_PLUGIN_NAME,
  getOraPaths,
  readActiveSession,
  resolveWorkspaceDir,
  withFileLock,
  withFileLockAsync,
} from "../server/fs-utils.mjs";
import {
  estimateTokens,
  extractKHopSubgraph,
  invalidateGraphCache,
  loadCodeGraph,
  scanWorkspaceFallback,
} from "../server/graph-loader.mjs";
import {
  detectStaleAnchors,
  findFeaturesByAnchors,
  loadFeatureGraph,
  upsertFeatureNode,
} from "../server/feature-store.mjs";
import {
  REDACT_MARKERS,
  createStreamRedactor,
  redactObject,
  redactSecrets,
} from "../server/redact.mjs";
import {
  cleanupActiveChildren,
  compressOutput,
  executeAndCapture,
  getActiveChildCount,
  pruneOldBlobs,
  readBlobSlice,
  resolveBlobPath,
} from "../server/capture-once.mjs";
import { BM25Index, tokenize } from "../server/bm25.mjs";
import {
  appendTraceRecord,
  clearTraceCache,
  loadTraceRecords,
  searchTracesBm25,
} from "../server/trace-bus.mjs";
import {
  ORA_PANEL_RESOURCE_URI,
  clearPanelHtmlCache,
  createOraServer,
  loadPanelHtml,
} from "../server/index.mjs";
import { buildPanelModelSummary, buildPanelSnapshot } from "../server/panel-data.mjs";
import { runTrackWorkspace } from "../server/track-workspace.mjs";
import {
  buildUnfinishedDagNotice,
  checkCodeGraphStaleness,
  runSessionBoot,
  triggerBackgroundGraphSync,
} from "../server/session-boot.mjs";
import {
  appendExplorationEvent,
  computeFrontier,
  detectCycles,
  planDag,
  rebuildDagState,
  recordFact,
  writeHandoffSnapshot,
} from "../server/dag-store.mjs";
import { runHookCapture } from "../server/hook-capture.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function makeSandbox(prefix = "ora-test-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "plugin-data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    root,
    workspace,
    dataDir,
    cleanup() {
      invalidateGraphCache(workspace);
      clearTraceCache(workspace);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function writeFiles(baseDir, fileMap) {
  for (const [rel, content] of Object.entries(fileMap)) {
    const full = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(full, content);
    } else {
      fs.writeFileSync(full, content, "utf8");
    }
  }
}

function seedPolyglotRepo(workspace) {
  writeFiles(workspace, {
    "src/auth.ts": [
      'import { formatUser } from "./utils.mjs";',
      "",
      "// function ghostCommentFn() { return 1; }",
      'const decoy = "class FakeInString { run() {} }";',
      "",
      "export interface AuthResult {",
      "  ok: boolean;",
      "  userId: string;",
      "}",
      "",
      "export class AuthService {",
      "  verifyToken(raw: string): AuthResult {",
      "    const label = formatUser(raw);",
      "    return { ok: label.length > 0, userId: label };",
      "  }",
      "}",
      "",
      "export function validateSession(token: string): boolean {",
      "  const svc = new AuthService();",
      "  return svc.verifyToken(token).ok;",
      "}",
      "",
      "export const normalizeRole = (role: string) => {",
      "  return role.trim().toLowerCase();",
      "};",
      "",
    ].join("\n"),
    "src/api.ts": [
      'import { validateSession, normalizeRole } from "./auth.ts";',
      "",
      "export function handleAuthRequest(token: string, role: string): number {",
      "  if (!validateSession(token)) return 403;",
      "  const normalized = normalizeRole(role);",
      "  return normalized ? 200 : 400;",
      "}",
      "",
    ].join("\n"),
    "src/utils.mjs": [
      "export function formatUser(input) {",
      '  return String(input || "").trim();',
      "}",
      "",
    ].join("\n"),
    "pkg/billing/charge.go": [
      "package billing",
      "",
      "// func FakeCommentGo() {}",
      "type BaseGateway struct {",
      "  Endpoint string",
      "}",
      "",
      "type StripeGateway struct {",
      "  BaseGateway",
      "}",
      "",
      "func (g *StripeGateway) Charge(amount int) bool {",
      "  return calculateFee(amount) >= 0",
      "}",
      "",
      "func calculateFee(amount int) int {",
      "  return amount / 10",
      "}",
      "",
    ].join("\n"),
    "ml/scorer.py": [
      '"""',
      "def fake_docstring_func():",
      "    pass",
      '"""',
      "",
      "class BaseModel:",
      "    def load(self):",
      "        return True",
      "",
      "class RiskScorer(BaseModel):",
      "    def score(self, value):",
      "        return helper_weight(value)",
      "",
      "def helper_weight(x):",
      "    return x * 2",
      "",
      "async def fetch_remote_score(x):",
      "    return helper_weight(x)",
      "",
    ].join("\n"),
    "node_modules/ignored-pkg/index.js": "export function shouldBeIgnored() { return 1; }\n",
    ".git/HEAD": "ref: refs/heads/main\n",
    "assets/logo.bin": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02]),
  });
}

// =============================================================================
// Group 1: Code Graph Engine (server/graph-loader.mjs)
// =============================================================================

test("G1.1: Polyglot workspace scan (TS/JS/Go/Python), comment/string guards, exclusions, and edges", async () => {
  const sb = makeSandbox("ora-g1-polyglot-");
  try {
    seedPolyglotRepo(sb.workspace);
    const scan = await scanWorkspaceFallback(sb.workspace, { mode: "full" });
    const paths = getOraPaths(sb.workspace);

    assert.equal(fs.existsSync(paths.codeGraphFile), true, "code_graph.json must be written");
    assert.equal(scan.files_scanned, 5, "Should scan 5 source files across TS/JS/Go/Python");
    assert.ok(scan.nodes_count > 10);
    assert.ok(scan.edges_count > 10);

    const graph = loadCodeGraph(sb.workspace);
    assert.ok(graph, "loadCodeGraph must return indexed graph");

    // Verify all 4 languages extracted real symbols with valid line ranges
    const names = new Set([...graph.nodes.values()].map((n) => n.name));
    for (const expected of [
      "AuthService",
      "verifyToken",
      "validateSession",
      "normalizeRole",
      "handleAuthRequest",
      "formatUser",
      "StripeGateway",
      "Charge",
      "calculateFee",
      "RiskScorer",
      "score",
      "helper_weight",
      "fetch_remote_score",
    ]) {
      assert.ok(names.has(expected), `Expected symbol "${expected}" in scanned graph`);
    }

    // Comment/string decoys & excluded dirs must NOT appear
    assert.equal(names.has("ghostCommentFn"), false);
    assert.equal(names.has("FakeInString"), false);
    assert.equal(names.has("FakeCommentGo"), false);
    assert.equal(names.has("fake_docstring_func"), false);
    assert.equal(names.has("shouldBeIgnored"), false);
    assert.equal(graph.fileIndex.has("assets/logo.bin"), false);

    // Line range accuracy on TS function
    const valNode = [...graph.nodes.values()].find((n) => n.name === "validateSession");
    assert.ok(valNode);
    assert.equal(valNode.file, "src/auth.ts");
    assert.equal(valNode.start_line, 18);
    assert.equal(valNode.end_line, 21);

    // Verify call edge: handleAuthRequest -> validateSession
    const apiNode = [...graph.nodes.values()].find((n) => n.name === "handleAuthRequest");
    assert.ok(apiNode);
    const out = graph.outEdges.get(apiNode.id) || [];
    assert.ok(
      out.some((e) => e.type === "calls" && e.target === valNode.id),
      "handleAuthRequest must have a 'calls' edge to validateSession"
    );

    // Verify inherits edge in Python (RiskScorer -> BaseModel)
    const scorerNode = [...graph.nodes.values()].find((n) => n.name === "RiskScorer");
    const baseNode = [...graph.nodes.values()].find((n) => n.name === "BaseModel");
    assert.ok(scorerNode && baseNode);
    const scorerOut = graph.outEdges.get(scorerNode.id) || [];
    assert.ok(
      scorerOut.some((e) => e.type === "inherits" && e.target === baseNode.id),
      "RiskScorer must inherit from BaseModel"
    );
  } finally {
    sb.cleanup();
  }
});

test("G1.2: Incremental scan short-circuit, single-file update, and include_globs filtering", async () => {
  const sb = makeSandbox("ora-g1-inc-");
  try {
    seedPolyglotRepo(sb.workspace);
    const first = await scanWorkspaceFallback(sb.workspace, { mode: "full" });
    assert.equal(first.files_scanned, 5);

    // Second incremental run with no file changes should short-circuit
    const second = await scanWorkspaceFallback(sb.workspace, { mode: "incremental" });
    assert.equal(second.files_scanned, 0);
    assert.equal(second.mode_executed, "incremental");

    // Modify one file (bump mtime + size) -> only that file rescanned
    const utilsPath = path.join(sb.workspace, "src/utils.mjs");
    fs.appendFileSync(utilsPath, "\nexport function extraHelper(v) { return v; }\n", "utf8");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(utilsPath, future, future);

    const third = await scanWorkspaceFallback(sb.workspace, { mode: "incremental" });
    assert.equal(third.files_scanned, 1);
    assert.ok(
      [...third.graph.nodes.values()].some((n) => n.name === "extraHelper"),
      "Incremental scan must pick up new symbol"
    );

    // include_globs filtering
    const tsOnly = await scanWorkspaceFallback(sb.workspace, {
      mode: "full",
      include_globs: ["src/**/*.ts"],
    });
    assert.equal(tsOnly.files_scanned, 2);
    assert.equal(tsOnly.graph.fileIndex.has("src/auth.ts"), true);
    assert.equal(tsOnly.graph.fileIndex.has("src/api.ts"), true);
    assert.equal(tsOnly.graph.fileIndex.has("ml/scorer.py"), false);
  } finally {
    sb.cleanup();
  }
});

test("G1.3: Backward compatibility with code-graph-nexus schema ({ meta, nodes, links }) and corrupted graph error", () => {
  const sb = makeSandbox("ora-g1-nexus-");
  try {
    const paths = getOraPaths(sb.workspace);
    fs.mkdirSync(paths.agentsDir, { recursive: true });

    // Authentic code-graph-nexus format (uses 'links', 'line', no 'file' nodes)
    const nexusGraph = {
      meta: {
        project: "nexus-sample",
        root: sb.workspace,
        generated_at: "2026-11-05T07:01:07Z",
        generator: "code-graph-nexus polyglot v1",
        stats: { files: 2, modules: 1, functions: 3, nodes: 4, edges: 5 },
      },
      nodes: [
        { id: "module:scripts", type: "module", name: "main", qualname: "scripts", module: "scripts" },
        {
          id: "function:scripts.main",
          type: "function",
          name: "main",
          qualname: "scripts.main",
          module: "scripts",
          file: "scripts/main.go",
          line: 10,
        },
        {
          id: "function:scripts.LoadGraph",
          type: "function",
          name: "LoadGraph",
          qualname: "scripts.LoadGraph",
          module: "scripts",
          file: "scripts/store.go",
          line: 14,
        },
        {
          id: "function:scripts.SaveGraph",
          type: "function",
          name: "SaveGraph",
          qualname: "scripts.SaveGraph",
          module: "scripts",
          file: "scripts/store.go",
          line: 26,
        },
      ],
      links: [
        { source: "module:scripts", target: "function:scripts.main", type: "contains" },
        { source: "module:scripts", target: "function:scripts.LoadGraph", type: "contains" },
        { source: "module:scripts", target: "function:scripts.SaveGraph", type: "contains" },
        { source: "function:scripts.main", target: "function:scripts.LoadGraph", type: "calls" },
        { source: "function:scripts.LoadGraph", target: "function:scripts.SaveGraph", type: "calls" },
      ],
    };
    fs.writeFileSync(paths.codeGraphFile, JSON.stringify(nexusGraph), "utf8");

    const loaded = loadCodeGraph(sb.workspace);
    assert.ok(loaded);
    assert.equal(loaded.nodes.size, 4);
    assert.equal(loaded.fileIndex.has("scripts/store.go"), true);

    const sub = extractKHopSubgraph(loaded, "LoadGraph", 1, 800);
    assert.equal(sub.matched_nodes.length, 1);
    assert.equal(sub.matched_nodes[0].id, "function:scripts.LoadGraph");
    assert.ok(sub.callers.some((c) => c.id === "function:scripts.main"));
    assert.ok(sub.callees.some((c) => c.id === "function:scripts.SaveGraph"));

    // Corrupted JSON must throw err.code === "GRAPH_CORRUPTED"
    fs.writeFileSync(paths.codeGraphFile, "{ broken json...", "utf8");
    invalidateGraphCache(sb.workspace);
    assert.throws(
      () => loadCodeGraph(sb.workspace),
      (err) => err && err.code === "GRAPH_CORRUPTED"
    );
  } finally {
    sb.cleanup();
  }
});

test("G1.4: k-hop slicing (1-hop vs 2-hop) and ~800 token budget deterministic truncation", async () => {
  const sb = makeSandbox("ora-g1-khop-");
  try {
    // Build chain A -> B -> C -> D plus 75 fan-out callees from hub() to force truncation
    const lines = [
      "export function entryA() { return midB(); }",
      "export function midB() { return leafC(); }",
      "export function leafC() { return tailD(); }",
      "export function tailD() { return 42; }",
    ];
    const hubCalls = [];
    for (let i = 0; i < 75; i++) {
      lines.push(`export function workerNodeLongSymbolName_${i}(val: number) { return val + ${i}; }`);
      hubCalls.push(`workerNodeLongSymbolName_${i}(x)`);
    }
    lines.push(`export function centralHub(x: number) { return [${hubCalls.join(", ")}]; }`);
    writeFiles(sb.workspace, { "src/chain.ts": lines.join("\n") + "\n" });

    const { graph } = await scanWorkspaceFallback(sb.workspace, { mode: "full" });

    // 1-hop vs 2-hop from entryA
    const hop1 = extractKHopSubgraph(graph, "entryA", 1, 800);
    assert.ok(hop1.callees.some((n) => n.name === "midB"));
    assert.equal(
      hop1.callees.some((n) => n.name === "leafC"),
      false,
      "1-hop must not include 2-hop leafC"
    );

    const hop2 = extractKHopSubgraph(graph, "entryA", 2, 800);
    assert.ok(hop2.callees.some((n) => n.name === "midB" && n.hop === 1));
    assert.ok(hop2.callees.some((n) => n.name === "leafC" && n.hop === 2));

    // Token budget cap (~800 tokens) on high-fanout centralHub
    const cappedA = extractKHopSubgraph(graph, "centralHub", 2, 800);
    const cappedB = extractKHopSubgraph(graph, "centralHub", 2, 800);
    assert.equal(cappedA.matched_nodes.length, 1);
    assert.equal(cappedA.matched_nodes[0].name, "centralHub");
    assert.equal(cappedA.budget.truncated, true, "High-fanout subgraph must trigger truncation");
    assert.ok(cappedA.callees.length < 75, "Should drop excess callees beyond token budget");

    const serializedTokens = estimateTokens({
      matched_nodes: cappedA.matched_nodes,
      callers: cappedA.callers,
      callees: cappedA.callees,
    });
    assert.ok(
      serializedTokens <= 860,
      `Expected capped subgraph near <=800 tokens, got ${serializedTokens}`
    );
    assert.deepEqual(cappedA.callees, cappedB.callees, "Truncation order must be deterministic");
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// Group 2: Feature Decision Graph (server/feature-store.mjs)
// =============================================================================

test("G2: Feature CRUD, merge vs replace, anchor validation, stale detection after deletion, and reverse lookup", async () => {
  const sb = makeSandbox("ora-g2-feature-");
  try {
    seedPolyglotRepo(sb.workspace);

    // 1. Cold start without code_graph.json: must NOT claim anchors are validated
    const cold = upsertFeatureNode(
      sb.workspace,
      {
        feature_id: "auth-flow",
        title: "Authentication Flow",
        status: "active",
        invariants: ["Always verify JWT signature with explicit alg allowlist"],
        rejected_alternatives: ["Do not store refresh tokens in localStorage"],
        code_graph_anchors: ["src/auth.ts"],
      },
      null
    );
    assert.equal(cold.saved, true);
    assert.deepEqual(cold.validated_anchors, []);
    assert.deepEqual(cold.missing_anchors, ["src/auth.ts"]);
    assert.ok(cold.warning, "Must warn when code_graph.json is missing");

    // 2. Scan code graph and upsert with mix of valid & missing anchors (default merge mode)
    const { graph } = await scanWorkspaceFallback(sb.workspace, { mode: "full" });
    const valFnNode = [...graph.nodes.values()].find((n) => n.name === "validateSession");
    assert.ok(valFnNode);

    const merged = upsertFeatureNode(
      sb.workspace,
      {
        feature_id: "auth-flow",
        title: "Authentication Flow",
        invariants: ["Rotate refresh token on every exchange"],
        code_graph_anchors: [valFnNode.id, "src/nonexistent.ts:ghostFn"],
      },
      graph
    );
    assert.equal(merged.saved, true);
    assert.equal(merged.action, "updated");
    // Merge mode preserves original invariant and original anchor
    assert.equal(merged.feature.invariants.length, 2);
    assert.ok(merged.validated_anchors.includes("src/auth.ts"));
    assert.ok(merged.validated_anchors.includes(valFnNode.id));
    assert.deepEqual(merged.missing_anchors, ["src/nonexistent.ts:ghostFn"]);

    // 3. Deprecated feature should be excluded by default in findFeaturesByAnchors
    upsertFeatureNode(
      sb.workspace,
      {
        feature_id: "legacy-cookie-auth",
        title: "Legacy Cookie Auth",
        status: "deprecated",
        invariants: ["Old deprecated invariant should not leak"],
        code_graph_anchors: ["src/auth.ts"],
      },
      graph
    );

    const rev = findFeaturesByAnchors(
      loadFeatureGraph(sb.workspace),
      [valFnNode.id],
      ["src/auth.ts"],
      { codeGraph: graph }
    );
    assert.equal(rev.invariants.length, 2);
    assert.ok(rev.invariants.every((i) => i.feature_id === "auth-flow"));
    assert.equal(rev.rejected_alternatives.length, 1);
    assert.ok(rev.rejected_alternatives[0].text.includes("localStorage"));

    // 4. Replace mode prunes bad anchor while preserving untouched invariants
    const replaced = upsertFeatureNode(
      sb.workspace,
      {
        feature_id: "auth-flow",
        title: "Authentication Flow",
        merge_mode: "replace",
        code_graph_anchors: ["src/auth.ts", valFnNode.id],
      },
      graph
    );
    assert.deepEqual(replaced.missing_anchors, []);
    assert.equal(replaced.feature.invariants.length, 2);

    // 5. Delete src/auth.ts & rescan -> detectStaleAnchors catches stale anchors
    fs.unlinkSync(path.join(sb.workspace, "src/auth.ts"));
    const afterDelete = await scanWorkspaceFallback(sb.workspace, { mode: "full" });
    const stale = detectStaleAnchors(loadFeatureGraph(sb.workspace), afterDelete.graph);
    assert.ok(stale.length >= 2, "Deleting src/auth.ts must invalidate file and function anchors");
    assert.ok(stale.some((s) => s.feature_id === "auth-flow" && s.anchor === "src/auth.ts"));
    assert.ok(stale.some((s) => s.feature_id === "auth-flow" && s.anchor === valFnNode.id));

    // 6. Corrupted feature_graph.json refuses silent overwrite and creates backup
    const paths = getOraPaths(sb.workspace);
    fs.writeFileSync(paths.featureGraphFile, "{ corrupted", "utf8");
    assert.throws(
      () =>
        upsertFeatureNode(
          sb.workspace,
          { feature_id: "new-feat", title: "New", invariants: ["x"] },
          afterDelete.graph
        ),
      (err) => err && err.code === "FEATURE_GRAPH_CORRUPTED"
    );

    // 7. Reject path traversal feature_id and anchor
    assert.throws(() =>
      upsertFeatureNode(sb.workspace, { feature_id: "../evil", title: "Bad" }, afterDelete.graph)
    );
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// Group 3: Secret Redaction (server/redact.mjs)
// =============================================================================

test("G3: redactSecrets covers all credential classes, avoids false positives, handles circular objects & streaming PEM without ReDoS", () => {
  // Construct synthetic credential fixtures at runtime so static secret scanners do not flag test vectors
  const sampleSecrets = [
    ["sk", "proj", "abcdefghijklmnopqrstuvwxyz123456"].join("-"),
    ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz123456"].join("-"),
    ["AIza", "SyD1234567890abcdefghijklmnopqrstuvwx"].join(""),
    ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
    ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_"),
    ["github", "pat", "11ABCDEFG", "0123456789abcdefghijkl"].join("_"),
    ["xoxb", "123456789012", "123456789012", "abcdefghijklmnop"].join("-"),
    ["sk", "live", "51N9xYz1234567890abcdef"].join("_"),
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    "super_secret_bearer_token_999",
    "dXNlcjpwYXNzd29yZA==",
    "x_api_key_real_secret_888",
    "session_id=topsecretcookievalue123",
    "P@ssw0rdProd!",
    "mongoSecretPass99",
    "redisAuthPass77",
    "MIIEowIBAAKCAQEAv1234567890secretpembodyline",
    "env_real_secret_value_777",
    "cli_real_token_value_666",
  ];

  const payload = [
    `OPENAI=${sampleSecrets[0]}`,
    `ANTHROPIC=${sampleSecrets[1]}`,
    `GOOGLE=${sampleSecrets[2]}`,
    `AWS=${sampleSecrets[3]}`,
    `GH1=${sampleSecrets[4]}`,
    `GH2=${sampleSecrets[5]}`,
    `SLACK=${sampleSecrets[6]}`,
    `STRIPE=${sampleSecrets[7]}`,
    `JWT=${sampleSecrets[8]}`,
    `Authorization: Bearer ${sampleSecrets[9]}`,
    `Authorization: Basic ${sampleSecrets[10]}`,
    `x-api-key: ${sampleSecrets[11]}`,
    `Cookie: ${sampleSecrets[12]}`,
    `postgresql://admin:${sampleSecrets[13]}@db.internal:5432/prod`,
    `mongodb+srv://app:${sampleSecrets[14]}@cluster0.example.net/main`,
    `redis://:${sampleSecrets[15]}@127.0.0.1:6379/0`,
    "-----BEGIN RSA PRIVATE KEY-----",
    sampleSecrets[16],
    "-----END RSA PRIVATE KEY-----",
    `MY_API_KEY=${sampleSecrets[17]}`,
    `curl --token ${sampleSecrets[18]} https://api.example.com/v1/items`,
  ].join("\n");

  const redacted = redactSecrets(payload);
  for (const secret of sampleSecrets) {
    assert.equal(
      redacted.includes(secret),
      false,
      `Secret leaked after redactSecrets: ${secret.slice(0, 12)}...`
    );
  }
  assert.ok(redacted.includes("@db.internal:5432/prod"), "DB host context should stay readable");
  assert.ok(redacted.includes(REDACT_MARKERS.PRIVATE_KEY));
  // Idempotency
  assert.equal(redactSecrets(redacted), redacted, "redactSecrets must be idempotent");

  // False-positive protection: normal code, paths, git SHA, UUID, safe counters must remain intact
  const safeCode = [
    "function validateToken(token: string, max_tokens: number): boolean {",
    "  const apiKey = process.env.OPENAI_API_KEY;",
    '  const filePath = "/Users/dev/project/src/auth/token_manager.ts";',
    "  const commitSha = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';",
    "  const uuid = '550e8400-e29b-41d4-a716-446655440000';",
    "  // MAX_TOKENS=800 TOKEN_TTL=3600 mkdir -p ./dist",
    "  return Boolean(token && apiKey && filePath && commitSha && uuid && max_tokens > 0);",
    "}",
  ].join("\n");
  assert.equal(redactSecrets(safeCode), safeCode, "Normal code must not be falsely redacted");

  // redactObject: circular ref + immutability + sensitive key protection
  const cyclic = {
    password: "hunter2realpassword",
    saved_tokens_est: 1234,
    nested: { header: "Authorization: Bearer my_nested_bearer_secret_99" },
  };
  cyclic.self = cyclic;
  const cleanObj = redactObject(cyclic);
  assert.equal(cleanObj.self, "[Circular]");
  assert.equal(cleanObj.saved_tokens_est, 1234);
  assert.equal(JSON.stringify(cleanObj).includes("hunter2realpassword"), false);
  assert.equal(JSON.stringify(cleanObj).includes("my_nested_bearer_secret_99"), false);
  assert.equal(cyclic.password, "hunter2realpassword", "Input object must not be mutated");

  // Stream redactor: chunked across secret & multi-line PEM boundary
  const chunkedOpenAiKey = ["sk", "proj", "chunkedSecretKey1234567890abcdef"].join("-");
  const streamInput =
    `start\nkey=${chunkedOpenAiKey}\n-----BEGIN PRIVATE KEY-----\nLINE1SECRETBASE64AAAA\nLINE2SECRETBASE64BBBB\n-----END PRIVATE KEY-----\nend\n`;
  const sr = createStreamRedactor();
  let streamOut = "";
  for (let i = 0; i < streamInput.length; i += 7) {
    streamOut += sr.push(streamInput.slice(i, i + 7));
  }
  streamOut += sr.flush();
  assert.equal(streamOut.includes("chunkedSecretKey"), false);
  assert.equal(streamOut.includes("LINE1SECRETBASE64AAAA"), false);
  assert.equal(streamOut.includes("LINE2SECRETBASE64BBBB"), false);
  assert.ok(streamOut.includes("start") && streamOut.includes("end"));

  // ReDoS linear-time guard on 120KB adversarial input
  const t0 = performance.now();
  const huge = "-----BEGIN RSA PRIVATE KEY-----\n" + "A".repeat(120_000);
  redactSecrets(huge);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 250, `Expected linear-time redaction (<250ms), took ${elapsed.toFixed(1)}ms`);
});

// =============================================================================
// Group 4: CaptureOnce Output Firewall (server/capture-once.mjs)
// =============================================================================

test("G4.1 & G4.2: Real subprocess capture, blob redaction, repeated-error dedup, and token savings", async () => {
  const sb = makeSandbox("ora-g4-cap-");
  try {
    // 1. Success run with embedded secret & PEM -> blob on disk must be redacted
    const okScriptPath = path.join(sb.root, "emit-ok-secrets.mjs");
    fs.writeFileSync(
      okScriptPath,
      [
        'console.log("ok line 1");',
        'console.log("Authorization: Bearer secret_run_token_xyz987");',
        'console.log("-----BEGIN EC PRIVATE KEY-----\\nSECRET_PEM_BODY_LINE_999\\n-----END EC PRIVATE KEY-----");',
        'console.log("ok line 4");',
      ].join("\n") + "\n",
      "utf8"
    );
    const okCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(okScriptPath)}`;
    const okCap = await executeAndCapture(okCmd, {
      workspaceDir: sb.workspace,
      intent_id: "intent-ok",
      timeout_sec: 15,
    });
    assert.equal(okCap.exit_code, 0);
    assert.equal(okCap.timed_out, false);
    assert.equal(fs.existsSync(okCap.blob_path), true);
    const okBlobDisk = fs.readFileSync(okCap.blob_path, "utf8");
    assert.equal(okBlobDisk.includes("secret_run_token_xyz987"), false);
    assert.equal(okBlobDisk.includes("SECRET_PEM_BODY_LINE_999"), false);

    // 2. Repeated tsc errors -> dedup into 1 error group with high saved_tokens_est
    const errScriptPath = path.join(sb.root, "emit-tsc-errors.mjs");
    fs.writeFileSync(
      errScriptPath,
      [
        "for (let i = 1; i <= 40; i++) {",
        "  console.error(`src/auth.ts(${i},10): error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.`);",
        "}",
        "process.exit(2);",
      ].join("\n") + "\n",
      "utf8"
    );
    const errCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(errScriptPath)}`;
    const errCap = await executeAndCapture(errCmd, {
      workspaceDir: sb.workspace,
      intent_id: "intent-tsc",
      timeout_sec: 15,
    });
    assert.equal(errCap.exit_code, 2);
    assert.equal(errCap.raw_lines, 40);

    const comp = compressOutput(errCap.lines, errCap.exit_code, "npx tsc --noEmit", {
      rawLines: errCap.raw_lines,
      rawBytes: errCap.raw_bytes,
    });
    assert.equal(typeof comp.summary.passed, "number");
    assert.equal(typeof comp.summary.failed, "number");
    assert.ok(comp.summary.failed >= 40);
    assert.equal(comp.summary.error_groups.length, 1, "40 identical TS2345 errors must deduplicate into 1 group");
    assert.equal(comp.summary.error_groups[0].count, 40);
    assert.equal(typeof comp.summary.error_groups[0].snippet, "string");
    assert.ok(comp.summary.error_groups[0].snippet.split("\n").length <= 15);
    assert.ok(comp.saved_tokens_est > 0, "Expected positive saved_tokens_est");
  } finally {
    sb.cleanup();
  }
});

test("G4.3: Real subprocess timeout termination (exit_code=124, timed_out=true)", async () => {
  const sb = makeSandbox("ora-g4-timeout-");
  try {
    const sleepCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      'console.log("starting long task"); setTimeout(() => console.log("never"), 30000);'
    )}`;
    const t0 = performance.now();
    const res = await executeAndCapture(sleepCmd, {
      workspaceDir: sb.workspace,
      timeout_sec: 1,
    });
    const elapsed = performance.now() - t0;
    assert.equal(res.timed_out, true);
    assert.equal(res.exit_code, 124);
    assert.ok(elapsed < 6000, `Timeout termination took too long: ${elapsed.toFixed(0)}ms`);
  } finally {
    sb.cleanup();
  }
});

test("G4.4 & G4.5: readBlobSlice streaming (line range, grep, traversal denial) and pruneOldBlobs", async () => {
  const sb = makeSandbox("ora-g4-slice-");
  try {
    const paths = getOraPaths(sb.workspace);
    fs.mkdirSync(paths.blobsDir, { recursive: true });

    const traceId = "tr_20261210010101_aabbccdd";
    const { blobPath, blobsDir } = resolveBlobPath(sb.workspace, traceId, { isWorkspace: true });
    const lines = Array.from({ length: 260 }, (_, i) =>
      i === 120 ? "ERROR: target_needle_403 auth failed" : `log line number ${i + 1}`
    );
    fs.writeFileSync(blobPath, lines.join("\n") + "\n", "utf8");

    // Line range slice
    const sliced = await readBlobSlice(blobPath, {
      start_line: 10,
      end_line: 25,
      blobsDir,
      traceId,
    });
    assert.equal(sliced.trace_id, traceId);
    assert.equal(sliced.total_lines, 260);
    assert.deepEqual(sliced.range, { start_line: 10, end_line: 25 });
    assert.ok(sliced.content.includes("L10: log line number 10"));
    assert.ok(sliced.content.includes("L25: log line number 25"));
    assert.equal(sliced.content.includes("L26:"), false);

    // Grep mode
    const grepped = await readBlobSlice(blobPath, {
      grep: "target_needle_403",
      blobsDir,
      traceId,
    });
    assert.equal(grepped.matched_lines, 1);
    assert.ok(grepped.content.includes("L121: ERROR: target_needle_403 auth failed"));

    // Path traversal rejection on both resolveBlobPath and readBlobSlice
    assert.throws(() => resolveBlobPath(sb.workspace, "../outside", { isWorkspace: true }));
    assert.throws(() => resolveBlobPath(sb.workspace, "sub/dir", { isWorkspace: true }));
    await assert.rejects(() => readBlobSlice(path.join(blobsDir, "..", "outside.log"), { blobsDir }));

    // pruneOldBlobs by mtime
    const oldTrace = "tr_20261101000000_11223344";
    const oldBlob = path.join(paths.blobsDir, `${oldTrace}.log`);
    fs.writeFileSync(oldBlob, "stale log\n", "utf8");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldBlob, tenDaysAgo, tenDaysAgo);

    const pruned = await pruneOldBlobs(paths.runtimeDir, 7);
    assert.equal(pruned.deleted, 1);
    assert.equal(fs.existsSync(oldBlob), false, "10-day-old blob must be deleted");
    assert.equal(fs.existsSync(blobPath), true, "Fresh blob must be kept");
  } finally {
    sb.cleanup();
  }
});

test("G4.6: Security & OOM guards reject out-of-workspace/symlink cwd (CR-02) and truncate newline-free huge output (CR-03)", async () => {
  const sb = makeSandbox("ora-g4-guards-");
  try {
    const subDir = path.join(sb.workspace, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    const echoScript = path.join(sb.root, "echo-cwd.mjs");
    fs.writeFileSync(echoScript, 'console.log("cwd-ok");\n', "utf8");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(echoScript)}`;

    // Valid workspace root ('.') and relative subdirectory ('sub') succeed
    const okRoot = await executeAndCapture(cmd, { workspaceDir: sb.workspace, cwd: "." });
    assert.equal(okRoot.exit_code, 0);
    const okSub = await executeAndCapture(cmd, { workspaceDir: sb.workspace, cwd: "sub" });
    assert.equal(okSub.exit_code, 0);

    // Relative traversal and external absolute path must reject with INVALID_CWD
    await assert.rejects(
      () => executeAndCapture(cmd, { workspaceDir: sb.workspace, cwd: "../.." }),
      (err) => err && err.code === "INVALID_CWD"
    );
    await assert.rejects(
      () => executeAndCapture(cmd, { workspaceDir: sb.workspace, cwd: sb.root }),
      (err) => err && err.code === "INVALID_CWD"
    );

    // Symlink inside workspace pointing outside must reject with INVALID_CWD
    const escapeLink = path.join(sb.workspace, "escape-link");
    let linkCreated = false;
    try {
      fs.symlinkSync(sb.root, escapeLink, "dir");
      linkCreated = true;
    } catch {
      // Skip symlink sub-check on environments without symlink privileges
    }
    if (linkCreated) {
      await assert.rejects(
        () => executeAndCapture(cmd, { workspaceDir: sb.workspace, cwd: "escape-link" }),
        (err) => err && err.code === "INVALID_CWD"
      );
    }

    // Newline-free massive single-line output must trigger streaming line-split & maxBlobBytes truncation
    const hugeLineScript = path.join(sb.root, "emit-huge-line.mjs");
    fs.writeFileSync(
      hugeLineScript,
      'process.stdout.write("A".repeat(160000));\n',
      "utf8"
    );
    const hugeCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(hugeLineScript)}`;
    const hugeCap = await executeAndCapture(hugeCmd, {
      workspaceDir: sb.workspace,
      maxBlobBytes: 4096,
      timeout_sec: 15,
    });
    assert.equal(hugeCap.exit_code, 0);
    assert.equal(hugeCap.truncated, true, "Newline-free 160KB output must trigger maxBlobBytes truncation");
    const blobDisk = fs.readFileSync(hugeCap.blob_path, "utf8");
    assert.ok(blobDisk.includes("ORA_TRUNCATED"), "Blob must record truncation marker");
    assert.ok(Buffer.byteLength(blobDisk, "utf8") < 16_384, "Truncated blob must stay strictly bounded");
  } finally {
    sb.cleanup();
  }
});

test("G4.7: Chained command parser detection scans tail summaries & avoids tsc_eslint misclassification", () => {
  // 1. Long (>4,500 lines) Vitest output with summary at tail under `npx tsc --noEmit && npm test`
  const longVitestLines = Array.from({ length: 4600 }, (_, i) => `stdout log line ${i + 1}`);
  longVitestLines.push(
    " FAIL  tests/calendar.test.tsx > CalendarView > creates task",
    "AssertionError: expected 500 to be 200",
    " ❯ tests/calendar.test.tsx:42:10",
    " Test Files  1 failed | 12 passed (13)",
    "      Tests  2 failed | 48 passed (50)",
    "   Duration  4.20s"
  );
  const longRes = compressOutput(longVitestLines, 1, "npx tsc --noEmit && npm test");
  assert.equal(longRes.parser, "vitest_jest", "Tail Vitest summary beyond 4000 lines must be detected");
  assert.equal(longRes.summary.failed, 2);
  assert.equal(longRes.summary.passed, 48);
  assert.ok(longRes.summary.headline.startsWith("vitest/jest:"));

  // 2. Vitest `stderr | path.test.tsx > ...` line under chained command
  const vitestStderrLines = [
    "stderr | tests/tier1_features/calendar.test.tsx > CalendarSuite > TC-01",
    "Error: Network offline",
  ];
  const stderrRes = compressOutput(vitestStderrLines, 1, "npx tsc --noEmit && npm test");
  assert.equal(stderrRes.parser, "vitest_jest");

  // 3. Chained `npx tsc --noEmit && npm test` with generic failure falls back to `generic` (not `tsc_eslint`)
  const genericChainRes = compressOutput(
    ["Error: ECONNREFUSED 127.0.0.1:5432", "Command failed with exit code 1"],
    1,
    "npx tsc --noEmit && npm test"
  );
  assert.equal(genericChainRes.parser, "generic");

  // 4. Real TypeScript error in `npx tsc --noEmit && npm test` still detects `tsc_eslint` via Stage A
  const realTscRes = compressOutput(
    ["src/app.ts(12,5): error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'."],
    2,
    "npx tsc --noEmit && npm test"
  );
  assert.equal(realTscRes.parser, "tsc_eslint");
  assert.equal(realTscRes.summary.failed, 1);
});

// =============================================================================
// Group 5: Bilingual BM25 & Trace Bus (server/bm25.mjs + server/trace-bus.mjs)
// =============================================================================

test("G5: Bilingual BM25 ranking (ZH/EN + code identifiers + error codes), filters, redaction, and corrupted JSONL tolerance", () => {
  const sb = makeSandbox("ora-g5-trace-");
  try {
    // Tokenizer sanity: camelCase + error code + CJK + filename
    const toks = tokenize("auth.ts verifyAuthToken TS2345 權限驗證");
    assert.ok(toks.includes("auth.ts"));
    assert.ok(toks.includes("verify"));
    assert.ok(toks.includes("ts2345"));
    assert.ok(toks.includes("權限"));

    // Standalone BM25Index check
    const idx = new BM25Index(
      [
        { id: "1", title: "購物車結帳 403 權限驗證 auth.ts" },
        { id: "2", title: "CSS flexbox layout spacing fix" },
      ],
      { fields: [{ name: "title", weight: 2.0, getValue: (d) => d.title }] }
    );
    const ranked = idx.search("auth.ts 權限驗證 403");
    assert.equal(ranked[0].doc.id, "1");

    // Append real traces (including one with a secret that must be redacted on disk)
    appendTraceRecord(sb.workspace, {
      trace_id: "tr_20261210010001_aaaa0001",
      intent_id: "agent-auth",
      timestamp: "2026-12-10T01:00:01.000Z",
      source: "capture_once",
      command: "npx tsc --noEmit --token super_trace_secret_999",
      cwd: ".",
      exit_code: 2,
      duration_ms: 420,
      raw_lines: 120,
      blob_lines: 120,
      saved_tokens_est: 900,
      summary: {
        tool: "tsc_eslint",
        status: "failed",
        passed: 0,
        failed: 2,
        headline: "auth.ts 權限驗證失敗 TS2345 verifyAuthToken",
        error_groups: [
          {
            signature: "TS2345: verifyAuthToken 權限驗證 403",
            count: 2,
            file_line: "src/auth.ts:42:5",
            snippet: "src/auth.ts(42,5): error TS2345",
          },
        ],
      },
      error_signatures: ["TS2345: verifyAuthToken 權限驗證 403"],
      files: ["src/auth.ts"],
    });

    appendTraceRecord(sb.workspace, {
      trace_id: "tr_20261210010002_aaaa0002",
      intent_id: "agent-billing",
      timestamp: "2026-12-10T01:00:02.000Z",
      source: "capture_once",
      command: "go test ./pkg/billing",
      cwd: ".",
      exit_code: 0,
      duration_ms: 150,
      raw_lines: 20,
      blob_lines: 20,
      saved_tokens_est: 100,
      summary: { tool: "go_test", status: "passed", passed: 5, failed: 0, headline: "all passed", error_groups: [] },
      error_signatures: [],
      files: ["pkg/billing/charge.go"],
    });

    appendTraceRecord(sb.workspace, {
      trace_id: "tr_20261210010003_aaaa0003",
      intent_id: "agent-db",
      timestamp: "2026-12-10T01:00:03.000Z",
      source: "capture_once",
      command: "npm test",
      cwd: ".",
      exit_code: 1,
      duration_ms: 300,
      raw_lines: 50,
      blob_lines: 50,
      saved_tokens_est: 200,
      summary: { tool: "node_test", status: "failed", passed: 3, failed: 1, headline: "ECONNREFUSED postgres", error_groups: [] },
      error_signatures: ["ECONNREFUSED 127.0.0.1:<PORT>"],
      files: ["src/db.ts"],
    });

    // Inject corrupted JSONL lines directly on disk
    const paths = getOraPaths(sb.workspace);
    const diskBefore = fs.readFileSync(paths.tracesFile, "utf8");
    assert.equal(diskBefore.includes("super_trace_secret_999"), false, "traces.jsonl must never persist raw secrets");
    fs.appendFileSync(paths.tracesFile, '{"truncated": true\nnot-json-at-all\n[]\n', "utf8");

    const loaded = loadTraceRecords(sb.workspace);
    assert.equal(loaded.records.length, 3);
    assert.equal(loaded.corrupted_lines, 3);

    // Bilingual + error code search ranks target #1
    const res1 = searchTracesBm25(sb.workspace, "auth.ts 權限驗證 TS2345", { limit: 5 });
    assert.ok(res1.hits.length >= 1);
    assert.equal(res1.hits[0].trace_id, "tr_20261210010001_aaaa0001");
    assert.ok(res1.hits[0].score > 0);

    // exclude_intent_id excludes self
    const resExcl = searchTracesBm25(sb.workspace, "auth.ts TS2345", {
      exclude_intent_id: "agent-auth",
      limit: 5,
    });
    assert.equal(
      resExcl.hits.some((h) => h.intent_id === "agent-auth"),
      false,
      "exclude_intent_id must filter out matching intent"
    );

    // only_errors excludes exit_code === 0
    const resErr = searchTracesBm25(sb.workspace, "", { only_errors: true, limit: 10 });
    assert.equal(resErr.hits.length, 2);
    assert.ok(resErr.hits.every((h) => h.exit_code !== 0));
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// Group 6: Static Hygiene, Hooks, MCP Server E2E & Bundled dist/server.mjs Smoke
// =============================================================================

test("G6.1: Static security/stdio hygiene across server/*.mjs and zero-hallucination SKILL.md", () => {
  const serverDir = path.join(PLUGIN_ROOT, "server");
  const serverFiles = fs.readdirSync(serverDir).filter((f) => f.endsWith(".mjs"));
  assert.ok(serverFiles.length >= 10);
  assert.ok(serverFiles.includes("panel-data.mjs"), "Expected server/panel-data.mjs to be covered by hygiene checks");

  for (const file of serverFiles) {
    const src = fs.readFileSync(path.join(serverDir, file), "utf8");
    assert.equal(/\bconsole\.log\s*\(/.test(src), false, `Disallowed console.log( in server/${file}`);
    assert.equal(src.includes("ANTIGRAVITY_CSRF_TOKEN"), false, `Disallowed CSRF token reference in server/${file}`);
    assert.equal(src.includes("ANTIGRAVITY_LS_ADDRESS"), false, `Disallowed LS address reference in server/${file}`);
    assert.equal(/\bfetch\s*\(/.test(src), false, `Disallowed outbound fetch( in server/${file}`);
  }

  // SKILL.md must document all 10 registered Phase 1 + Phase 2 + Phase 3 tools
  const skillMd = fs.readFileSync(path.join(PLUGIN_ROOT, "skills", "ora", "SKILL.md"), "utf8");
  for (const registeredTool of [
    "ora_sync_code_graph",
    "ora_query_context",
    "ora_upsert_feature",
    "ora_run_captured",
    "ora_search_traces",
    "ora_read_trace_slice",
    "ora_plan_dag",
    "ora_get_frontier",
    "ora_record_fact",
    "open_ora_panel",
  ]) {
    assert.ok(skillMd.includes(registeredTool), `SKILL.md should mention registered tool ${registeredTool}`);
  }
  for (const autopilotTerm of ["Thin Conductor", "evidence_trace_id", "require_human_hint", "scope_files", "context_slice"]) {
    assert.ok(skillMd.includes(autopilotTerm), `SKILL.md should document Autopilot rule term "${autopilotTerm}"`);
  }
});

test("G6.2: Real in-memory MCP Client/Server E2E covering all 10 tools, annotations, workspace priority & error guards", async () => {
  const sb = makeSandbox("ora-g6-mcp-");
  const ora = createOraServer({
    dataDir: sb.dataDir,
    disableBackgroundPrune: true,
    allowCwdFallback: false,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "ora-test-client", version: "1.0.0" });

  try {
    seedPolyglotRepo(sb.workspace);
    await Promise.all([ora.server.connect(serverTransport), client.connect(clientTransport)]);

    // 1. Verify exact 10 Phase 1 + Phase 2 + Phase 3 tools, all 4 standard annotations, and compact schema size
    const { tools } = await client.listTools();
    const expectedTools = [
      "ora_sync_code_graph",
      "ora_query_context",
      "ora_upsert_feature",
      "ora_run_captured",
      "ora_search_traces",
      "ora_read_trace_slice",
      "ora_plan_dag",
      "ora_get_frontier",
      "ora_record_fact",
      "open_ora_panel",
    ];
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      [...expectedTools].sort(),
      "Phase 3 must register strictly 10 tools"
    );

    const schemaBytes = JSON.stringify(tools).length;
    assert.ok(schemaBytes < 8600, `Expected compact tools/list schema (<8600 chars), got ${schemaBytes}`);

    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const t of tools) {
      assert.ok(t.annotations, `Missing annotations on ${t.name}`);
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        assert.equal(typeof t.annotations[k], "boolean", `Expected boolean ${k} on ${t.name}`);
      }
    }
    assert.equal(byName.get("ora_run_captured").annotations.destructiveHint, true);
    assert.equal(byName.get("ora_run_captured").annotations.openWorldHint, true);
    assert.equal(byName.get("ora_query_context").annotations.readOnlyHint, true);
    assert.equal(byName.get("ora_search_traces").annotations.readOnlyHint, true);
    assert.equal(byName.get("ora_read_trace_slice").annotations.readOnlyHint, true);
    assert.equal(byName.get("ora_get_frontier").annotations.readOnlyHint, true);
    assert.equal(byName.get("open_ora_panel").annotations.readOnlyHint, true);
    assert.equal(byName.get("open_ora_panel")._meta?.ui?.resourceUri, ORA_PANEL_RESOURCE_URI);

    // 2. Track active workspace via hook helper, then call ora_query_context WITHOUT explicit workspace
    runTrackWorkspace(
      { workspacePaths: [sb.workspace], conversationId: "conv-e2e-1", hookEventName: "PreInvocation" },
      { dataDir: sb.dataDir, throttleMs: 0 }
    );
    const q1 = await client.callTool({
      name: "ora_query_context",
      arguments: { target: "validateSession", hops: 1 },
    });
    assert.notEqual(q1.isError, true);
    const q1Data = JSON.parse(q1.content[0].text);
    assert.equal(q1Data.auto_synced, true, "First query without graph must auto-sync");
    assert.equal(q1Data.matched_nodes[0].name, "validateSession");
    assert.equal(q1Data.involved_node_ids, undefined, "Internal involved_* fields must not leak");
    assert.equal(q1Data.involved_files, undefined);

    // 3. Upsert feature anchored to validateSession + one missing anchor
    const valId = q1Data.matched_nodes[0].id;
    const u1 = await client.callTool({
      name: "ora_upsert_feature",
      arguments: {
        feature_id: "session-guard",
        title: "Session Guard",
        invariants: ["Never skip signature check"],
        rejected_alternatives: ["No unsigned cookies"],
        code_graph_anchors: [valId, "src/missing.ts:nope"],
        workspace: sb.workspace,
      },
    });
    assert.notEqual(u1.isError, true);
    const u1Data = JSON.parse(u1.content[0].text);
    assert.equal(u1Data.saved, true);
    assert.deepEqual(u1Data.validated_anchors, [valId]);
    assert.deepEqual(u1Data.missing_anchors, ["src/missing.ts:nope"]);

    // 4. Query context now returns bound invariants & rejected_alternatives
    const q2 = await client.callTool({
      name: "ora_query_context",
      arguments: { target: "validateSession", workspace: sb.workspace },
    });
    const q2Data = JSON.parse(q2.content[0].text);
    assert.equal(q2Data.invariants.length, 1);
    assert.equal(q2Data.rejected_alternatives.length, 1);

    // 5. Delete src/auth.ts and run ora_sync_code_graph -> reports stale_anchors
    fs.unlinkSync(path.join(sb.workspace, "src/auth.ts"));
    const s1 = await client.callTool({
      name: "ora_sync_code_graph",
      arguments: { mode: "full", workspace: sb.workspace },
    });
    const s1Data = JSON.parse(s1.content[0].text);
    assert.ok(s1Data.stale_anchors.some((a) => a.feature_id === "session-guard" && a.anchor === valId));

    // 6. Run real failing command via ora_run_captured (non-zero exit_code must NOT set isError=true)
    const cmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      'console.log("line1"); console.error("TypeError: auth_403_boom Bearer secret_e2e_tok999"); process.exit(1);'
    )}`;
    const r1 = await client.callTool({
      name: "ora_run_captured",
      arguments: { command: cmd, intent_id: "intent-e2e-1", workspace: sb.workspace },
    });
    assert.notEqual(r1.isError, true);
    const r1Data = JSON.parse(r1.content[0].text);
    assert.equal(r1Data.exit_code, 1);
    assert.ok(r1Data.trace_id);
    assert.equal(r1.content[0].text.includes("secret_e2e_tok999"), false);

    // 7. Search traces & verify hit
    const sr1 = await client.callTool({
      name: "ora_search_traces",
      arguments: { query: "auth_403_boom", only_errors: true, workspace: sb.workspace },
    });
    const sr1Data = JSON.parse(sr1.content[0].text);
    assert.equal(sr1Data.hits.length, 1);
    assert.equal(sr1Data.hits[0].trace_id, r1Data.trace_id);

    // 8. Read trace slice + grep
    const sl1 = await client.callTool({
      name: "ora_read_trace_slice",
      arguments: { trace_id: r1Data.trace_id, grep: "auth_403_boom", workspace: sb.workspace },
    });
    assert.notEqual(sl1.isError, true);
    const sl1Data = JSON.parse(sl1.content[0].text);
    assert.ok(sl1Data.content.includes("auth_403_boom"));
    assert.equal(sl1Data.content.includes("secret_e2e_tok999"), false);

    // 9. Error boundaries: invalid explicit workspace must NOT fallback; traversal trace_id must fail
    const badWs = await client.callTool({
      name: "ora_search_traces",
      arguments: { query: "test", workspace: path.join(sb.root, "does-not-exist") },
    });
    assert.equal(badWs.isError, true);

    const badTrace = await client.callTool({
      name: "ora_read_trace_slice",
      arguments: { trace_id: "../etc/passwd", workspace: sb.workspace },
    });
    assert.equal(badTrace.isError, true);
  } finally {
    await client.close().catch(() => {});
    await ora.close().catch(() => {});
    sb.cleanup();
  }
});

test("G6.3: Hooks (track-workspace & session-boot) enforce 0-token, zero-pollution, stale detection & unfinished DAG notice", async () => {
  const sb = makeSandbox("ora-g6-hooks-");
  try {
    // 1. Non-Ora workspace: session-boot records session but must NOT create .agents/
    const outClean = runSessionBoot(
      { workspacePaths: [sb.workspace], conversationId: "conv-clean", hookEventName: "SessionStart" },
      { dataDir: sb.dataDir, enableBackgroundSync: false }
    );
    assert.deepEqual(outClean, {});
    assert.equal(fs.existsSync(path.join(sb.workspace, ".agents")), false, "Must not pollute non-Ora workspace");
    const sess = readActiveSession(sb.dataDir);
    assert.equal(sess?.workspace, path.resolve(sb.workspace));
    assert.equal(ORA_PLUGIN_NAME, "ora");

    // Verify resolveWorkspaceDir prioritizes explicit over session and rejects invalid explicit
    const resolved = resolveWorkspaceDir({ dataDir: sb.dataDir, allowCwdFallback: false });
    assert.equal(resolved.workspaceDir, path.resolve(sb.workspace));

    // 2. Ora-enabled workspace with modified source file -> graph-status.json marked stale
    seedPolyglotRepo(sb.workspace);
    await scanWorkspaceFallback(sb.workspace, { mode: "full" });
    const authPath = path.join(sb.workspace, "src/auth.ts");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(authPath, future, future);

    runSessionBoot(
      { workspacePaths: [sb.workspace], conversationId: "conv-stale", hookEventName: "SessionStart" },
      { dataDir: sb.dataDir, enableBackgroundSync: false }
    );
    const paths = getOraPaths(sb.workspace);
    const statusJson = JSON.parse(fs.readFileSync(paths.graphStatusFile, "utf8"));
    assert.equal(statusJson.status, "stale");

    // 3. Unfinished DAG state -> emits 0-token single-line metadata.user_markdown
    fs.mkdirSync(paths.runtimeDir, { recursive: true });
    fs.writeFileSync(
      paths.dagStateFile,
      JSON.stringify({
        plan_id: "auth-refactor",
        status: "running",
        nodes: [
          { id: "n1", status: "done" },
          { id: "n2", status: "ready" },
          { id: "n3", status: "failed" },
        ],
      }),
      "utf8"
    );
    const outDag = runSessionBoot(
      { workspacePaths: [sb.workspace], conversationId: "conv-dag", hookEventName: "SessionStart" },
      { dataDir: sb.dataDir, enableBackgroundSync: false }
    );
    const sysMsg = outDag?.injectSteps?.[0]?.systemMessage;
    assert.ok(sysMsg, "Unfinished DAG should emit injectSteps.systemMessage");
    assert.equal(sysMsg.systemMessage, "", "Model-visible systemMessage must stay empty (0-token)");
    assert.ok(sysMsg.metadata?.user_markdown?.includes("auth-refactor"));

    // 4. Built hook bundles smoke test (scripts/track-workspace.mjs & scripts/session-boot.mjs)
    const trackBundle = path.join(PLUGIN_ROOT, "scripts", "track-workspace.mjs");
    const bootBundle = path.join(PLUGIN_ROOT, "scripts", "session-boot.mjs");
    assert.equal(fs.existsSync(trackBundle), true, "scripts/track-workspace.mjs must be built first");
    assert.equal(fs.existsSync(bootBundle), true, "scripts/session-boot.mjs must be built first");

    const pTrack = spawnSync(process.execPath, [trackBundle], {
      input: JSON.stringify({
        workspacePaths: [sb.workspace],
        conversationId: "conv-cli-track",
        hookEventName: "PreInvocation",
      }),
      encoding: "utf8",
      env: { ...process.env, PLUGIN_DATA: sb.dataDir },
    });
    assert.equal(pTrack.status, 0);
    assert.equal(pTrack.stdout.trim(), "{}");

    const pBoot = spawnSync(process.execPath, [bootBundle], {
      input: JSON.stringify({
        workspacePaths: [sb.workspace],
        conversationId: "conv-cli-boot",
        hookEventName: "SessionStart",
      }),
      encoding: "utf8",
      env: { ...process.env, PLUGIN_DATA: sb.dataDir, ORA_BOOT_BG_SYNC: "0" },
    });
    assert.equal(pBoot.status, 0);
    const bootParsed = JSON.parse(pBoot.stdout.trim());
    assert.equal(bootParsed?.injectSteps?.[0]?.systemMessage?.systemMessage, "");
  } finally {
    sb.cleanup();
  }
});

test("G6.4: Bundled dist/server.mjs passes real Stdio JSON-RPC smoke test & --sync-graph CLI", async () => {
  const serverBundle = path.join(PLUGIN_ROOT, "dist", "server.mjs");
  assert.equal(fs.existsSync(serverBundle), true, "dist/server.mjs must be built first (run npm run build)");

  const sb = makeSandbox("ora-g6-dist-");
  seedPolyglotRepo(sb.workspace);

  // 1. CLI --sync-graph smoke test
  const syncProc = spawnSync(process.execPath, [serverBundle, "--sync-graph", sb.workspace], {
    encoding: "utf8",
    env: { ...process.env, PLUGIN_DATA: sb.dataDir },
  });
  assert.equal(syncProc.status, 0, `--sync-graph failed: ${syncProc.stderr}`);
  assert.equal(syncProc.stdout, "", "--sync-graph must not pollute stdout");
  const paths = getOraPaths(sb.workspace);
  assert.equal(fs.existsSync(paths.codeGraphFile), true);
  assert.equal(JSON.parse(fs.readFileSync(paths.graphStatusFile, "utf8")).status, "fresh");

  // 2. Real Stdio JSON-RPC server smoke test
  const child = spawn(process.execPath, [serverBundle, `--data-dir=${sb.dataDir}`], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PLUGIN_DATA: sb.dataDir },
  });

  let stdoutBuf = "";
  const badStdoutLines = [];
  const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split("\n");
    stdoutBuf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch {
        badStdoutLines.push(line);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const init = await rpc(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "dist-smoke", version: "1.0.0" },
    });
    assert.equal(init.result?.serverInfo?.name, "ora");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const listRes = await rpc(2, "tools/list", {});
    assert.equal(listRes.result?.tools?.length, 10);

    const resList = await rpc(5, "resources/list", {});
    assert.ok(
      Array.isArray(resList.result?.resources) &&
        resList.result.resources.some((r) => r.uri === ORA_PANEL_RESOURCE_URI),
      `Expected resources/list to include ${ORA_PANEL_RESOURCE_URI}`
    );

    const syncCall = await rpc(3, "tools/call", {
      name: "ora_sync_code_graph",
      arguments: { mode: "incremental", workspace: sb.workspace },
    });
    assert.notEqual(syncCall.result?.isError, true);
    assert.ok(syncCall.result?.structuredContent?.nodes_count > 10);

    const runCall = await rpc(4, "tools/call", {
      name: "ora_run_captured",
      arguments: {
        command: `${JSON.stringify(process.execPath)} -e "console.log('dist smoke ok')"`,
        workspace: sb.workspace,
      },
    });
    assert.notEqual(runCall.result?.isError, true);
    assert.equal(runCall.result?.structuredContent?.exit_code, 0);
    assert.deepEqual(badStdoutLines, [], "stdout must contain only valid JSON-RPC frames");
  } finally {
    child.kill();
    sb.cleanup();
  }
});

// =============================================================================
// Group 7: Phase 2 Stateless DAG Engine & MCP Tools (server/dag-store.mjs)
// =============================================================================

test("G7.1: DAG cycle detection rejects self/2-node/3-node cycles, unknown prereqs & duplicates, while passing diamond DAG", () => {
  const sb = makeSandbox("ora-g7-cycles-");
  try {
    // 1. Self-loop
    const selfLoop = detectCycles([{ id: "a", prereqs: ["a"] }]);
    assert.equal(selfLoop.hasCycle, true);
    assert.ok(selfLoop.cycles.length >= 1);

    // 2. 2-node cycle
    const twoCycle = detectCycles([
      { id: "a", prereqs: ["b"] },
      { id: "b", prereqs: ["a"] },
    ]);
    assert.equal(twoCycle.hasCycle, true);

    // 3. 3-node cycle embedded with valid node
    const threeCycle = detectCycles([
      { id: "root", prereqs: [] },
      { id: "a", prereqs: ["root", "c"] },
      { id: "b", prereqs: ["a"] },
      { id: "c", prereqs: ["b"] },
    ]);
    assert.equal(threeCycle.hasCycle, true);
    assert.deepEqual(threeCycle.topoOrder, []);

    // 4. Diamond DAG must pass with valid topological ordering
    const diamond = detectCycles([
      { id: "d", prereqs: ["b", "c"] },
      { id: "b", prereqs: ["a"] },
      { id: "c", prereqs: ["a"] },
      { id: "a", prereqs: [] },
    ]);
    assert.equal(diamond.hasCycle, false);
    assert.deepEqual(diamond.cycles, []);
    assert.equal(diamond.topoOrder[0], "a");
    assert.equal(diamond.topoOrder[3], "d");

    // 5. planDag rejects cycle BEFORE writing to exploration.jsonl
    const paths = getOraPaths(sb.workspace);
    assert.throws(
      () =>
        planDag(sb.workspace, {
          goal: "Cyclic goal",
          intents: [
            { id: "x", title: "X", prereqs: ["y"] },
            { id: "y", title: "Y", prereqs: ["x"] },
          ],
        }),
      (err) => err && err.code === "ERR_DAG_CYCLE"
    );
    assert.equal(fs.existsSync(paths.explorationFile), false, "Cyclic plan must NOT write exploration.jsonl");

    // 6. planDag rejects unknown prereq and duplicate intent ids
    assert.throws(
      () =>
        planDag(sb.workspace, {
          goal: "Missing prereq",
          intents: [{ id: "step1", title: "Step 1", prereqs: ["ghost"] }],
        }),
      (err) => err && err.code === "ERR_UNKNOWN_PREREQ"
    );
    assert.throws(
      () =>
        planDag(sb.workspace, {
          goal: "Dup ids",
          intents: [
            { id: "dup", title: "First" },
            { id: "dup", title: "Second" },
          ],
        }),
      (err) => err && err.code === "ERR_DUPLICATE_INTENT"
    );
  } finally {
    sb.cleanup();
  }
});

test("G7.2: Prerequisite unlock order, 2-failure stop-loss + hint resume, and handoff-snapshot.md structure", () => {
  const sb = makeSandbox("ora-g7-frontier-");
  try {
    const paths = getOraPaths(sb.workspace);

    const planned = planDag(sb.workspace, {
      plan_id: "auth-rollout",
      goal: "Roll out token verification Bearer leaked_goal_secret_123",
      intents: [
        { id: "a", title: "Audit auth parser", anchors: ["src/auth.ts"], priority: 10 },
        { id: "b", title: "Patch verifyToken", prereqs: ["a"], anchors: ["src/auth.ts:verifyToken"] },
        { id: "c", title: "Add unit tests", prereqs: ["a"], anchors: ["tests/auth.test.ts"] },
        { id: "d", title: "Integration rollout", prereqs: ["b", "c"], anchors: ["src/api.ts"] },
      ],
    });
    assert.equal(planned.plan_id, "auth-rollout");
    assert.deepEqual(planned.ready_intents, ["a"]);

    // Verify initial handoff-snapshot.md contains all 4 required sections and redacts secrets
    assert.equal(fs.existsSync(paths.handoffSnapshotFile), true);
    const snap1 = fs.readFileSync(paths.handoffSnapshotFile, "utf8");
    for (const heading of ["## Goal", "## Verified Facts", "## Open Intents", "## Anchored Files"]) {
      assert.ok(snap1.includes(heading), `handoff-snapshot.md must contain ${heading}`);
    }
    assert.equal(snap1.includes("leaked_goal_secret_123"), false, "handoff snapshot must redact secrets");

    // 1st failure on "a": stays retry_ready, does NOT unlock b/c
    const fail1 = recordFact(sb.workspace, {
      intent_id: "a",
      status: "failed",
      summary: "Transient timeout contacting test fixture",
    });
    assert.equal(fail1.consecutive_failures, 1);
    assert.equal(fail1.needs_human_hint, false);
    assert.deepEqual(fail1.newly_unlocked, []);
    const fAfterFail1 = computeFrontier(rebuildDagState(sb.workspace), 5);
    assert.deepEqual(fAfterFail1.ready.map((r) => r.id), ["a"]);
    assert.equal(fAfterFail1.ready[0].status, "retry_ready");

    // 2nd consecutive failure on "a": trips circuit breaker -> status="blocked", require_human_hint=true
    const fail2 = recordFact(sb.workspace, {
      intent_id: "a",
      status: "failed",
      summary: "Missing mock key schema Bearer secret_fail_tok_888",
    });
    assert.equal(fail2.consecutive_failures, 2);
    assert.equal(fail2.intent_status, "blocked");
    assert.equal(fail2.require_human_hint, true);
    assert.equal(fail2.needs_human_hint, true);
    assert.ok(fail2.stop_loss_message);
    const stateAfterFail2 = rebuildDagState(sb.workspace);
    assert.equal(stateAfterFail2.intents.a.status, "blocked");
    const fAfterFail2 = computeFrontier(stateAfterFail2, 5);
    assert.deepEqual(fAfterFail2.ready, []);
    assert.equal(fAfterFail2.require_human_hint, true);
    assert.equal(fAfterFail2.needs_human_hint.length, 1);
    assert.equal(fAfterFail2.needs_human_hint[0].id, "a");
    assert.equal(fAfterFail2.needs_human_hint[0].status, "blocked");

    // Human provides hint -> clears circuit breaker and returns "a" to ready frontier
    const hinted = recordFact(sb.workspace, {
      intent_id: "a",
      status: "hint",
      summary: "Use HS256 test key from fixtures/test-keys.json",
    });
    assert.equal(hinted.require_human_hint, false);
    assert.equal(hinted.needs_human_hint, false);
    assert.equal(hinted.consecutive_failures, 0);
    const fAfterHint = computeFrontier(rebuildDagState(sb.workspace), 5);
    assert.deepEqual(fAfterHint.ready.map((r) => r.id), ["a"]);
    assert.ok(fAfterHint.ready[0].hints[0].includes("HS256"));

    // Seed per-intent passing traces in .agents/runtime/traces.jsonl for hard Evidence Gate verification
    const passTraceA = "tr_20261210010101_aabb0001";
    const passTraceB = "tr_20261210010102_aabb0002";
    const passTraceD = "tr_20261210010103_aabb0003";
    for (const [tid, iid] of [
      [passTraceA, "a"],
      [passTraceB, "b"],
      [passTraceD, "d"],
    ]) {
      appendTraceRecord(sb.workspace, {
        trace_id: tid,
        intent_id: iid,
        source: "capture_once",
        command: "npm test",
        exit_code: 0,
        summary: "all tests passed",
      });
    }

    // Mark "a" done with verified trace -> unlocks BOTH "b" and "c", but NOT "d"
    const verA = recordFact(sb.workspace, {
      intent_id: "a",
      status: "done",
      summary: "Audited parser and confirmed alg allowlist gap",
      evidence: ["src/auth.ts:12-20"],
      evidence_trace_id: passTraceA,
    });
    assert.equal(verA.recorded, true);
    assert.equal(verA.gate_rejected, false);
    assert.deepEqual([...verA.newly_unlocked].sort(), ["b", "c"]);

    // Verify "c" (using explicit skip_evidence_reason) and mark "b" as skipped -> "d" MUST stay locked
    const verC = recordFact(sb.workspace, {
      intent_id: "c",
      status: "done",
      summary: "Added unit tests spec checklist",
      skip_evidence_reason: "Test checklist design document only",
    });
    assert.equal(verC.recorded, true);
    recordFact(sb.workspace, { intent_id: "b", status: "skipped", summary: "Deferred temporarily" });
    const fWhileBSkipped = computeFrontier(rebuildDagState(sb.workspace), 5);
    assert.equal(
      fWhileBSkipped.ready.some((r) => r.id === "d"),
      false,
      "Downstream intent 'd' must not unlock unless all prereqs are verified facts"
    );

    // Verify "b" with passing evidence_trace_id -> now "d" unlocks!
    const verB = recordFact(sb.workspace, {
      intent_id: "b",
      status: "done",
      summary: "Patched verifyToken with explicit allowlist",
      evidence_trace_id: passTraceB,
      anchors: ["src/token-policy.ts"],
    });
    assert.equal(verB.recorded, true);
    assert.deepEqual(verB.newly_unlocked, ["d"]);
    assert.equal(verB.all_done, false);

    // Verify "d" -> DAG completes and handoff snapshot updates with all verified facts & anchors
    const verD = recordFact(sb.workspace, {
      intent_id: "d",
      status: "done",
      summary: "Integration rollout verified green",
      evidence_trace_id: passTraceD,
    });
    assert.equal(verD.recorded, true);
    assert.equal(verD.all_done, true);

    const finalSnap = fs.readFileSync(paths.handoffSnapshotFile, "utf8");
    assert.ok(finalSnap.includes("Audited parser"));
    assert.ok(finalSnap.includes("src/token-policy.ts"));
    assert.ok(finalSnap.includes("All intents completed."));
    assert.equal(finalSnap.includes("secret_fail_tok_888"), false);

    // SessionStart hook must NOT emit unfinished DAG notice once completed
    assert.equal(buildUnfinishedDagNotice(sb.workspace), null);
  } finally {
    sb.cleanup();
  }
});

test("G7.3: exploration.jsonl append-only replay determinism, append mode, corrupted-line tolerance & redaction", () => {
  const sb = makeSandbox("ora-g7-replay-");
  try {
    const paths = getOraPaths(sb.workspace);

    planDag(sb.workspace, {
      plan_id: "replay-check",
      goal: "Verify JSONL replay",
      intents: [
        { id: "n1", title: "Step 1", anchors: ["src/a.ts"] },
        { id: "n2", title: "Step 2", prereqs: ["n1"], anchors: ["src/b.ts"] },
      ],
    });

    // Append mode adds n3 depending on n2 without losing n1/n2
    planDag(sb.workspace, {
      goal: "Verify JSONL replay",
      mode: "append",
      intents: [{ id: "n3", title: "Step 3", prereqs: ["n2"], anchors: ["src/c.ts"] }],
    });

    // Direct appendExplorationEvent with secret + corrupted raw lines on disk
    appendExplorationEvent(sb.workspace, {
      type: "fact",
      plan_id: "replay-check",
      intent_id: "n1",
      status: "done",
      outcome: "verified",
      summary: `Completed n1 using ${["sk", "proj", "secretReplayKey1234567890abcdef"].join("-")}`,
      evidence: ["src/a.ts:10"],
    });
    fs.appendFileSync(paths.explorationFile, '{"broken": true\nnot-json\n[]\n', "utf8");

    const diskRaw = fs.readFileSync(paths.explorationFile, "utf8");
    assert.equal(diskRaw.includes("secretReplayKey1234567890abcdef"), false, "exploration.jsonl must redact secrets");

    const stateA = rebuildDagState(sb.workspace);
    const stateB = rebuildDagState(sb.workspace);
    assert.deepEqual(stateA, stateB, "JSONL replay must be 100% deterministic");
    assert.equal(stateA.corrupted_lines, 3);
    assert.deepEqual(stateA.intent_order, ["n1", "n2", "n3"]);
    assert.deepEqual(stateA.verified_ids, ["n1"]);

    const frontier = computeFrontier(stateA, 10);
    assert.deepEqual(frontier.ready.map((r) => r.id), ["n2"]);

    // Manual writeHandoffSnapshot succeeds cleanly and reflects replayed state
    const snap = writeHandoffSnapshot(sb.workspace, stateA);
    assert.ok(snap.content.includes("[READY] `n2`"));
    assert.ok(snap.content.includes("[PENDING] `n3`"));

    // Even if dag_state.json is removed, session-boot can reconstruct unfinished DAG notice from exploration.jsonl
    if (fs.existsSync(paths.dagStateFile)) fs.unlinkSync(paths.dagStateFile);
    const notice = buildUnfinishedDagNotice(sb.workspace);
    assert.ok(notice && notice.includes("replay-check"), `Expected unfinished DAG notice from exploration.jsonl, got: ${notice}`);
  } finally {
    sb.cleanup();
  }
});

test("G7.4: MCP E2E for ora_plan_dag, ora_get_frontier (auto code+feature context snapshot) & ora_record_fact", async () => {
  const sb = makeSandbox("ora-g7-mcp-dag-");
  const ora = createOraServer({
    dataDir: sb.dataDir,
    disableBackgroundPrune: true,
    allowCwdFallback: false,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "ora-dag-client", version: "1.0.0" });

  try {
    seedPolyglotRepo(sb.workspace);
    await Promise.all([ora.server.connect(serverTransport), client.connect(clientTransport)]);

    // Sync code graph & bind a feature invariant to validateSession
    await client.callTool({
      name: "ora_sync_code_graph",
      arguments: { mode: "full", workspace: sb.workspace },
    });
    await client.callTool({
      name: "ora_upsert_feature",
      arguments: {
        feature_id: "auth-invariants",
        title: "Auth Invariants",
        invariants: ["Always validate token via AuthService.verifyToken"],
        rejected_alternatives: ["Never trust unverified role claims"],
        code_graph_anchors: ["src/auth.ts"],
        workspace: sb.workspace,
      },
    });

    // 1. Cyclic DAG must return isError=true with ERR_DAG_CYCLE
    const badPlan = await client.callTool({
      name: "ora_plan_dag",
      arguments: {
        goal: "Bad cycle",
        intents: [
          { id: "c1", title: "C1", prereqs: ["c2"] },
          { id: "c2", title: "C2", prereqs: ["c1"] },
        ],
        workspace: sb.workspace,
      },
    });
    assert.equal(badPlan.isError, true);
    assert.equal(JSON.parse(badPlan.content[0].text).code, "ERR_DAG_CYCLE");

    // 2. Plan valid 2-step DAG anchored to real code symbols with scope_files
    const goodPlan = await client.callTool({
      name: "ora_plan_dag",
      arguments: {
        plan_id: "auth-e2e-plan",
        goal: "Harden auth validation and API handler",
        intents: [
          {
            id: "step-auth",
            title: "Verify session logic",
            anchors: ["validateSession"],
            scope_files: ["src/auth.ts"],
            acceptance: ["validateSession checks signature"],
          },
          {
            id: "step-api",
            title: "Update API handler",
            prereqs: ["step-auth"],
            anchors: ["handleAuthRequest"],
            scope_files: ["src/api.ts"],
          },
        ],
        workspace: sb.workspace,
      },
    });
    assert.notEqual(goodPlan.isError, true);
    const planData = JSON.parse(goodPlan.content[0].text);
    assert.deepEqual(planData.ready_intents, ["step-auth"]);

    // 3. ora_get_frontier returns step-auth with auto-bundled context_slice + feature invariants
    const fr1 = await client.callTool({
      name: "ora_get_frontier",
      arguments: { max_items: 5, workspace: sb.workspace },
    });
    assert.notEqual(fr1.isError, true);
    const fr1Data = JSON.parse(fr1.content[0].text);
    assert.deepEqual(fr1Data.ready_intents, ["step-auth"]);
    assert.equal(fr1Data.frontier.length, 1);
    assert.equal(fr1Data.frontier[0].id, "step-auth");
    assert.deepEqual(fr1Data.frontier[0].scope_files, ["src/auth.ts"]);
    const slice1 = fr1Data.frontier[0].context_slice;
    assert.ok(slice1, "Expected auto-bundled context_slice for anchored intent");
    assert.ok(slice1.matched_nodes.some((n) => n.name === "validateSession"));
    assert.ok(slice1.callers.some((n) => n.name === "handleAuthRequest"));
    assert.ok(
      slice1.invariants.some((inv) => inv.text.includes("AuthService.verifyToken")),
      "context_slice must include bound feature invariants"
    );
    assert.ok(
      slice1.rejected_alternatives.some((r) => r.text.includes("unverified role claims")),
      "context_slice must include rejected alternatives"
    );

    // 4. Run real passing command via ora_run_captured, then pass evidence_trace_id to ora_record_fact
    const okRun = await client.callTool({
      name: "ora_run_captured",
      arguments: {
        command: `${JSON.stringify(process.execPath)} -e "console.log('auth ok')"`,
        intent_id: "step-auth",
        workspace: sb.workspace,
      },
    });
    const okRunData = JSON.parse(okRun.content[0].text);
    assert.equal(okRunData.exit_code, 0);

    const rec1 = await client.callTool({
      name: "ora_record_fact",
      arguments: {
        intent_id: "step-auth",
        status: "done",
        evidence_trace_id: okRunData.trace_id,
        summary: "validateSession delegates properly to AuthService.verifyToken",
        evidence: ["src/auth.ts:18-21"],
        workspace: sb.workspace,
      },
    });
    assert.notEqual(rec1.isError, true);
    const rec1Data = JSON.parse(rec1.content[0].text);
    assert.equal(rec1Data.recorded, true);
    assert.equal(rec1Data.gate_rejected, false);
    assert.deepEqual(rec1Data.newly_unlocked, ["step-api"]);

    // 5. ora_get_frontier now returns step-api with prereq_facts from step-auth + its own context_slice
    const fr2 = await client.callTool({
      name: "ora_get_frontier",
      arguments: { workspace: sb.workspace },
    });
    const fr2Data = JSON.parse(fr2.content[0].text);
    assert.deepEqual(fr2Data.frontier.map((f) => f.id), ["step-api"]);
    assert.equal(fr2Data.frontier[0].prereq_facts.length, 1);
    assert.equal(fr2Data.frontier[0].prereq_facts[0].intent_id, "step-auth");
    assert.ok(fr2Data.frontier[0].context_slice.matched_nodes.some((n) => n.name === "handleAuthRequest"));
  } finally {
    await client.close().catch(() => {});
    await ora.close().catch(() => {});
    sb.cleanup();
  }
});

test("G7.5: Autopilot hard gates — Evidence Gate rejects failed/missing trace_id & 2-failure Circuit Breaker blocks intent with require_human_hint", async () => {
  const sb = makeSandbox("ora-g7-autopilot-gates-");
  const ora = createOraServer({
    dataDir: sb.dataDir,
    disableBackgroundPrune: true,
    allowCwdFallback: false,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "ora-autopilot-client", version: "1.0.0" });

  try {
    await Promise.all([ora.server.connect(serverTransport), client.connect(clientTransport)]);

    await client.callTool({
      name: "ora_plan_dag",
      arguments: {
        plan_id: "autopilot-gate-plan",
        goal: "Verify hard Evidence Gate and Failure Circuit Breaker",
        intents: [
          { id: "task-a", title: "Implement parser", scope_files: ["src/parser.mjs"] },
          { id: "task-b", title: "Wire parser into CLI", prereqs: ["task-a"], scope_files: ["src/cli.mjs"] },
          { id: "task-c", title: "Flaky migration step", scope_files: ["src/migrate.mjs"] },
        ],
        workspace: sb.workspace,
      },
    });

    // --- Gate 1A: status="done" without evidence_trace_id or skip_evidence_reason -> rejected ---
    const missingEv = await client.callTool({
      name: "ora_record_fact",
      arguments: {
        intent_id: "task-a",
        status: "done",
        summary: "Claimed done without running tests",
        workspace: sb.workspace,
      },
    });
    assert.notEqual(missingEv.isError, true);
    const missingEvData = JSON.parse(missingEv.content[0].text);
    assert.equal(missingEvData.recorded, false);
    assert.equal(missingEvData.gate_rejected, true);
    assert.ok(typeof missingEvData.reason === "string" && missingEvData.reason.length > 0);
    assert.deepEqual(missingEvData.newly_unlocked, []);

    // --- Gate 1B: failing evidence_trace_id (exit_code !== 0) -> rejected and task-b stays locked ---
    const failingRun = await client.callTool({
      name: "ora_run_captured",
      arguments: {
        command: `${JSON.stringify(process.execPath)} -e "console.error('AssertionError: parser broke'); process.exit(1);"`,
        intent_id: "task-a",
        workspace: sb.workspace,
      },
    });
    const failingRunData = JSON.parse(failingRun.content[0].text);
    assert.equal(failingRunData.exit_code, 1);

    const rejectedDone = await client.callTool({
      name: "ora_record_fact",
      arguments: {
        intent_id: "task-a",
        status: "done",
        evidence_trace_id: failingRunData.trace_id,
        summary: "Trying to mark done with failing trace",
        workspace: sb.workspace,
      },
    });
    assert.notEqual(rejectedDone.isError, true);
    const rejectedData = JSON.parse(rejectedDone.content[0].text);
    assert.equal(rejectedData.recorded, false);
    assert.equal(rejectedData.gate_rejected, true);
    assert.equal(rejectedData.trace_exit_code, 1);
    assert.ok(rejectedData.reason.includes("exit_code=1"));
    assert.deepEqual(rejectedData.newly_unlocked, []);

    // Confirm task-b is NOT unlocked in frontier
    const frontierAfterReject = JSON.parse(
      (
        await client.callTool({
          name: "ora_get_frontier",
          arguments: { workspace: sb.workspace },
        })
      ).content[0].text
    );
    assert.equal(
      frontierAfterReject.ready_intents.includes("task-b"),
      false,
      "Downstream task-b MUST NOT unlock after gate_rejected"
    );
    assert.equal(rebuildDagState(sb.workspace).intents["task-a"].status, "ready");

    // --- Gate 1C: non-existent evidence_trace_id -> rejected ---
    const ghostDone = await client.callTool({
      name: "ora_record_fact",
      arguments: {
        intent_id: "task-a",
        status: "done",
        evidence_trace_id: "tr_20261210999999_deadbeef",
        summary: "Fabricated trace id",
        workspace: sb.workspace,
      },
    });
    const ghostData = JSON.parse(ghostDone.content[0].text);
    assert.equal(ghostData.recorded, false);
    assert.equal(ghostData.gate_rejected, true);
    assert.ok(ghostData.reason.includes("not found"));

    // --- Gate 1D: real passing evidence_trace_id (exit_code === 0) -> accepted & unlocks task-b ---
    const passingRun = await client.callTool({
      name: "ora_run_captured",
      arguments: {
        command: `${JSON.stringify(process.execPath)} -e "console.log('parser tests green')"`,
        intent_id: "task-a",
        workspace: sb.workspace,
      },
    });
    const passingRunData = JSON.parse(passingRun.content[0].text);
    assert.equal(passingRunData.exit_code, 0);

    const acceptedDone = await client.callTool({
      name: "ora_record_fact",
      arguments: {
        intent_id: "task-a",
        status: "done",
        evidence_trace_id: passingRunData.trace_id,
        summary: "Parser implemented and verified green",
        workspace: sb.workspace,
      },
    });
    const acceptedData = JSON.parse(acceptedDone.content[0].text);
    assert.equal(acceptedData.recorded, true);
    assert.equal(acceptedData.gate_rejected, false);
    assert.equal(acceptedData.intent_status, "done");
    assert.deepEqual(acceptedData.newly_unlocked, ["task-b"]);

    // --- Gate 2: Failure Circuit Breaker — 2 consecutive failed outcomes -> blocked + require_human_hint: true ---
    const f1 = JSON.parse(
      (
        await client.callTool({
          name: "ora_record_fact",
          arguments: {
            intent_id: "task-c",
            status: "failed",
            summary: "Migration failed attempt 1: column missing",
            workspace: sb.workspace,
          },
        })
      ).content[0].text
    );
    assert.equal(f1.recorded, true);
    assert.equal(f1.consecutive_failures, 1);
    assert.equal(f1.intent_status, "failed");
    assert.equal(f1.require_human_hint, false);

    const f2 = JSON.parse(
      (
        await client.callTool({
          name: "ora_record_fact",
          arguments: {
            intent_id: "task-c",
            status: "failed",
            summary: "Migration failed attempt 2: foreign key mismatch",
            workspace: sb.workspace,
          },
        })
      ).content[0].text
    );
    assert.equal(f2.recorded, true);
    assert.equal(f2.consecutive_failures, 2);
    assert.equal(f2.intent_status, "blocked");
    assert.equal(f2.require_human_hint, true);
    assert.ok(f2.stop_loss_message && f2.stop_loss_message.includes("blocked"));

    // Confirm replayed state, dag_state.json mirror, and ora_get_frontier all reflect blocked + require_human_hint
    const replayed = rebuildDagState(sb.workspace);
    assert.equal(replayed.intents["task-c"].status, "blocked");
    assert.equal(replayed.intents["task-c"].require_human_hint, true);

    const paths = getOraPaths(sb.workspace);
    const mirror = JSON.parse(fs.readFileSync(paths.dagStateFile, "utf8"));
    const mirrorC = mirror.nodes.find((n) => n.id === "task-c");
    assert.equal(mirrorC?.status, "blocked");
    assert.equal(mirrorC?.require_human_hint, true);

    const frBlocked = JSON.parse(
      (
        await client.callTool({
          name: "ora_get_frontier",
          arguments: { workspace: sb.workspace },
        })
      ).content[0].text
    );
    assert.equal(frBlocked.ready_intents.includes("task-c"), false, "Blocked intent must leave ready_intents");
    assert.equal(frBlocked.require_human_hint, true);
    assert.ok(frBlocked.needs_human_hint.some((h) => h.id === "task-c" && h.status === "blocked"));

    // Ad-hoc (unplanned) intent_id hitting 2 consecutive failures also trips circuit breaker from exploration.jsonl
    const adhoc1 = recordFact(sb.workspace, { intent_id: "adhoc-x", status: "failed", summary: "fail 1" });
    assert.equal(adhoc1.require_human_hint, false);
    const adhoc2 = recordFact(sb.workspace, { intent_id: "adhoc-x", status: "failed", summary: "fail 2" });
    assert.equal(adhoc2.consecutive_failures, 2);
    assert.equal(adhoc2.intent_status, "blocked");
    assert.equal(adhoc2.require_human_hint, true);
  } finally {
    await client.close().catch(() => {});
    await ora.close().catch(() => {});
    sb.cleanup();
  }
});

// =============================================================================
// Group 8: Phase 2 PostToolUse 0-Token Capture Hook (server/hook-capture.mjs)
// =============================================================================

test("G8: PostToolUse hook-capture.mjs skips successes, captures failures & subagent completions with redaction, and always emits {}", () => {
  const sb = makeSandbox("ora-g8-hook-capture-");
  try {
    const paths = getOraPaths(sb.workspace);

    // 1. Verify hooks.json registration & matcher
    const hooksCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "hooks.json"), "utf8"));
    const postHooks = hooksCfg?.["ora-lifecycle"]?.PostToolUse;
    assert.ok(Array.isArray(postHooks) && postHooks.length >= 1, "hooks.json must register PostToolUse");
    assert.equal(postHooks[0].matcher, "run_command|execute|invoke_subagent|define_subagent");
    assert.equal(postHooks[0].hooks?.[0]?.command, "node ./scripts/hook-capture.mjs");
    assert.ok(postHooks[0].hooks?.[0]?.timeout <= 4, "PostToolUse timeout must be <= 4s");

    // 2. Successful run_command & execute must NOT write traces.jsonl
    const okRunOut = runHookCapture(
      {
        hookEventName: "PostToolUse",
        workspacePaths: [sb.workspace],
        conversationId: "conv-hook-1",
        stepIdx: 1,
        toolCall: { id: "tc-1", name: "run_command", args: { CommandLine: "npm test" } },
      },
      { dataDir: sb.dataDir }
    );
    assert.deepEqual(okRunOut, {});
    const okExecOut = runHookCapture(
      {
        hookEventName: "PostToolUse",
        workspacePaths: [sb.workspace],
        conversationId: "conv-hook-1",
        stepIdx: 2,
        toolCall: { id: "tc-2", name: "execute", args: { command: "echo hi" } },
      },
      { dataDir: sb.dataDir }
    );
    assert.deepEqual(okExecOut, {});
    assert.equal(fs.existsSync(paths.tracesFile), false, "Successful run_command/execute must not write traces.jsonl");

    // 3. Failing run_command -> captured to traces.jsonl with secret redaction and searchable via BM25
    const failRunOut = runHookCapture(
      {
        hookEventName: "PostToolUse",
        workspacePaths: [sb.workspace],
        conversationId: "conv-hook-1",
        stepIdx: 3,
        toolCall: {
          id: "tc-3",
          name: "run_command",
          args: { CommandLine: "curl -H 'Authorization: Bearer secret_hook_cmd_777' https://api.internal" },
        },
        error: `exit status 22: auth_hook_err_401 ${["sk", "proj", "hookSecretKey1234567890abcdef"].join("-")} in src/auth.ts:42`,
      },
      { dataDir: sb.dataDir }
    );
    assert.deepEqual(failRunOut, {});
    assert.equal(fs.existsSync(paths.tracesFile), true);

    const diskAfterFail = fs.readFileSync(paths.tracesFile, "utf8");
    assert.equal(diskAfterFail.includes("secret_hook_cmd_777"), false, "Hook must redact Bearer secrets");
    assert.equal(diskAfterFail.includes("hookSecretKey1234567890abcdef"), false, "Hook must redact API keys");

    const loaded1 = loadTraceRecords(sb.workspace, { bypassCache: true });
    assert.equal(loaded1.records.length, 1);
    assert.equal(loaded1.records[0].source, "post_tool_hook");
    assert.equal(loaded1.records[0].tool_name, "run_command");
    assert.equal(loaded1.records[0].exit_code, 22);

    const bm25Hit = searchTracesBm25(sb.workspace, "auth_hook_err_401", { only_errors: true });
    assert.equal(bm25Hit.hits.length, 1);

    // 4. Subagent completion (even without error) -> captured to traces.jsonl with redaction
    const subOut = runHookCapture(
      {
        hookEventName: "PostToolUse",
        workspacePaths: [sb.workspace],
        conversationId: "conv-hook-2",
        stepIdx: 4,
        toolCall: {
          id: "tc-4",
          name: "invoke_subagent",
          args: {
            TypeName: "research",
            Role: "Auth Auditor",
            Prompt: "Inspect postgres://admin:SuperSecretDbPass!@db.local:5432/app",
          },
        },
      },
      { dataDir: sb.dataDir }
    );
    assert.deepEqual(subOut, {});
    const diskAfterSub = fs.readFileSync(paths.tracesFile, "utf8");
    assert.equal(diskAfterSub.includes("SuperSecretDbPass!"), false, "Subagent capture must redact DB credentials");

    const loaded2 = loadTraceRecords(sb.workspace, { bypassCache: true });
    assert.equal(loaded2.records.length, 2);
    assert.equal(loaded2.records[1].source, "post_tool_hook");
    assert.equal(loaded2.records[1].tool_name, "invoke_subagent");
    assert.equal(loaded2.records[1].exit_code, 0);

    // 5. Built bundle smoke test: scripts/hook-capture.mjs (<4s, always outputs {} even on bad JSON)
    const hookBundle = path.join(PLUGIN_ROOT, "scripts", "hook-capture.mjs");
    assert.equal(fs.existsSync(hookBundle), true, "scripts/hook-capture.mjs must be built first");

    const t0 = performance.now();
    const pFail = spawnSync(process.execPath, [hookBundle], {
      input: JSON.stringify({
        hookEventName: "PostToolUse",
        workspacePaths: [sb.workspace],
        conversationId: "conv-cli-hook",
        stepIdx: 9,
        toolCall: {
          id: "tc-cli-1",
          name: "execute",
          args: { command: "npx tsc --noEmit" },
        },
        error: "exit status 2: TS2345 type mismatch",
      }),
      encoding: "utf8",
      timeout: 4000,
      env: { ...process.env, PLUGIN_DATA: sb.dataDir },
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(pFail.status, 0);
    assert.equal(pFail.stdout.trim(), "{}");
    assert.ok(elapsedMs < 4000, `hook-capture.mjs must finish in <4s, took ${elapsedMs.toFixed(0)}ms`);

    const loaded3 = loadTraceRecords(sb.workspace, { bypassCache: true });
    assert.equal(loaded3.records.length, 3);
    assert.equal(loaded3.records[2].tool_name, "execute");
    assert.equal(loaded3.records[2].exit_code, 2);

    // Malformed JSON stdin still exits 0 and emits {}
    const pBad = spawnSync(process.execPath, [hookBundle], {
      input: "{ malformed json",
      encoding: "utf8",
      timeout: 4000,
      env: { ...process.env, PLUGIN_DATA: sb.dataDir },
    });
    assert.equal(pBad.status, 0);
    assert.equal(pBad.stdout.trim(), "{}");
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// Group 9: Security Audit Hardening Regressions (Schema, Evidence Gate, Locks, Relink, Cleanup)
// =============================================================================

test("G9.1 & G9.2: Namespaced feature_id (colon + >64 chars) allowed & Evidence Gate blocks hook/mismatched/reused traces", async () => {
  const sb = makeSandbox("ora-g9-hardening-");
  const ora = createOraServer({
    dataDir: sb.dataDir,
    disableBackgroundPrune: true,
    allowCwdFallback: false,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "ora-g9-client", version: "1.0.0" });

  try {
    seedPolyglotRepo(sb.workspace);
    await Promise.all([ora.server.connect(serverTransport), client.connect(clientTransport)]);

    // 1. Namespaced feature_id with colons and >64 chars must pass MCP Zod validation
    const namespacedId = "feat:plugin-host-sidebar-slot:very-long-architecture-namespace-segment-01";
    assert.ok(namespacedId.length > 64 && namespacedId.length <= 120);
    const upRes = await client.callTool({
      name: "ora_upsert_feature",
      arguments: {
        feature_id: namespacedId,
        title: "Sidebar Slot Contract",
        invariants: ["Slot mounts lazily"],
        code_graph_anchors: ["src/auth.ts"],
        workspace: sb.workspace,
      },
    });
    assert.notEqual(upRes.isError, true, `Expected namespaced feature_id to pass, got: ${upRes.content?.[0]?.text}`);
    assert.equal(JSON.parse(upRes.content[0].text).saved, true);

    // 2. Plan 3 intents to test Evidence Gate anti-bypass rules
    await client.callTool({
      name: "ora_plan_dag",
      arguments: {
        plan_id: "gate-anti-bypass",
        goal: "Verify Evidence Gate blocks post_tool_hook, mismatched intent_id, and cross-intent reuse",
        intents: [
          { id: "task-1", title: "Task 1" },
          { id: "task-2", title: "Task 2" },
          { id: "task-3", title: "Task 3", prereqs: ["task-1"] },
        ],
        workspace: sb.workspace,
      },
    });

    // 2A. PostToolUse invoke_subagent trace (source="post_tool_hook", exit_code=0) MUST be rejected
    let hookTraceId = "";
    runHookCapture(
      {
        hookEventName: "PostToolUse",
        workspacePaths: [sb.workspace],
        conversationId: "conv-bypass",
        toolCall: { id: "tc-sub-1", name: "invoke_subagent", args: { TypeName: "self", Role: "Worker" } },
      },
      { dataDir: sb.dataDir, onCaptured: (info) => { hookTraceId = info.trace_id; } }
    );
    assert.ok(hookTraceId, "Expected PostToolUse hook to record subagent trace");

    const hookAttempt = JSON.parse(
      (
        await client.callTool({
          name: "ora_record_fact",
          arguments: {
            intent_id: "task-1",
            status: "done",
            evidence_trace_id: hookTraceId,
            summary: "Attempting bypass with subagent hook trace",
            workspace: sb.workspace,
          },
        })
      ).content[0].text
    );
    assert.equal(hookAttempt.recorded, false);
    assert.equal(hookAttempt.gate_rejected, true);
    assert.equal(hookAttempt.code, "ERR_EVIDENCE_TRACE_SOURCE");
    assert.deepEqual(hookAttempt.newly_unlocked, []);

    // 2B. capture_once trace bound to task-1 MUST NOT pass for task-2
    const runTask1 = JSON.parse(
      (
        await client.callTool({
          name: "ora_run_captured",
          arguments: {
            command: `${JSON.stringify(process.execPath)} -e "console.log('t1 ok')"`,
            intent_id: "task-1",
            workspace: sb.workspace,
          },
        })
      ).content[0].text
    );
    const mismatchAttempt = JSON.parse(
      (
        await client.callTool({
          name: "ora_record_fact",
          arguments: {
            intent_id: "task-2",
            status: "done",
            evidence_trace_id: runTask1.trace_id,
            summary: "Attempting bypass with task-1 trace",
            workspace: sb.workspace,
          },
        })
      ).content[0].text
    );
    assert.equal(mismatchAttempt.recorded, false);
    assert.equal(mismatchAttempt.gate_rejected, true);
    assert.equal(mismatchAttempt.code, "ERR_EVIDENCE_TRACE_INTENT_MISMATCH");

    // 2C. Unbound capture_once trace (no intent_id) can verify task-1 once, then MUST NOT be reused for task-2
    const runUnbound = JSON.parse(
      (
        await client.callTool({
          name: "ora_run_captured",
          arguments: {
            command: `${JSON.stringify(process.execPath)} -e "console.log('generic ok')"`,
            workspace: sb.workspace,
          },
        })
      ).content[0].text
    );
    const firstUse = JSON.parse(
      (
        await client.callTool({
          name: "ora_record_fact",
          arguments: {
            intent_id: "task-1",
            status: "done",
            evidence_trace_id: runUnbound.trace_id,
            summary: "Task 1 verified",
            workspace: sb.workspace,
          },
        })
      ).content[0].text
    );
    assert.equal(firstUse.recorded, true);
    assert.deepEqual(firstUse.newly_unlocked, ["task-3"]);

    const reuseAttempt = JSON.parse(
      (
        await client.callTool({
          name: "ora_record_fact",
          arguments: {
            intent_id: "task-2",
            status: "done",
            evidence_trace_id: runUnbound.trace_id,
            summary: "Attempting to reuse task-1's unbound trace for task-2",
            workspace: sb.workspace,
          },
        })
      ).content[0].text
    );
    assert.equal(reuseAttempt.recorded, false);
    assert.equal(reuseAttempt.gate_rejected, true);
    assert.equal(reuseAttempt.code, "ERR_EVIDENCE_TRACE_REUSED");
  } finally {
    await client.close().catch(() => {});
    await ora.close().catch(() => {});
    sb.cleanup();
  }
});

test("G9.3: Incremental code graph sync re-links incoming edges from unchanged callers when target file is added later", async () => {
  const sb = makeSandbox("ora-g9-relink-");
  try {
    // Initially src/api.ts calls validateToken before src/auth.ts exists
    writeFiles(sb.workspace, {
      "src/api.ts": [
        'import { validateToken } from "./auth.ts";',
        "",
        "export function handleRequest(tok: string): boolean {",
        "  return validateToken(tok);",
        "}",
        "",
      ].join("\n"),
    });

    const initial = await scanWorkspaceFallback(sb.workspace, { mode: "full" });
    assert.equal(initial.files_scanned, 1);

    // Now add src/auth.ts exporting validateToken and run incremental sync (src/api.ts stays untouched)
    writeFiles(sb.workspace, {
      "src/auth.ts": [
        "export function validateToken(tok: string): boolean {",
        "  return tok.length > 0;",
        "}",
        "",
      ].join("\n"),
    });

    const inc = await scanWorkspaceFallback(sb.workspace, { mode: "incremental" });
    assert.equal(inc.mode_executed, "incremental");

    const apiNode = [...inc.graph.nodes.values()].find((n) => n.name === "handleRequest");
    const authNode = [...inc.graph.nodes.values()].find((n) => n.name === "validateToken");
    assert.ok(apiNode && authNode, "Both handleRequest and validateToken must exist in incremental graph");

    const outEdges = inc.graph.outEdges.get(apiNode.id) || [];
    assert.ok(
      outEdges.some((e) => e.type === "calls" && e.target === authNode.id),
      "Incremental sync must re-link incoming call edge handleRequest -> validateToken from unchanged src/api.ts"
    );
  } finally {
    sb.cleanup();
  }
});

test("G9.4: Orphan child cleanup, SessionStart large-graph fast path & atomic background sync debounce lock", async () => {
  const sb = makeSandbox("ora-g9-ops-");
  try {
    // 1. cleanupActiveChildren terminates tracked long-running child process group cleanly
    const longCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      'console.log("ready"); setTimeout(() => {}, 60000);'
    )}`;
    const runningPromise = executeAndCapture(longCmd, {
      workspaceDir: sb.workspace,
      timeout_sec: 30,
    });

    // Wait briefly until child is tracked
    const waitStart = Date.now();
    while (getActiveChildCount() === 0 && Date.now() - waitStart < 2000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(getActiveChildCount() >= 1, "Expected active child PID to be tracked");

    const killed = cleanupActiveChildren("SIGTERM");
    assert.ok(killed >= 1);
    assert.equal(getActiveChildCount(), 0);
    const ended = await runningPromise;
    assert.notEqual(ended.exit_code, 0, "Terminated child must not report exit_code 0");

    // 2. SessionStart checkCodeGraphStaleness fast-path skips JSON.parse when code_graph.json exceeds maxParseBytes
    seedPolyglotRepo(sb.workspace);
    await scanWorkspaceFallback(sb.workspace, { mode: "full" });
    const authPath = path.join(sb.workspace, "src/auth.ts");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(authPath, future, future);

    const fastStale = checkCodeGraphStaleness(sb.workspace, { maxParseBytes: 128 });
    assert.equal(fastStale.fast_path_skipped_parse, true, "Large graph must skip synchronous JSON.parse");
    assert.equal(fastStale.status, "stale", "Shallow mtime fast path must still detect newer source file");

    // 3. triggerBackgroundGraphSync uses atomic wx debounce lock to prevent duplicate spawns
    let spawnCount = 0;
    const fakeSpawn = () => {
      spawnCount += 1;
      return { unref() {} };
    };
    const firstTrigger = triggerBackgroundGraphSync(sb.workspace, {
      pluginRoot: PLUGIN_ROOT,
      spawnFn: fakeSpawn,
    });
    const secondTrigger = triggerBackgroundGraphSync(sb.workspace, {
      pluginRoot: PLUGIN_ROOT,
      spawnFn: fakeSpawn,
    });
    assert.equal(firstTrigger, true);
    assert.equal(secondTrigger, false, "Second concurrent trigger within 60s TTL must be debounced");
    assert.equal(spawnCount, 1);
  } finally {
    sb.cleanup();
  }
});

test("G9.5: Cross-process DAG write lock serializes concurrent append operations and rejects duplicate intent_id", async () => {
  const sb = makeSandbox("ora-g9-dag-lock-");
  try {
    planDag(sb.workspace, {
      plan_id: "concurrent-dag",
      goal: "Base plan",
      intents: [{ id: "base", title: "Base step" }],
    });

    const dagStoreUrl = new URL("../server/dag-store.mjs", import.meta.url).href;
    const workerCode = `
      import { planDag } from ${JSON.stringify(dagStoreUrl)};
      try {
        planDag(${JSON.stringify(sb.workspace)}, {
          goal: "Concurrent append",
          mode: "append",
          intents: [{ id: "shared-id", title: "Racing intent", prereqs: ["base"] }]
        });
        process.stdout.write("OK\\n");
      } catch (err) {
        process.stdout.write("ERR:" + (err?.code || err?.message) + "\\n");
      }
    `;

    const runWorker = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let errOut = "";
        child.stdout.on("data", (d) => { out += d.toString("utf8"); });
        child.stderr.on("data", (d) => { errOut += d.toString("utf8"); });
        child.on("close", () => resolve({ out: out.trim(), err: errOut.trim() }));
        child.on("error", reject);
      });

    const [r1, r2] = await Promise.all([runWorker(), runWorker()]);
    const outcomes = [r1.out, r2.out].sort();
    assert.deepEqual(
      outcomes,
      ["ERR:ERR_DUPLICATE_INTENT", "OK"],
      `Expected exactly one OK and one ERR_DUPLICATE_INTENT under cross-process lock, got: ${JSON.stringify([r1, r2])}`
    );

    const replayed = rebuildDagState(sb.workspace);
    assert.equal(replayed.corrupted_lines, 0);
    assert.deepEqual(replayed.intent_order, ["base", "shared-id"]);
  } finally {
    sb.cleanup();
  }
});

test("G9.6: Same-process concurrent scanWorkspaceFallback avoids event-loop deadlock via withFileLockAsync & reports incoming_relink_skipped", async () => {
  const sb = makeSandbox("ora-g9-async-lock-");
  try {
    seedPolyglotRepo(sb.workspace);

    // 1. Three concurrent same-process scanWorkspaceFallback calls must serialize without deadlocking the event loop
    const t0 = performance.now();
    const results = await Promise.all([
      scanWorkspaceFallback(sb.workspace, { mode: "full" }),
      scanWorkspaceFallback(sb.workspace, { mode: "incremental" }),
      scanWorkspaceFallback(sb.workspace, { mode: "full" }),
    ]);
    const elapsedMs = performance.now() - t0;
    assert.equal(results.length, 3);
    assert.ok(results.every((r) => r.nodes_count > 10));
    assert.ok(elapsedMs < 5000, `Concurrent same-process scans should finish rapidly without deadlock, took ${elapsedMs.toFixed(0)}ms`);

    const paths = getOraPaths(sb.workspace);
    const graphLockPath = path.join(paths.runtimeDir, "locks", "code_graph_sync.lock");
    assert.equal(fs.existsSync(graphLockPath), false, "Graph sync lockfile must be released cleanly");

    // 2. withFileLockAsync enforces mutual exclusion, releases on throw, and recovers stale lockfiles
    const customLock = path.join(paths.runtimeDir, "locks", "async_mutex_test.lock");
    let inFlight = 0;
    let maxInFlight = 0;
    const order = [];
    await Promise.all([
      withFileLockAsync(customLock, async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push("start-1");
        await new Promise((r) => setTimeout(r, 30));
        order.push("end-1");
        inFlight -= 1;
      }),
      withFileLockAsync(customLock, async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push("start-2");
        await new Promise((r) => setTimeout(r, 15));
        order.push("end-2");
        inFlight -= 1;
        throw new Error("intentional failure inside lock");
      }).catch(() => {}),
      withFileLockAsync(customLock, async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push("start-3");
        order.push("end-3");
        inFlight -= 1;
      }),
    ]);
    assert.equal(maxInFlight, 1, "withFileLockAsync must strictly serialize concurrent async callbacks");
    assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2", "start-3", "end-3"]);
    assert.equal(fs.existsSync(customLock), false, "Lockfile must be cleaned up even after thrown callback");

    // 3. Stale lockfile recovery
    fs.mkdirSync(path.dirname(customLock), { recursive: true });
    fs.writeFileSync(customLock, '{"pid":999999}\n', "utf8");
    const oldDate = new Date(Date.now() - 120_000);
    fs.utimesSync(customLock, oldDate, oldDate);
    const recovered = await withFileLockAsync(customLock, async () => "recovered", { staleMs: 1000 });
    assert.equal(recovered, "recovered");

    // 3B. Sync withFileLock rejects async callbacks loudly to prevent future event-loop deadlocks
    assert.throws(
      () => withFileLock(customLock, async () => "bad"),
      (err) => err && err.code === "ERR_SYNC_LOCK_ASYNC_CALLBACK"
    );
    assert.equal(fs.existsSync(customLock), false, "Lockfile must be released immediately on async callback rejection");

    // 4. incoming_relink_skipped flag surfaces transparently when unchanged files exceed max_relink_scan_files
    writeFiles(sb.workspace, {
      "src/new-feature.ts": "export function brandNewExportedSymbol() { return 1; }\n",
    });
    const skippedInc = await scanWorkspaceFallback(sb.workspace, {
      mode: "incremental",
      max_relink_scan_files: 1,
    });
    assert.equal(skippedInc.mode_executed, "incremental");
    assert.equal(skippedInc.incoming_relink_skipped, true);
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// Group 10: Phase 3 Interactive Control Panel (MCP App, Snapshot & Bundle Safety)
// =============================================================================

test("G10.1: buildPanelSnapshot redaction, cold-start read-only safety, corrupted graph resilience & 30-trace/saved_tokens aggregation", async () => {
  const sbCold = makeSandbox("ora-g10-cold-");
  const sb = makeSandbox("ora-g10-panel-");
  try {
    // 1. Cold-start on empty uninitialized workspace: read-only defaults & zero .agents/ creation
    const coldSnap = buildPanelSnapshot(sbCold.workspace);
    assert.equal(coldSnap.has_workspace, true);
    assert.equal(coldSnap.ora_initialized, false);
    assert.equal(coldSnap.code_graph.exists, false);
    assert.equal(coldSnap.dag.exists, false);
    assert.equal(coldSnap.traces.recent_count, 0);
    assert.equal(coldSnap.traces.total_records, 0);
    assert.equal(
      fs.existsSync(path.join(sbCold.workspace, ".agents")),
      false,
      "Cold-start buildPanelSnapshot must never create .agents/"
    );

    // 2. Full Ora workspace with code_graph, stale feature anchor, multi-layer blocked DAG & 35 secret-bearing traces
    seedPolyglotRepo(sb.workspace);
    const { graph } = await scanWorkspaceFallback(sb.workspace, { mode: "full" });

    // Feature graph with one valid anchor and one stale/nonexistent anchor
    const secretPanelRejected = ["sk", "proj", "panelRejectedKey1234567890abcd"].join("-");
    upsertFeatureNode(
      sb.workspace,
      {
        feature_id: "panel-auth-guard",
        title: "Auth Guard Invariants",
        status: "active",
        invariants: ["Verify JWT signature with Bearer panel_inv_secret_111"],
        rejected_alternatives: [`Do not expose ${secretPanelRejected}`],
        code_graph_anchors: ["src/auth.ts", "src/deleted-module.ts:staleHandler"],
      },
      graph
    );

    // Multi-layer DAG: root (layer 0) -> mid-ok & mid-blocked (layer 1) -> leaf (layer 2)
    planDag(sb.workspace, {
      plan_id: "panel-topo-plan",
      goal: "Verify topological layers and circuit-breaker display",
      intents: [
        { id: "root", title: "Root Audit", anchors: ["src/auth.ts"] },
        { id: "mid-ok", title: "Mid Ready Branch", prereqs: ["root"], anchors: ["src/utils.mjs"] },
        { id: "mid-blocked", title: "Mid Flaky Branch", prereqs: ["root"], anchors: ["src/api.ts"] },
        { id: "leaf", title: "Final Integration", prereqs: ["mid-ok", "mid-blocked"] },
      ],
    });
    recordFact(sb.workspace, {
      intent_id: "root",
      status: "done",
      summary: "Root audit completed",
      skip_evidence_reason: "Design-only audit step",
    });
    recordFact(sb.workspace, {
      intent_id: "mid-blocked",
      status: "failed",
      summary: "Attempt 1 failed with Authorization: Bearer dag_fail_bearer_secret_222",
    });
    recordFact(sb.workspace, {
      intent_id: "mid-blocked",
      status: "failed",
      summary: "Attempt 2 failed connecting to postgres://ora_admin:DagSecretDbPass99!@db.internal:5432/ora",
    });

    // Seed 35 traces with explicit saved_tokens_est and embedded secrets across Bearer, OpenAI-style key, and postgres URI
    const secretBearerA = "panel_trace_bearer_secret_aaa999";
    const secretOpenAiA = ["sk", "proj", "panelTraceOpenAiSecret1234567890ab"].join("-");
    const secretPgPassA = "PanelPgSecretPass77!";
    const secretBearerRaw = "panel_raw_disk_bearer_secret_zzz888";
    const secretOpenAiRaw = ["sk", "proj", "panelRawDiskSecretKey1234567890xyz"].join("-");
    const secretPgPassRaw = "PanelRawDiskDbPass88!";

    let expectedSavedTokens = 0;
    for (let i = 1; i <= 34; i++) {
      const saved = 100 + i * 10;
      expectedSavedTokens += saved;
      const isErr = i % 5 === 0;
      appendTraceRecord(sb.workspace, {
        trace_id: `tr_202612100500${String(i).padStart(2, "0")}_aaaa${String(i).padStart(4, "0")}`,
        intent_id: `worker-${i}`,
        timestamp: `2026-12-10T05:00:${String(i).padStart(2, "0")}.000Z`,
        source: "capture_once",
        command:
          i === 34
            ? `curl -H "Authorization: Bearer ${secretBearerA}" postgres://svc:${secretPgPassA}@pg.internal:5432/app`
            : `npm test -- --shard=${i}`,
        cwd: ".",
        exit_code: isErr ? 1 : 0,
        duration_ms: 120 + i,
        raw_lines: 50 + i,
        blob_lines: 50 + i,
        saved_tokens_est: saved,
        summary: {
          headline:
            i === 34
              ? `Run ${i} leaked ${secretOpenAiA}`
              : `Shard ${i} ${isErr ? "failed" : "passed"}`,
        },
        error_signatures: isErr ? [`ERR_SHARD_${i}`] : [],
        files: ["src/auth.ts"],
      });
    }

    // Append 35th trace directly to disk with raw unredacted secrets to verify buildPanelSnapshot's own redaction barrier
    const paths = getOraPaths(sb.workspace);
    const saved35 = 777;
    expectedSavedTokens += saved35;
    const rawTrace35 = {
      trace_id: "tr_20261210050035_aaaa0035",
      intent_id: "worker-35",
      timestamp: "2026-12-10T05:00:35.000Z",
      source: "capture_once",
      command: `psql postgres://ora_user:${secretPgPassRaw}@db.prod.local:5432/main -H "Authorization: Bearer ${secretBearerRaw}"`,
      cwd: ".",
      exit_code: 1,
      duration_ms: 350,
      raw_lines: 90,
      blob_lines: 90,
      saved_tokens_est: saved35,
      summary: {
        headline: `Auth failed with key ${secretOpenAiRaw}`,
      },
      error_signatures: [`Bearer ${secretBearerRaw}`],
      files: ["src/api.ts"],
    };
    fs.appendFileSync(paths.tracesFile, `${JSON.stringify(rawTrace35)}\n`, "utf8");
    clearTraceCache(sb.workspace);

    const snap = buildPanelSnapshot(sb.workspace, { tab: "dag" });
    const snapJson = JSON.stringify(snap);

    // Zero raw secret leakage across the entire serialized snapshot
    for (const rawSecret of [
      "panel_inv_secret_111",
      secretPanelRejected,
      "dag_fail_bearer_secret_222",
      "DagSecretDbPass99!",
      secretBearerA,
      secretOpenAiA,
      secretPgPassA,
      secretBearerRaw,
      secretOpenAiRaw,
      secretPgPassRaw,
    ]) {
      assert.equal(
        snapJson.includes(rawSecret),
        false,
        `Snapshot leaked raw secret: ${rawSecret.slice(0, 12)}...`
      );
    }

    // Code graph & stale feature anchor assertions
    assert.equal(snap.has_workspace, true);
    assert.equal(snap.ora_initialized, true);
    assert.equal(snap.code_graph.exists, true);
    assert.equal(snap.code_graph.corrupted, false);
    assert.ok(snap.code_graph.stats.nodes > 10);
    assert.ok(snap.feature_graph.stale_anchors.length >= 1);
    assert.ok(
      snap.feature_graph.stale_anchors.some((s) => s.anchor === "src/deleted-module.ts:staleHandler"),
      "Expected stale anchor src/deleted-module.ts:staleHandler to be reported"
    );

    // DAG topological layers, edges & 2-failure circuit breaker assertions
    assert.equal(snap.dag.exists, true);
    assert.ok(snap.dag.blocked_ids.includes("mid-blocked"));
    assert.equal(snap.dag.require_human_hint, true);
    const layerById = new Map(snap.dag.nodes.map((n) => [n.id, n.layer]));
    assert.equal(layerById.get("root"), 0);
    assert.equal(layerById.get("mid-ok"), 1);
    assert.equal(layerById.get("mid-blocked"), 1);
    assert.equal(layerById.get("leaf"), 2);
    for (const expectedEdge of [
      { from: "root", to: "mid-ok" },
      { from: "root", to: "mid-blocked" },
      { from: "mid-ok", to: "leaf" },
      { from: "mid-blocked", to: "leaf" },
    ]) {
      assert.ok(
        snap.dag.edges.some((e) => e.from === expectedEdge.from && e.to === expectedEdge.to),
        `Expected DAG edge ${expectedEdge.from} -> ${expectedEdge.to}`
      );
    }

    // 35-trace aggregation with 30-trace recent window & full 35-trace saved_tokens sum
    assert.equal(snap.traces.total_records, 35);
    assert.equal(snap.traces.recent_count, 30);
    assert.equal(snap.traces.recent.length, 30);
    assert.equal(snap.traces.recent[0].trace_id, "tr_20261210050035_aaaa0035");
    assert.equal(snap.traces.cumulative_saved_tokens_est, expectedSavedTokens);

    // Compact model summary strictly under 150 tokens
    const modelSummary = buildPanelModelSummary(snap);
    const summaryTokens = estimateTokens(JSON.stringify(modelSummary));
    assert.ok(summaryTokens < 150, `Expected model summary < 150 tokens, got ${summaryTokens}`);

    // 3. Corrupted code_graph.json resilience: buildPanelSnapshot must not throw
    fs.writeFileSync(paths.codeGraphFile, "{ corrupted json payload...", "utf8");
    invalidateGraphCache(sb.workspace);
    const degraded = buildPanelSnapshot(sb.workspace);
    assert.equal(degraded.code_graph.corrupted, true);
    assert.equal(degraded.code_graph.status, "corrupted");
    assert.ok(degraded.warnings.length >= 1, "Expected warnings when code_graph.json is corrupted");
    assert.equal(degraded.dag.exists, true, "Corrupted code_graph.json must not break DAG aggregation");
    assert.equal(degraded.traces.total_records, 35, "Corrupted code_graph.json must not break traces aggregation");
  } finally {
    sbCold.cleanup();
    sb.cleanup();
  }
});

test("G10.2: MCP E2E for open_ora_panel tool (<150 tokens summary) & ui://ora/panel.html resource read", async () => {
  const sb = makeSandbox("ora-g10-mcp-panel-");
  const ora = createOraServer({
    dataDir: sb.dataDir,
    disableBackgroundPrune: true,
    allowCwdFallback: false,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "ora-panel-client", version: "1.0.0" });

  try {
    await Promise.all([ora.server.connect(serverTransport), client.connect(clientTransport)]);

    // 1. Verify ui://ora/panel.html is registered in resources/list and readable with MCP App MIME type
    const { resources } = await client.listResources();
    assert.ok(
      resources.some((r) => r.uri === ORA_PANEL_RESOURCE_URI),
      `Expected ${ORA_PANEL_RESOURCE_URI} in resources/list`
    );

    const resRead = await client.readResource({ uri: ORA_PANEL_RESOURCE_URI });
    assert.ok(Array.isArray(resRead.contents) && resRead.contents.length >= 1);
    assert.equal(resRead.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(
      typeof resRead.contents[0].text === "string" &&
        resRead.contents[0].text.length > 0 &&
        resRead.contents[0].text.includes("<!doctype html>"),
      "Expected non-empty HTML payload from ui://ora/panel.html"
    );

    // 2. Cold-start call without active workspace: must NOT set isError=true, returns has_workspace=false & <150 tokens
    const coldCall = await client.callTool({
      name: "open_ora_panel",
      arguments: {},
    });
    assert.notEqual(coldCall.isError, true, "Cold-start open_ora_panel({}) must not set isError=true");
    assert.equal(coldCall.structuredContent?.has_workspace, false);
    const coldTokens = estimateTokens(coldCall.content[0].text);
    assert.ok(coldTokens < 150, `Expected cold-start summary < 150 tokens, got ${coldTokens}`);

    // 3. Seed real workspace via Ora tools and call open_ora_panel({ tab: "dag", workspace })
    seedPolyglotRepo(sb.workspace);
    await client.callTool({
      name: "ora_sync_code_graph",
      arguments: { mode: "full", workspace: sb.workspace },
    });
    await client.callTool({
      name: "ora_upsert_feature",
      arguments: {
        feature_id: "panel-e2e-feat",
        title: "Panel E2E Feature",
        invariants: ["Always keep model summary under 150 tokens"],
        code_graph_anchors: ["src/auth.ts"],
        workspace: sb.workspace,
      },
    });
    await client.callTool({
      name: "ora_plan_dag",
      arguments: {
        plan_id: "panel-e2e-dag",
        goal: "Verify live panel snapshot via MCP",
        intents: [
          { id: "e2e-step-1", title: "Step 1", anchors: ["src/auth.ts"] },
          { id: "e2e-step-2", title: "Step 2", prereqs: ["e2e-step-1"], anchors: ["src/api.ts"] },
        ],
        workspace: sb.workspace,
      },
    });
    await client.callTool({
      name: "ora_run_captured",
      arguments: {
        command: `${JSON.stringify(process.execPath)} -e "console.log('panel e2e trace ok')"`,
        intent_id: "e2e-step-1",
        workspace: sb.workspace,
      },
    });

    const panelCall = await client.callTool({
      name: "open_ora_panel",
      arguments: { tab: "dag", workspace: sb.workspace },
    });
    assert.notEqual(panelCall.isError, true);
    const summaryTokens = estimateTokens(panelCall.content[0].text);
    assert.ok(summaryTokens < 150, `Expected panel tool summary < 150 tokens, got ${summaryTokens}`);

    const sc = panelCall.structuredContent;
    assert.equal(sc?.has_workspace, true);
    assert.equal(sc?.ora_initialized, true);
    assert.equal(sc?.active_tab, "dag");
    assert.equal(sc?.code_graph?.exists, true);
    assert.ok(sc?.code_graph?.stats?.nodes > 10);
    assert.equal(sc?.feature_graph?.total, 1);
    assert.equal(sc?.dag?.exists, true);
    assert.equal(sc?.dag?.plan_id, "panel-e2e-dag");
    assert.equal(sc?.dag?.nodes?.length, 2);
    assert.equal(sc?.traces?.total_records, 1);

    // 4. Explicit nonexistent workspace must still return isError=true
    const badWsCall = await client.callTool({
      name: "open_ora_panel",
      arguments: { workspace: path.join(sb.root, "nonexistent-panel-workspace") },
    });
    assert.equal(badWsCall.isError, true, "Explicit nonexistent workspace must fail with isError=true");

    // 5. loadPanelHtml caches by (path, mtimeMs, size) and invalidates when file updates
    const fakePluginRoot = path.join(sb.root, "fake-plugin-cache");
    const fakePanelFile = path.join(fakePluginRoot, "dist", "panel.html");
    fs.mkdirSync(path.dirname(fakePanelFile), { recursive: true });
    fs.writeFileSync(fakePanelFile, "<!doctype html><html><body>v1</body></html>", "utf8");
    clearPanelHtmlCache();
    const v1A = loadPanelHtml(fakePluginRoot);
    const v1B = loadPanelHtml(fakePluginRoot);
    assert.equal(v1A, v1B);
    assert.ok(v1A.includes("v1"));

    fs.writeFileSync(fakePanelFile, "<!doctype html><html><body>v2-updated-content</body></html>", "utf8");
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(fakePanelFile, future, future);
    const v2 = loadPanelHtml(fakePluginRoot);
    assert.ok(v2.includes("v2-updated-content"), "loadPanelHtml cache must invalidate when mtime/size changes");
    clearPanelHtmlCache();
  } finally {
    await client.close().catch(() => {});
    await ora.close().catch(() => {});
    sb.cleanup();
  }
});

test("G10.3: Built dist/panel.html self-contained bundle enforces zero external CDN & DOM/script injection safety", () => {
  const distPanelPath = path.join(PLUGIN_ROOT, "dist", "panel.html");
  assert.equal(fs.existsSync(distPanelPath), true, "dist/panel.html must be built first (run npm run build)");

  const stat = fs.statSync(distPanelPath);
  assert.ok(stat.size > 0, "dist/panel.html must not be empty");
  assert.ok(stat.size < 400 * 1024, `dist/panel.html should stay compact (<400 KiB after pruning unused Zod locales), got ${stat.size} bytes`);

  const html = fs.readFileSync(distPanelPath, "utf8");
  assert.ok(html.includes("<style>") && html.includes("</style>"), "dist/panel.html must include inline <style>");
  assert.ok(html.includes("<script>") && html.includes("</script>"), "dist/panel.html must include inline <script>");
  assert.equal(html.includes("ORA_INLINE_CSS"), false, "Unreplaced ORA_INLINE_CSS marker found in dist/panel.html");
  assert.equal(html.includes("ORA_INLINE_JS"), false, "Unreplaced ORA_INLINE_JS marker found in dist/panel.html");

  // No external script/stylesheet/@import or http(s) asset attributes
  assert.equal(/<script\b[^>]*\bsrc\s*=/i.test(html), false, "dist/panel.html must not contain <script src=...>");
  assert.equal(
    /<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(html),
    false,
    'dist/panel.html must not contain <link rel="stylesheet">'
  );
  assert.equal(/@import\b/i.test(html), false, "dist/panel.html must not contain @import");
  assert.equal(
    /\b(?:src|href)\s*=\s*["']?https?:\/\//i.test(html),
    false,
    "dist/panel.html must not contain external http(s) src/href attributes"
  );
  assert.equal(
    /url\(\s*["']?https?:\/\//i.test(html),
    false,
    "dist/panel.html must not contain external http(s) CSS url() references"
  );

  // Strict zero external URLs (except http://www.w3.org/) in UI sources and HTML shell/CSS
  const uiHtml = fs.readFileSync(path.join(PLUGIN_ROOT, "ui", "panel.html"), "utf8");
  const uiCss = fs.readFileSync(path.join(PLUGIN_ROOT, "ui", "panel.css"), "utf8");
  const uiJs = fs.readFileSync(path.join(PLUGIN_ROOT, "ui", "panel.mjs"), "utf8");
  const urlRe = /https?:\/\/[^\s"'<>`\\)]+/gi;
  const isW3Org = (u) => /^https?:\/\/(?:www\.)?w3\.org\//i.test(u);

  const htmlWithoutScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  for (const [label, text] of [
    ["dist/panel.html (shell+CSS)", htmlWithoutScripts],
    ["ui/panel.html", uiHtml],
    ["ui/panel.css", uiCss],
    ["ui/panel.mjs", uiJs],
  ]) {
    const nonW3 = [...new Set((text.match(urlRe) || []).filter((u) => !isW3Org(u)))];
    assert.deepEqual(nonW3, [], `${label} must not contain external http(s) URLs outside w3.org`);
  }

  // Zero external CDN / remote asset URLs anywhere in bundled dist/panel.html (only static schema/doc literals from bundled SDK allowed)
  const cdnHostRe =
    /^https?:\/\/(?:[^/]*\.)?(?:unpkg\.com|jsdelivr\.net|cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|ajax\.googleapis\.com|esm\.sh|skypack\.dev|stackpath\.bootstrapcdn\.com|maxcdn\.bootstrapcdn\.com|code\.jquery\.com|cdn\.tailwindcss\.com|ga\.jspm\.io|cdn\.[^/]+)(?:\/|$)/i;
  const remoteAssetRe =
    /^https?:\/\/[^/]+\/.*\.(?:m?js|css|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|ico|svg)(?:[?#]|$)/i;
  const knownSdkStaticLiterals = (u) =>
    isW3Org(u) ||
    /^https?:\/\/json-schema\.org\//i.test(u) ||
    /^https?:\/\/\*\.\s*example\.com$/i.test(u) ||
    /^http:\/\/\[\$\{[^}]+\}\]$/i.test(u);

  const allBundleUrls = [...new Set(html.match(urlRe) || [])];
  const badCdnUrls = allBundleUrls.filter((u) => !isW3Org(u) && (cdnHostRe.test(u) || remoteAssetRe.test(u)));
  assert.deepEqual(badCdnUrls, [], `dist/panel.html must not reference external CDN/asset URLs: ${badCdnUrls.join(", ")}`);
  const unexpectedBundleUrls = allBundleUrls.filter((u) => !knownSdkStaticLiterals(u));
  assert.deepEqual(
    unexpectedBundleUrls,
    [],
    `dist/panel.html contains unexpected external URLs: ${unexpectedBundleUrls.join(", ")}`
  );

  // DOM & script injection safety checks on UI sources and inline <script> pairing
  const dangerousApis = ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"];
  for (const api of dangerousApis) {
    assert.equal(uiJs.includes(api), false, `Disallowed "${api}" in ui/panel.mjs`);
    assert.equal(uiHtml.includes(api), false, `Disallowed "${api}" in ui/panel.html`);
  }

  const openScriptCount = (html.match(/<script\b/gi) || []).length;
  const closeScriptCount = (html.match(/<\/script>/gi) || []).length;
  const anyCloseScriptCount = (html.match(/<\/script/gi) || []).length;
  assert.equal(openScriptCount, 1, `Expected exactly 1 <script> tag in dist/panel.html, got ${openScriptCount}`);
  assert.equal(closeScriptCount, 1, `Expected exactly 1 </script> closing tag in dist/panel.html, got ${closeScriptCount}`);
  assert.equal(
    anyCloseScriptCount,
    openScriptCount,
    "Inline JS must escape any embedded </script sequences to prevent premature script tag termination"
  );

  // UI robustness invariants: focus/scroll preservation, trailing refresh queue & unknown historical exit_code badge
  assert.ok(uiJs.includes("captureUiState") && uiJs.includes("restoreUiState"), "ui/panel.mjs must preserve focus & scroll across renders");
  assert.ok(uiJs.includes("data-focus-key"), "ui/panel.mjs inputs/textareas must carry stable data-focus-key");
  assert.ok(uiJs.includes("pendingRefresh"), "ui/panel.mjs refreshSnapshot must queue trailing refreshes");
  assert.ok(uiJs.includes("exit ?") && uiJs.includes("renderExitCodeBadge"), "ui/panel.mjs must render neutral 'exit ?' badge for unknown historical exit codes");

  // plugin.json suggestedPrompts must include panel prompt
  const pluginCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
  assert.ok(Array.isArray(pluginCfg.suggestedPrompts), "plugin.json must define suggestedPrompts array");
  assert.ok(
    pluginCfg.suggestedPrompts.some((p) => typeof p === "string" && /\b(?:ora\s+)?(?:control\s+)?panel\b/i.test(p)),
    "plugin.json suggestedPrompts must include a control panel prompt"
  );
});
