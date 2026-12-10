#!/usr/bin/env node
/**
 * Ora PreInvocation Hook (source for scripts/track-workspace.mjs)
 * Synchronizes active workspace and conversationId into `${PLUGIN_DATA}/active-session.json`
 * for multi-window isolation. Strictly 0-token, <3s, always exits 0 with `{}`.
 */

import { isMainModule, readStdinBounded, recordActiveSession } from "./fs-utils.mjs";

export { readStdinBounded };

export function runTrackWorkspace(payload = {}, opts = {}) {
  try {
    recordActiveSession(payload, { throttleMs: 3000, ...opts });
  } catch {
    // Best-effort only; never disrupt Antigravity execution
  }
  return {};
}

async function main() {
  const watchdog = setTimeout(() => {
    process.stdout.write("{}\n");
    process.exit(0);
  }, 1500);
  watchdog.unref?.();

  try {
    const raw = await readStdinBounded(process.stdin, 800);
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const out = runTrackWorkspace(payload);
    process.stdout.write(JSON.stringify(out) + "\n");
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
