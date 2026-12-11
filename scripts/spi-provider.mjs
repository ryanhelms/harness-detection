#!/usr/bin/env node
// Harness SPI v0.2 exec wire handler for harness-detection implementing harness-discovery@1.
import fs from 'node:fs';
import { discoverUnknownHarnesses } from '../lib/discover.mjs';
import { readJsonSafe, registryPath } from '../lib/paths.mjs';
import { getHarnessDetail, scanSystem, scanWorkspace } from '../lib/scanner.mjs';
import { HARNESS_DISCOVERY_CONTRACT_VERSION, SPI_VERSION } from '../lib/spi.mjs';

const PROVIDER_ID = 'harness-detection';

function writeResp(payload) {
  process.stdout.write(
    `${JSON.stringify({ spi: SPI_VERSION, provider: PROVIDER_ID, contractVersion: HARNESS_DISCOVERY_CONTRACT_VERSION, ...payload })}\n`,
  );
}

function loadOrScanRegistry(env) {
  const existing = readJsonSafe(registryPath(env), null);
  if (existing && existing.harnesses) return existing;
  const scanned = scanSystem({ env, skipVersionExec: true, emitEvents: false, includeUnknown: false });
  return scanned.registry;
}

function main() {
  const raw = fs.readFileSync(0, 'utf8').trim();
  let req;
  try {
    req = JSON.parse(raw || '{}');
  } catch (err) {
    writeResp({ id: 'req', ok: false, error: { code: 'INVALID_REQUEST', message: err.message, retryable: false } });
    return;
  }

  const reqId = req.id || 'req';
  const op = req.op || '';
  const params = req.params || {};
  const env = process.env;

  try {
    if (op === 'spi.ping') {
      writeResp({ id: reqId, ok: true, result: { pong: true } });
      return;
    }

    if (op === 'detect') {
      const reg = loadOrScanRegistry(env);
      const detected = new Set(Array.isArray(reg.detectedIds) ? reg.detectedIds : []);
      const harnesses = { ...(reg.harnesses || {}) };
      if (params.scope === 'project' && params.repoRoot) {
        const ws = scanWorkspace(params.repoRoot, { env, emitEvents: false });
        if (ws.ok && ws.workspace) {
          for (const id of ws.workspace.detectedIds || []) detected.add(id);
          for (const [k, v] of Object.entries(ws.workspace.harnesses || {})) {
            harnesses[k] = {
              configDir: null,
              version: null,
              detected: true,
              ...(harnesses[k] || {}),
              ...v,
            };
          }
        }
      }
      writeResp({
        id: reqId,
        ok: true,
        result: { detectedIds: [...detected].sort(), harnesses, updatedAt: reg.updatedAt || null },
      });
      return;
    }

    if (op === 'resolve-homes') {
      const reg = loadOrScanRegistry(env);
      const homes = {};
      for (const [id, h] of Object.entries(reg.harnesses || {})) {
        if (h?.configDir) homes[id] = h.configDir;
      }
      writeResp({ id: reqId, ok: true, result: { homes, updatedAt: reg.updatedAt || null } });
      return;
    }

    if (op === 'get-harness') {
      if (!params.id) {
        writeResp({ id: reqId, ok: false, error: { code: 'INVALID_PARAMS', message: 'Missing param "id"', retryable: false } });
        return;
      }
      const det = getHarnessDetail(params.id, { env, rescan: false });
      let harness = null;
      if (det.ok && det.harness) {
        const { rulebookAdapter: _ra, rulebookInitialized: _ri, ...rest } = det.harness;
        harness = {
          ...rest,
          configDir: det.harness.configDir ?? det.harness.paths?.configDir?.path ?? null,
          version: det.harness.version ?? det.harness.binaries?.[0]?.version ?? null,
          adapter: det.harness.adapter ?? null,
          metadata:
            det.harness.metadata && typeof det.harness.metadata === 'object' && !Array.isArray(det.harness.metadata)
              ? det.harness.metadata
              : null,
          detected: Boolean(det.harness.detected),
        };
      }
      writeResp({ id: reqId, ok: true, result: { harness } });
      return;
    }

    if (op === 'scan') {
      if (params.scope === 'project' && params.repoRoot) {
        const ws = scanWorkspace(params.repoRoot, { env, emitEvents: false });
        writeResp({
          id: reqId,
          ok: true,
          result: { detectedIds: ws.workspace?.detectedIds || [], updatedAt: ws.workspace?.updatedAt || new Date().toISOString() },
        });
        return;
      }
      const res = scanSystem({ env, skipVersionExec: true, emitEvents: false });
      writeResp({
        id: reqId,
        ok: true,
        result: { detectedIds: res.registry?.detectedIds || [], updatedAt: res.registry?.updatedAt || new Date().toISOString() },
      });
      return;
    }

    if (op === 'discover-unknown') {
      const out = discoverUnknownHarnesses({ repoRoot: params.repoRoot || null, env });
      writeResp({ id: reqId, ok: true, result: { candidates: out.candidates || [] } });
      return;
    }

    writeResp({
      id: reqId,
      ok: false,
      error: { code: 'UNSUPPORTED_OP', message: `Unsupported op "${op}"`, retryable: false },
    });
  } catch (err) {
    writeResp({
      id: reqId,
      ok: false,
      error: { code: 'INTERNAL', message: err.message || String(err), retryable: false },
    });
  }
}

main();
