# Documentation Log

## 2026-12-11

- Released `0.2.1` adopting Harness SPI v0.2 Option C SemVer (`spiVersion: "0.2"`, `contractVersion: "1.0.0"` on `harness-discovery@1` provider descriptor & CloudEvents, and `contractRange: "^1.0.0"` on `harness-catalog@1` consumer capabilities).
- Released `0.2.0` with full Harness SPI v0.1 support (`capabilities.json`, `lib/spi.mjs`, `scripts/spi-provider.mjs`): registers `harness-detection` as a hybrid (`state` + `exec`) `harness-discovery@1` provider under `~/.config/harness-spi/`, consumes `harness-catalog@1` collection contributions in `lib/catalog.mjs`, and dispatches contract-scoped CloudEvents honoring SPI echo-loop suppressions (9/9 TCK verified against `https://harness-spi.helms.ai`).
- Initialized `ryanhelms/harness-detection` (`0.1.0`) with a 16-harness self-evolving 3-layer catalog (`catalog/harnesses.json`, `catalog/schema.json`, remote `catalog-cache.json`, `custom-harnesses/*.json`), atomic `~/.config/harness-detection/` registry, hybrid real-time filesystem watcher daemon + macOS LaunchAgent / Linux systemd user service, declarative push subscribers with echo suppression, heuristic unknown-harness discovery, prompt-driven registration, interactive `harness-adopt` fleet PR wizard, 11 `hd_*` MCP tools, dual `SessionStart` hooks, OKF 0.2 docs bundle, and `harness-detection.helms.ai` Cloudflare portal.
