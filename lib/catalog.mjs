// Self-evolving 3-layer harness catalog: bundled < remote catalog-cache.json < custom-harnesses/*.json.
import fs from 'node:fs';
import path from 'node:path';
import {
  PLUGIN_ROOT,
  catalogCachePath,
  customHarnessesDir,
  ensurePrivateDir,
  loadConfig,
  readJsonSafe,
  sanitizeId,
  writeJsonAtomic,
} from './paths.mjs';
import { readSpiCatalogContributions } from './spi.mjs';

export const BUNDLED_CATALOG_PATH = path.join(PLUGIN_ROOT, 'catalog', 'harnesses.json');

const VALID_CATEGORIES = new Set(['cli', 'ide', 'ide-extension', 'hybrid', 'agent-platform']);
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function validateHarnessDescriptor(desc) {
  const errors = [];
  if (!desc || typeof desc !== 'object' || Array.isArray(desc)) {
    return { ok: false, errors: ['Harness descriptor must be a JSON object'] };
  }
  if (typeof desc.id !== 'string' || !ID_RE.test(desc.id)) {
    errors.push('Field "id" must be lowercase kebab-case matching /^[a-z0-9][a-z0-9-]*$/');
  }
  if (typeof desc.displayName !== 'string' || !desc.displayName.trim()) {
    errors.push('Field "displayName" must be a non-empty string');
  }
  if (desc.category !== undefined && !VALID_CATEGORIES.has(desc.category)) {
    errors.push(`Field "category" must be one of: ${[...VALID_CATEGORIES].join(', ')}`);
  }
  if (!desc.capabilities || typeof desc.capabilities !== 'object' || Array.isArray(desc.capabilities)) {
    errors.push('Field "capabilities" must be an object of boolean flags');
  } else {
    for (const [k, v] of Object.entries(desc.capabilities)) {
      if (typeof v !== 'boolean') {
        errors.push(`capabilities.${k} must be a boolean`);
      }
    }
  }
  if (desc.binaries !== undefined) {
    if (!Array.isArray(desc.binaries)) {
      errors.push('Field "binaries" must be an array');
    } else {
      for (const b of desc.binaries) {
        if (!b || typeof b.name !== 'string' || !b.name.trim()) {
          errors.push('Every entry in "binaries" must have a non-empty string "name"');
        }
      }
    }
  }
  for (const section of ['globalPaths', 'projectPaths']) {
    if (desc[section] !== undefined && (typeof desc[section] !== 'object' || Array.isArray(desc[section]))) {
      errors.push(`Field "${section}" must be an object`);
    }
  }
  if (desc.adapter !== undefined && desc.adapter !== null && typeof desc.adapter !== 'string') {
    errors.push('Field "adapter" must be a string');
  }
  if (desc.metadata !== undefined && desc.metadata !== null && (typeof desc.metadata !== 'object' || Array.isArray(desc.metadata))) {
    errors.push('Field "metadata" must be an object');
  }
  return { ok: errors.length === 0, errors };
}

