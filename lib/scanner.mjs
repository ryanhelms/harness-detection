// Fast, privacy-safe system & workspace harness scanner writing atomic JSON to ~/.config/harness-detection/.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMergedCatalog } from './catalog.mjs';
import { discoverUnknownHarnesses } from './discover.mjs';
import { appendEvent } from './events.mjs';
import { registerHarnessDiscoveryProvider } from './spi.mjs';
import {
  PLUGIN_VERSION,
  SCHEMA_VERSION,
  ensurePrivateDir,
  expandHome,
  harnessesDir,
  readJsonSafe,
  registryPath,
  resolveDetectionHome,
  sha256File,
  toPosix,
  watcherStatePath,
  workspaceHash,
  workspacesDir,
  writeJsonAtomic,
} from './paths.mjs';

const binaryVersionCache = new Map();

function findExecutableOnPath(binName, env = process.env) {
  const pathVar = env.PATH || env.Path || '';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = path.join(dir, `${binName}${ext}`);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        if (process.platform !== 'win32') {
          fs.accessSync(full, fs.constants.X_OK);
        }
        let resolved = full;
        try {
          resolved = fs.realpathSync(full);
        } catch {
          // keep original path
        }
        return { path: full, resolvedPath: resolved, mtimeMs: st.mtimeMs };
      } catch {
        // not executable here
      }
    }
  }
  return null;
}

function readBinaryVersion(binPath, versionArgs, mtimeMs, env = process.env) {
  const cacheKey = `${binPath}:${mtimeMs}`;
  if (binaryVersionCache.has(cacheKey)) return binaryVersionCache.get(cacheKey);
  try {
    const res = spawnSync(binPath, versionArgs || ['--version'], {
      env,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const firstLine = out.split(/\r?\n/).find((l) => l.trim().length > 0) || null;
    const cleaned = firstLine ? firstLine.slice(0, 120) : null;
    binaryVersionCache.set(cacheKey, cleaned);
    return cleaned;
  } catch {
    binaryVersionCache.set(cacheKey, null);
    return null;
  }
}

function statFileMeta(absPath) {
  if (!absPath) return null;
  try {
    const lst = fs.lstatSync(absPath);
    const isSymlink = lst.isSymbolicLink();
    const st = isSymlink ? fs.statSync(absPath) : lst;
    if (st.isFile()) {
      return {
        path: absPath,
        exists: true,
        kind: 'file',
        isSymlink,
        sizeBytes: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        sha256: sha256File(absPath),
      };
    }
    if (st.isDirectory()) {
      let entryCount = 0;
      try {
        entryCount = fs.readdirSync(absPath).length;
      } catch {
        // ignore
      }
      return {
        path: absPath,
        exists: true,
        kind: 'dir',
        isSymlink,
        entryCount,
        mtimeMs: Math.round(st.mtimeMs),
      };
    }
  } catch {
    // does not exist or broken symlink
  }
  return { path: absPath, exists: false };
}

function listFilesInDir(dirPath, extensions = ['.md', '.mdc', '.rules', '.json']) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const results = [];
  const walk = (cur, depth = 0) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        if (extensions.some((ext) => lower.endsWith(ext))) {
          const meta = statFileMeta(full);
          if (meta?.exists) results.push(meta);
        }
      }
    }
  };
  walk(dirPath, 0);
  return results;
}

// Strict zero-secret extractor: ONLY reads server names, NEVER env values, tokens, or headers.
function extractMcpServerNames(mcpFiles) {
  const names = new Set();
  for (const meta of mcpFiles) {
    if (!meta?.exists || meta.kind !== 'file') continue;
    const lower = meta.path.toLowerCase();
    if (lower.endsWith('.json')) {
      const parsed = readJsonSafe(meta.path, null);
      const servers = parsed?.mcpServers || parsed?.mcp?.servers || parsed?.servers;
      if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
        for (const key of Object.keys(servers)) {
          if (key && typeof key === 'string') names.add(key);
        }
      }
    } else if (lower.endsWith('.toml')) {
      try {
        const raw = fs.readFileSync(meta.path, 'utf8');
        for (const m of raw.matchAll(/^\s*\[mcp_servers\.([A-Za-z0-9_.-]+)\]/gm)) {
          if (m[1]) names.add(m[1]);
        }
      } catch {
        // ignore
      }
    }
  }
  return [...names].sort();
}

