---
name: harness-discover
description: Discover unregistered or newly released AI coding-agent harnesses on the local machine via heuristic scanning, research and register user-requested harnesses via prompt into ~/.config/harness-detection/custom-harnesses/, and pull remote catalog updates without reinstalling.
---

# Self-Evolving Harness Discovery (`harness-discover`)

Use `hd_discover_unknown`, `hd_register_harness`, and `hd_catalog_update` to keep `harness-detection` current with new AI coding harnesses today and in the future.

## Workflow

1. **Smart local heuristic discovery:** Call `hd_discover_unknown(repo_path: "<optional>")` to scan `~/.*`, `~/.config/*`, and workspace `.*` directories for unregistered agent-harness signatures (`rules/`, `skills/`, `mcp*.json`, `hooks.json`, `AGENTS.md`, `*.mdc`, `*instructions*.md`, `plugins/`). Review candidate confidence scores and `suggestedDescriptor` payloads with the user before promoting.
2. **Add an explicitly requested harness via prompt:** When the user asks to add a specific new harness (e.g. *"Add support for Factory Droid"* or *"Add new AI harnesses"*):
   - Research the harness's official docs to verify exact CLI binary names, macOS/Linux/Windows app paths, env var overrides, global & project config/instruction/rule/policy/skill/plugin/MCP/hook paths, and capabilities (`markdownRules`, `globs`, `braceExpansion`, `execpolicy`, `mcp`, `hooks`, `skills`, `plugins`, `symlinks`, `agentsMdNative`).
   - Call `hd_register_harness(descriptor: { ... })` to validate against `catalog/schema.json`, persist to `~/.config/harness-detection/custom-harnesses/<id>.json`, and immediately probe & watch it.
   - If running inside the `harness-detection` repo and the user wants the addition shipped upstream, pass `update_bundled_catalog: true` to also update `catalog/harnesses.json`.
3. **Pull remote catalog updates without reinstalling:** Call `hd_catalog_update(dry_run: true)` to preview new harnesses published upstream in `ryanhelms/harness-detection`, then `hd_catalog_update(dry_run: false)` to write `~/.config/harness-detection/catalog-cache.json` and trigger `hd_scan`.
