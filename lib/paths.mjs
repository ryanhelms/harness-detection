// Path resolution, atomic JSON persistence (0700/0600), and hashing utilities.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const PLUGIN_VERSION = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'),
).version;
export const SCHEMA_VERSION = 1;

export function resolveHomeDir(env = process.env) {
  return path.resolve(env.HOME || env.USERPROFILE || os.homedir());
}

export function resolveDetectionHome(env = process.env) {
  if (env.HARNESS_DETECTION_HOME) return path.resolve(env.HARNESS_DETECTION_HOME);
  if (env.XDG_CONFIG_HOME) return path.resolve(env.XDG_CONFIG_HOME, 'harness-detection');
  return path.join(resolveHomeDir(env), '.config', 'harness-detection');
}

export function registryPath(env = process.env) {
  return path.join(resolveDetectionHome(env), 'registry.json');
}

export function harnessesDir(env = process.env) {
  return path.join(resolveDetectionHome(env), 'harnesses');
}

export function workspacesDir(env = process.env) {
  return path.join(resolveDetectionHome(env), 'workspaces');
}

export function subscribersDir(env = process.env) {
  return path.join(resolveDetectionHome(env), 'subscribers');
}

export function customHarnessesDir(env = process.env) {
  return path.join(resolveDetectionHome(env), 'custom-harnesses');
}

export function catalogCachePath(env = process.env) {
  return path.join(resolveDetectionHome(env), 'catalog-cache.json');
}

export function eventsLogPath(env = process.env) {
  return path.join(resolveDetectionHome(env), 'events.jsonl');
}

export function watcherStatePath(env = process.env) {
  return path.join(resolveDetectionHome(env), 'watcher.json');
}

export function configFilePath(env = process.env) {
  return path.join(resolveDetectionHome(env), 'config.json');
}

export function suppressionsDir(env = process.env) {
  return path.join(resolveDetectionHome(env), '.suppressions');
}

export function expandHome(spec, env = process.env) {
  if (!spec || typeof spec !== 'string') return '';
  if (spec === '~') return resolveHomeDir(env);
  if (spec.startsWith('~/') || spec.startsWith('~\\')) {
    return path.join(resolveHomeDir(env), spec.slice(2));
  }
  return path.resolve(spec);
}

export function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // ignore chmod failures on restricted filesystems
    }
  }
}

export function writeJsonAtomic(filePath, data) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function readJsonSafe(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256File(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

export function workspaceHash(repoRoot) {
  return crypto.createHash('sha256').update(path.resolve(repoRoot), 'utf8').digest('hex').slice(0, 12);
}

export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

export function sanitizeId(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export const DEFAULT_CONFIG = {
  version: 1,
  watcher: {
    autoStart: true,
    debounceMs: 250,
    maxEvents: 500,
    staleScanMs: 30000,
    watchParentHomes: true,
  },
  catalog: {
    remoteUrl: 'https://raw.githubusercontent.com/ryanhelms/harness-detection/main/catalog/harnesses.json',
    autoCheckHours: 24,
  },
  audit: {
    defaultRepoRoots: ['~/GitHub'],
  },
};

export function loadConfig(env = process.env) {
  const raw = readJsonSafe(configFilePath(env), null);
  if (!raw || typeof raw !== 'object') {
    return structuredClone(DEFAULT_CONFIG);
  }
  return {
    version: 1,
    watcher: { ...DEFAULT_CONFIG.watcher, ...(raw.watcher || {}) },
    catalog: { ...DEFAULT_CONFIG.catalog, ...(raw.catalog || {}) },
    audit: { ...DEFAULT_CONFIG.audit, ...(raw.audit || {}) },
  };
}

export function saveConfig(cfg, env = process.env) {
  writeJsonAtomic(configFilePath(env), cfg);
  return cfg;
}