export function normalizeHarnessDescriptor(desc, sourceLayer = 'bundled') {
  const gp = desc.globalPaths || {};
  const pp = desc.projectPaths || {};
  const caps = desc.capabilities || {};
  // Generic `adapter` + `metadata` replace consumer-specific `rulebookAdapter` (kept as legacy read fallback).
  const resolvedAdapter = desc.adapter ?? desc.rulebookAdapter;
  const resolvedMetadata =
    desc.metadata && typeof desc.metadata === 'object' && !Array.isArray(desc.metadata)
      ? { ...desc.metadata }
      : null;
  return {
    id: sanitizeId(desc.id),
    displayName: String(desc.displayName || desc.id).trim(),
    vendor: desc.vendor ? String(desc.vendor).trim() : '',
    homepage: desc.homepage ? String(desc.homepage).trim() : '',
    category: VALID_CATEGORIES.has(desc.category) ? desc.category : 'cli',
    envOverrides: {
      configDir: Array.isArray(desc.envOverrides?.configDir) ? desc.envOverrides.configDir.map(String) : [],
    },
    binaries: Array.isArray(desc.binaries)
      ? desc.binaries.map((b) => ({
          name: String(b.name),
          versionArgs: Array.isArray(b.versionArgs) ? b.versionArgs.map(String) : ['--version'],
        }))
      : [],
    apps: {
      darwin: Array.isArray(desc.apps?.darwin) ? desc.apps.darwin.map(String) : [],
      linux: Array.isArray(desc.apps?.linux) ? desc.apps.linux.map(String) : [],
      win32: Array.isArray(desc.apps?.win32) ? desc.apps.win32.map(String) : [],
    },
    globalPaths: {
      configDir: gp.configDir ? String(gp.configDir) : '',
      altConfigDirs: Array.isArray(gp.altConfigDirs) ? gp.altConfigDirs.map(String) : [],
      instructionFiles: Array.isArray(gp.instructionFiles) ? gp.instructionFiles.map(String) : [],
      rulesDirs: Array.isArray(gp.rulesDirs) ? gp.rulesDirs.map(String) : [],
      policyDirs: Array.isArray(gp.policyDirs) ? gp.policyDirs.map(String) : [],
      skillsDirs: Array.isArray(gp.skillsDirs) ? gp.skillsDirs.map(String) : [],
      pluginsDirs: Array.isArray(gp.pluginsDirs) ? gp.pluginsDirs.map(String) : [],
      mcpConfigFiles: Array.isArray(gp.mcpConfigFiles) ? gp.mcpConfigFiles.map(String) : [],
      hooksFiles: Array.isArray(gp.hooksFiles) ? gp.hooksFiles.map(String) : [],
      settingsFiles: Array.isArray(gp.settingsFiles) ? gp.settingsFiles.map(String) : [],
    },
    projectPaths: {
      markers: Array.isArray(pp.markers) ? pp.markers.map(String) : [],
      instructionFiles: Array.isArray(pp.instructionFiles) ? pp.instructionFiles.map(String) : [],
      rulesDirs: Array.isArray(pp.rulesDirs) ? pp.rulesDirs.map(String) : [],
      policyDirs: Array.isArray(pp.policyDirs) ? pp.policyDirs.map(String) : [],
      skillsDirs: Array.isArray(pp.skillsDirs) ? pp.skillsDirs.map(String) : [],
      mcpConfigFiles: Array.isArray(pp.mcpConfigFiles) ? pp.mcpConfigFiles.map(String) : [],
      hooksFiles: Array.isArray(pp.hooksFiles) ? pp.hooksFiles.map(String) : [],
      settingsFiles: Array.isArray(pp.settingsFiles) ? pp.settingsFiles.map(String) : [],
    },
    capabilities: {
      markdownRules: Boolean(caps.markdownRules),
      globs: Boolean(caps.globs),
      braceExpansion: Boolean(caps.braceExpansion),
      execpolicy: Boolean(caps.execpolicy),
      mcp: Boolean(caps.mcp),
      hooks: Boolean(caps.hooks),
      skills: Boolean(caps.skills),
      plugins: Boolean(caps.plugins),
      symlinks: caps.symlinks !== undefined ? Boolean(caps.symlinks) : true,
      agentsMdNative: Boolean(caps.agentsMdNative),
    },
    ...(resolvedAdapter ? { adapter: String(resolvedAdapter) } : {}),
    ...(resolvedMetadata ? { metadata: resolvedMetadata } : {}),
    ...(desc.notes ? { notes: String(desc.notes) } : {}),
    catalogSource: sourceLayer,
  };
}

export function loadMergedCatalog({ env = process.env, bundledPath = BUNDLED_CATALOG_PATH } = {}) {
  const bundled = readJsonSafe(bundledPath, { catalogVersion: '0.0.0', harnesses: [] });
  const remoteCache = readJsonSafe(catalogCachePath(env), null);
  const byId = new Map();
  const layers = {
    bundled: { version: bundled.catalogVersion || '0.0.0', count: 0 },
    remoteCache: { version: remoteCache?.catalogVersion || null, fetchedAt: remoteCache?.fetchedAt || null, count: 0 },
    spiCatalog: { count: 0, ids: [] },
    custom: { count: 0, ids: [] },
  };

  for (const h of bundled.harnesses || []) {
    if (validateHarnessDescriptor(h).ok) {
      byId.set(h.id, normalizeHarnessDescriptor(h, 'bundled'));
      layers.bundled.count += 1;
    }
  }

  if (remoteCache && Array.isArray(remoteCache.harnesses)) {
    for (const h of remoteCache.harnesses) {
      if (validateHarnessDescriptor(h).ok) {
        byId.set(h.id, normalizeHarnessDescriptor(h, 'remote-cache'));
        layers.remoteCache.count += 1;
      }
    }
  }

  for (const h of readSpiCatalogContributions({ env })) {
    if (validateHarnessDescriptor(h).ok) {
      byId.set(h.id, normalizeHarnessDescriptor(h, 'spi-catalog'));
      layers.spiCatalog.count += 1;
      layers.spiCatalog.ids.push(h.id);
    }
  }

  const customDir = customHarnessesDir(env);
  if (fs.existsSync(customDir)) {
    for (const ent of fs.readdirSync(customDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const raw = readJsonSafe(path.join(customDir, ent.name), null);
      if (raw && validateHarnessDescriptor(raw).ok) {
        byId.set(raw.id, normalizeHarnessDescriptor(raw, 'custom'));
        layers.custom.count += 1;
        layers.custom.ids.push(raw.id);
      }
    }
  }

  const harnesses = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    catalogVersion: remoteCache?.catalogVersion || bundled.catalogVersion || '1.0.0',
    layers,
    harnesses,
    byId,
  };
}