// Strict non-secret plugin inventory extractor (name, version, source path).
function extractInstalledPlugins(pluginsDirs, settingsFiles) {
  const plugins = [];
  const seen = new Set();

  for (const dirMeta of pluginsDirs) {
    if (!dirMeta?.exists || dirMeta.kind !== 'dir') continue;
    let entries;
    try {
      entries = fs.readdirSync(dirMeta.path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name === 'cache' || ent.name === 'marketplaces' || ent.name.startsWith('.')) continue;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const full = path.join(dirMeta.path, ent.name);
      const manifest =
        readJsonSafe(path.join(full, '.antigravity-plugin', 'plugin.json')) ||
        readJsonSafe(path.join(full, '.claude-plugin', 'plugin.json')) ||
        readJsonSafe(path.join(full, '.codex-plugin', 'plugin.json')) ||
        readJsonSafe(path.join(full, 'plugin.json'));
      const name = manifest?.name || ent.name;
      if (seen.has(`${name}:${full}`)) continue;
      seen.add(`${name}:${full}`);
      plugins.push({
        name,
        version: manifest?.version || null,
        path: full,
        source: 'installed-dir',
      });
    }

    // Claude installed_plugins.json
    const claudeInstalled = readJsonSafe(path.join(dirMeta.path, 'installed_plugins.json'), null);
    if (claudeInstalled?.plugins && typeof claudeInstalled.plugins === 'object') {
      for (const [key, list] of Object.entries(claudeInstalled.plugins)) {
        const rec = Array.isArray(list) ? list[0] : list;
        const p = rec?.installPath || null;
        if (seen.has(`${key}:${p}`)) continue;
        seen.add(`${key}:${p}`);
        plugins.push({
          name: key,
          version: rec?.version || null,
          path: p,
          source: 'claude-installed-registry',
        });
      }
    }
  }

  // Antigravity plugins.json live dev entries
  for (const sf of settingsFiles) {
    if (!sf?.exists || !sf.path.endsWith('plugins.json')) continue;
    const raw = readJsonSafe(sf.path, null);
    for (const entry of raw?.entries || []) {
      if (!entry?.path || typeof entry.path !== 'string') continue;
      const resolved = path.resolve(path.dirname(sf.path), entry.path);
      const manifest =
        readJsonSafe(path.join(resolved, '.antigravity-plugin', 'plugin.json')) ||
        readJsonSafe(path.join(resolved, 'plugin.json'));
      const name = manifest?.name || path.basename(resolved);
      if (seen.has(`${name}:${resolved}`)) continue;
      seen.add(`${name}:${resolved}`);
      plugins.push({
        name,
        version: manifest?.version || null,
        path: resolved,
        source: 'plugins.json-live',
      });
    }
  }

  return plugins;
}

function resolveHarnessGlobalConfigDir(desc, env) {
  for (const envVar of desc.envOverrides?.configDir || []) {
    if (env[envVar]) return path.resolve(env[envVar]);
  }
  return desc.globalPaths.configDir ? expandHome(desc.globalPaths.configDir, env) : '';
}

function remapPathUnderConfigOverride(spec, defaultConfigDir, resolvedConfigDir, env) {
  const expanded = expandHome(spec, env);
  if (!defaultConfigDir || !resolvedConfigDir) return expanded;
  const defaultAbs = expandHome(defaultConfigDir, env);
  if (defaultAbs !== resolvedConfigDir && (expanded === defaultAbs || expanded.startsWith(defaultAbs + path.sep))) {
    return path.join(resolvedConfigDir, path.relative(defaultAbs, expanded));
  }
  return expanded;
}

