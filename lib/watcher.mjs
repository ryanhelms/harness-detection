// Hybrid real-time filesystem watcher daemon with debounced event coalescing and subscriber dispatch.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, isPathSuppressed } from './events.mjs';
import {
  PLUGIN_ROOT,
  customHarnessesDir,
  ensurePrivateDir,
  loadConfig,
  readJsonSafe,
  resolveDetectionHome,
  resolveHomeDir,
  watcherStatePath,
  workspacesDir,
  writeJsonAtomic,
} from './paths.mjs';
import { scanSystem, scanWorkspace } from './scanner.mjs';
import { isSpiPathSuppressed } from './spi.mjs';
import { dispatchEventToSubscribers } from './subscribers.mjs';

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function getWatcherStatus({ env = process.env } = {}) {
  const stateFile = watcherStatePath(env);
  const state = readJsonSafe(stateFile, null);
  if (!state) {
    return {
      ok: true,
      running: false,
      pid: null,
      mode: null,
      watchedCount: 0,
      watchedPaths: [],
      stateFile,
    };
  }
  const alive = isPidAlive(state.pid);
  return {
    ok: true,
    running: alive,
    stale: !alive,
    pid: alive ? state.pid : null,
    stalePid: alive ? null : state.pid,
    mode: state.mode || 'daemon',
    startedAt: state.startedAt || null,
    lastHeartbeatAt: state.lastHeartbeatAt || null,
    watchedCount: Array.isArray(state.watchedPaths) ? state.watchedPaths.length : 0,
    watchedPaths: state.watchedPaths || [],
    stateFile,
  };
}

export function classifyFileChange(filePath, harnessId = null) {
  const base = path.basename(filePath || '').toLowerCase();
  const normalized = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  if (base.endsWith('.rules') || normalized.includes('/.codex/rules/') || normalized.includes('/policies/')) {
    return 'policy_file_changed';
  }
  if (base.includes('mcp') || base === 'config.toml') {
    return 'mcp_config_changed';
  }
  if (normalized.includes('/plugins/') || base === 'plugins.json' || base === 'installed_plugins.json') {
    return 'plugin_changed';
  }
  if (
    base.endsWith('.md') ||
    base.endsWith('.mdc') ||
    base === '.cursorrules' ||
    base === '.windsurfrules' ||
    base === '.clinerules' ||
    base === '.goosehints' ||
    normalized.includes('/rules/')
  ) {
    return 'instruction_file_changed';
  }
  return harnessId ? 'instruction_file_changed' : 'workspace_changed';
}

export function collectWatchTargets(registry, { env = process.env } = {}) {
  const targets = new Map(); // absDir -> { scope, harness, workspace, kind }
  const add = (dirPath, meta) => {
    if (!dirPath) return;
    const abs = path.resolve(dirPath);
    if (!fs.existsSync(abs)) return;
    try {
      if (!fs.statSync(abs).isDirectory()) return;
    } catch {
      return;
    }
    if (!targets.has(abs)) targets.set(abs, meta);
  };

  for (const [id, h] of Object.entries(registry?.harnesses || {})) {
    if (!h.detected) continue;
    if (h.configDirExists && h.configDir) {
      add(h.configDir, { scope: 'global', harness: id, workspace: null, kind: 'harness-config' });
    }
    for (const rd of h.rulesDirs || []) {
      add(rd, { scope: 'global', harness: id, workspace: null, kind: 'harness-rules' });
    }
    for (const pd of h.policyDirs || []) {
      add(pd, { scope: 'global', harness: id, workspace: null, kind: 'harness-policy' });
    }
  }

  // Watch custom-harnesses/ so prompt-added harnesses activate immediately
  const customDir = customHarnessesDir(env);
  ensurePrivateDir(customDir);
  add(customDir, { scope: 'global', harness: null, workspace: null, kind: 'custom-catalog' });

  // Watch ~/.config to catch newly installed harnesses
  const cfg = loadConfig(env);
  if (cfg.watcher?.watchParentHomes !== false) {
    const dotConfig = path.join(resolveHomeDir(env), '.config');
    if (fs.existsSync(dotConfig)) {
      add(dotConfig, { scope: 'global', harness: null, workspace: null, kind: 'parent-config' });
    }
  }

  // Watch registered workspaces (root + harness subdirs)
  const wsIdx = readJsonSafe(path.join(workspacesDir(env), 'index.json'), null);
  for (const ws of Object.values(wsIdx?.workspaces || {})) {
    if (!ws?.repoRoot || !fs.existsSync(ws.repoRoot)) continue;
    add(ws.repoRoot, { scope: 'project', harness: null, workspace: ws.repoRoot, kind: 'workspace-root' });
    for (const sub of ['.claude', '.claude/rules', '.agents', '.agents/rules', '.codex', '.codex/rules', '.cursor', '.cursor/rules', '.github/instructions', '.windsurf/rules']) {
      add(path.join(ws.repoRoot, sub), {
        scope: 'project',
        harness: sub.startsWith('.claude')
          ? 'claude'
          : sub.startsWith('.codex')
            ? 'codex'
            : sub.startsWith('.agents')
              ? 'antigravity'
              : sub.startsWith('.cursor')
                ? 'cursor'
                : sub.startsWith('.github')
                  ? 'copilot'
                  : 'windsurf',
        workspace: ws.repoRoot,
        kind: 'workspace-harness',
      });
    }
  }

  return targets;
}

