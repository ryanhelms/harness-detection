// Fleet adoption scanner: inspects installed plugins & cloned repositories for bespoke/hardcoded
// harness detection logic and direct ~/.config/harness-detection/ coupling to migrate to
// Harness SPI (harness-discovery@1).
import fs from 'node:fs';
import path from 'node:path';
import { expandHome, loadConfig, resolveHomeDir, toPosix } from './paths.mjs';

/**
 * @typedef {Object} DetectionPattern
 * @property {string} id
 * @property {string} label
 * @property {number} weight
 * @property {RegExp} regex
 */

/**
 * @typedef {Object} AuditFinding
 * @property {string} file
 * @property {number} line
 * @property {string} pattern
 * @property {string} label
 * @property {string} snippet
 */

/**
 * @typedef {Object} RepoAuditResult
 * @property {string} name
 * @property {string} repoDir
 * @property {boolean} isPlugin
 * @property {boolean} alreadyUsesHarnessSpi
 * @property {boolean} hasDirectRegistryCoupling
 * @property {number} score
 * @property {number} findingCount
 * @property {string[]} filesAffected
 * @property {'high' | 'medium' | 'low'} priority
 * @property {AuditFinding[]} findings
 */

/**
 * @typedef {Object} AuditReposOptions
 * @property {string[] | null} [roots]
 * @property {boolean} [includeInstalledPlugins]
 * @property {NodeJS.ProcessEnv} [env]
 */

/**
 * @typedef {Object} FleetAuditResult
 * @property {boolean} ok
 * @property {string} scannedAt
 * @property {string[]} rootsScanned
 * @property {number} totalCandidateDirs
 * @property {number} matchedRepoCount
 * @property {RepoAuditResult[]} repos
 * @property {string} readerSnippet
 */

const CODE_EXTENSIONS = new Set(['.mjs', '.js', '.cjs', '.ts', '.mts', '.tsx', '.py', '.go', '.sh', '.zsh', '.bash']);
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.wrangler',
  '.rules',
  '.agents',
  '.claude',
  'coverage',
  'vendor',
  '__pycache__',
  'site',
]);

