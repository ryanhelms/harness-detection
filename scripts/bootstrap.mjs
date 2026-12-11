#!/usr/bin/env node
// Fast (<80ms), idempotent SessionStart bootstrap for harness-detection.
// Refreshes stale system registry, scans current workspace if inside a repo, and ensures live watcher is running.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, readJsonSafe, registryPath } from '../lib/paths.mjs';
import { scanSystem, scanWorkspace } from '../lib/scanner.mjs';
import { ensureWatcherRunning } from '../lib/watcher.mjs';

function isStale(isoTime, staleMs) {
  if (!isoTime) return true;
  const t = Date.parse(isoTime);
  if (!Number.isFinite(t)) return true;
  return Date.now() - t > staleMs;
}

function main() {
  const cfg = loadConfig();
  const reg = readJsonSafe(registryPath(), null);
  let scannedSystem = false;

  if (!reg || isStale(reg.updatedAt, cfg.watcher?.staleScanMs ?? 30000)) {
    scanSystem({ includeUnknown: true, skipVersionExec: true, emitEvents: Boolean(reg) });
    scannedSystem = true;
  }

  const cwd = process.cwd();
  let scannedWorkspace = false;
  if (fs.existsSync(path.join(cwd, '.git')) || fs.existsSync(path.join(cwd, 'package.json'))) {
    scanWorkspace(cwd, { emitEvents: true });
    scannedWorkspace = true;
  }

  const watcher = process.env.HARNESS_DETECTION_NO_AUTOSTART === '1'
    ? { ok: true, skipped: true }
    : ensureWatcherRunning();

  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ ok: true, scannedSystem, scannedWorkspace, watcher })}\n`);
  }
}

try {
  main();
} catch {
  // Never fail a SessionStart hook
  process.exit(0);
}