export function registerCustomHarness(
  descriptor,
  { env = process.env, alsoUpdateBundledAt = null } = {},
) {
  const normalizedInput = {
    ...descriptor,
    id: sanitizeId(descriptor?.id || descriptor?.displayName || ''),
    capabilities: {
      markdownRules: false,
      globs: false,
      braceExpansion: false,
      execpolicy: false,
      mcp: false,
      hooks: false,
      skills: false,
      plugins: false,
      symlinks: true,
      agentsMdNative: false,
      ...(descriptor?.capabilities || {}),
    },
  };
  const check = validateHarnessDescriptor(normalizedInput);
  if (!check.ok) {
    return { ok: false, errors: check.errors };
  }

  const clean = normalizeHarnessDescriptor(normalizedInput, 'custom');
  const { catalogSource: _drop, ...persisted } = clean;
  const dir = customHarnessesDir(env);
  ensurePrivateDir(dir);
  const destFile = path.join(dir, `${clean.id}.json`);
  writeJsonAtomic(destFile, persisted);

  let bundledUpdated = false;
  if (alsoUpdateBundledAt) {
    const targetCatalog = path.resolve(alsoUpdateBundledAt);
    const existing = readJsonSafe(targetCatalog, null);
    if (existing && Array.isArray(existing.harnesses)) {
      const idx = existing.harnesses.findIndex((h) => h.id === persisted.id);
      if (idx >= 0) existing.harnesses[idx] = persisted;
      else existing.harnesses.push(persisted);
      existing.updatedAt = new Date().toISOString();
      fs.writeFileSync(targetCatalog, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
      bundledUpdated = true;
    }
  }

  return {
    ok: true,
    id: clean.id,
    file: destFile,
    harness: clean,
    bundledUpdated,
  };
}

export function removeCustomHarness(id, { env = process.env } = {}) {
  const cleanId = sanitizeId(id);
  const file = path.join(customHarnessesDir(env), `${cleanId}.json`);
  if (!fs.existsSync(file)) {
    return { ok: false, error: `Custom harness "${cleanId}" not found` };
  }
  fs.unlinkSync(file);
  return { ok: true, id: cleanId, removed: file };
}

export async function updateRemoteCatalog({
  url = null,
  dryRun = false,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cfg = loadConfig(env);
  const targetUrl = url || cfg.catalog.remoteUrl;
  let data;
  if (targetUrl.startsWith('file://') || path.isAbsolute(targetUrl)) {
    const filePath = targetUrl.startsWith('file://') ? new URL(targetUrl).pathname : targetUrl;
    data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } else {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, error: 'Global fetch is unavailable in this Node runtime' };
    }
    const resp = await fetchImpl(targetUrl, {
      headers: { Accept: 'application/json', 'User-Agent': 'harness-detection' },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) {
      return { ok: false, error: `HTTP ${resp.status} fetching catalog from ${targetUrl}` };
    }
    data = await resp.json();
  }

  if (!data || !Array.isArray(data.harnesses)) {
    return { ok: false, error: 'Remote catalog JSON missing "harnesses" array' };
  }

  const valid = [];
  const invalid = [];
  for (const h of data.harnesses) {
    const v = validateHarnessDescriptor(h);
    if (v.ok) valid.push(h);
    else invalid.push({ id: h?.id || 'unknown', errors: v.errors });
  }
  if (valid.length === 0) {
    return { ok: false, error: 'Remote catalog contained zero valid harness entries', invalid };
  }

  const current = loadMergedCatalog({ env });
  const prevIds = new Set(current.harnesses.map((h) => h.id));
  const newIds = valid.map((h) => h.id).filter((id) => !prevIds.has(id));

  const cachePayload = {
    catalogVersion: data.catalogVersion || '1.0.0',
    source: targetUrl,
    fetchedAt: new Date().toISOString(),
    harnesses: valid,
  };

  if (!dryRun) {
    writeJsonAtomic(catalogCachePath(env), cachePayload);
  }

  return {
    ok: true,
    dryRun,
    source: targetUrl,
    catalogVersion: cachePayload.catalogVersion,
    validCount: valid.length,
    invalidCount: invalid.length,
    newHarnessIds: newIds,
    cacheFile: catalogCachePath(env),
  };
}