export function probeHarness(desc, { env = process.env, skipVersionExec = false } = {}) {
  const signals = [];
  const binaries = [];

  for (const b of desc.binaries || []) {
    const found = findExecutableOnPath(b.name, env);
    if (found) {
      const version = skipVersionExec ? null : readBinaryVersion(found.path, b.versionArgs, found.mtimeMs, env);
      binaries.push({
        name: b.name,
        path: found.path,
        resolvedPath: found.resolvedPath,
        version,
      });
      signals.push(`binary:${b.name}`);
    }
  }

  const apps = [];
  const platformApps = desc.apps?.[process.platform] || [];
  for (const appPath of platformApps) {
    const abs = expandHome(appPath, env);
    if (fs.existsSync(abs)) {
      apps.push({ path: abs, exists: true });
      signals.push(`app:${path.basename(abs)}`);
    }
  }

  const defaultCfg = desc.globalPaths.configDir || '';
  const configDir = resolveHarnessGlobalConfigDir(desc, env);
  const remap = (spec) => remapPathUnderConfigOverride(spec, defaultCfg, configDir, env);

  const configDirMeta = configDir ? statFileMeta(configDir) : null;
  if (configDirMeta?.exists) signals.push(`configDir:${configDir}`);

  const altConfigDirs = (desc.globalPaths.altConfigDirs || []).map((p) => statFileMeta(expandHome(p, env)));
  for (const alt of altConfigDirs) {
    if (alt?.exists) signals.push(`altConfigDir:${alt.path}`);
  }

  const instructionFiles = (desc.globalPaths.instructionFiles || []).map((p) => statFileMeta(remap(p)));
  const rulesDirs = (desc.globalPaths.rulesDirs || []).map((p) => {
    const abs = remap(p);
    const meta = statFileMeta(abs);
    return meta?.exists ? { ...meta, files: listFilesInDir(abs, ['.md', '.mdc']) } : meta;
  });
  const policyDirs = (desc.globalPaths.policyDirs || []).map((p) => {
    const abs = remap(p);
    const meta = statFileMeta(abs);
    return meta?.exists ? { ...meta, files: listFilesInDir(abs, ['.rules', '.json']) } : meta;
  });
  const skillsDirs = (desc.globalPaths.skillsDirs || []).map((p) => statFileMeta(remap(p)));
  const pluginsDirs = (desc.globalPaths.pluginsDirs || []).map((p) => statFileMeta(remap(p)));
  const mcpConfigFiles = (desc.globalPaths.mcpConfigFiles || []).map((p) => statFileMeta(remap(p)));
  const hooksFiles = (desc.globalPaths.hooksFiles || []).map((p) => statFileMeta(remap(p)));
  const settingsFiles = (desc.globalPaths.settingsFiles || []).map((p) => statFileMeta(remap(p)));

  const hasInstructionOrRules =
    instructionFiles.some((f) => f?.exists) ||
    rulesDirs.some((d) => d?.exists) ||
    policyDirs.some((d) => d?.exists);
  if (hasInstructionOrRules) signals.push('globalFiles');

  const detected = binaries.length > 0 || apps.length > 0 || Boolean(configDirMeta?.exists) || altConfigDirs.some((a) => a?.exists) || hasInstructionOrRules;
  const confidence =
    binaries.length > 0 || apps.length > 0
      ? 'high'
      : configDirMeta?.exists || hasInstructionOrRules
        ? 'medium'
        : 'none';

  const configuredMcpServers = extractMcpServerNames(mcpConfigFiles);
  const installedPlugins = extractInstalledPlugins(pluginsDirs, settingsFiles);

  return {
    schemaVersion: SCHEMA_VERSION,
    id: desc.id,
    displayName: desc.displayName,
    vendor: desc.vendor,
    homepage: desc.homepage,
    category: desc.category,
    catalogSource: desc.catalogSource,
    rulebookAdapter: desc.rulebookAdapter || null,
    detected,
    confidence,
    detectionSignals: signals,
    binaries,
    apps,
    paths: {
      configDir: configDirMeta,
      altConfigDirs,
      instructionFiles,
      rulesDirs,
      policyDirs,
      skillsDirs,
      pluginsDirs,
      mcpConfigFiles,
      hooksFiles,
      settingsFiles,
    },
    projectPaths: desc.projectPaths,
    capabilities: desc.capabilities,
    installedPlugins,
    configuredMcpServers,
    scannedAt: new Date().toISOString(),
  };
}

