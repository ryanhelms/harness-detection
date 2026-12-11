// Harness SPI v0.1 integration for harness-detection (zero runtime dependency on harness-spi plugin).
// - Provides: harness-discovery@1 (hybrid state + exec) into ~/.config/harness-spi/
// - Consumes: harness-catalog@1 (collection static contributions)
// - Events:   dispatches CloudEvents envelopes to contract-scoped subscriptions with echo-loop suppression.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PLUGIN_ROOT,
  PLUGIN_VERSION,
  ensurePrivateDir,
  harnessesDir,
  readJsonSafe,
  registryPath,
  workspacesDir,
  writeJsonAtomic,
} from './paths.mjs';

export const SPI_VERSION = '0.2';
export const HARNESS_DISCOVERY_CONTRACT = 'harness-discovery@1';
export const HARNESS_DISCOVERY_CONTRACT_VERSION = '1.0.0';
export const HARNESS_CATALOG_CONTRACT = 'harness-catalog@1';
export const HARNESS_CATALOG_CONTRACT_RANGE = '^1.0.0';

const EVENT_TYPE_MAP = {
  instruction_file_changed: 'instruction.changed',
  policy_file_changed: 'policy.changed',
  harness_installed: 'harness.installed',
  harness_removed: 'harness.removed',
  catalog_updated: 'catalog.updated',
};

export function resolveSpiHome(env = process.env) {
  if (env.HARNESS_SPI_HOME && String(env.HARNESS_SPI_HOME).trim()) {
    return path.resolve(String(env.HARNESS_SPI_HOME).trim());
  }
  if (env.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim()) {
    return path.resolve(String(env.XDG_CONFIG_HOME).trim(), 'harness-spi');
  }
  const home = path.resolve(env.HOME || env.USERPROFILE || os.homedir());
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    return path.resolve(env.LOCALAPPDATA, 'harness-spi');
  }
  return path.join(home, '.config', 'harness-spi');
}

