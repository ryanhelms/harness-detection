// Zero-dependency stdio JSON-RPC 2.0 MCP server for harness-detection (11 hd_* tools + 2 resources).
import readline from 'node:readline';
import {
  loadMergedCatalog,
  registerCustomHarness,
  removeCustomHarness,
  updateRemoteCatalog,
} from './catalog.mjs';
import { discoverUnknownHarnesses } from './discover.mjs';
import { readEvents } from './events.mjs';
import {
  PLUGIN_ROOT,
  PLUGIN_VERSION,
  readJsonSafe,
  registryPath,
  resolveDetectionHome,
} from './paths.mjs';
import { auditReposForHarnessDetection } from './repo-auditor.mjs';
import { getHarnessDetail, scanSystem, scanWorkspace } from './scanner.mjs';
import { installWatcherService, uninstallWatcherService } from './service.mjs';
import {
  listSubscribers,
  registerSubscriber,
  testSubscriber,
  unregisterSubscriber,
} from './subscribers.mjs';
import {
  ensureWatcherRunning,
  getWatcherStatus,
  startWatcherBackground,
  stopWatcher,
} from './watcher.mjs';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function buildTools(defaultCwd = process.cwd(), env = process.env) {
  return [
    {
      name: 'hd_status',
      description:
        'Return live harness-detection status: pluginVersion, pluginRoot, detectionHome, watcher state, catalog layers, detected harnesses summary, and registered subscribers.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: () => {
        let reg = readJsonSafe(registryPath(env), null);
        if (!reg) reg = scanSystem({ env, includeUnknown: true }).registry;
        return {
          ok: true,
          pluginVersion: PLUGIN_VERSION,
          pluginRoot: PLUGIN_ROOT,
          detectionHome: resolveDetectionHome(env),
          watcher: getWatcherStatus({ env }),
          catalogLayers: reg.catalogLayers,
          summary: reg.summary,
          detectedIds: reg.detectedIds,
          subscriberCount: listSubscribers({ env }).length,
          updatedAt: reg.updatedAt,
        };
      },
    },
    {
      name: 'hd_scan',
      description:
        'Trigger an immediate system harness scan (full or targeted harness IDs), update atomic ~/.config/harness-detection/registry.json and harnesses/*.json, and optionally scan unknown candidates.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          harness_ids: { type: 'array', items: { type: 'string' }, description: 'Optional subset of harness IDs to rescan.' },
          include_unknown: { type: 'boolean', description: 'Also run heuristic unknown-harness discovery (default true).' },
          emit_events: { type: 'boolean', description: 'Append change events to events.jsonl (default true).' },
        },
      },
      handler: (a) =>
        scanSystem({
          env,
          harnessIds: a.harness_ids || null,
          includeUnknown: a.include_unknown ?? true,
          emitEvents: a.emit_events ?? true,
        }),
    },
    {
      name: 'hd_get_harness',
      description:
        'Read full detailed metadata (binaries, apps, global/project paths with SHA-256, capabilities, installed plugins, MCP server names — zero secrets) for a single harness ID.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: 'Harness ID (e.g. "claude", "codex", "antigravity", "cursor").' },
          rescan: { type: 'boolean', description: 'Force fresh probe before returning (default false).' },
        },
      },
      handler: (a) => getHarnessDetail(a.id, { env, rescan: Boolean(a.rescan) }),
    },
    {
      name: 'hd_scan_workspace',
      description:
        'Scan and register a project repository workspace for repo-level harness markers, instruction files, rules dirs, and policy dirs, writing ~/.config/harness-detection/workspaces/<hash>.json.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          repo_path: { type: 'string', description: 'Repository directory path (defaults to current workspace).' },
          emit_events: { type: 'boolean' },
        },
      },
      handler: (a) => scanWorkspace(a.repo_path || defaultCwd, { env, emitEvents: Boolean(a.emit_events) }),
    },
    {
      name: 'hd_watch',
      description:
        'Control the real-time filesystem watcher daemon and OS-native background service (macOS LaunchAgent / Linux systemd user unit).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'start', 'stop', 'restart', 'install-service', 'uninstall-service'],
            description: 'Watcher lifecycle action (default "status").',
          },
          dry_run: { type: 'boolean', description: 'Preview service unit/plist without writing or activating.' },
        },
      },
      handler: (a) => {
        const action = a.action || 'status';
        if (action === 'status') return getWatcherStatus({ env });
        if (action === 'start') return startWatcherBackground({ env });
        if (action === 'stop') return stopWatcher({ env });
        if (action === 'restart') {
          stopWatcher({ env });
          return startWatcherBackground({ env });
        }
        if (action === 'install-service') return installWatcherService({ dryRun: Boolean(a.dry_run), env });
        if (action === 'uninstall-service') return uninstallWatcherService({ dryRun: Boolean(a.dry_run), env });
        throw new Error(`Unknown watch action "${action}"`);
      },
    },
    {
      name: 'hd_events',
      description: 'Read recent live change events from ~/.config/harness-detection/events.jsonl.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'integer', description: 'Max events to return (default 50).' },
          harness: { type: 'string', description: 'Optional harness ID filter.' },
          type: { type: 'string', description: 'Optional event type filter.' },
          scope: { type: 'string', enum: ['global', 'project'] },
          since: { type: 'string', description: 'Optional ISO-8601 timestamp lower bound.' },
        },
      },
      handler: (a) => ({
        ok: true,
        events: readEvents({
          limit: a.limit ?? 50,
          harness: a.harness || null,
          type: a.type || null,
          scope: a.scope || null,
          since: a.since || null,
          env,
        }),
      }),
    },
    {
      name: 'hd_subscribers',
      description:
        'List, register, unregister, or test declarative push subscribers under ~/.config/harness-detection/subscribers/*.json (e.g. rulebook auto-absorb triggers).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'register', 'unregister', 'test'], description: 'Default "list".' },
          id: { type: 'string' },
          command: { type: 'string' },
          args: { type: 'array', items: { type: 'string' } },
          events: { type: 'array', items: { type: 'string' } },
          harnesses: { type: 'array', items: { type: 'string' } },
          scopes: { type: 'array', items: { type: 'string' } },
          description: { type: 'string' },
          debounce_ms: { type: 'integer' },
          cooldown_ms: { type: 'integer' },
          enabled: { type: 'boolean' },
        },
      },
      handler: (a) => {
        const action = a.action || 'list';
        if (action === 'list') return { ok: true, subscribers: listSubscribers({ env }) };
        if (action === 'unregister') {
          if (!a.id) throw new Error('Argument "id" is required for unregister');
          return unregisterSubscriber(a.id, { env });
        }
        if (action === 'test') {
          if (!a.id) throw new Error('Argument "id" is required for test');
          return testSubscriber(a.id, null, { env });
        }
        return registerSubscriber(
          {
            id: a.id,
            command: a.command,
            args: a.args ?? [],
            events: a.events ?? ['instruction_file_changed', 'policy_file_changed'],
            harnesses: a.harnesses ?? ['*'],
            scopes: a.scopes ?? ['global', 'project'],
            description: a.description ?? '',
            debounceMs: a.debounce_ms ?? 500,
            cooldownMs: a.cooldown_ms ?? 1500,
            enabled: a.enabled ?? true,
          },
          { env },
        );
      },
    },
    {
      name: 'hd_discover_unknown',
      description:
        'Run smart heuristic discovery across ~/.*, ~/.config/*, and an optional workspace to find unregistered / newly released AI coding harnesses.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          repo_path: { type: 'string', description: 'Optional workspace directory to scan for unknown project harness dirs.' },
        },
      },
      handler: (a) => discoverUnknownHarnesses({ repoRoot: a.repo_path || null, env }),
    },
    {
      name: 'hd_register_harness',
      description:
        'Add or update a harness definition in ~/.config/harness-detection/custom-harnesses/<id>.json (or remove it), immediately rescanning so it goes live and watched.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['register', 'remove'], description: 'Default "register".' },
          id: { type: 'string' },
          descriptor: { type: 'object', description: 'Full harness descriptor matching catalog/schema.json.' },
          update_bundled_catalog: {
            type: 'boolean',
            description: 'Also patch catalog/harnesses.json in the live plugin repo (for upstream contribution).',
          },
        },
      },
      handler: (a) => {
        if ((a.action || 'register') === 'remove') {
          if (!a.id) throw new Error('Argument "id" is required for remove');
          const removed = removeCustomHarness(a.id, { env });
          if (removed.ok) scanSystem({ env, includeUnknown: true, skipVersionExec: true });
          return removed;
        }
        const desc = a.descriptor || { id: a.id, displayName: a.id };
        const res = registerCustomHarness(desc, {
          env,
          alsoUpdateBundledAt: a.update_bundled_catalog ? `${PLUGIN_ROOT}/catalog/harnesses.json` : null,
        });
        if (!res.ok) return res;
        const scanned = scanSystem({ env, harnessIds: [res.id], includeUnknown: false });
        return { ...res, detected: Boolean(scanned.registry.harnesses[res.id]?.detected) };
      },
    },
    {
      name: 'hd_catalog_update',
      description:
        'Fetch and validate the latest upstream harness catalog into ~/.config/harness-detection/catalog-cache.json without reinstalling the plugin.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', description: 'Optional catalog JSON URL or local file path override.' },
          dry_run: { type: 'boolean' },
        },
      },
      handler: (a) => updateRemoteCatalog({ url: a.url || null, dryRun: Boolean(a.dry_run), env }),
    },
    {
      name: 'hd_audit_repos',
      description:
        'Scan cloned repositories and installed plugin directories for hardcoded harness detection probes and direct ~/.config/harness-detection/ coupling that can be migrated to Harness SPI (harness-discovery@1).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          roots: {
            type: 'array',
            items: { type: 'string' },
            description: 'Directories to scan (defaults to ["~/GitHub"]).',
          },
          include_installed_plugins: {
            type: 'boolean',
            description: 'Also scan ~/.gemini/config/plugins, ~/.claude/plugins, ~/.codex/plugins (default true).',
          },
        },
      },
      handler: (a) =>
        auditReposForHarnessDetection({
          roots: a.roots || null,
          includeInstalledPlugins: a.include_installed_plugins ?? true,
          env,
        }),
    },
  ];
}

