---
name: harness-watch
description: Manage the real-time harness-detection filesystem watcher daemon and OS-native background service (macOS LaunchAgent / Linux systemd user unit), inspect live change events in events.jsonl, and manage declarative push subscribers in subscribers/*.json.
---

# Live Harness Watcher & Subscribers (`harness-watch`)

Use `hd_watch`, `hd_events`, and `hd_subscribers` to keep `~/.config/harness-detection/` updated in real time and notify downstream plugins (like `rulebook`) when native harness files change.

## Workflow

1. **Check or control the watcher:**
   - Call `hd_watch(action: "status")` to verify the daemon PID, heartbeat, and watched paths.
   - Call `hd_watch(action: "start" | "stop" | "restart")` to control the detached PID-locked background watcher.
   - For persistent always-on watching across reboots, preview with `hd_watch(action: "install-service", dry_run: true)` then run `hd_watch(action: "install-service")` (macOS `~/Library/LaunchAgents/ai.helms.harness-detection.plist` or Linux `~/.config/systemd/user/harness-detection.service`). Remove cleanly with `hd_watch(action: "uninstall-service")`.
2. **Inspect live events:** Call `hd_events(limit: 50)` (optionally filtered by `harness`, `type`, `scope`, or `since`) to review recent `harness_installed`, `instruction_file_changed`, `policy_file_changed`, `plugin_changed`, `mcp_config_changed`, and `workspace_changed` events.
3. **Manage push subscribers:**
   - Call `hd_subscribers(action: "list")` to see registered downstream consumers (e.g. `rulebook`).
   - Call `hd_subscribers(action: "register", id: "<name>", command: "...", args: [...], events: [...])` to register a new consumer trigger.
   - Call `hd_subscribers(action: "test", id: "<name>")` to deliver a synthetic test event and verify exit status.
