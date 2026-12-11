// Bounded NDJSON live event log (events.jsonl) and echo-suppression cooldown tokens.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDir,
  eventsLogPath,
  loadConfig,
  readJsonSafe,
  sanitizeId,
  suppressionsDir,
  writeJsonAtomic,
} from './paths.mjs';

export const VALID_EVENT_TYPES = [
  'harness_installed',
  'harness_removed',
  'instruction_file_changed',
  'policy_file_changed',
  'plugin_changed',
  'mcp_config_changed',
  'workspace_changed',
  'catalog_updated',
  'unknown_harness_candidate',
];

export function appendEvent(event, { env = process.env } = {}) {
  const cfg = loadConfig(env);
  const maxEvents = Math.max(50, Number(cfg.watcher?.maxEvents ?? 500));
  const file = eventsLogPath(env);
  ensurePrivateDir(path.dirname(file));

  const entry = {
    id: crypto.randomBytes(6).toString('hex'),
    timestamp: new Date().toISOString(),
    type: String(event.type || 'workspace_changed'),
    scope: event.scope || 'global',
    harness: event.harness ?? null,
    workspace: event.workspace ?? null,
    file: event.file ?? null,
    summary: String(event.summary || ''),
    ...(event.meta ? { meta: event.meta } : {}),
  };

  let lines = [];
  if (fs.existsSync(file)) {
    lines = fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
  }
  lines.push(JSON.stringify(entry));
  if (lines.length > maxEvents) {
    lines = lines.slice(lines.length - maxEvents);
  }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return entry;
}

export function readEvents({
  limit = 50,
  harness = null,
  type = null,
  scope = null,
  since = null,
  env = process.env,
} = {}) {
  const file = eventsLogPath(env);
  if (!fs.existsSync(file)) return [];
  const sinceMs = since ? Date.parse(since) : null;
  const parsed = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (harness && ev.harness !== harness) continue;
      if (type && ev.type !== type) continue;
      if (scope && ev.scope !== scope) continue;
      if (sinceMs && Number.isFinite(sinceMs) && Date.parse(ev.timestamp) < sinceMs) continue;
      parsed.push(ev);
    } catch {
      // skip malformed line
    }
  }
  const cap = Math.max(1, Math.min(500, Number(limit) || 50));
  return parsed.slice(-cap);
}

// Consumers (such as rulebook during sync) can write a brief suppression token so their own
// projection writes do not trigger echo loops in subscribers.
export function writeSuppressionToken(ownerId, { ttlMs = 3000, paths = [], env = process.env } = {}) {
  const cleanId = sanitizeId(ownerId || 'consumer');
  const dir = suppressionsDir(env);
  ensurePrivateDir(dir);
  const file = path.join(dir, `${cleanId}.json`);
  const payload = {
    owner: cleanId,
    expiresAt: Date.now() + Math.max(250, ttlMs),
    paths: paths.map((p) => path.resolve(p)),
  };
  writeJsonAtomic(file, payload);
  return payload;
}

export function isPathSuppressed(targetPath, { env = process.env } = {}) {
  const dir = suppressionsDir(env);
  if (!fs.existsSync(dir)) return false;
  const now = Date.now();
  const absTarget = targetPath ? path.resolve(targetPath) : null;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const full = path.join(dir, ent.name);
    const data = readJsonSafe(full, null);
    if (!data || typeof data.expiresAt !== 'number' || data.expiresAt < now) {
      try {
        fs.unlinkSync(full);
      } catch {
        // ignore race
      }
      continue;
    }
    if (!Array.isArray(data.paths) || data.paths.length === 0) return true;
    if (absTarget && data.paths.some((p) => absTarget === p || absTarget.startsWith(p + path.sep))) {
      return true;
    }
  }
  return false;
}
