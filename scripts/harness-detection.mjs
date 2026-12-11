#!/usr/bin/env node
// Harness Detection CLI & stdio MCP server entrypoint (zero external dependencies).
import fs from 'node:fs';
import {
  loadMergedCatalog,
  registerCustomHarness,
  removeCustomHarness,
  updateRemoteCatalog,
} from '../lib/catalog.mjs';
import { discoverUnknownHarnesses } from '../lib/discover.mjs';
import { readEvents } from '../lib/events.mjs';
import { serveMcp } from '../lib/mcp.mjs';
import {
  PLUGIN_ROOT,
  PLUGIN_VERSION,
  readJsonSafe,
  registryPath,
  resolveDetectionHome,
} from '../lib/paths.mjs';
import { auditReposForHarnessDetection } from '../lib/repo-auditor.mjs';
import { getHarnessDetail, scanSystem, scanWorkspace } from '../lib/scanner.mjs';
import { installWatcherService, uninstallWatcherService } from '../lib/service.mjs';
import {
  listSubscribers,
  registerSubscriber,
  testSubscriber,
  unregisterSubscriber,
} from '../lib/subscribers.mjs';
import {
  getWatcherStatus,
  runWatcher,
  startWatcherBackground,
  stopWatcher,
} from '../lib/watcher.mjs';

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  const multi = new Set(['root', 'arg', 'event', 'harness', 'scope']);
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith('--')) {
      positionals.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    let key;
    let val;
    if (eq !== -1) {
      key = tok.slice(2, eq);
      val = tok.slice(eq + 1);
    } else {
      key = tok.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        val = true;
      } else {
        val = next;
        i += 1;
      }
    }
    if (multi.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      flags[key].push(val);
    } else {
      flags[key] = val;
    }
  }
  return { positionals, flags };
}

function splitCsv(val) {
  if (!val) return undefined;
  if (Array.isArray(val)) return val.flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
  return String(val).split(',').map((s) => s.trim()).filter(Boolean);
}

function out(data, ok = true) {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  if (!ok || data?.ok === false) process.exitCode = 1;
}