export async function handleJsonRpcMessage(msg, { cwd = process.cwd(), env = process.env } = {}) {
  const { id, method, params = {} } = msg || {};
  if (method === 'notifications/initialized') return null;

  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'harness-detection', version: PLUGIN_VERSION },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  const tools = buildTools(cwd, env);
  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      },
    };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: 'harness-detection://registry',
            name: 'Live Harness Detection Registry',
            description: 'Current atomic snapshot of all detected coding-agent harnesses on this machine.',
            mimeType: 'application/json',
          },
          {
            uri: 'harness-detection://catalog',
            name: 'Merged 3-Layer Harness Catalog',
            description: 'Active merged catalog (bundled + remote cache + custom harnesses).',
            mimeType: 'application/json',
          },
        ],
      },
    };
  }

  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri === 'harness-detection://registry') {
      const reg = readJsonSafe(registryPath(env), null) || scanSystem({ env }).registry;
      return {
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri, mimeType: 'application/json', text: `${JSON.stringify(reg, null, 2)}\n` }] },
      };
    }
    if (uri === 'harness-detection://catalog') {
      const cat = loadMergedCatalog({ env });
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: `${JSON.stringify({ catalogVersion: cat.catalogVersion, layers: cat.layers, harnesses: cat.harnesses }, null, 2)}\n`,
            },
          ],
        },
      };
    }
    return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource URI "${uri}"` } };
  }

  if (method === 'tools/call') {
    const tool = tools.find((t) => t.name === params?.name);
    if (!tool) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool "${params?.name}"` } };
    }
    try {
      const result = await tool.handler(params.arguments || {});
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: result?.ok === false,
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message }, null, 2) }],
          isError: true,
        },
      };
    }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export function serveMcp({ cwd = process.cwd(), env = process.env, autoBootstrap = true } = {}) {
  if (autoBootstrap && env.HARNESS_DETECTION_NO_AUTOSTART !== '1') {
    try {
      const existing = readJsonSafe(registryPath(env), null);
      if (!existing) scanSystem({ env, includeUnknown: true, skipVersionExec: true });
      ensureWatcherRunning({ env });
    } catch {
      // Never block MCP startup on background scan errors
    }
  }

  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    const resp = await handleJsonRpcMessage(req, { cwd, env });
    if (resp) process.stdout.write(`${JSON.stringify(resp)}\n`);
  });
}
