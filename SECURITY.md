# Security Policy

## Supported Versions

Security updates are provided for the latest release line of **Ora** (`antigravity-ora`).

| Version | Supported          |
| ------- | ------------------ |
| 0.1.x   | :white_check_mark: |
| < 0.1.0 | :x:                |

## Security Architecture & Guarantees

- **100% Local Execution & Zero Telemetry**: Ora (`dist/server.mjs`), its interactive control panel (`dist/panel.html`), and its 3 lifecycle hooks (`scripts/*.mjs`) run entirely on your local machine with **zero telemetry** and **zero external CDN or network requests**. Only `ora_run_captured` executes user-requested shell commands inside the target workspace and is explicitly annotated with `destructiveHint: true` and `openWorldHint: true`.
- **19-Class Linear-Time Secret Redaction (`server/redact.mjs`)**: Every captured command output, trace record, DAG event, handoff snapshot, and panel snapshot passes through an `O(n)` ReDoS-safe streaming secret redactor covering PEM private keys, database connection strings, Bearer/Basic auth headers, cookies, JWTs, cloud/AI/Git/Slack/Stripe keys, CLI secret flags, URL query secrets, and sensitive JSON/env keys before writing to disk or returning to the model/UI.
- **Workspace Containment & Resource Bounds**: `ora_run_captured` resolves and validates `cwd` against symlink escapes outside the workspace, enforces write backpressure (`pause()`/`drain`) and a hard 10 MiB blob truncation cap, blocks path traversal in `ora_read_trace_slice`, and cleans up active child processes on server exit (`SIGINT`/`SIGTERM`).
- **Zero-XSS Pure-DOM Control Panel**: The `320.6 KB` single-file `dist/panel.html` constructs all HTML and SVG nodes via `textContent` and DOM APIs (zero `innerHTML`, zero external fonts or scripts), verified at build time by automated syntax and injection guards.
- **Explicit MCP Tool Annotations**: All 10 registered MCP tools declare all four standard MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) so MCP hosts can enforce accurate approval prompts.
- **Zero Third-Party Runtime Dependencies for Hooks & Zero Native Addons**: Pure Node.js ≥ 18 ESM with zero C++ native modules; all shipped server, UI, and hook bundles are pre-built and verified by `scripts/build.mjs`.

## Reporting a Vulnerability

If you discover a security vulnerability in **antigravity-ora**, please **do not** disclose it in a public GitHub issue.

1. Use GitHub's **Private Vulnerability Reporting** under the repository's **Security → Advisories** tab:
   `https://github.com/gjellerup1857/antigravity-ora/security/advisories/new`
2. Include a clear description of the issue, affected version, reproduction steps, and potential impact.

### Response Timeline

- **Acknowledgment**: Within 48 hours of submission.
- **Initial Assessment**: Within 7 days, including severity triage and remediation plan.
- **Fix & Disclosure**: Security fixes are released as a patch update as soon as verified, with coordinated disclosure credit if desired.