export function scanSystem({
  env = process.env,
  harnessIds = null,
  includeUnknown = true,
  skipVersionExec = false,
  emitEvents = false,
} = {}) {
  const catalog = loadMergedCatalog({ env });
  const prevRegistry = readJsonSafe(registryPath(env), null);
  const prevDetected = new Set(prevRegistry?.detectedIds || []);

  ensurePrivateDir(resolveDetectionHome(env));
  ensurePrivateDir(harnessesDir(env));

  const targetList =
    Array.isArray(harnessIds) && harnessIds.length > 0
      ? catalog.harnesses.filter((h) => harnessIds.includes(h.id))
      : catalog.harnesses;

  const harnessesMap = {};
  if (Array.isArray(harnessIds) && harnessIds.length > 0 && prevRegistry?.harnesses) {
    Object.assign(harnessesMap, prevRegistry.harnesses);
  }

  const emittedEvents = [];

  for (const desc of targetList) {
    const detailFile = path.join(harnessesDir(env), `${desc.id}.json`);
    const prevDetail = readJsonSafe(detailFile, null);
    const detail = probeHarness(desc, { env, skipVersionExec });
    writeJsonAtomic(detailFile, detail);

    harnessesMap[desc.id] = {
      id: detail.id,
      displayName: detail.displayName,
      category: detail.category,
      catalogSource: detail.catalogSource,
      rulebookAdapter: detail.rulebookAdapter,
      detected: detail.detected,
      confidence: detail.confidence,
      detectionSignals: detail.detectionSignals,
      version: detail.binaries[0]?.version || null,
      configDir: detail.paths.configDir?.path || null,
      configDirExists: Boolean(detail.paths.configDir?.exists),
      instructionFiles: detail.paths.instructionFiles.filter((f) => f?.exists).map((f) => f.path),
      rulesDirs: detail.paths.rulesDirs.filter((d) => d?.exists).map((d) => d.path),
      policyDirs: detail.paths.policyDirs.filter((d) => d?.exists).map((d) => d.path),
      capabilities: detail.capabilities,
      pluginCount: detail.installedPlugins.length,
      mcpServerCount: detail.configuredMcpServers.length,
      detailFile,
    };

    if (emitEvents && prevRegistry) {
      if (detail.detected && !prevDetected.has(detail.id)) {
        emittedEvents.push(
          appendEvent(
            {
              type: 'harness_installed',
              scope: 'global',
              harness: detail.id,
              summary: `Detected newly installed harness: ${detail.displayName}`,
            },
            { env },
          ),
        );
      } else if (!detail.detected && prevDetected.has(detail.id)) {
        emittedEvents.push(
          appendEvent(
            {
              type: 'harness_removed',
              scope: 'global',
              harness: detail.id,
              summary: `Harness no longer detected: ${detail.displayName}`,
            },
            { env },
          ),
        );
      }

      // Detect instruction/policy file hash changes
      if (prevDetail) {
        const prevInst = new Map((prevDetail.paths?.instructionFiles || []).map((f) => [f.path, f.sha256]));
        for (const cur of detail.paths.instructionFiles) {
          if (cur?.exists && prevInst.get(cur.path) !== cur.sha256) {
            emittedEvents.push(
              appendEvent(
                {
                  type: 'instruction_file_changed',
                  scope: 'global',
                  harness: detail.id,
                  file: cur.path,
                  summary: `Global instruction file changed: ${cur.path}`,
                },
                { env },
              ),
            );
          }
        }
        const prevPol = new Map(
          (prevDetail.paths?.policyDirs || []).flatMap((d) => (d.files || []).map((f) => [f.path, f.sha256])),
        );
        for (const d of detail.paths.policyDirs) {
          for (const f of d?.files || []) {
            if (prevPol.get(f.path) !== f.sha256) {
              emittedEvents.push(
                appendEvent(
                  {
                    type: 'policy_file_changed',
                    scope: 'global',
                    harness: detail.id,
                    file: f.path,
                    summary: `Global policy file changed: ${f.path}`,
                  },
                  { env },
                ),
              );
            }
          }
        }
      }
    }
  }

  const unknownRes = includeUnknown ? discoverUnknownHarnesses({ env }) : { candidates: [] };
  const detectedIds = Object.values(harnessesMap)
    .filter((h) => h.detected)
    .map((h) => h.id)
    .sort();
  const watcher = readJsonSafe(watcherStatePath(env), null);

  const registry = {
    schemaVersion: SCHEMA_VERSION,
    pluginVersion: PLUGIN_VERSION,
    updatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    detectionHome: resolveDetectionHome(env),
    catalogVersion: catalog.catalogVersion,
    catalogLayers: catalog.layers,
    watcher: watcher ? { pid: watcher.pid, startedAt: watcher.startedAt, mode: watcher.mode || 'daemon' } : null,
    summary: {
      catalogCount: Object.keys(harnessesMap).length,
      detectedCount: detectedIds.length,
      detectedIds,
      unknownCandidateCount: unknownRes.candidates.length,
    },
    detectedIds,
    harnesses: harnessesMap,
    unknownCandidates: unknownRes.candidates.map((c) => ({
      id: c.id,
      displayName: c.displayName,
      confidence: c.confidence,
      score: c.score,
      discoveredPath: c.discoveredPath,
    })),
  };

  writeJsonAtomic(registryPath(env), registry);
  let spiRegistration = null;
  if (env.HARNESS_DETECTION_NO_SPI_REGISTER !== '1') {
    try {
      spiRegistration = registerHarnessDiscoveryProvider({ env });
    } catch {
      // non-fatal if SPI home is read-only
    }
  }
  return { ok: true, registry, emittedEvents, spiRegistration };
}