function spiContractDir(contractId, env = process.env) {
  return path.join(resolveSpiHome(env), 'contracts', contractId.replace(/\//g, '__'));
}

export function registerHarnessDiscoveryProvider({ env = process.env } = {}) {
  const hasCustomDetectionHome = Boolean(env.HARNESS_DETECTION_HOME && String(env.HARNESS_DETECTION_HOME).trim());
  const hasCustomSpiHome = Boolean(env.HARNESS_SPI_HOME && String(env.HARNESS_SPI_HOME).trim());
  if (hasCustomDetectionHome && !hasCustomSpiHome && env.HARNESS_DETECTION_FORCE_SPI_REGISTER !== '1') {
    return {
      ok: true,
      skipped: true,
      reason: 'isolated-detection-home-without-spi-home',
    };
  }

  const providersDir = path.join(spiContractDir(HARNESS_DISCOVERY_CONTRACT, env), 'providers');
  ensurePrivateDir(providersDir);
  const file = path.join(providersDir, 'harness-detection.json');
  const execScript = path.join(PLUGIN_ROOT, 'scripts', 'spi-provider.mjs');

  const descriptor = {
    spiVersion: SPI_VERSION,
    contract: HARNESS_DISCOVERY_CONTRACT,
    contractVersion: HARNESS_DISCOVERY_CONTRACT_VERSION,
    id: 'harness-detection',
    name: 'Harness Detection',
    version: PLUGIN_VERSION,
    enabled: true,
    priority: 100,
    stage: 'default',
    features: [
      'detect',
      'resolve-homes',
      'get-harness',
      'workspace-scan',
      'watch-events',
      'echo-suppression',
      'scan',
      'discover-unknown',
    ],
    transport: 'hybrid',
    transports: {
      state: {
        registryFile: registryPath(env),
        workspacesDir: workspacesDir(env),
        harnessesDir: harnessesDir(env),
        maxStalenessMs: 86_400_000,
      },
      exec: {
        command: process.execPath,
        args: [execScript],
        timeoutMs: 3000,
      },
    },
    opRouting: {
      detect: ['state', 'exec'],
      'resolve-homes': ['state', 'exec'],
      'get-harness': ['state', 'exec'],
      scan: ['exec'],
      'discover-unknown': ['exec'],
    },
    health: {
      mode: 'file-exists',
      path: registryPath(env),
    },
    metadata: {
      registeredBy: `ryanhelms/harness-detection@${PLUGIN_VERSION}`,
      registeredAt: new Date().toISOString(),
    },
  };

  writeJsonAtomic(file, descriptor);
  return { ok: true, file, descriptor };
}

// Consume harness-catalog@1 collection extension-point contributions (static JSON descriptors).
export function readSpiCatalogContributions({ env = process.env } = {}) {
  const dir = path.join(spiContractDir(HARNESS_CATALOG_CONTRACT, env), 'providers');
  if (!fs.existsSync(dir)) return [];
  const contributed = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const desc = readJsonSafe(path.join(dir, ent.name), null);
    if (!desc || desc.enabled === false || desc.contract !== HARNESS_CATALOG_CONTRACT) continue;
    const staticBlock = desc.transport === 'static' ? desc.static : desc.transports?.static;
    const defs = staticBlock?.['list-definitions']?.definitions;
    if (!Array.isArray(defs)) continue;
    for (const def of defs) {
      if (!def || typeof def !== 'object' || !def.id) continue;
      // Map lightweight SPI HarnessDefinition shape into harness-detection catalog descriptor shape.
      // Support deprecated legacy `rulebookAdapter` as an optional read fallback into generic `adapter`.
      const resolvedAdapter = def.adapter ?? def.rulebookAdapter;
      const resolvedMetadata =
        def.metadata && typeof def.metadata === 'object' && !Array.isArray(def.metadata)
          ? { ...def.metadata }
          : null;
      contributed.push({
        id: def.id,
        displayName: def.displayName || def.name || def.id,
        vendor: def.vendor || '',
        homepage: def.homepage || '',
        category: def.category || 'ide',
        binaries: Array.isArray(def.binaries)
          ? def.binaries.map((b) => (typeof b === 'string' ? { name: b, versionArgs: ['--version'] } : b))
          : [],
        globalPaths: def.globalPaths || {},
        projectPaths: def.projectPaths || { markers: Array.isArray(def.projectMarkers) ? def.projectMarkers : [] },
        capabilities: def.capabilities || { markdownRules: true },
        ...(resolvedAdapter ? { adapter: String(resolvedAdapter) } : {}),
        ...(resolvedMetadata ? { metadata: resolvedMetadata } : {}),
        _contributor: desc.id,
      });
    }
  }
  return contributed;
}

export function isSpiPathSuppressed(targetPath, eventType = '*', { env = process.env } = {}) {
  const dir = path.join(spiContractDir(HARNESS_DISCOVERY_CONTRACT, env), 'suppressions');
  if (!fs.existsSync(dir)) return false;
  const now = Date.now();
  const absTarget = targetPath ? path.resolve(targetPath) : null;
  const spiType = EVENT_TYPE_MAP[eventType] || eventType;

  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const full = path.join(dir, ent.name);
    const data = readJsonSafe(full, null);
    if (!data || typeof data.expiresAt !== 'number' || data.expiresAt < now) {
      try {
        fs.unlinkSync(full);
      } catch {
        // ignore
      }
      continue;
    }
    const types = Array.isArray(data.eventTypes) ? data.eventTypes : ['*'];
    if (spiType !== '*' && !types.includes('*') && !types.includes(spiType)) continue;
    const subjects = Array.isArray(data.subjects) ? data.subjects : [];
    if (subjects.includes('*') || (absTarget && subjects.map((s) => (path.isAbsolute(s) ? path.resolve(s) : s)).includes(absTarget))) {
      return true;
    }
  }
  return false;
}

