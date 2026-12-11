import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  loadMergedCatalog,
  registerCustomHarness,
  removeCustomHarness,
  updateRemoteCatalog,
  validateHarnessDescriptor,
} from '../lib/catalog.mjs';
import { discoverUnknownHarnesses } from '../lib/discover.mjs';
import { appendEvent, isPathSuppressed, readEvents, writeSuppressionToken } from '../lib/events.mjs';
import { handleJsonRpcMessage } from '../lib/mcp.mjs';
import { registryPath } from '../lib/paths.mjs';
import { getDetectedHarnesses, readHarnessRegistry, readWorkspaceHarnesses } from '../lib/reader.mjs';
import { auditReposForHarnessDetection } from '../lib/repo-auditor.mjs';
import { getHarnessDetail, scanSystem, scanWorkspace } from '../lib/scanner.mjs';
import { installWatcherService, renderLaunchAgentPlist, renderSystemdUnit } from '../lib/service.mjs';
import {
  dispatchEventToSubscribers,
  listSubscribers,
  registerSubscriber,
  testSubscriber,
  unregisterSubscriber,
} from '../lib/subscribers.mjs';
import { runWatcher } from '../lib/watcher.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSandboxEnv(root) {
  const home = path.join(root, 'home');
  const detHome = path.join(root, 'hd-home');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(detHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  return {
    HOME: home,
    USERPROFILE: home,
    HARNESS_DETECTION_HOME: detHome,
    HARNESS_DETECTION_NO_AUTOSTART: '1',
    PATH: binDir,
  };
}

