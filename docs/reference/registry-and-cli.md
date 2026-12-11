---
type: Reference
title: Registry Contract, CLI & MCP Reference
description: Authoritative specification of the ~/.config/harness-detection/ disk contract, all 11 hd_* stdio MCP tools, 2 MCP resources, CLI subcommands, and environment variables.
status: stable
tags: [reference, schema, cli, mcp, registry, env]
generated:
  by: harness-detection/0.3.0
  at: "2026-12-11T12:48:00Z"
stale_after: "2027-06-11T00:00:00Z"
---

# Registry Contract, CLI & MCP Reference

## Shared Disk Layout (`~/.config/harness-detection/`)

All directories use `0700` and files use `0600` permissions; JSON files are written atomically via temp-file + rename.

| File | Description |
| :--- | :--- |
| `registry.json` | Top-level snapshot (`schemaVersion: 1`, `updatedAt`, `platform`, `watcher`, `detectedIds[]`, `harnesses{}`, `unknownCandidates[]`) |
| `harnesses/<id>.json` | Full per-harness probe: `binaries[]`, `apps[]`, `paths{}` (`exists`, `sizeBytes`, `mtimeMs`, `sha256`), `capabilities{}`, `installedPlugins[]`, `configuredMcpServers[]` (names only — zero secrets) |
| `workspaces/index.json` & `workspaces/<sha12>.json` | Registered repositories and their repo-level harness markers and rule/policy file hashes |
| `events.jsonl` | Bounded rotating NDJSON event log (`harness_installed`, `harness_removed`, `instruction_file_changed`, `policy_file_changed`, `plugin_changed`, `mcp_config_changed`, `workspace_changed`, `catalog_updated`) |
| `subscribers/<id>.json` | Declarative push subscribers (`command`, `args`, `events[]`, `harnesses[]`, `scopes[]`, `debounceMs`, `cooldownMs`) |
| `custom-harnesses/<id>.json` | Local/prompt-added harness descriptors validated against `catalog/schema.json` |
| `catalog-cache.json` | Remote-synced upstream catalog overlay |
| `watcher.json` & `config.json` | Watcher PID/heartbeat/watched paths and user configuration |

## 11 Stdio MCP Tools (`hd_*`) & CLI Equivalents

| MCP Tool | CLI Command | Purpose |
| :--- | :--- | :--- |
| `hd_status` | `status` | Live watcher state, catalog layers, detected harness IDs, and subscriber count |
| `hd_scan` | `scan [--harnesses a,b] [--no-unknown]` | Probe harnesses, refresh `registry.json` & `harnesses/*.json`, emit change events |
| `hd_get_harness` | `get <id> [--rescan]` | Read detailed paths, versions, plugins, MCP server names, and capabilities for one harness |
| `hd_scan_workspace` | `workspace [<dir>] [--emit-events]` | Scan and register repo-level harness markers into `workspaces/<hash>.json` |
| `hd_watch` | `watch status\|start\|stop\|restart\|run\|install-service\|uninstall-service [--dry-run]` | Control detached daemon or macOS LaunchAgent / Linux systemd user service |
| `hd_events` | `events [--limit <n>] [--harness <id>] [--type <t>] [--scope global\|project]` | Read recent live events from `events.jsonl` |
| `hd_subscribers` | `subscribers list\|register\|unregister\|test ...` | Manage and test declarative push subscribers |
| `hd_discover_unknown` | `discover [--repo <dir>]` | Heuristic scanner for unregistered AI coding harnesses |
| `hd_register_harness` | `catalog register --file <json>` / `catalog remove <id>` | Validate and register/remove custom harness descriptors (live & watched immediately) |
| `hd_catalog_update` | `catalog update [--url <u|file>] [--dry-run]` | Pull latest upstream harness catalog into `catalog-cache.json` |
| `hd_audit_repos` | `audit-repos [--root <dir>...] [--no-installed]` | Scan cloned repos & installed plugins for hardcoded harness probes and direct registry coupling |

### MCP Resources (2)

- `harness-detection://registry` — Live `registry.json` snapshot (`application/json`)
- `harness-detection://catalog` — Merged 3-layer harness catalog (`application/json`)

## Environment Variables

| Variable | Purpose |
| :--- | :--- |
| `HARNESS_DETECTION_HOME` | Override registry directory (takes precedence over `XDG_CONFIG_HOME/harness-detection` and `~/.config/harness-detection`) |
| `HARNESS_DETECTION_PLUGIN_ROOT` | Explicit plugin root override for `.mcp.json` inline launcher |
| `HARNESS_DETECTION_NO_AUTOSTART` | Set to `1` to disable automatic watcher spawn during MCP boot / tests |

## Related Documentation

- Start with [Harness Detection Overview](../getting-started/overview.md) and [Installation & Quickstart](../getting-started/installation.md).
- Configure live watchers, subscribers, and fleet adoption in [Watchers, Subscribers & Self-Evolving Discovery](../workflows/watchers-and-discovery.md).
