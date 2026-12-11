---
type: Playbook
title: Watchers, Subscribers & Self-Evolving Discovery
description: Operate the hybrid live watcher daemon and OS service, wire echo-suppressed consumer push subscribers, discover unknown AI harnesses, and migrate plugin repos via harness-adopt.
status: stable
tags: [watchers, subscribers, discovery, catalog, fleet-adoption]
generated:
  by: harness-detection/0.3.0
  at: "2026-12-11T12:48:00Z"
stale_after: "2027-06-11T00:00:00Z"
---

# Watchers, Subscribers & Self-Evolving Discovery

## Hybrid Live Watcher Architecture

Harness Detection supports two complementary watching modes:

1. **Auto-started detached daemon (zero setup):** `SessionStart` hooks and MCP startup invoke `ensureWatcherRunning()`, which starts a PID-locked, debounced background Node watcher (`watcher.json`) with stale-PID auto-recovery.
2. **OS-native persistent user service:** Run `harness-detection watch install-service` (or `hd_watch(action: "install-service")`) to install and load:
   - **macOS:** `~/Library/LaunchAgents/ai.helms.harness-detection.plist` (`launchctl bootstrap`)
   - **Linux:** `~/.config/systemd/user/harness-detection.service` (`systemctl --user enable --now`)

## Push Subscribers & Echo Suppression

Downstream consumers like `rulebook` can both pull `registry.json` and register declarative triggers under `~/.config/harness-detection/subscribers/<id>.json`:

```bash
node scripts/harness-detection.mjs subscribers register \
  --id rulebook \
  --command node \
  --arg /path/to/rulebook/scripts/rulebook.mjs \
  --arg absorb --arg --from-event \
  --events instruction_file_changed,policy_file_changed
```

When a consumer writes projections itself, writing a short-lived suppression token under `~/.config/harness-detection/.suppressions/<owner>.json` prevents echo loops while preserving real-time detection of external edits.

## Self-Evolving Catalog & Unknown-Harness Discovery

The active catalog merges three layers in ascending priority:

```text
bundled catalog/harnesses.json  <  ~/.config/harness-detection/catalog-cache.json  <  custom-harnesses/*.json
```

- **Heuristic discovery (`hd_discover_unknown`):** Scans `~/.*`, `~/.config/*`, and workspace `.*` directories for unregistered folders containing agent-harness fingerprints (`rules/`, `skills/`, `mcp*.json`, `hooks.json`, `AGENTS.md`, `*.mdc`, `*instructions*.md`, `plugins/`) and emits ready-to-validate `suggestedDescriptor` payloads.
- **Prompt-driven registration (`hd_register_harness` / `harness-discover` skill):** Research any newly released or custom harness, validate its descriptor against `catalog/schema.json`, persist to `custom-harnesses/<id>.json` (live and watched immediately), and optionally patch `catalog/harnesses.json` upstream.
- **Remote catalog sync (`hd_catalog_update`):** Pull newly published harnesses from `ryanhelms/harness-detection` into `catalog-cache.json` without reinstalling the plugin.

## Interactive Fleet Adoption (`harness-adopt`)

The `harness-adopt` skill runs `hd_audit_repos` across installed plugin folders and cloned repositories (such as `~/GitHub/ryanhelms`), flags hardcoded harness directory/env/binary probes and direct `~/.config/harness-detection/` coupling, lets you choose target repositories interactively, migrates each approved repo to a zero-dep Harness SPI Level 0-1 `harness-discovery@1` consumer reader (preserving built-in fallback), verifies tests with zero providers and swapped mock providers, and opens clean PRs via `gh pr create`.

## Related Documentation

- Review the overall architecture in [Harness Detection Overview](../getting-started/overview.md) and [Installation & Quickstart](../getting-started/installation.md).
- Inspect all JSON files, 11 MCP tools, and CLI flags in [Registry Contract, CLI & MCP Reference](../reference/registry-and-cli.md).
