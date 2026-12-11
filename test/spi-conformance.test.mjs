import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMergedCatalog } from '../lib/catalog.mjs';
import { scanSystem, scanWorkspace } from '../lib/scanner.mjs';
import { registerHarnessDiscoveryProvider } from '../lib/spi.mjs';
import { dispatchEventToSubscribers } from '../lib/subscribers.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function assertStringOrNull(value, label) {
  assert.ok(value === null || typeof value === 'string', `${label} must be string|null, got ${typeof value}`);
}

function assertObjectOrNull(value, label) {
  assert.ok(
    value === null || (typeof value === 'object' && !Array.isArray(value)),
    `${label} must be object|null, got ${Array.isArray(value) ? 'array' : typeof value}`,
  );
}

function assertNoForbiddenLegacyKeys(value, label) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoForbiddenLegacyKeys(item, `${label}[${idx}]`));
    return;
  }
  assert.equal('rulebookInitialized' in value, false, `${label} must not contain rulebookInitialized`);
  assert.equal('rulebookAdapter' in value, false, `${label} must not contain rulebookAdapter`);
  for (const [key, nested] of Object.entries(value)) {
    if (nested && typeof nested === 'object') {
      assertNoForbiddenLegacyKeys(nested, `${label}.${key}`);
    }
  }
}

function assertHarnessDiscoveryEntry(entry, label, { requireGlobalFields = true } = {}) {
  assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry), `${label} must be an object`);
  assert.equal(typeof entry.id, 'string', `${label}.id must be string`);
  assertStringOrNull(entry.adapter, `${label}.adapter`);
  assertObjectOrNull(entry.metadata, `${label}.metadata`);
  if (requireGlobalFields) {
    assertStringOrNull(entry.configDir, `${label}.configDir`);
    assertStringOrNull(entry.version, `${label}.version`);
    assert.equal(typeof entry.detected, 'boolean', `${label}.detected must be boolean`);
  }
  assertNoForbiddenLegacyKeys(entry, label);
}