export function dispatchSpiContractEvent(hdEvent, { env = process.env, sync = false } = {}) {
  const spiType = EVENT_TYPE_MAP[hdEvent.type] || hdEvent.type;
  if (hdEvent.file && isSpiPathSuppressed(hdEvent.file, spiType, { env })) {
    return { dispatched: [], skippedSuppressed: true };
  }
  const dir = path.join(spiContractDir(HARNESS_DISCOVERY_CONTRACT, env), 'subscriptions');
  if (!fs.existsSync(dir)) return { dispatched: [], skippedSuppressed: false };

  const spiEvent = {
    spi: SPI_VERSION,
    id: `evt_${crypto.randomBytes(8).toString('hex')}`,
    contract: HARNESS_DISCOVERY_CONTRACT,
    contractVersion: HARNESS_DISCOVERY_CONTRACT_VERSION,
    type: spiType,
    source: `harness-detection@${PLUGIN_VERSION}`,
    time: hdEvent.timestamp || new Date().toISOString(),
    subject: hdEvent.file || null,
    correlationId: null,
    data: {
      scope: hdEvent.scope || 'global',
      harness: hdEvent.harness || null,
      file: hdEvent.file || null,
      workspace: hdEvent.workspace || null,
      summary: hdEvent.summary || '',
    },
  };
  const payload = `${JSON.stringify(spiEvent)}\n`;
  const dispatched = [];

  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const sub = readJsonSafe(path.join(dir, ent.name), null);
    if (!sub || sub.enabled === false || sub.contract !== HARNESS_DISCOVERY_CONTRACT) continue;
    const evs = Array.isArray(sub.events) ? sub.events : ['*'];
    if (!evs.includes('*') && !evs.includes(spiType)) continue;
    const filter = sub.filter || {};
    if (Array.isArray(filter.scopes) && filter.scopes.length > 0 && !filter.scopes.includes('*')) {
      if (!filter.scopes.includes(spiEvent.data.scope)) continue;
    }
    if (Array.isArray(filter.harnesses) && filter.harnesses.length > 0 && !filter.harnesses.includes('*')) {
      if (spiEvent.data.harness && !filter.harnesses.includes(spiEvent.data.harness)) continue;
    }
    const del = sub.delivery;
    if (!del || del.transport !== 'exec' || !del.command) continue;

    const childEnv = {
      ...env,
      HARNESS_SPI_VERSION: SPI_VERSION,
      HARNESS_SPI_CONTRACT: HARNESS_DISCOVERY_CONTRACT,
      HARNESS_SPI_EVENT_TYPE: spiEvent.type,
      HARNESS_SPI_EVENT_ID: spiEvent.id,
      HARNESS_SPI_SOURCE: spiEvent.source,
      HARNESS_SPI_SUBJECT: spiEvent.subject || '',
    };

    if (sync) {
      const res = spawnSync(del.command, del.args || [], {
        env: childEnv,
        input: payload,
        encoding: 'utf8',
        timeout: del.timeoutMs || 15000,
        shell: false,
      });
      dispatched.push({
        id: sub.id,
        spi: true,
        ok: res.status === 0 && !res.error,
        exitCode: res.status,
        stdout: (res.stdout || '').trim(),
        stderr: (res.stderr || '').trim(),
      });
    } else {
      try {
        const child = spawn(del.command, del.args || [], {
          env: childEnv,
          stdio: ['pipe', 'ignore', 'ignore'],
          detached: true,
          shell: false,
        });
        child.stdin.end(payload);
        child.unref();
        dispatched.push({ id: sub.id, spi: true, ok: true, pid: child.pid });
      } catch (err) {
        dispatched.push({ id: sub.id, spi: true, ok: false, error: err.message });
      }
    }
  }

  return { dispatched, skippedSuppressed: false };
}
