---
type: Overview
title: Harness Detection Overview
description: Real-time coding-agent harness discovery plugin writing an atomic ~/.config/harness-detection/ registry with live watchers, self-evolving catalog, push subscribers, and fleet adoption tooling.
status: stable
tags: [overview, architecture, registry, watchers, harnesses]
generated:
  by: harness-detection/0.2.0
  at: "2026-12-11T10:45:00Z"
stale_after: "2027-06-11T00:00:00Z"
---

# Harness Detection Overview

**Harness Detection** is a zero-dependency Node.js (`>=22`) plugin and stdio MCP server that discovers installed AI coding-agent harnesses across your machine and workspaces, maintains real-time filesystem watchers, and publishes an atomic, privacy-safe JSON registry under **`~/.config/harness-detection/`** so every plugin (`rulebook`, `plugin-forge`, `agent-bus`, `helms-ctl`, and custom tools) shares one authoritative live source of truth.

## Built-In 16-Harness Catalog (`catalog/harnesses.json`)

Out of the box, Harness Detection probes and tracks capabilities for **16 coding-agent harnesses**:

- **Core multi-harness platforms:** Claude Code (`claude`), OpenAI Codex (`codex`), Google Antigravity (`antigravity`), Gemini CLI (`gemini-cli`)
- **AI IDEs & extensions:** Cursor (`cursor`), GitHub Copilot (`copilot`), Windsurf (`windsurf`), Cline (`cline`), Roo Code (`roo-code`), Continue (`continue`), Kiro / Amazon Q (`kiro`), Zed AI (`zed`)
- **Agent CLIs:** OpenCode (`opencode`), Aider (`aider`), Goose (`goose`), Sourcegraph Amp (`amp`)

The catalog is **self-evolving across 3 layers** (`bundled < catalog-cache.json < custom-harnesses/*.json`), backed by heuristic unknown-harness scanning (`hd_discover_unknown`), prompt-driven registration (`hd_register_harness`), and remote catalog sync (`hd_catalog_update`).

## Privacy & Security Boundary

`~/.config/harness-detection/` is created with owner-only `0700`/`0600` permissions and **never** reads or persists API keys, OAuth tokens, cookies, `.env` files, or MCP `env` secret values. Only structural paths, binary versions, SHA-256 hashes of instruction/policy files, plugin names, and MCP server names are recorded.

## Zero-Coupling Harness SPI v0.1 Integration

Harness Detection is the inaugural reference provider for the open **[Harness SPI](https://harness-spi.helms.ai)** standard:

- **Provides `harness-discovery@1` (`hybrid`: `state` + `exec`):** Registers an atomic `0600` provider descriptor in `~/.config/harness-spi/contracts/harness-discovery@1/providers/harness-detection.json` with sub-millisecond `state` reads and `scripts/spi-provider.mjs` `exec` fallback.
- **Consumes `harness-catalog@1` (`collection`):** Automatically merges external harness definitions dropped into `~/.config/harness-spi/contracts/harness-catalog@1/providers/*.json` alongside its 3-layer catalog.
- **Contract-Scoped CloudEvents:** Dispatches typed `instruction.changed`, `policy.changed`, `harness.installed`, and `harness.removed` events to `~/.config/harness-spi/contracts/harness-discovery@1/subscriptions/` while honoring contract-scoped `suppressions/`.

## Related Documentation

- Follow [Installation & Quickstart](installation.md) to install across harnesses and verify live watching.
- Explore [Watchers, Subscribers & Self-Evolving Discovery](../workflows/watchers-and-discovery.md) for LaunchAgent/systemd persistence, unknown-harness discovery, and fleet PR migrations.
- Inspect every JSON file and tool schema in [Registry Contract, CLI & MCP Reference](../reference/registry-and-cli.md).
