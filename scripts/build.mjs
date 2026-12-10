#!/usr/bin/env node
/**
 * Zero-dependency ESM bundler & verifier for Ora (antigravity-ora).
 *
 * Produces:
 *  - dist/server.mjs             (self-contained MCP stdio server)
 *  - dist/panel.html             (self-contained zero-CDN MCP App control panel)
 *  - scripts/session-boot.mjs    (self-contained SessionStart hook)
 *  - scripts/track-workspace.mjs (self-contained PreInvocation hook)
 *  - scripts/hook-capture.mjs    (self-contained PostToolUse capture hook)
 */

import fs from "node:fs";
import path from "node:path";
import { builtinModules } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const isDev = process.argv.includes("--dev") || process.env.ORA_BUILD_MINIFY === "0";

const BUILTIN_SET = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith("node:") ? m : `node:${m}`)),
]);

// Only inject createRequire; do NOT redeclare __dirname/__filename or duplicate shebang.
const ESM_CJS_SHIM =
  'import { createRequire as __oraCreateRequire } from "node:module";\n' +
  "const require = __oraCreateRequire(import.meta.url);\n";

const TARGETS = [
  {
    label: "dist/server.mjs",
    entry: path.join(root, "server", "index.mjs"),
    outfile: path.join(root, "dist", "server.mjs"),
    withCjsShim: true,
    allowThirdPartyInputs: true,
  },
  {
    label: "scripts/session-boot.mjs",
    entry: path.join(root, "server", "session-boot.mjs"),
    outfile: path.join(root, "scripts", "session-boot.mjs"),
    withCjsShim: false,
    allowThirdPartyInputs: false,
  },
  {
    label: "scripts/track-workspace.mjs",
    entry: path.join(root, "server", "track-workspace.mjs"),
    outfile: path.join(root, "scripts", "track-workspace.mjs"),
    withCjsShim: false,
    allowThirdPartyInputs: false,
  },
  {
    label: "scripts/hook-capture.mjs",
    entry: path.join(root, "server", "hook-capture.mjs"),
    outfile: path.join(root, "scripts", "hook-capture.mjs"),
    withCjsShim: false,
    allowThirdPartyInputs: false,
  },
];

function verifyBundle(target, metafile) {
  if (!fs.existsSync(target.outfile)) {
    throw new Error(`Build artifact missing: ${target.label}`);
  }
  const stat = fs.statSync(target.outfile);
  if (stat.size === 0) {
    throw new Error(`Build artifact is empty: ${target.label}`);
  }

  // 1. Verify shebang appears exactly once at line 1
  const head = fs.readFileSync(target.outfile, "utf8").slice(0, 256);
  if (!head.startsWith("#!/usr/bin/env node\n") && !head.startsWith("#!/usr/bin/env node\r\n")) {
    throw new Error(`Build artifact missing leading shebang: ${target.label}`);
  }
  const secondLine = head.split(/\r?\n/)[1] || "";
  if (secondLine.startsWith("#!")) {
    throw new Error(`Duplicate shebang detected in ${target.label}`);
  }

  // 2. Assert zero non-builtin external imports (fully self-contained)
  const relOut = path.relative(root, target.outfile).split(path.sep).join("/");
  const outputMeta = metafile?.outputs?.[relOut];
  if (!outputMeta) {
    throw new Error(`Metafile missing entry for ${relOut}`);
  }
  const disallowedExternals = (outputMeta.imports || [])
    .filter((imp) => imp.external && !BUILTIN_SET.has(imp.path))
    .map((imp) => imp.path);
  if (disallowedExternals.length > 0) {
    throw new Error(
      `Disallowed external imports in ${target.label}: ${disallowedExternals.join(", ")}`
    );
  }

  // 3. Ensure hooks stay pure Node-builtin (no node_modules bundled into hooks)
  if (!target.allowThirdPartyInputs) {
    const thirdPartyInputs = Object.keys(outputMeta.inputs || {}).filter((p) =>
      p.includes("node_modules/")
    );
    if (thirdPartyInputs.length > 0) {
      throw new Error(
        `Hook ${target.label} must not bundle node_modules: ${thirdPartyInputs.join(", ")}`
      );
    }
  }

  // 4. Real Node syntax check
  execFileSync(process.execPath, ["--check", target.outfile], { stdio: "pipe" });

  // 5. Executable permission on POSIX
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(target.outfile, 0o755);
    } catch {}
  }

  return stat.size;
}

