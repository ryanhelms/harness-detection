---
name: harness-adopt
description: Interactive fleet migration wizard that scans installed plugins and cloned repositories for bespoke/hardcoded harness detection logic, ranks migration value, generates zero-dep ~/.config/harness-detection/ reader migrations (with CI fallback), verifies tests, and opens migration PRs on approved repos.
---

# Interactive Fleet Adoption Wizard (`harness-adopt`)

Use `hd_audit_repos` to discover other plugins, skills, and tools on this machine that hardcode harness detection (`~/.claude`, `~/.codex`, `~/.gemini`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `which claude`, custom `resolveHarnessHomes`), then guide the user through migrating selected repositories cleanly via PRs.

## Interactive Workflow

1. **Scan the fleet:** Call `hd_audit_repos(roots: ["~/GitHub/ryanhelms"], include_installed_plugins: true)` (or user-specified repo roots) to collect ranked repositories, exact file/line findings, and whether each repo already consumes `harness-detection`.
2. **Present ranked findings & confirm targets:** Show a clear table of matched repositories (`name`, `priority`, `findingCount`, `filesAffected`, `alreadyUsesHarnessDetection`) and ask the user which repositories they want to migrate into PRs right now (never mutate repositories the user hasn't selected).
3. **For each user-approved repository:**
   - Ensure a clean git working tree and create a feature branch `feat/adopt-harness-detection`.
   - Add a small zero-dependency `harness-detection` reader helper reading `~/.config/harness-detection/registry.json` (honoring `HARNESS_DETECTION_HOME` / `XDG_CONFIG_HOME`) with graceful fallback to the repo's existing static defaults when `harness-detection` is absent (so CI and teammates without the plugin continue working with zero breakage).
   - Replace hardcoded harness probing / home resolution calls with the shared reader.
   - Add/update unit tests covering both live registry reads (`HARNESS_DETECTION_HOME=<tmp>`) and missing-registry fallback.
   - Run the repository's full test suite (and pre-commit / OKF docs checks if present).
   - Commit with a Conventional Commit message (`feat: read installed harnesses from ~/.config/harness-detection/`), push the branch, and open a PR via `gh pr create` summarizing the replaced probes and test verification.
4. **Summarize all opened PRs** with URLs and test status so the user can review and merge.