function usage() {
  process.stdout.write(
    [
      'harness-detection — real-time coding-agent harness discovery & shared ~/.config/harness-detection/ registry',
      '',
      'Usage:',
      '  harness-detection mcp',
      '  harness-detection status',
      '  harness-detection scan [--harnesses a,b] [--no-unknown] [--no-events]',
      '  harness-detection get <id> [--rescan]',
      '  harness-detection workspace [<dir>] [--emit-events]',
      '  harness-detection watch status|start|stop|restart|run|install-service|uninstall-service [--dry-run] [--mode <m>]',
      '  harness-detection events [--limit <n>] [--harness <id>] [--type <t>] [--scope global|project]',
      '  harness-detection subscribers list|register|unregister|test ...',
      '  harness-detection discover [--repo <dir>]',
      '  harness-detection catalog list|update|register|remove ...',
      '  harness-detection audit-repos [--root <dir>...] [--no-installed]',
      '',
    ].join('\n'),
  );
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    usage();
    return;
  }

  if (cmd === 'mcp') {
    serveMcp();
    return;
  }

  const { positionals, flags } = parseFlags(rest);

  if (cmd === 'status') {
    const reg = readJsonSafe(registryPath(), null) || scanSystem().registry;
    out({
      ok: true,
      pluginVersion: PLUGIN_VERSION,
      pluginRoot: PLUGIN_ROOT,
      detectionHome: resolveDetectionHome(),
      watcher: getWatcherStatus(),
      catalogLayers: reg.catalogLayers,
      summary: reg.summary,
      detectedIds: reg.detectedIds,
      subscriberCount: listSubscribers().length,
      updatedAt: reg.updatedAt,
    });
    return;
  }

  if (cmd === 'scan') {
    out(
      scanSystem({
        harnessIds: splitCsv(flags.harnesses ?? flags.harness) || null,
        includeUnknown: !flags['no-unknown'],
        emitEvents: !flags['no-events'],
      }),
    );
    return;
  }

  if (cmd === 'get') {
    const id = positionals[0] || flags.id;
    if (!id) throw new Error('Usage: harness-detection get <id> [--rescan]');
    out(getHarnessDetail(id, { rescan: Boolean(flags.rescan) }));
    return;
  }

  if (cmd === 'workspace') {
    const dir = positionals[0] || flags.repo || process.cwd();
    out(scanWorkspace(dir, { emitEvents: Boolean(flags['emit-events']) }));
    return;
  }

  if (cmd === 'watch') {
    const sub = positionals[0] || 'status';
    if (sub === 'status') {
      out(getWatcherStatus());
      return;
    }
    if (sub === 'start') {
      out(startWatcherBackground({ mode: flags.mode || 'daemon' }));
      return;
    }
    if (sub === 'stop') {
      out(stopWatcher());
      return;
    }
    if (sub === 'restart') {
      stopWatcher();
      out(startWatcherBackground({ mode: flags.mode || 'daemon' }));
      return;
    }
    if (sub === 'install-service') {
      out(installWatcherService({ dryRun: Boolean(flags['dry-run']) }));
      return;
    }
    if (sub === 'uninstall-service') {
      out(uninstallWatcherService({ dryRun: Boolean(flags['dry-run']) }));
      return;
    }
    if (sub === 'run') {
      const handle = runWatcher({
        mode: flags.mode || 'daemon',
        debounceMs: flags.debounce ? Number(flags.debounce) : null,
      });
      const shutdown = () => {
        handle.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }
    throw new Error(`Unknown watch subcommand "${sub}"`);
  }

  if (cmd === 'events') {
    out({
      ok: true,
      events: readEvents({
        limit: flags.limit ? Number(flags.limit) : 50,
        harness: Array.isArray(flags.harness) ? flags.harness[0] : flags.harness || null,
        type: flags.type || null,
        scope: Array.isArray(flags.scope) ? flags.scope[0] : flags.scope || null,
        since: flags.since || null,
      }),
    });
    return;
  }

  if (cmd === 'subscribers') {
    const sub = positionals[0] || 'list';
    if (sub === 'list') {
      out({ ok: true, subscribers: listSubscribers() });
      return;
    }
    if (sub === 'unregister') {
      const id = positionals[1] || flags.id;
      if (!id) throw new Error('Usage: harness-detection subscribers unregister <id>');
      out(unregisterSubscriber(id));
      return;
    }
    if (sub === 'test') {
      const id = positionals[1] || flags.id;
      if (!id) throw new Error('Usage: harness-detection subscribers test <id>');
      out(testSubscriber(id));
      return;
    }
    if (sub === 'register') {
      out(
        registerSubscriber({
          id: flags.id || positionals[1],
          command: flags.command,
          args: Array.isArray(flags.arg) ? flags.arg : [],
          events: splitCsv(flags.events ?? flags.event) || ['instruction_file_changed', 'policy_file_changed'],
          harnesses: splitCsv(flags.harnesses ?? flags.harness) || ['*'],
          scopes: splitCsv(flags.scopes ?? flags.scope) || ['global', 'project'],
          description: flags.description || '',
        }),
      );
      return;
    }
    throw new Error(`Unknown subscribers subcommand "${sub}"`);
  }

  if (cmd === 'discover') {
    out(discoverUnknownHarnesses({ repoRoot: flags.repo || positionals[0] || null }));
    return;
  }

  if (cmd === 'catalog') {
    const sub = positionals[0] || 'list';
    if (sub === 'list') {
      const cat = loadMergedCatalog();
      out({ ok: true, catalogVersion: cat.catalogVersion, layers: cat.layers, harnesses: cat.harnesses });
      return;
    }
    if (sub === 'update') {
      out(await updateRemoteCatalog({ url: flags.url || null, dryRun: Boolean(flags['dry-run']) }));
      return;
    }
    if (sub === 'register') {
      const file = flags.file || positionals[1];
      if (!file) throw new Error('Usage: harness-detection catalog register --file <descriptor.json>');
      const desc = JSON.parse(fs.readFileSync(file, 'utf8'));
      const res = registerCustomHarness(desc, {
        alsoUpdateBundledAt: flags['update-bundled'] ? `${PLUGIN_ROOT}/catalog/harnesses.json` : null,
      });
      if (res.ok) scanSystem({ harnessIds: [res.id], includeUnknown: false });
      out(res);
      return;
    }
    if (sub === 'remove') {
      const id = positionals[1] || flags.id;
      if (!id) throw new Error('Usage: harness-detection catalog remove <id>');
      const res = removeCustomHarness(id);
      if (res.ok) scanSystem({ includeUnknown: true, skipVersionExec: true });
      out(res);
      return;
    }
    throw new Error(`Unknown catalog subcommand "${sub}"`);
  }

  if (cmd === 'audit-repos') {
    out(
      auditReposForHarnessDetection({
        roots: flags.root || (positionals.length > 0 ? positionals : null),
        includeInstalledPlugins: !flags['no-installed'],
      }),
    );
    return;
  }

  throw new Error(`Unknown command "${cmd}"`);
}

main().catch((err) => {
  process.stderr.write(`${err?.message || String(err)}\n`);
  process.exit(1);
});
