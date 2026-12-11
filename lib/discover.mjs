// Smart heuristic scanner for discovering unregistered / newly released AI coding-agent harnesses
// on the local machine or inside an opened workspace.
import fs from 'node:fs';
import path from 'node:path';
import { loadMergedCatalog } from './catalog.mjs';
import { expandHome, resolveHomeDir, sanitizeId } from './paths.mjs';

const IGNORE_NAMES = new Set([
  '.git',
  '.github',
  '.githooks',
  '.rules',
  '.vscode',
  '.idea',
  '.ssh',
  '.gnupg',
  '.cache',
  '.local',
  '.npm',
  '.nvm',
  '.cargo',
  '.rustup',
  '.docker',
  '.kube',
  '.aws',
  '.azure',
  '.gcloud',
  '.config',
  '.Trash',
  '.DS_Store',
  'harness-detection',
  'rulebook',
  'git',
  'gh',
  'gcloud',
  'tmux',
  'nvim',
  'vim',
  'zsh',
  'fish',
  'starship',
  'ghostty',
  'atuin',
  'configstore',
  'node_modules',
]);

const SIGNAL_RULES = [
  { name: 'AGENTS.md', kind: 'instruction', weight: 3 },
  { name: 'GEMINI.md', kind: 'instruction', weight: 3 },
  { name: 'CLAUDE.md', kind: 'instruction', weight: 3 },
  { name: 'rules', kind: 'rulesDir', weight: 3 },
  { name: 'steering', kind: 'rulesDir', weight: 3 },
  { name: 'instructions', kind: 'rulesDir', weight: 3 },
  { name: 'skills', kind: 'skillsDir', weight: 3 },
  { name: 'plugins', kind: 'pluginsDir', weight: 2 },
  { name: 'mcp.json', kind: 'mcpConfig', weight: 4 },
  { name: 'mcp_config.json', kind: 'mcpConfig', weight: 4 },
  { name: 'mcp-config.json', kind: 'mcpConfig', weight: 4 },
  { name: 'hooks.json', kind: 'hooksConfig', weight: 3 },
  { name: 'prompts', kind: 'promptsDir', weight: 2 },
];

function collectKnownDirs(catalog, env) {
  const known = new Set();
  for (const h of catalog.harnesses) {
    if (h.globalPaths.configDir) known.add(expandHome(h.globalPaths.configDir, env));
    for (const alt of h.globalPaths.altConfigDirs || []) known.add(expandHome(alt, env));
    known.add(h.id);
    known.add(`.${h.id}`);
    for (const m of h.projectPaths.markers || []) {
      known.add(m.split('/')[0]);
    }
  }
  return known;
}

function inspectCandidateDir(dirPath, rawName) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const entryNames = new Set(entries.map((e) => e.name));
  const signals = [];
  let score = 0;

  for (const rule of SIGNAL_RULES) {
    if (entryNames.has(rule.name)) {
      signals.push({ kind: rule.kind, entry: rule.name, path: path.join(dirPath, rule.name) });
      score += rule.weight;
    }
  }

  // Detect any *instructions*.md or *.mdc files directly inside
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const lower = ent.name.toLowerCase();
    if (lower.endsWith('.mdc') || lower.includes('instructions') || lower.endsWith('rules.md')) {
      signals.push({ kind: 'instruction', entry: ent.name, path: path.join(dirPath, ent.name) });
      score += 2;
    }
  }

  if (score < 4) return null;

  const cleanId = sanitizeId(rawName.replace(/^\.+/, ''));
  if (!cleanId) return null;
  const displayName = cleanId
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

  const hasKind = (k) => signals.some((s) => s.kind === k);
  const pathsOfKind = (k) => signals.filter((s) => s.kind === k).map((s) => s.path);

  return {
    id: cleanId,
    displayName,
    confidence: score >= 7 ? 'high' : score >= 5 ? 'medium' : 'low',
    score,
    discoveredPath: dirPath,
    signals,
    suggestedDescriptor: {
      id: cleanId,
      displayName,
      category: 'cli',
      binaries: [{ name: cleanId, versionArgs: ['--version'] }],
      globalPaths: {
        configDir: dirPath,
        instructionFiles: pathsOfKind('instruction'),
        rulesDirs: pathsOfKind('rulesDir'),
        skillsDirs: pathsOfKind('skillsDir'),
        pluginsDirs: pathsOfKind('pluginsDir'),
        mcpConfigFiles: pathsOfKind('mcpConfig'),
        hooksFiles: pathsOfKind('hooksConfig'),
      },
      projectPaths: {
        markers: [`.${cleanId}`],
        instructionFiles: ['AGENTS.md'],
        rulesDirs: hasKind('rulesDir') ? [`.${cleanId}/rules`] : [],
        skillsDirs: hasKind('skillsDir') ? [`.${cleanId}/skills`] : [],
        mcpConfigFiles: hasKind('mcpConfig') ? [`.${cleanId}/mcp.json`] : [],
        hooksFiles: hasKind('hooksConfig') ? [`.${cleanId}/hooks.json`] : [],
      },
      capabilities: {
        markdownRules: hasKind('rulesDir'),
        globs: hasKind('rulesDir'),
        braceExpansion: false,
        execpolicy: false,
        mcp: hasKind('mcpConfig'),
        hooks: hasKind('hooksConfig'),
        skills: hasKind('skillsDir'),
        plugins: hasKind('pluginsDir'),
        symlinks: true,
        agentsMdNative: entryNames.has('AGENTS.md'),
      },
    },
  };
}

export function discoverUnknownHarnesses({ repoRoot = null, env = process.env } = {}) {
  const catalog = loadMergedCatalog({ env });
  const known = collectKnownDirs(catalog, env);
  const home = resolveHomeDir(env);
  const candidates = [];
  const seenIds = new Set();

  const scanRoot = (baseDir, { dotOnly = false, scope = 'global' } = {}) => {
    if (!fs.existsSync(baseDir)) return;
    let entries;
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (dotOnly && !ent.name.startsWith('.')) continue;
      if (IGNORE_NAMES.has(ent.name)) continue;
      const full = path.join(baseDir, ent.name);
      const stem = sanitizeId(ent.name.replace(/^\.+/, ''));
      if (known.has(full) || known.has(ent.name) || known.has(stem)) continue;

      const found = inspectCandidateDir(full, ent.name);
      if (found && !seenIds.has(found.id)) {
        seenIds.add(found.id);
        candidates.push({ ...found, scope });
      }
    }
  };

  scanRoot(home, { dotOnly: true, scope: 'global' });
  scanRoot(path.join(home, '.config'), { dotOnly: false, scope: 'global' });
  if (repoRoot) {
    scanRoot(path.resolve(repoRoot), { dotOnly: true, scope: 'project' });
  }

  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return {
    ok: true,
    scannedAt: new Date().toISOString(),
    candidateCount: candidates.length,
    candidates,
  };
}
