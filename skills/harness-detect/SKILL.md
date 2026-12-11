---
name: harness-detect
description: Inspect live detected AI coding harnesses on this machine and in the current workspace, including binary versions, config/rule/policy paths, capabilities, installed plugins, and MCP server names from ~/.config/harness-detection/.
---

# Inspect Detected Harnesses (`harness-detect`)

Use `hd_status`, `hd_scan`, `hd_get_harness`, and `hd_scan_workspace` to inspect the shared live harness registry at `~/.config/harness-detection/registry.json`.

## Workflow

1. **Check live status:** Call `hd_status` to inspect detected harness IDs, watcher status, catalog layers (`bundled`, `remote-cache`, `custom`), and subscriber count.
2. **Refresh on demand:** Call `hd_scan(include_unknown: true)` to probe binaries, OS app bundles, global config/instruction/rule/policy directories, plugins, and non-secret MCP server names, updating `registry.json` and `harnesses/<id>.json` atomically.
3. **Inspect one harness in depth:** Call `hd_get_harness(id: "<harness>")` for full path fingerprints (`exists`, `sizeBytes`, `mtimeMs`, `sha256`), capabilities (`markdownRules`, `globs`, `braceExpansion`, `execpolicy`, `mcp`, `hooks`, `skills`, `plugins`, `symlinks`, `agentsMdNative`), and installed plugins.
4. **Inspect current repository:** Call `hd_scan_workspace(repo_path: "<dir>")` to record repo-level harness markers (`.claude/`, `.codex/`, `.agents/`, `.cursor/`, `.github/instructions/`, `.windsurf/`, `.rules/`) into `~/.config/harness-detection/workspaces/<hash>.json`.
5. **Security boundary:** Never attempt to read API keys, tokens, cookies, or MCP `env` values into the registry — `harness-detection` persists structural metadata only (`0700`/`0600`).