test('harness-detection registers harness-discovery@1 SPI descriptor, consumes harness-catalog@1, and passes SPI exec wire ops', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-spi-'));
  const home = path.join(tmp, 'home');
  const hdHome = path.join(tmp, 'hd-home');
  const spiHome = path.join(tmp, 'spi-home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    HARNESS_DETECTION_HOME: hdHome,
    HARNESS_SPI_HOME: spiHome,
    HARNESS_DETECTION_NO_AUTOSTART: '1',
  };

  try {
    // 1. Contribute a brand-new harness via neutral harness-catalog@1 extension point!
    const catProvDir = path.join(spiHome, 'contracts', 'harness-catalog@1', 'providers');
    fs.mkdirSync(catProvDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(catProvDir, 'nova-ai-ide.json'),
      JSON.stringify({
        spiVersion: '0.1',
        contract: 'harness-catalog@1',
        id: 'nova-ai-ide',
        priority: 100,
        features: ['list-definitions'],
        transport: 'static',
        static: {
          'list-definitions': {
            definitions: [
              {
                id: 'nova-ide',
                name: 'Nova AI IDE',
                vendor: 'Nova',
                adapter: 'nova',
                metadata: { tier: 'extension' },
                globalPaths: { configDir: '~/.nova-ide' },
                projectMarkers: ['.nova-ide'],
              },
              {
                id: 'legacy-ide',
                name: 'Legacy IDE',
                vendor: 'Legacy',
                rulebookAdapter: 'legacy-fallback',
                globalPaths: { configDir: '~/.legacy-ide' },
                projectMarkers: ['.legacy-ide'],
              },
            ],
          },
        },
      }),
      { mode: 0o600 },
    );
    fs.mkdirSync(path.join(home, '.nova-ide'), { recursive: true });

    const cat = loadMergedCatalog({ env });
    assert.ok(cat.byId.has('nova-ide'), 'harness-catalog@1 contribution should merge into catalog');
    assert.equal(cat.byId.get('nova-ide')?.adapter, 'nova');
    assert.deepEqual(cat.byId.get('nova-ide')?.metadata, { tier: 'extension' });
    assert.equal(cat.byId.get('legacy-ide')?.adapter, 'legacy-fallback');
    assert.equal('rulebookAdapter' in (cat.byId.get('legacy-ide') || {}), false);
    assert.equal(cat.layers.spiCatalog.count, 2);

    // 2. scanSystem registers hybrid provider descriptor in ~/.config/harness-spi/
    const scan = scanSystem({ env, skipVersionExec: true, emitEvents: false });
    assert.equal(scan.ok, true);
    assert.ok(scan.registry.detectedIds.includes('claude'));
    assert.ok(scan.registry.detectedIds.includes('nova-ide'));
    assert.ok(scan.spiRegistration?.ok);
    const descPath = path.join(spiHome, 'contracts', 'harness-discovery@1', 'providers', 'harness-detection.json');
    assert.ok(fs.existsSync(descPath));
    const desc = JSON.parse(fs.readFileSync(descPath, 'utf8'));
    assert.equal(desc.transport, 'hybrid');
    assert.ok(desc.features.includes('detect'));
    assert.ok(desc.features.includes('resolve-homes'));

    // 3. Exec wire handler responds cleanly to detect, resolve-homes, and UNSUPPORTED_OP
    const execScript = path.join(ROOT, 'scripts', 'spi-provider.mjs');
    const callWire = (op, params = {}) => {
      const r = spawnSync(process.execPath, [execScript], {
        env,
        input: `${JSON.stringify({ spi: '0.1', id: 't1', contract: 'harness-discovery@1', op, params })}\n`,
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout.trim());
    };

    const det = callWire('detect', { scope: 'global' });
    assert.equal(det.spi, '0.2');
    assert.equal(det.provider, 'harness-detection');
    assert.equal(det.contractVersion, '1.0.0');
    assert.equal(det.ok, true);
    assert.ok(det.result.detectedIds.includes('claude'));
    const homes = callWire('resolve-homes');
    assert.equal(homes.spi, '0.2');
    assert.equal(homes.contractVersion, '1.0.0');
    assert.equal(homes.ok, true);
    assert.ok(homes.result.homes.claude);
    const bad = callWire('__nonexistent__');
    assert.equal(bad.spi, '0.2');
    assert.equal(bad.contractVersion, '1.0.0');
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'UNSUPPORTED_OP');

    // 4. Neutral SPI contract subscription receives CloudEvents & honors contract-scoped suppression!
    const capture = path.join(tmp, 'spi-ev.json');
    const subScript = path.join(tmp, 'sub.mjs');
    fs.writeFileSync(subScript, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(capture)}, fs.readFileSync(0,'utf8'));`);
    const subDir = path.join(spiHome, 'contracts', 'harness-discovery@1', 'subscriptions');
    fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(subDir, 'neutral-consumer.json'),
      JSON.stringify({
        spiVersion: '0.1',
        id: 'neutral-consumer',
        contract: 'harness-discovery@1',
        enabled: true,
        events: ['instruction.changed'],
        filter: { scopes: ['global'], harnesses: ['claude'] },
        delivery: { transport: 'exec', command: process.execPath, args: [subScript] },
      }),
      { mode: 0o600 },
    );

    const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
    const disp1 = dispatchEventToSubscribers(
      { type: 'instruction_file_changed', scope: 'global', harness: 'claude', file: claudeMd, summary: 'changed' },
      { env, sync: true },
    );
    assert.equal(disp1.skippedSuppressed, false);
    assert.equal(disp1.dispatched.length, 1);
    const evBody = JSON.parse(fs.readFileSync(capture, 'utf8'));
    assert.equal(evBody.contract, 'harness-discovery@1');
    assert.equal(evBody.type, 'instruction.changed');
    assert.equal(evBody.subject, claudeMd);

    // Contract-scoped echo suppression blocks dispatch
    const supDir = path.join(spiHome, 'contracts', 'harness-discovery@1', 'suppressions');
    fs.mkdirSync(supDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(supDir, 'neutral-consumer.json'),
      JSON.stringify({
        spiVersion: '0.1',
        contract: 'harness-discovery@1',
        owner: 'neutral-consumer',
        expiresAt: Date.now() + 5000,
        eventTypes: ['instruction.changed'],
        subjects: [claudeMd],
      }),
      { mode: 0o600 },
    );
    const disp2 = dispatchEventToSubscribers(
      { type: 'instruction_file_changed', scope: 'global', harness: 'claude', file: claudeMd, summary: 'changed' },
      { env, sync: true },
    );
    assert.equal(disp2.skippedSuppressed, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fresh scanSystem, scanWorkspace, and spi-provider outputs conform to harness-discovery@1 schema and SPI 0.2 envelope', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-spi-schema-'));
  const home = path.join(tmp, 'home');
  const hdHome = path.join(tmp, 'hd-home');
  const spiHome = path.join(tmp, 'spi-home');
  const repo = path.join(tmp, 'workspace');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# Global\n');
  fs.mkdirSync(path.join(repo, '.cursor', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.cursor', 'rules', 'style.mdc'), '---\nalwaysApply: true\n---\n');
  fs.mkdirSync(path.join(repo, '.rules'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.rules', 'config.json'), '{"version":3}');

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    HARNESS_DETECTION_HOME: hdHome,
    HARNESS_SPI_HOME: spiHome,
    HARNESS_DETECTION_NO_AUTOSTART: '1',
  };

  try {
    // 1. Fresh scanSystem() conformance
    const sys = scanSystem({ env, skipVersionExec: true, emitEvents: false });
    assert.equal(sys.ok, true);
    assert.ok(Array.isArray(sys.registry.detectedIds));
    for (const id of sys.registry.detectedIds) {
      assert.equal(typeof id, 'string');
    }
    assertNoForbiddenLegacyKeys(sys.registry, 'scanSystem.registry');
    for (const [id, entry] of Object.entries(sys.registry.harnesses)) {
      assertHarnessDiscoveryEntry(entry, `scanSystem.registry.harnesses.${id}`, { requireGlobalFields: true });
    }

    // 2. Fresh scanWorkspace() conformance
    const ws = scanWorkspace(repo, { env, emitEvents: false });
    assert.equal(ws.ok, true);
    assert.ok(Array.isArray(ws.workspace.detectedIds));
    for (const id of ws.workspace.detectedIds) {
      assert.equal(typeof id, 'string');
    }
    assertNoForbiddenLegacyKeys(ws.workspace, 'scanWorkspace.workspace');
    for (const [id, entry] of Object.entries(ws.workspace.harnesses)) {
      assertHarnessDiscoveryEntry(entry, `scanWorkspace.workspace.harnesses.${id}`, { requireGlobalFields: false });
    }

    // 3. spi-provider.mjs wire ops conformance
    const execScript = path.join(ROOT, 'scripts', 'spi-provider.mjs');
    const callWire = (op, params = {}) => {
      const r = spawnSync(process.execPath, [execScript], {
        env,
        input: `${JSON.stringify({ spi: '0.2', id: 'schema-check', contract: 'harness-discovery@1', op, params })}\n`,
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
      const parsed = JSON.parse(r.stdout.trim());
      assert.equal(parsed.spi, '0.2');
      assert.equal(parsed.provider, 'harness-detection');
      assert.equal(parsed.contractVersion, '1.0.0');
      return parsed;
    };

    const detectGlobal = callWire('detect', { scope: 'global' });
    assert.equal(detectGlobal.ok, true);
    assert.ok(Array.isArray(detectGlobal.result.detectedIds));
    for (const id of detectGlobal.result.detectedIds) {
      assert.equal(typeof id, 'string');
    }
    assertNoForbiddenLegacyKeys(detectGlobal.result, 'detect(global).result');
    for (const [id, entry] of Object.entries(detectGlobal.result.harnesses)) {
      assertHarnessDiscoveryEntry(entry, `detect(global).harnesses.${id}`, { requireGlobalFields: true });
    }

    const detectProject = callWire('detect', { scope: 'project', repoRoot: repo });
    assert.equal(detectProject.ok, true);
    assert.ok(Array.isArray(detectProject.result.detectedIds));
    assert.ok(detectProject.result.detectedIds.includes('cursor'));
    for (const id of detectProject.result.detectedIds) {
      assert.equal(typeof id, 'string');
    }
    assertNoForbiddenLegacyKeys(detectProject.result, 'detect(project).result');
    for (const [id, entry] of Object.entries(detectProject.result.harnesses)) {
      assertHarnessDiscoveryEntry(entry, `detect(project).harnesses.${id}`, { requireGlobalFields: true });
    }

    const homes = callWire('resolve-homes');
    assert.equal(homes.ok, true);
    assert.ok(homes.result.homes && typeof homes.result.homes === 'object' && !Array.isArray(homes.result.homes));
    for (const [id, dir] of Object.entries(homes.result.homes)) {
      assert.equal(typeof id, 'string');
      assert.equal(typeof dir, 'string');
    }
    assertStringOrNull(homes.result.updatedAt, 'resolve-homes.updatedAt');
    assertNoForbiddenLegacyKeys(homes.result, 'resolve-homes.result');

    const getClaude = callWire('get-harness', { id: 'claude' });
    assert.equal(getClaude.ok, true);
    assertHarnessDiscoveryEntry(getClaude.result.harness, 'get-harness(claude).result.harness', {
      requireGlobalFields: true,
    });
    assertNoForbiddenLegacyKeys(getClaude.result, 'get-harness(claude).result');

    const getMissing = callWire('get-harness', { id: '__unknown_harness__' });
    assert.equal(getMissing.ok, true);
    assert.equal(getMissing.result.harness, null);

    const getInvalid = callWire('get-harness', {});
    assert.equal(getInvalid.ok, false);
    assert.equal(getInvalid.error.code, 'INVALID_PARAMS');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('HARNESS_DETECTION_HOME alone without HARNESS_SPI_HOME does not clobber global SPI provider descriptor', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-spi-isolation-'));
  const home = path.join(tmp, 'home');
  const hdHome = path.join(tmp, 'hd-home');
  const defaultProviderFile = path.join(
    home,
    '.config',
    'harness-spi',
    'contracts',
    'harness-discovery@1',
    'providers',
    'harness-detection.json',
  );
  const sentinelPayload = `${JSON.stringify({ sentinel: 'do-not-clobber', spiVersion: '0.2' }, null, 2)}\n`;

  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.dirname(defaultProviderFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(defaultProviderFile, sentinelPayload, { mode: 0o600 });

  const baseEnv = { ...process.env };
  delete baseEnv.HARNESS_SPI_HOME;
  delete baseEnv.HARNESS_DETECTION_HOME;
  delete baseEnv.HARNESS_DETECTION_FORCE_SPI_REGISTER;
  delete baseEnv.XDG_CONFIG_HOME;

  const isolatedEnv = {
    ...baseEnv,
    HOME: home,
    USERPROFILE: home,
    HARNESS_DETECTION_HOME: hdHome,
    HARNESS_DETECTION_NO_AUTOSTART: '1',
  };

  try {
    const directReg = registerHarnessDiscoveryProvider({ env: isolatedEnv });
    assert.deepEqual(directReg, {
      ok: true,
      skipped: true,
      reason: 'isolated-detection-home-without-spi-home',
    });
    assert.equal(fs.readFileSync(defaultProviderFile, 'utf8'), sentinelPayload);

    const scan = scanSystem({ env: isolatedEnv, skipVersionExec: true, emitEvents: false });
    assert.equal(scan.ok, true);
    assert.deepEqual(scan.spiRegistration, {
      ok: true,
      skipped: true,
      reason: 'isolated-detection-home-without-spi-home',
    });
    assert.equal(fs.readFileSync(defaultProviderFile, 'utf8'), sentinelPayload);

    // Explicit opt-in override still allows registering into default SPI home
    const forcedReg = registerHarnessDiscoveryProvider({
      env: { ...isolatedEnv, HARNESS_DETECTION_FORCE_SPI_REGISTER: '1' },
    });
    assert.equal(forcedReg.ok, true);
    assert.equal(forcedReg.skipped, undefined);
    assert.equal(forcedReg.file, defaultProviderFile);
    const written = JSON.parse(fs.readFileSync(defaultProviderFile, 'utf8'));
    assert.equal(written.spiVersion, '0.2');
    assert.equal(written.transports.state.registryFile, path.join(hdHome, 'registry.json'));

    // Default run (no HARNESS_DETECTION_HOME) continues to register normally into HOME/.config/harness-spi/
    const defaultEnv = {
      ...baseEnv,
      HOME: home,
      USERPROFILE: home,
      HARNESS_DETECTION_NO_AUTOSTART: '1',
    };
    const defaultScan = scanSystem({ env: defaultEnv, skipVersionExec: true, emitEvents: false });
    assert.equal(defaultScan.ok, true);
    assert.equal(defaultScan.spiRegistration?.ok, true);
    assert.equal(defaultScan.spiRegistration?.skipped, undefined);
    const defaultWritten = JSON.parse(fs.readFileSync(defaultProviderFile, 'utf8'));
    assert.equal(
      defaultWritten.transports.state.registryFile,
      path.join(home, '.config', 'harness-detection', 'registry.json'),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
