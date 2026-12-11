---
name: harness-adopt
description: Interactive fleet migration wizard that scans installed plugins and cloned repositories for bespoke/hardcoded harness detection logic or direct ~/.config/harness-detection/ coupling, ranks migration value, generates zero-dep Harness SPI Level 0-1 (harness-discovery@1) consumer readers with built-in fallback, verifies tests (zero providers + swapped mock provider), and opens migration PRs on approved repos.
---

# Interactive Fleet Adoption Wizard (`harness-adopt`)

Use `hd_audit_repos` to discover other plugins, skills, and tools on this machine that hardcode harness detection (`~/.claude`, `~/.codex`, `~/.gemini`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `which claude`, custom `resolveHarnessHomes`) or directly couple to `~/.config/harness-detection/registry.json`, then guide the user through migrating selected repositories cleanly to **Harness SPI (`harness-discovery@1`)** via PRs.

## Interactive Workflow

1. **Scan the fleet:** Call `hd_audit_repos(roots: ["~/GitHub/ryanhelms"], include_installed_plugins: true)` (or user-specified repo roots) to collect ranked repositories, exact file/line findings, whether each repo already consumes `harness-spi` (`alreadyUsesHarnessSpi`), and whether it still has direct `~/.config/harness-detection/` coupling (`hasDirectRegistryCoupling`).
2. **Present ranked findings & confirm targets:** Show a clear table of matched repositories (`name`, `priority`, `findingCount`, `filesAffected`, `alreadyUsesHarnessSpi`, `hasDirectRegistryCoupling`) and ask the user which repositories they want to migrate into PRs right now (never mutate repositories the user hasn't selected).
3. **For each user-approved repository:**
   - Ensure a clean git working tree and create a feature branch `feat/adopt-harness-spi-discovery`.
   - Add a zero-dependency **Harness SPI Level 0-1 consumer reader** for `harness-discovery@1` (start from `readerSnippet` returned by `hd_audit_repos`, which reads `~/.config/harness-spi/contracts/harness-discovery@1/providers/*.json` honoring `HARNESS_SPI_HOME`, `XDG_CONFIG_HOME`, `bindings.json`, `.harness-spi.json`, and `HARNESS_SPI_BIND_HARNESS_DISCOVERY_V1`, supporting both `state` and `static` providers) with graceful fallback to the repo's existing static defaults when no SPI provider is installed.
   - **Never** emit or retain direct `~/.config/harness-detection/registry.json` reads or `HARNESS_DETECTION_HOME` references in consumer repositories.
   - Declare `harness-discovery@1` (`cardinality: "singleton"`, `contractRange: "^1.0.0"`, `required: false`) in `capabilities.json` when applicable.
   - Replace hardcoded harness probing / home resolution calls and any direct `~/.config/harness-detection/` reads with the SPI Level 0-1 reader.
   - Add/update unit tests covering **both** zero installed providers (built-in fallback) AND a swapped mock `harness-discovery@1` provider under `HARNESS_SPI_HOME=<tmp>` (`state` and/or `static`).
   - Run the repository's full test suite (and pre-commit / OKF docs checks if present).
   - Commit with a Conventional Commit message (`feat: consume harness-discovery@1 via Harness SPI`), push the branch, and open a PR via `gh pr create` summarizing the replaced probes, removed direct coupling, and test verification.
4. **Summarize all opened PRs** with URLs and test status so the user can review and merge.