test('3-layer catalog validates descriptors, ships 16 built-in harnesses, merges remote cache & custom harnesses', async () => {
  const tmp = makeTmpDir('hd-catalog-');
  try {
    const env = makeSandboxEnv(tmp);
    const base = loadMergedCatalog({ env });
    assert.ok(base.harnesses.length >= 16, `Expected >=16 bundled harnesses, got ${base.harnesses.length}`);
    for (const h of base.harnesses) {
      assert.equal(validateHarnessDescriptor(h).ok, true, `Invalid bundled harness: ${h.id}`);
    }

    // Invalid descriptor rejected
    assert.equal(validateHarnessDescriptor({ id: 'Bad ID', displayName: '' }).ok, false);

    // Remote catalog update via local file:// fixture adds a new harness
    const remoteFile = path.join(tmp, 'remote-catalog.json');
    fs.writeFileSync(
      remoteFile,
      JSON.stringify({
        catalogVersion: '1.1.0',
        harnesses: [
          {
            id: 'factory-droid',
            displayName: 'Factory Droid',
            category: 'cli',
            binaries: [{ name: 'droid', versionArgs: ['--version'] }],
            globalPaths: { configDir: '~/.factory' },
            projectPaths: { markers: ['.factory'] },
            capabilities: { markdownRules: true, mcp: true, hooks: true, skills: true },
          },
        ],
      }),
    );

    const upd = await updateRemoteCatalog({ url: `file://${remoteFile}`, env });
    assert.equal(upd.ok, true);
    assert.deepEqual(upd.newHarnessIds, ['factory-droid']);

    // Custom harness overrides remote and bundled layers
    const regRes = registerCustomHarness(
      {
        id: 'my-agent',
        displayName: 'My Custom Agent',
        category: 'cli',
        globalPaths: { configDir: '~/.my-agent', instructionFiles: ['~/.my-agent/AGENTS.md'] },
        capabilities: { markdownRules: true, agentsMdNative: true },
      },
      { env },
    );
    assert.equal(regRes.ok, true);

    const merged = loadMergedCatalog({ env });
    assert.equal(merged.byId.get('factory-droid')?.catalogSource, 'remote-cache');
    assert.equal(merged.byId.get('my-agent')?.catalogSource, 'custom');

    const rem = removeCustomHarness('my-agent', { env });
    assert.equal(rem.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scanner probes binaries & config dirs, redacts all MCP secrets, writes atomic registry & workspace snapshots', () => {
  const tmp = makeTmpDir('hd-scan-');
  try {
    const env = makeSandboxEnv(tmp);
    const claudeDir = path.join(env.HOME, '.claude');
    fs.mkdirSync(path.join(claudeDir, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), '# Global Claude Rules\n');
    fs.writeFileSync(path.join(claudeDir, 'rules', 'style.md'), '---\npaths:\n  - "src/**"\n---\nUse ESM.\n');
    // Put a secret token in ~/.claude.json MCP env — scanner MUST NOT persist it anywhere
    const secretSentinel = 'sk-super-secret-do-not-leak-99999';
    fs.writeFileSync(
      path.join(env.HOME, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          rulebook: { command: 'node', args: ['x'], env: { API_TOKEN: secretSentinel } },
        },
      }),
    );

    const codexDir = path.join(env.HOME, '.codex');
    fs.mkdirSync(path.join(codexDir, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'AGENTS.md'), '# Global Codex\n');
    fs.writeFileSync(path.join(codexDir, 'rules', 'default.rules'), 'prefix_rule(pattern=["git"], decision="allow")\n');

    const scanned = scanSystem({ env, skipVersionExec: true, includeUnknown: false });
    assert.equal(scanned.ok, true);
    assert.ok(scanned.registry.detectedIds.includes('claude'));
    assert.ok(scanned.registry.detectedIds.includes('codex'));

    // Verify atomic reader helper works identically
    const regFromReader = readHarnessRegistry(env);
    assert.equal(regFromReader.schemaVersion, 1);
    assert.ok(getDetectedHarnesses(env).includes('claude'));

    // Verify strict zero-secret boundary across all files in HARNESS_DETECTION_HOME
    const detail = getHarnessDetail('claude', { env });
    assert.equal(detail.ok, true);
    assert.deepEqual(detail.harness.configuredMcpServers, ['rulebook']);
    const rawDetail = fs.readFileSync(detail.file, 'utf8');
    const rawReg = fs.readFileSync(registryPath(env), 'utf8');
    assert.ok(!rawDetail.includes(secretSentinel), 'Secret leaked into harness detail JSON');
    assert.ok(!rawReg.includes(secretSentinel), 'Secret leaked into registry.json');

    // Workspace scan
    const repo = path.join(tmp, 'sample-repo');
    fs.mkdirSync(path.join(repo, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.cursor', 'rules', 'ui.mdc'), '---\nalwaysApply: true\n---\nUI\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Repo\n');

    const wsRes = scanWorkspace(repo, { env });
    assert.equal(wsRes.ok, true);
    assert.ok(wsRes.workspace.detectedIds.includes('cursor'));
    const wsFromReader = readWorkspaceHarnesses(repo, env);
    assert.equal(wsFromReader.repoRoot, path.resolve(repo));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('heuristic unknown-harness discovery detects unregistered agent directories', () => {
  const tmp = makeTmpDir('hd-discover-');
  try {
    const env = makeSandboxEnv(tmp);
    const mysterious = path.join(env.HOME, '.novacode');
    fs.mkdirSync(path.join(mysterious, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(mysterious, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(mysterious, 'mcp.json'), '{}');
    fs.writeFileSync(path.join(mysterious, 'AGENTS.md'), '# Nova');

    const res = discoverUnknownHarnesses({ env });
    assert.equal(res.ok, true);
    const match = res.candidates.find((c) => c.id === 'novacode');
    assert.ok(match, 'Expected heuristic discovery to find .novacode');
    assert.equal(match.confidence, 'high');
    assert.equal(validateHarnessDescriptor(match.suggestedDescriptor).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('live watcher detects file edits, emits events, respects echo suppression, and dispatches subscribers', async () => {
  const tmp = makeTmpDir('hd-watch-');
  try {
    const env = makeSandboxEnv(tmp);
    const claudeDir = path.join(env.HOME, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudeMd = path.join(claudeDir, 'CLAUDE.md');
    fs.writeFileSync(claudeMd, '# v1\n');

    // Register a subscriber that records received events into a marker file
    const markerFile = path.join(tmp, 'subscriber-out.txt');
    const subScript = path.join(tmp, 'sub.mjs');
    fs.writeFileSync(
      subScript,
      `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(markerFile)}, process.env.HARNESS_DETECTION_EVENT_TYPE + ':' + process.env.HARNESS_DETECTION_HARNESS + '\\n');\n`,
    );

    const regSub = registerSubscriber(
      {
        id: 'test-consumer',
        command: process.execPath,
        args: [subScript],
        events: ['instruction_file_changed'],
        harnesses: ['claude'],
        scopes: ['global'],
        cooldownMs: 250,
      },
      { env },
    );
    assert.equal(regSub.ok, true);
    assert.equal(listSubscribers({ env }).length, 1);

    // Test synthetic subscriber delivery
    const tested = testSubscriber('test-consumer', null, { env });
    assert.equal(tested.ok, true);
    assert.ok(fs.readFileSync(markerFile, 'utf8').includes('instruction_file_changed:claude'));

    // Echo suppression prevents subscriber dispatch when consumer holds suppression token
    writeSuppressionToken('rulebook', { ttlMs: 5000, paths: [claudeMd], env });
    assert.equal(isPathSuppressed(claudeMd, { env }), true);
    const suppressedRes = dispatchEventToSubscribers(
      { type: 'instruction_file_changed', scope: 'global', harness: 'claude', file: claudeMd },
      { env, sync: true },
    );
    assert.equal(suppressedRes.skippedSuppressed, true);

    // Real live watcher round-trip on an unsuppressed file
    const codexDir = path.join(env.HOME, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexMd = path.join(codexDir, 'AGENTS.md');
    fs.writeFileSync(codexMd, '# init\n');

    const observed = [];
    const handle = runWatcher({
      env,
      debounceMs: 60,
      onEvent: (ev) => observed.push(ev),
    });
    try {
      assert.ok(handle.watchedCount > 0);
      await new Promise((r) => setTimeout(r, 80));
      fs.writeFileSync(codexMd, '# updated by user\n');
      for (
        let i = 0;
        i < 40 && !observed.some((e) => e.harness === 'codex' && e.type === 'instruction_file_changed');
        i += 1
      ) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(
        observed.some((e) => e.harness === 'codex' && e.type === 'instruction_file_changed'),
        `Expected live watcher event for codex, got: ${JSON.stringify(observed)}`,
      );
      const logged = readEvents({ env, harness: 'codex' });
      assert.ok(logged.length >= 1);
    } finally {
      handle.close();
    }

    assert.equal(unregisterSubscriber('test-consumer', { env }).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('OS service templates render valid macOS LaunchAgent plist and Linux systemd unit', () => {
  const tmp = makeTmpDir('hd-svc-');
  try {
    const env = makeSandboxEnv(tmp);
    const plist = renderLaunchAgentPlist({ detectionHome: env.HARNESS_DETECTION_HOME });
    assert.ok(plist.includes('ai.helms.harness-detection'));
    assert.ok(plist.includes('<key>RunAtLoad</key>'));
    assert.ok(plist.includes(env.HARNESS_DETECTION_HOME));

    const unit = renderSystemdUnit({ detectionHome: env.HARNESS_DETECTION_HOME });
    assert.ok(unit.includes('[Service]'));
    assert.ok(unit.includes('watch run --mode systemd'));

    const dry = installWatcherService({ dryRun: true, platform: 'darwin', env });
    assert.equal(dry.ok, true);
    assert.equal(dry.manager, 'launchd');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fleet auditor finds hardcoded harness detection patterns across cloned plugin repos', () => {
  const tmp = makeTmpDir('hd-audit-');
  try {
    const env = makeSandboxEnv(tmp);
    const repoRoot = path.join(tmp, 'repos');
    const samplePlugin = path.join(repoRoot, 'sample-plugin');
    fs.mkdirSync(path.join(samplePlugin, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(samplePlugin, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(samplePlugin, '.claude-plugin', 'plugin.json'), '{"name":"sample-plugin"}');
    fs.writeFileSync(
      path.join(samplePlugin, 'lib', 'homes.mjs'),
      `export function resolveHarnessHomes() { return { claude: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') }; }\n`,
    );

    const audit = auditReposForHarnessDetection({ roots: [repoRoot], includeInstalledPlugins: false, env });
    assert.equal(audit.ok, true);
    assert.equal(audit.matchedRepoCount, 1);
    assert.equal(audit.repos[0].name, 'sample-plugin');
    assert.equal(audit.repos[0].isPlugin, true);
    assert.ok(audit.repos[0].findingCount >= 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MCP JSON-RPC handler serves 11 hd_* tools, 2 resources, and live hd_status', async () => {
  const tmp = makeTmpDir('hd-mcp-');
  try {
    const env = makeSandboxEnv(tmp);
    const initRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { env });
    assert.equal(initRes.result.serverInfo.name, 'harness-detection');

    const listRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { env });
    assert.equal(listRes.result.tools.length, 11);

    const resList = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' }, { env });
    assert.equal(resList.result.resources.length, 2);

    const statusRes = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'hd_status', arguments: {} } },
      { env },
    );
    const payload = JSON.parse(statusRes.result.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.detectionHome, env.HARNESS_DETECTION_HOME);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
