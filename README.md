# harness-detection

Real-time coding-agent harness discovery, self-evolving 16-harness catalog, live filesystem watcher daemon, atomic shared `~/.config/harness-detection/` registry, declarative push subscribers, and interactive fleet adoption wizard for **Claude Code**, **OpenAI Codex**, and **Google Antigravity**.

**Documentation:** [harness-detection.helms.ai/docs](https://harness-detection.helms.ai/docs) · [Knowledge Graph](https://harness-detection.helms.ai/docs/graph) · [`/llms.txt`](https://harness-detection.helms.ai/llms.txt)

## Install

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

Copy `plugins/harness-detection` from `ryanhelms/marketplace` into `~/.gemini/config/plugins/harness-detection`. Native `.antigravity-plugin/plugin.json`, `mcp_config.json`, and `hooks.json` are bundled.

## Shared Registry Contract (`~/.config/harness-detection/`)

Any plugin, CLI, or script on the machine can read live harness intelligence without runtime coupling:

- `registry.json` — atomic top-level snapshot (`schemaVersion: 1`, `detectedIds[]`, harness summaries, `unknownCandidates[]`)
- `harnesses/<id>.json` — binaries, versions, app bundles, global/project paths with SHA-256 digests, capabilities, installed plugins, and non-secret MCP server names
- `workspaces/<hash>.json` — per-repo harness markers and instruction/rule/policy file fingerprints
- `events.jsonl` — bounded live change log (`harness_installed`, `instruction_file_changed`, `policy_file_changed`, `plugin_changed`, `mcp_config_changed`, `workspace_changed`)
- `subscribers/<id>.json` — opt-in declarative push commands notified in real time on matching changes (with echo-suppression cooldowns)
- `custom-harnesses/<id>.json` & `catalog-cache.json` — self-evolving 3-layer catalog (`bundled < remote cache < custom`)

> **Strict security boundary:** Never reads or persists API keys, OAuth tokens, cookies, `.env` files, or MCP `env` secret values (`0700`/`0600` permissions).

## Harness SPI v0.1 Provider & Extension Consumer

- **Provides `harness-discovery@1` (`hybrid`: `state` + `exec`)** in `~/.config/harness-spi/` (certified 9/9 against `https://harness-spi.helms.ai` TCK).
- **Consumes `harness-catalog@1` (`collection`)** so third-party harness definitions drop in declaratively.
- **Contract-scoped CloudEvents** dispatched to `~/.config/harness-spi/contracts/harness-discovery@1/subscriptions/` honoring `suppressions/`.

## Skills & MCP Tools (11 `hd_*` Tools)

| Skill | Purpose |
| :--- | :--- |
| `harness-detect` | Inspect live detected harnesses, capabilities, paths, and workspace markers |
| `harness-watch` | Control live watcher daemon / LaunchAgent / systemd unit, view `events.jsonl`, manage `subscribers/*.json` |
| `harness-discover` | Heuristic discovery of unregistered AI harnesses, prompt-driven harness registration, and live remote catalog updates |
| `harness-adopt` | Interactive fleet migration wizard scanning installed plugins & cloned repos to open migration PRs |

## Quick CLI Commands

```bash
node scripts/harness-detection.mjs status
node scripts/harness-detection.mjs scan
node scripts/harness-detection.mjs watch install-service --dry-run
node scripts/harness-detection.mjs discover
node scripts/harness-detection.mjs audit-repos --root ~/GitHub/ryanhelms
```
