// Fleet adoption scanner: inspects installed plugins & cloned repositories for bespoke/hardcoded
// harness detection logic that can be migrated to ~/.config/harness-detection/registry.json.
import fs from 'node:fs';
import path from 'node:path';
import { expandHome, loadConfig, resolveHomeDir, toPosix } from './paths.mjs';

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

const DETECTION_PATTERNS = [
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
    regex: /(?:which|where|commandExists|execFileSync|spawnSync)\s*\(?[^;\n]*['"`](?:claude|codex|agy|cursor|windsurf|gemini|opencode|aider|goose|kiro)['"`]/,
  },
  {
    id: 'custom_harness_helper',
    label: 'Custom harness home/CLI locator function',
    weight: 5,
    regex: /\bfunction\s+(?:resolveHarnessHomes|detectHarnesses|locateRulebookCli|findHarnesses|resolveGeminiConfigDir|resolveClaudeConfigDir|resolveCodexHome)\b/,
  },
];

const ALREADY_ADOPTED_RE = /harness-detection|HARNESS_DETECTION_HOME/;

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
  let alreadyUsesHarnessDetection = false;

  for (const file of files) {
    const rel = toPosix(path.relative(absRepo, file));
    if (/^(?:test|tests|__tests__)\//.test(rel) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel)) continue;
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (ALREADY_ADOPTED_RE.test(raw)) {
      alreadyUsesHarnessDetection = true;
    }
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
  }

  if (findings.length === 0) return null;

  return {
    name,
    repoDir: absRepo,
    isPlugin,
    alreadyUsesHarnessDetection,
    score,
    findingCount: findings.length,
    filesAffected: [...new Set(findings.map((f) => f.file))].sort(),
    priority: score >= 15 ? 'high' : score >= 7 ? 'medium' : 'low',
    findings: findings.slice(0, 40),
  };
}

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
    readerSnippet: [
      "import fs from 'node:fs';",
      "import os from 'node:os';",
      "import path from 'node:path';",
      '',
      'export function readHarnessRegistry(env = process.env) {',
      '  const base = env.HARNESS_DETECTION_HOME',
      "    || (env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, 'harness-detection') : path.join(os.homedir(), '.config', 'harness-detection'));",
      "  const file = path.join(base, 'registry.json');",
      "  if (!fs.existsSync(file)) return null;",
      "  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }",
      '}',
    ].join('\n'),
  };
}
