import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMergedCatalog } from '../lib/catalog.mjs';
import { scanSystem } from '../lib/scanner.mjs';
import { dispatchEventToSubscribers } from '../lib/subscribers.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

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
    assert.equal(det.ok, true);
    assert.ok(det.result.detectedIds.includes('claude'));
    const homes = callWire('resolve-homes');
    assert.equal(homes.ok, true);
    assert.ok(homes.result.homes.claude);
    const bad = callWire('__nonexistent__');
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
