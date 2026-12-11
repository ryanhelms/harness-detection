---
type: Guide
title: Installation & Quickstart
description: Install Harness Detection across Claude Code, OpenAI Codex, and Google Antigravity, trigger your first scan, and verify live filesystem watching.
status: stable
tags: [quickstart, install, claude, codex, antigravity]
generated:
  by: harness-detection/0.1.0
  at: "2026-12-11T04:00:00Z"
stale_after: "2027-06-11T00:00:00Z"
---

# Installation & Quickstart

Harness Detection requires **Node.js `>=22`** with zero external npm dependencies.

## 1. Install the Plugin

### Claude Code

```bash
/plugin install harness-detection --marketplace ryanhelms/marketplace
```

### OpenAI Codex

```bash
codex plugin marketplace add https://github.com/ryanhelms/marketplace
# Enable harness-detection@ryanhelms via /plugins
```

### Google Antigravity

Copy `plugins/harness-detection` from `ryanhelms/marketplace` into `~/.gemini/config/plugins/harness-detection`, or link a local checkout via `npm run dev:antigravity -- on`. Native `.antigravity-plugin/plugin.json`, `mcp_config.json`, and `hooks.json` are bundled.

## 2. Automatic SessionStart Bootstrap

Once enabled, `SessionStart` hooks (`hooks/hooks.json` for Claude/Codex, root `hooks.json` for Antigravity) and MCP server boot automatically:

1. Probe installed harnesses and write `~/.config/harness-detection/registry.json` and `harnesses/<id>.json`.
2. Scan the opened repository into `~/.config/harness-detection/workspaces/<hash>.json`.
3. Ensure the detached, PID-locked live filesystem watcher is running.

## 3. Manual CLI Quickstart

```bash
# Inspect live registry & watcher status
node scripts/harness-detection.mjs status

# Force a full system rescan (including heuristic unknown-harness discovery)
node scripts/harness-detection.mjs scan

# Optionally install persistent OS-native background watcher (macOS LaunchAgent / Linux systemd)
node scripts/harness-detection.mjs watch install-service --dry-run
node scripts/harness-detection.mjs watch install-service

# Audit cloned repositories for hardcoded harness probes
node scripts/harness-detection.mjs audit-repos --root ~/GitHub/ryanhelms
```

## Related Documentation

- Read [Harness Detection Overview](overview.md) for the 16-harness catalog and security model.
- Configure watchers, subscribers, and prompt-driven discovery in [Watchers, Subscribers & Self-Evolving Discovery](../workflows/watchers-and-discovery.md).
- Inspect all 11 MCP tools and file schemas in [Registry Contract, CLI & MCP Reference](../reference/registry-and-cli.md).