// Foreground watcher loop (used by detached daemon, LaunchAgent/systemd, and tests).
export function runWatcher({
  env = process.env,
  mode = 'daemon',
  debounceMs = null,
  onEvent = null,
} = {}) {
  const cfg = loadConfig(env);
  const waitMs = Math.max(50, Number(debounceMs ?? cfg.watcher?.debounceMs ?? 250));
  ensurePrivateDir(resolveDetectionHome(env));

  const scanRes = scanSystem({ env, includeUnknown: true });
  const targets = collectWatchTargets(scanRes.registry, { env });
  const watchers = new Map();
  const timers = new Map();
  let stopped = false;

  const persistState = () => {
    writeJsonAtomic(watcherStatePath(env), {
      pid: process.pid,
      mode,
      startedAt,
      lastHeartbeatAt: new Date().toISOString(),
      watchedPaths: [...watchers.keys()].sort(),
    });
  };
  const startedAt = new Date().toISOString();

  const handleChange = (dir, filename, meta) => {
    if (stopped) return;
    const relName = filename ? String(filename) : '';
    if (relName.startsWith('.git') || relName.endsWith('.tmp')) return;
    const fullPath = relName ? path.join(dir, relName) : dir;
    // Ignore our own ~/.config/harness-detection/ writes to prevent recursion
    const detHome = resolveDetectionHome(env);
    if (meta.kind !== 'custom-catalog' && (fullPath === detHome || fullPath.startsWith(detHome + path.sep))) {
      return;
    }

    const key = `${meta.kind}:${meta.harness || ''}:${meta.workspace || ''}:${fullPath}`;
    if (timers.has(key)) clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        if (stopped) return;
        if (isPathSuppressed(fullPath, { env }) || isSpiPathSuppressed(fullPath, '*', { env })) return;

        let event = null;
        if (meta.kind === 'custom-catalog') {
          scanSystem({ env, includeUnknown: true, skipVersionExec: true });
          event = appendEvent(
            {
              type: 'catalog_updated',
              scope: 'global',
              file: fullPath,
              summary: `Custom harness catalog updated: ${path.basename(fullPath)}`,
            },
            { env },
          );
        } else if (meta.scope === 'project' && meta.workspace) {
          scanWorkspace(meta.workspace, { env, emitEvents: false });
          const evType = classifyFileChange(fullPath, meta.harness);
          event = appendEvent(
            {
              type: evType,
              scope: 'project',
              harness: meta.harness,
              workspace: meta.workspace,
              file: fullPath,
              summary: `Workspace harness file changed (${meta.harness || 'shared'}): ${path.relative(meta.workspace, fullPath)}`,
            },
            { env },
          );
        } else {
          const ids = meta.harness ? [meta.harness] : null;
          scanSystem({ env, harnessIds: ids, includeUnknown: !ids, skipVersionExec: true });
          const evType = classifyFileChange(fullPath, meta.harness);
          event = appendEvent(
            {
              type: evType,
              scope: 'global',
              harness: meta.harness,
              file: fullPath,
              summary: `Global harness path changed (${meta.harness || 'system'}): ${fullPath}`,
            },
            { env },
          );
        }

        if (event) {
          dispatchEventToSubscribers(event, { env });
          if (typeof onEvent === 'function') onEvent(event);
        }
      }, waitMs),
    );
  };

  for (const [dir, meta] of targets.entries()) {
    try {
      const w = fs.watch(dir, { persistent: true }, (_eventType, filename) => {
        handleChange(dir, filename, meta);
      });
      w.on('error', () => {
        // Ignore transient watch errors if a directory is removed
      });
      watchers.set(dir, w);
    } catch {
      // Directory not watchable on this platform
    }
  }

  persistState();
  const heartbeat = setInterval(() => {
    if (!stopped) persistState();
  }, 30000);
  heartbeat.unref?.();

  const close = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    for (const w of watchers.values()) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    watchers.clear();
    try {
      const cur = readJsonSafe(watcherStatePath(env), null);
      if (cur && cur.pid === process.pid) fs.unlinkSync(watcherStatePath(env));
    } catch {
      // ignore
    }
  };

  return {
    ok: true,
    pid: process.pid,
    watchedCount: watchers.size,
    watchedPaths: [...watchers.keys()].sort(),
    close,
  };
}

export function startWatcherBackground({ env = process.env, mode = 'daemon' } = {}) {
  const status = getWatcherStatus({ env });
  if (status.running) {
    return { ok: true, alreadyRunning: true, pid: status.pid, mode: status.mode };
  }
  const entry = path.join(PLUGIN_ROOT, 'scripts', 'harness-detection.mjs');
  const child = spawn(process.execPath, [entry, 'watch', 'run', '--mode', mode], {
    env,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  ensurePrivateDir(resolveDetectionHome(env));
  writeJsonAtomic(watcherStatePath(env), {
    pid: child.pid,
    mode,
    startedAt: new Date().toISOString(),
    lastHeartbeatAt: new Date().toISOString(),
    watchedPaths: [],
  });
  return { ok: true, alreadyRunning: false, pid: child.pid, mode };
}

export function stopWatcher({ env = process.env } = {}) {
  const status = getWatcherStatus({ env });
  if (!status.running) {
    if (status.stale && fs.existsSync(status.stateFile)) {
      try {
        fs.unlinkSync(status.stateFile);
      } catch {
        // ignore
      }
    }
    return { ok: true, stopped: false, reason: 'Watcher is not running' };
  }
  try {
    process.kill(status.pid, 'SIGTERM');
  } catch (err) {
    return { ok: false, error: err.message };
  }
  try {
    if (fs.existsSync(status.stateFile)) fs.unlinkSync(status.stateFile);
  } catch {
    // ignore
  }
  return { ok: true, stopped: true, pid: status.pid };
}

export function ensureWatcherRunning({ env = process.env } = {}) {
  const cfg = loadConfig(env);
  if (cfg.watcher?.autoStart === false) {
    return { ok: true, skipped: true, reason: 'watcher.autoStart is false' };
  }
  return startWatcherBackground({ env, mode: 'daemon' });
}