const PANEL_MAX_BYTES = 10 * 1024 * 1024;
const PANEL_CSS_MARKER = "<!-- ORA_INLINE_CSS -->";
const PANEL_JS_MARKER = "<!-- ORA_INLINE_JS -->";
const EXTERNAL_URL_RE = /https?:\/\/[^\s"'<>`\\)]+/gi;
const CDN_HOST_RE =
  /^https?:\/\/(?:[^/]*\.)?(?:unpkg\.com|jsdelivr\.net|cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|ajax\.googleapis\.com|esm\.sh|skypack\.dev|stackpath\.bootstrapcdn\.com|maxcdn\.bootstrapcdn\.com|code\.jquery\.com|cdn\.tailwindcss\.com|ga\.jspm\.io|cdn\.[^/]+)(?:\/|$)/i;
const EXTERNAL_ASSET_URL_RE =
  /^https?:\/\/[^/]+\/.*\.(?:m?js|css|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|ico|svg)(?:[?#]|$)/i;

function isAllowedNamespaceUrl(url) {
  return /^http:\/\/www\.w3\.org\//i.test(url);
}

function findDisallowedExternalUrls(text, { strict = false } = {}) {
  const matches = text.match(EXTERNAL_URL_RE) || [];
  const bad = [];
  for (const url of matches) {
    if (isAllowedNamespaceUrl(url)) continue;
    if (strict) {
      bad.push(url);
    } else if (CDN_HOST_RE.test(url) || EXTERNAL_ASSET_URL_RE.test(url)) {
      bad.push(url);
    }
  }
  return [...new Set(bad)];
}

function verifyPanelBundle(outfile, html, sourceTexts = []) {
  if (!fs.existsSync(outfile)) {
    throw new Error("Panel build artifact missing: dist/panel.html");
  }
  const stat = fs.statSync(outfile);
  if (stat.size === 0) {
    throw new Error("Panel build artifact is empty: dist/panel.html");
  }
  if (stat.size >= PANEL_MAX_BYTES) {
    throw new Error(
      `Panel build artifact exceeds 10 MiB MCP Apps limit (${stat.size} bytes): dist/panel.html`
    );
  }

  if (html.includes(PANEL_CSS_MARKER) || html.includes(PANEL_JS_MARKER)) {
    throw new Error("dist/panel.html still contains unreplaced inline markers");
  }

  if (/<script\b[^>]*\bsrc\s*=/i.test(html)) {
    throw new Error("dist/panel.html must not contain external <script src=...> tags");
  }
  if (/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(html)) {
    throw new Error('dist/panel.html must not contain external <link rel="stylesheet"> tags');
  }
  if (/@import\b/i.test(html)) {
    throw new Error("dist/panel.html must not contain @import directives");
  }

  // Strictly forbid any http(s):// URL (except http://www.w3.org/) in HTML shell, CSS, and UI sources
  const htmlWithoutScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const shellBadUrls = findDisallowedExternalUrls(htmlWithoutScripts, { strict: true });
  if (shellBadUrls.length > 0) {
    throw new Error(`dist/panel.html shell/CSS contains external URLs: ${shellBadUrls.join(", ")}`);
  }

  for (const { label, content } of sourceTexts) {
    const srcBadUrls = findDisallowedExternalUrls(content, { strict: true });
    if (srcBadUrls.length > 0) {
      throw new Error(`${label} contains external URLs: ${srcBadUrls.join(", ")}`);
    }
  }

  // Also guard full bundled HTML (including third-party SDK code) against CDN or external asset URLs
  const bundleCdnUrls = findDisallowedExternalUrls(html, { strict: false });
  if (bundleCdnUrls.length > 0) {
    throw new Error(`dist/panel.html contains external CDN/asset URLs: ${bundleCdnUrls.join(", ")}`);
  }

  if (/\b(?:src|href)\s*=\s*["']?https?:\/\//i.test(html) || /url\(\s*["']?https?:\/\//i.test(html)) {
    throw new Error("dist/panel.html contains external http(s) resource references");
  }

  return stat.size;
}

// Prune ~40 unused non-English Zod v4 error locale tables (~260 KB) from the browser panel bundle
// while keeping the default English locale intact for @modelcontextprotocol/ext-apps validation.
const PRUNE_ZOD_LOCALES_PLUGIN = {
  name: "ora-prune-zod-locales",
  setup(build) {
    build.onLoad({ filter: /[/\\]zod[/\\]v4[/\\]locales[/\\]index\.js$/ }, (args) => ({
      contents: 'export { default as en } from "./en.js";\n',
      resolveDir: path.dirname(args.path),
      loader: "js",
    }));
  },
};

async function buildPanelBundle() {
  const panelHtmlPath = path.join(root, "ui", "panel.html");
  const panelJsPath = path.join(root, "ui", "panel.mjs");
  const panelCssPath = path.join(root, "ui", "panel.css");
  const outfile = path.join(root, "dist", "panel.html");

  for (const filePath of [panelHtmlPath, panelJsPath, panelCssPath]) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Panel source file not found: ${path.relative(root, filePath)}`);
    }
  }

  const templateHtml = fs.readFileSync(panelHtmlPath, "utf8");
  const rawCss = fs.readFileSync(panelCssPath, "utf8");
  const rawJs = fs.readFileSync(panelJsPath, "utf8");

  if (!templateHtml.includes(PANEL_CSS_MARKER)) {
    throw new Error(`ui/panel.html missing required marker: ${PANEL_CSS_MARKER}`);
  }
  if (!templateHtml.includes(PANEL_JS_MARKER)) {
    throw new Error(`ui/panel.html missing required marker: ${PANEL_JS_MARKER}`);
  }

  const jsResult = await esbuild.build({
    entryPoints: [panelJsPath],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: ["es2020"],
    minify: !isDev,
    write: false,
    logLevel: "warning",
    plugins: [PRUNE_ZOD_LOCALES_PLUGIN],
  });

  if (!jsResult.outputFiles || jsResult.outputFiles.length === 0 || !jsResult.outputFiles[0].text) {
    throw new Error("esbuild produced empty JS output for ui/panel.mjs");
  }
  const safeJs = jsResult.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");

  const cssResult = await esbuild.transform(rawCss, {
    loader: "css",
    minify: !isDev,
  });
  const safeCss = cssResult.code.replace(/<\/style/gi, "<\\/style");

  const finalHtml = templateHtml
    .replace(PANEL_CSS_MARKER, () => `<style>${safeCss}</style>`)
    .replace(PANEL_JS_MARKER, () => `<script>${safeJs}</script>`);

  fs.writeFileSync(outfile, finalHtml, "utf8");

  const bytes = verifyPanelBundle(outfile, finalHtml, [
    { label: "ui/panel.html", content: templateHtml },
    { label: "ui/panel.css", content: rawCss },
    { label: "ui/panel.mjs", content: rawJs },
  ]);
  const kb = (bytes / 1024).toFixed(1).padStart(7);
  console.log(`Built ${"dist/panel.html".padEnd(28)} (${kb} KB) [verified]`);
  return bytes;
}

async function main() {
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });

  for (const target of TARGETS) {
    if (!fs.existsSync(target.entry)) {
      throw new Error(`Entry file not found: ${path.relative(root, target.entry)}`);
    }

    const result = await esbuild.build({
      entryPoints: [target.entry],
      outfile: target.outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: ["node18"],
      minify: !isDev,
      sourcemap: isDev ? "inline" : false,
      metafile: true,
      logLevel: "warning",
      ...(target.withCjsShim ? { banner: { js: ESM_CJS_SHIM } } : {}),
    });

    const bytes = verifyBundle(target, result.metafile);
    const kb = (bytes / 1024).toFixed(1).padStart(7);
    console.log(`Built ${target.label.padEnd(28)} (${kb} KB) [verified]`);
  }

  await buildPanelBundle();
}

main().catch((err) => {
  console.error(`[ora:build] FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
