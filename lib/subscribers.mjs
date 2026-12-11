// Declarative subscriber registry (~/.config/harness-detection/subscribers/*.json) and safe push dispatch.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDir,
  readJsonSafe,
  sanitizeId,
  subscribersDir,
  writeJsonAtomic,
} from './paths.mjs';
import { VALID_EVENT_TYPES, isPathSuppressed } from './events.mjs';
import { dispatchSpiContractEvent, isSpiPathSuppressed } from './spi.mjs';

const lastDispatchBySubscriber = new Map();

export function listSubscribers({ env = process.env } = {}) {
  const dir = subscribersDir(env);
  if (!fs.existsSync(dir)) return [];
  const items = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const data = readJsonSafe(path.join(dir, ent.name), null);
    if (data && typeof data === 'object' && data.id) {
      items.push(data);
    }
  }
  return items;
}

export function registerSubscriber(
  {
    id,
    command,
    args = [],
    events = ['instruction_file_changed', 'policy_file_changed'],
    harnesses = ['*'],
    scopes = ['global', 'project'],
    debounceMs = 500,
    cooldownMs = 1500,
    enabled = true,
    description = '',
  },
  { env = process.env } = {},
) {
  const cleanId = sanitizeId(id);
  if (!cleanId) {
    return { ok: false, error: 'Subscriber "id" must be a non-empty kebab-case identifier' };
  }
  if (typeof command !== 'string' || !command.trim()) {
    return { ok: false, error: 'Subscriber "command" must be a non-empty executable string' };
  }
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
    return { ok: false, error: 'Subscriber "args" must be an array of strings' };
  }
  const cleanEvents = Array.isArray(events) && events.length > 0 ? events.map(String) : ['*'];
  for (const ev of cleanEvents) {
    if (ev !== '*' && !VALID_EVENT_TYPES.includes(ev)) {
      return { ok: false, error: `Unknown subscriber event "${ev}" (valid: *, ${VALID_EVENT_TYPES.join(', ')})` };
    }
  }

  const record = {
    version: 1,
    id: cleanId,
    enabled: Boolean(enabled),
    description: String(description || ''),
    command: command.trim(),
    args,
    events: cleanEvents,
    harnesses: Array.isArray(harnesses) && harnesses.length > 0 ? harnesses.map(String) : ['*'],
    scopes: Array.isArray(scopes) && scopes.length > 0 ? scopes.map(String) : ['global', 'project'],
    debounceMs: Math.max(100, Number(debounceMs) || 500),
    cooldownMs: Math.max(250, Number(cooldownMs) || 1500),
    registeredAt: new Date().toISOString(),
  };

  const dir = subscribersDir(env);
  ensurePrivateDir(dir);
  const file = path.join(dir, `${cleanId}.json`);
  writeJsonAtomic(file, record);
  return { ok: true, subscriber: record, file };
}

export function unregisterSubscriber(id, { env = process.env } = {}) {
  const cleanId = sanitizeId(id);
  const file = path.join(subscribersDir(env), `${cleanId}.json`);
  if (!fs.existsSync(file)) {
    return { ok: false, error: `Subscriber "${cleanId}" not found` };
  }
  fs.unlinkSync(file);
  return { ok: true, id: cleanId, removed: file };
}

export function subscriberMatchesEvent(sub, event) {
  if (!sub || sub.enabled === false) return false;
  const evMatch = sub.events.includes('*') || sub.events.includes(event.type);
  if (!evMatch) return false;
  const hMatch =
    sub.harnesses.includes('*') || (event.harness && sub.harnesses.includes(event.harness));
  if (!hMatch) return false;
  const sMatch = sub.scopes.includes('*') || sub.scopes.includes(event.scope || 'global');
  return sMatch;
}

export function dispatchEventToSubscribers(event, { env = process.env, sync = false } = {}) {
  if (event.file && (isPathSuppressed(event.file, { env }) || isSpiPathSuppressed(event.file, event.type, { env }))) {
    return { dispatched: [], skippedSuppressed: true };
  }
  const spiOut = dispatchSpiContractEvent(event, { env, sync });
  const subs = listSubscribers({ env });
  const now = Date.now();
  const dispatched = [...(spiOut.dispatched || [])];

  for (const sub of subs) {
    if (!subscriberMatchesEvent(sub, event)) continue;
    const last = lastDispatchBySubscriber.get(sub.id) || 0;
    if (!sync && now - last < (sub.cooldownMs || 1500)) continue;
    lastDispatchBySubscriber.set(sub.id, now);

    const childEnv = {
      ...env,
      HARNESS_DETECTION_EVENT_JSON: JSON.stringify(event),
      HARNESS_DETECTION_EVENT_TYPE: event.type || '',
      HARNESS_DETECTION_HARNESS: event.harness || '',
      HARNESS_DETECTION_SCOPE: event.scope || 'global',
      HARNESS_DETECTION_FILE: event.file || '',
      HARNESS_DETECTION_WORKSPACE: event.workspace || '',
    };

    if (sync) {
      const res = spawnSync(sub.command, sub.args || [], {
        env: childEnv,
        encoding: 'utf8',
        timeout: 15000,
      });
      dispatched.push({
        id: sub.id,
        ok: res.status === 0,
        exitCode: res.status,
        stdout: (res.stdout || '').trim(),
        stderr: (res.stderr || '').trim(),
      });
    } else {
      try {
        const child = spawn(sub.command, sub.args || [], {
          env: childEnv,
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        dispatched.push({ id: sub.id, ok: true, pid: child.pid });
      } catch (err) {
        dispatched.push({ id: sub.id, ok: false, error: err.message });
      }
    }
  }

  return { dispatched, skippedSuppressed: false };
}

export function testSubscriber(id, sampleEvent = null, { env = process.env } = {}) {
  const cleanId = sanitizeId(id);
  const sub = listSubscribers({ env }).find((s) => s.id === cleanId);
  if (!sub) {
    return { ok: false, error: `Subscriber "${cleanId}" not found` };
  }
  const event = sampleEvent || {
    id: 'test-event',
    timestamp: new Date().toISOString(),
    type: sub.events[0] === '*' ? 'instruction_file_changed' : sub.events[0],
    scope: sub.scopes[0] || 'global',
    harness: sub.harnesses[0] === '*' ? 'claude' : sub.harnesses[0],
    file: null,
    summary: 'Synthetic subscriber test event from harness-detection',
  };
  const res = dispatchEventToSubscribers(event, { env, sync: true });
  const match = res.dispatched.find((d) => d.id === cleanId);
  return {
    ok: Boolean(match?.ok),
    subscriber: cleanId,
    event,
    result: match || { ok: false, error: 'Subscriber did not match test event' },
  };
}