/** @type {readonly DetectionPattern[]} */
const DETECTION_PATTERNS = [
  {
    id: 'direct_harness_detection_coupling',
    label: 'Direct harness-detection registry/home coupling (migrate to harness-discovery@1 SPI)',
    weight: 4,
    regex:
      /(?:\.config[\\/]harness-detection(?:[\\/]registry\.json)?|harness-detection[\\/]registry\.json|\bHARNESS_DETECTION_HOME\b|path\.join\([^)]*['"`]harness-detection['"`])/,
  },
  {
    id: 'env_harness_home',
    label: 'Hardcoded harness config env var',
    weight: 3,
    regex: /\b(CLAUDE_CONFIG_DIR|CODEX_HOME|GEMINI_CONFIG_DIR|OPENCODE_CONFIG_DIR)\b/,
  },
  {
    id: 'hardcoded_dot_dirs',
    label: 'Hardcoded global harness directory probe',
    weight: 3,
    regex: /(['"`])(?:~\/|\/Users\/[^/]+\/)?\.(?:claude|codex|gemini|cursor|windsurf|copilot|cline|kiro)(?:\/|['"`])/,
  },
  {
    id: 'path_join_harness_dir',
    label: 'os.homedir() join to harness directory',
    weight: 4,
    regex: /path\.join\([^)]*(?:homedir|HOME)[^)]*['"`]\.(?:claude|codex|gemini|cursor|windsurf|copilot)['"`]/,
  },
  {
    id: 'binary_probe',
    label: 'Direct CLI binary probe for coding harness',
    weight: 3,
    regex:
      /(?:which|where|commandExists|execFileSync|spawnSync)\s*\(?[^;\n]*['"`](?:claude|codex|agy|cursor|windsurf|gemini|opencode|aider|goose|kiro)['"`]/,
  },
  {
    id: 'custom_harness_helper',
    label: 'Custom harness home/CLI locator function',
    weight: 5,
    regex:
      /\bfunction\s+(?:resolveHarnessHomes|detectHarnesses|locateRulebookCli|findHarnesses|resolveGeminiConfigDir|resolveClaudeConfigDir|resolveCodexHome)\b/,
  },
];

const ALREADY_ADOPTED_SPI_RE = /\bharness-spi\b|harness-discovery@1|\bHARNESS_SPI_HOME\b|\bHARNESS_SPI_BIND_HARNESS_DISCOVERY/;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_DIR_RE = /^(?:test|tests|__tests__)\//;

/**
 * Walk code files under rootDir up to max depth 5.
 * @param {string} rootDir
 * @param {string[]} [acc]
 * @param {number} [depth]
 * @returns {string[]}
 */
function walkCodeFiles(rootDir, acc = [], depth = 0) {
  if (depth > 5 || !fs.existsSync(rootDir)) return acc;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return acc;
  }
  for (const ent of entries) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      walkCodeFiles(full, acc, depth + 1);
    } else if (ent.isFile() && CODE_EXTENSIONS.has(path.extname(ent.name).toLowerCase())) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * Scan one source file for hardcoded detection or direct registry coupling patterns.
 * @param {string} absRepo
 * @param {string} file
 * @returns {{ usesSpi: boolean, findings: AuditFinding[], score: number } | null}
 */
function scanFileForFindings(absRepo, file) {
  const rel = toPosix(path.relative(absRepo, file));
  if (TEST_DIR_RE.test(rel) || TEST_FILE_RE.test(rel)) return null;
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const usesSpi = ALREADY_ADOPTED_SPI_RE.test(raw);
  const findings = [];
  let score = 0;
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const pat of DETECTION_PATTERNS) {
      if (pat.regex.test(line)) {
        findings.push({
          file: rel,
          line: i + 1,
          pattern: pat.id,
          label: pat.label,
          snippet: line.trim().slice(0, 140),
        });
        score += pat.weight;
        break;
      }
    }
  }
  return { usesSpi, findings, score };
}

/**
 * Compute priority band from cumulative finding weight.
 * @param {number} score
 * @returns {'high' | 'medium' | 'low'}
 */
function classifyPriority(score) {
  if (score >= 15) return 'high';
  if (score >= 7) return 'medium';
  return 'low';
}

/**
 * Scan a single repository directory for hardcoded harness detection or direct registry coupling.
 * @param {string} repoDir
 * @returns {RepoAuditResult | null}
 */
export function scanSingleRepoForDetection(repoDir) {
  const absRepo = path.resolve(repoDir);
  const name = path.basename(absRepo);
  if (name === 'harness-detection') return null;

  const isPlugin =
    fs.existsSync(path.join(absRepo, '.claude-plugin', 'plugin.json')) ||
    fs.existsSync(path.join(absRepo, '.antigravity-plugin', 'plugin.json')) ||
    fs.existsSync(path.join(absRepo, '.codex-plugin', 'plugin.json')) ||
    fs.existsSync(path.join(absRepo, 'plugin.json'));

  const files = walkCodeFiles(absRepo);
  const findings = [];
  let score = 0;
  let alreadyUsesHarnessSpi = false;

  for (const file of files) {
    const fileRes = scanFileForFindings(absRepo, file);
    if (!fileRes) continue;
    if (fileRes.usesSpi) alreadyUsesHarnessSpi = true;
    if (fileRes.findings.length > 0) {
      findings.push(...fileRes.findings);
      score += fileRes.score;
    }
  }

  if (findings.length === 0) return null;

  return {
    name,
    repoDir: absRepo,
    isPlugin,
    alreadyUsesHarnessSpi,
    hasDirectRegistryCoupling: findings.some((f) => f.pattern === 'direct_harness_detection_coupling'),
    score,
    findingCount: findings.length,
    filesAffected: [...new Set(findings.map((f) => f.file))].sort(),
    priority: classifyPriority(score),
    findings: findings.slice(0, 40),
  };
}

/**
 * Discover candidate git repositories and installed plugins under scan roots.
 * @param {string[]} roots
 * @param {boolean} includeInstalledPlugins
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function discoverCandidateRepoDirs(roots, includeInstalledPlugins, env) {
  const dirs = new Map();
  const addIfRepo = (candidate) => {
    const abs = path.resolve(candidate);
    if (dirs.has(abs) || !fs.existsSync(abs)) return;
    const hasMarkers =
      fs.existsSync(path.join(abs, '.git')) ||
      fs.existsSync(path.join(abs, '.claude-plugin', 'plugin.json')) ||
      fs.existsSync(path.join(abs, '.antigravity-plugin', 'plugin.json')) ||
      fs.existsSync(path.join(abs, 'package.json'));
    if (hasMarkers) dirs.set(abs, abs);
  };

  for (const rootSpec of roots) {
    const rootAbs = expandHome(rootSpec, env);
    if (!fs.existsSync(rootAbs)) continue;
    if (fs.existsSync(path.join(rootAbs, '.git'))) {
      addIfRepo(rootAbs);
      continue;
    }
    // Scan 1 or 2 levels (e.g. ~/GitHub/<owner>/<repo> or ~/GitHub/ryanhelms/<repo>)
    for (const ent of fs.readdirSync(rootAbs, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
      const lvl1 = path.join(rootAbs, ent.name);
      if (fs.existsSync(path.join(lvl1, '.git')) || fs.existsSync(path.join(lvl1, '.claude-plugin'))) {
        addIfRepo(lvl1);
      } else {
        let children = [];
        try {
          children = fs.readdirSync(lvl1, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of children) {
          if (!sub.isDirectory() || sub.name.startsWith('.') || sub.name.startsWith('_')) continue;
          addIfRepo(path.join(lvl1, sub.name));
        }
      }
    }
  }

  if (includeInstalledPlugins) {
    const home = resolveHomeDir(env);
    const pluginRoots = [
      path.join(home, '.gemini', 'config', 'plugins'),
      path.join(home, '.claude', 'plugins'),
      path.join(home, '.codex', 'plugins'),
    ];
    for (const pr of pluginRoots) {
      if (!fs.existsSync(pr)) continue;
      for (const ent of fs.readdirSync(pr, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name === 'cache' || ent.name === 'marketplaces' || ent.name.startsWith('.')) {
          continue;
        }
        addIfRepo(path.join(pr, ent.name));
      }
    }
  }

  return [...dirs.values()].sort();
}

/**
 * Emit a zero-dependency Harness SPI Level 0-1 consumer reader for `harness-discovery@1`.
 * Never emits direct provider paths or environment variables.
 * @returns {string}
 */
export function buildSpiDiscoveryReaderSnippet() {
  return [
    "import crypto from 'node:crypto';",
    "import fs from 'node:fs';",
    "import os from 'node:os';",
    "import path from 'node:path';",
    '',
    "const CONTRACT_ID = 'harness-discovery@1';",
    '',
    'export function resolveSpiHome(env = process.env) {',
    '  if (env.HARNESS_SPI_HOME && String(env.HARNESS_SPI_HOME).trim()) {',
    '    return path.resolve(String(env.HARNESS_SPI_HOME).trim());',
    '  }',
    '  if (env.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim()) {',
    "    return path.resolve(String(env.XDG_CONFIG_HOME).trim(), 'harness-spi');",
    '  }',
    '  const home = path.resolve(env.HOME || env.USERPROFILE || os.homedir());',
    "  if (process.platform === 'win32' && env.LOCALAPPDATA) {",
    "    return path.resolve(env.LOCALAPPDATA, 'harness-spi');",
    '  }',
    "  return path.join(home, '.config', 'harness-spi');",
    '}',
    '',
    'function expandTildeDeep(val, env) {',
    "  if (typeof val === 'string') {",
    '    const home = path.resolve(env.HOME || env.USERPROFILE || os.homedir());',
    "    if (val === '~') return home;",
    "    if (val.startsWith('~/') || val.startsWith('~\\\\')) return path.join(home, val.slice(2));",
    '    return val;',
    '  }',
    '  if (Array.isArray(val)) return val.map((item) => expandTildeDeep(item, env));',
    "  if (val && typeof val === 'object') {",
    '    return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, expandTildeDeep(v, env)]));',
    '  }',
    '  return val;',
    '}',
    '',
    'function readJsonSafe(file) {',
    '  if (!file || !fs.existsSync(file)) return null;',
    "  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }",
    '}',
    '',
    "export function readHarnessDiscovery({ scope = 'global', repoRoot = null, env = process.env } = {}) {",
    '  const envBind = env.HARNESS_SPI_BIND_HARNESS_DISCOVERY_V1 ? String(env.HARNESS_SPI_BIND_HARNESS_DISCOVERY_V1).trim() : null;',
    "  if (envBind === 'builtin' || envBind === 'disabled') return null;",
    '  const spiHome = resolveSpiHome(env);',
    "  const userBind = readJsonSafe(path.join(spiHome, 'bindings.json'))?.contracts?.[CONTRACT_ID] || null;",
    "  const wsBind = repoRoot ? readJsonSafe(path.join(path.resolve(repoRoot), '.harness-spi.json'))?.bindings?.[CONTRACT_ID] || null : null;",
    '  const disabled = new Set([...(userBind?.disabled || []), ...(wsBind?.disabled || [])]);',
    "  const provDir = path.join(spiHome, 'contracts', CONTRACT_ID, 'providers');",
    '  if (!fs.existsSync(provDir)) return null;',
    '',
    '  const candidates = [];',
    '  for (const ent of fs.readdirSync(provDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {',
    "    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;",
    '    const desc = readJsonSafe(path.join(provDir, ent.name));',
    '    if (!desc || desc.enabled === false || desc.contract !== CONTRACT_ID || disabled.has(desc.id)) continue;',
    "    const major = Number(String(desc.contractVersion || '1.0.0').split('.')[0]);",
    '    if (major !== 1) continue;',
    "    const stateCfg = desc.transport === 'state' ? desc.state : desc.transports?.state;",
    "    const staticCfg = desc.transport === 'static' ? desc.static : desc.transports?.static;",
    '    if (!stateCfg && !staticCfg) continue;',
    '    candidates.push({ desc, stateCfg, staticCfg });',
    '  }',
    '  candidates.sort((a, b) => Number(b.desc.priority ?? 0) - Number(a.desc.priority ?? 0) || String(a.desc.id).localeCompare(String(b.desc.id)));',
    '',
    '  const wsPref = Array.isArray(wsBind?.preferred) ? wsBind.preferred : wsBind?.provider ? [wsBind.provider] : [];',
    '  const prefOrder = [envBind, ...wsPref, userBind?.provider].filter(Boolean);',
    '  let chosen = null;',
    '  for (const pref of prefOrder) {',
    "    if (pref === 'builtin' || pref === 'disabled') return null;",
    '    chosen = candidates.find((c) => c.desc.id === pref) || null;',
    '    if (chosen) break;',
    '  }',
    '  if (!chosen) chosen = candidates[0] || null;',
    '  if (!chosen) return null;',
    '',
    '  if (chosen.stateCfg?.registryFile) {',
    '    const reg = readJsonSafe(expandTildeDeep(chosen.stateCfg.registryFile, env));',
    "    if (reg && typeof reg === 'object') {",
    '      const harnesses = expandTildeDeep(reg.harnesses || {}, env);',
    '      const detected = new Set(Array.isArray(reg.detectedIds) ? reg.detectedIds : []);',
    "      if (scope === 'project' && repoRoot && chosen.stateCfg.workspacesDir) {",
    "        const hash = crypto.createHash('sha256').update(path.resolve(repoRoot), 'utf8').digest('hex').slice(0, 12);",
    "        const ws = readJsonSafe(path.join(expandTildeDeep(chosen.stateCfg.workspacesDir, env), `${hash}.json`));",
    '        for (const id of ws?.detectedIds || []) detected.add(id);',
    '        for (const [k, v] of Object.entries(ws?.harnesses || {})) {',
    '          harnesses[k] = { ...(harnesses[k] || {}), ...expandTildeDeep(v, env) };',
    '        }',
    '      }',
    '      return {',
    '        ok: true,',
    '        provider: chosen.desc.id,',
    "        contractVersion: chosen.desc.contractVersion || '1.0.0',",
    "        transport: 'state',",
    '        detectedIds: [...detected].sort(),',
    '        harnesses,',
    '        updatedAt: reg.updatedAt || null,',
    '      };',
    '    }',
    '  }',
    '',
    '  if (chosen.staticCfg) {',
    '    const rawStatic = expandTildeDeep(chosen.staticCfg.detect ?? chosen.staticCfg, env);',
    "    const homes = rawStatic?.['resolve-homes']?.homes;",
    '    const harnesses = rawStatic?.harnesses || (homes ? Object.fromEntries(Object.entries(homes).map(([k, v]) => [k, { configDir: v }])) : {});',
    '    const detectedIds = Array.isArray(rawStatic?.detectedIds) ? rawStatic.detectedIds : Object.keys(harnesses);',
    '    return {',
    '      ok: true,',
    '      provider: chosen.desc.id,',
    "      contractVersion: chosen.desc.contractVersion || '1.0.0',",
    "      transport: 'static',",
    '      detectedIds,',
    '      harnesses,',
    '      updatedAt: rawStatic?.updatedAt || null,',
    '    };',
    '  }',
    '  return null;',
    '}',
  ].join('\n');
}

/**
 * Audit cloned repositories and installed plugins for hardcoded harness probing and direct registry coupling.
 * @param {AuditReposOptions} [options]
 * @returns {FleetAuditResult}
 */
export function auditReposForHarnessDetection({
  roots = null,
  includeInstalledPlugins = true,
  env = process.env,
} = {}) {
  const cfg = loadConfig(env);
  const scanRoots = Array.isArray(roots) && roots.length > 0 ? roots : cfg.audit.defaultRepoRoots;
  const candidateDirs = discoverCandidateRepoDirs(scanRoots, includeInstalledPlugins, env);
  const repos = [];

  for (const dir of candidateDirs) {
    const result = scanSingleRepoForDetection(dir);
    if (result) repos.push(result);
  }

  repos.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  return {
    ok: true,
    scannedAt: new Date().toISOString(),
    rootsScanned: scanRoots.map((r) => expandHome(r, env)),
    totalCandidateDirs: candidateDirs.length,
    matchedRepoCount: repos.length,
    repos,
    readerSnippet: buildSpiDiscoveryReaderSnippet(),
  };
}