export function scanWorkspace(repoRoot, { env = process.env, emitEvents = false } = {}) {
  const root = path.resolve(repoRoot);
  if (!fs.existsSync(root)) {
    return { ok: false, error: `Workspace path "${root}" does not exist` };
  }
  const catalog = loadMergedCatalog({ env });
  const hash = workspaceHash(root);
  const wsDir = workspacesDir(env);
  ensurePrivateDir(wsDir);
  const wsFile = path.join(wsDir, `${hash}.json`);
  const prevWs = readJsonSafe(wsFile, null);

  const detectedHarnesses = {};
  const detectedIds = [];

  for (const desc of catalog.harnesses) {
    const markers = (desc.projectPaths.markers || [])
      .map((rel) => ({ rel, abs: path.join(root, rel) }))
      .filter((m) => fs.existsSync(m.abs));
    const instructionFiles = (desc.projectPaths.instructionFiles || [])
      .map((rel) => ({ rel, ...statFileMeta(path.join(root, rel)) }))
      .filter((f) => f.exists);
    const rulesDirs = (desc.projectPaths.rulesDirs || [])
      .map((rel) => {
        const abs = path.join(root, rel);
        const meta = statFileMeta(abs);
        return meta?.exists
          ? { rel, ...meta, files: listFilesInDir(abs, ['.md', '.mdc']) }
          : null;
      })
      .filter(Boolean);
    const policyDirs = (desc.projectPaths.policyDirs || [])
      .map((rel) => {
        const abs = path.join(root, rel);
        const meta = statFileMeta(abs);
        return meta?.exists
          ? { rel, ...meta, files: listFilesInDir(abs, ['.rules', '.json']) }
          : null;
      })
      .filter(Boolean);

    const present =
      markers.length > 0 || instructionFiles.length > 0 || rulesDirs.length > 0 || policyDirs.length > 0;
    if (present) {
      detectedIds.push(desc.id);
      detectedHarnesses[desc.id] = {
        id: desc.id,
        displayName: desc.displayName,
        rulebookAdapter: desc.rulebookAdapter || null,
        markers: markers.map((m) => toPosix(m.rel)),
        instructionFiles: instructionFiles.map((f) => ({
          rel: toPosix(f.rel),
          path: f.path,
          sizeBytes: f.sizeBytes,
          mtimeMs: f.mtimeMs,
          sha256: f.sha256,
        })),
        rulesDirs: rulesDirs.map((d) => ({
          rel: toPosix(d.rel),
          path: d.path,
          fileCount: d.files.length,
          files: d.files.map((f) => ({ path: f.path, sha256: f.sha256, mtimeMs: f.mtimeMs })),
        })),
        policyDirs: policyDirs.map((d) => ({
          rel: toPosix(d.rel),
          path: d.path,
          fileCount: d.files.length,
          files: d.files.map((f) => ({ path: f.path, sha256: f.sha256, mtimeMs: f.mtimeMs })),
        })),
      };
    }
  }

  const rulebookConfigExists = fs.existsSync(path.join(root, '.rules', 'config.json'));
  const unknown = discoverUnknownHarnesses({ repoRoot: root, env }).candidates.filter((c) => c.scope === 'project');

  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    hash,
    repoRoot: root,
    updatedAt: new Date().toISOString(),
    rulebookInitialized: rulebookConfigExists,
    detectedIds: detectedIds.sort(),
    harnesses: detectedHarnesses,
    unknownCandidates: unknown.map((c) => ({
      id: c.id,
      displayName: c.displayName,
      confidence: c.confidence,
      discoveredPath: c.discoveredPath,
    })),
  };

  writeJsonAtomic(wsFile, snapshot);

  // Update workspaces/index.json
  const indexFile = path.join(wsDir, 'index.json');
  const idx = readJsonSafe(indexFile, { version: 1, workspaces: {} });
  idx.workspaces[hash] = {
    hash,
    repoRoot: root,
    updatedAt: snapshot.updatedAt,
    detectedIds: snapshot.detectedIds,
    file: wsFile,
  };
  writeJsonAtomic(indexFile, idx);

  const emittedEvents = [];
  if (emitEvents && prevWs) {
    const prevHash = JSON.stringify(prevWs.harnesses || {});
    const nextHash = JSON.stringify(snapshot.harnesses || {});
    if (prevHash !== nextHash) {
      emittedEvents.push(
        appendEvent(
          {
            type: 'workspace_changed',
            scope: 'project',
            workspace: root,
            summary: `Workspace harness files changed in ${path.basename(root)}`,
          },
          { env },
        ),
      );
    }
  }

  return { ok: true, workspace: snapshot, file: wsFile, emittedEvents };
}

export function getHarnessDetail(id, { env = process.env, rescan = false } = {}) {
  const detailFile = path.join(harnessesDir(env), `${id}.json`);
  if (!rescan && fs.existsSync(detailFile)) {
    const existing = readJsonSafe(detailFile, null);
    if (existing) return { ok: true, harness: existing, file: detailFile };
  }
  const catalog = loadMergedCatalog({ env });
  const desc = catalog.byId.get(id);
  if (!desc) {
    return { ok: false, error: `Unknown harness "${id}". Run hd_scan or hd_register_harness first.` };
  }
  const res = scanSystem({ env, harnessIds: [id], includeUnknown: false });
  const detail = readJsonSafe(detailFile, null);
  return { ok: res.ok && Boolean(detail), harness: detail, file: detailFile };
}
