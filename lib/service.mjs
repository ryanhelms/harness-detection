// OS-native background watcher service definitions & install/uninstall helpers
// (macOS LaunchAgent plist and Linux systemd --user unit).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PLUGIN_ROOT,
  ensurePrivateDir,
  resolveDetectionHome,
  resolveHomeDir,
} from './paths.mjs';

export const LAUNCH_AGENT_LABEL = 'ai.helms.harness-detection';
export const SYSTEMD_UNIT_NAME = 'harness-detection.service';

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderLaunchAgentPlist({
  nodePath = process.execPath,
  entryScript = path.join(PLUGIN_ROOT, 'scripts', 'harness-detection.mjs'),
  detectionHome = resolveDetectionHome(),
  logFile = path.join(resolveDetectionHome(), 'watcher.log'),
} = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(LAUNCH_AGENT_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(entryScript)}</string>
    <string>watch</string>
    <string>run</string>
    <string>--mode</string>
    <string>launchd</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HARNESS_DETECTION_HOME</key>
    <string>${escapeXml(detectionHome)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logFile)}</string>
</dict>
</plist>
`;
}

export function renderSystemdUnit({
  nodePath = process.execPath,
  entryScript = path.join(PLUGIN_ROOT, 'scripts', 'harness-detection.mjs'),
  detectionHome = resolveDetectionHome(),
} = {}) {
  return `[Unit]
Description=Harness Detection Real-Time Filesystem Watcher
After=default.target

[Service]
Type=simple
Environment="HARNESS_DETECTION_HOME=${detectionHome}"
ExecStart="${nodePath}" "${entryScript}" watch run --mode systemd
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
}

export function getServiceDescriptor({ platform = process.platform, env = process.env } = {}) {
  const home = resolveHomeDir(env);
  const detHome = resolveDetectionHome(env);
  const entryScript = path.join(PLUGIN_ROOT, 'scripts', 'harness-detection.mjs');

  if (platform === 'darwin') {
    const file = path.join(home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
    return {
      platform,
      manager: 'launchd',
      label: LAUNCH_AGENT_LABEL,
      file,
      content: renderLaunchAgentPlist({
        nodePath: process.execPath,
        entryScript,
        detectionHome: detHome,
        logFile: path.join(detHome, 'watcher.log'),
      }),
    };
  }
  if (platform === 'linux') {
    const file = path.join(home, '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
    return {
      platform,
      manager: 'systemd-user',
      label: SYSTEMD_UNIT_NAME,
      file,
      content: renderSystemdUnit({
        nodePath: process.execPath,
        entryScript,
        detectionHome: detHome,
      }),
    };
  }
  return {
    platform,
    manager: 'unsupported',
    label: null,
    file: null,
    content: null,
  };
}

export function installWatcherService({
  dryRun = false,
  platform = process.platform,
  env = process.env,
} = {}) {
  const desc = getServiceDescriptor({ platform, env });
  if (desc.manager === 'unsupported') {
    return {
      ok: false,
      platform,
      error: `OS-native background watcher service is not yet supported on "${platform}". Use detached daemon mode (harness-detection watch start).`,
    };
  }
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      manager: desc.manager,
      label: desc.label,
      file: desc.file,
      content: desc.content,
    };
  }

  ensurePrivateDir(resolveDetectionHome(env));
  fs.mkdirSync(path.dirname(desc.file), { recursive: true });
  fs.writeFileSync(desc.file, desc.content, 'utf8');

  let activated = false;
  let commandOutput = '';
  if (desc.manager === 'launchd') {
    const uid = typeof os.userInfo === 'function' ? os.userInfo().uid : process.getuid?.();
    const domain = `gui/${uid}`;
    spawnSync('launchctl', ['bootout', domain, desc.file], { stdio: 'ignore', env });
    const res = spawnSync('launchctl', ['bootstrap', domain, desc.file], { encoding: 'utf8', env });
    activated = res.status === 0;
    commandOutput = `${res.stdout || ''}${res.stderr || ''}`.trim();
  } else if (desc.manager === 'systemd-user') {
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', env });
    const res = spawnSync('systemctl', ['--user', 'enable', '--now', SYSTEMD_UNIT_NAME], {
      encoding: 'utf8',
      env,
    });
    activated = res.status === 0;
    commandOutput = `${res.stdout || ''}${res.stderr || ''}`.trim();
  }

  return {
    ok: true,
    dryRun: false,
    manager: desc.manager,
    label: desc.label,
    file: desc.file,
    activated,
    commandOutput: commandOutput || null,
  };
}

export function uninstallWatcherService({
  dryRun = false,
  platform = process.platform,
  env = process.env,
} = {}) {
  const desc = getServiceDescriptor({ platform, env });
  if (desc.manager === 'unsupported') {
    return { ok: false, platform, error: `Unsupported platform "${platform}"` };
  }
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      manager: desc.manager,
      file: desc.file,
      exists: fs.existsSync(desc.file),
    };
  }

  if (desc.manager === 'launchd') {
    const uid = typeof os.userInfo === 'function' ? os.userInfo().uid : process.getuid?.();
    spawnSync('launchctl', ['bootout', `gui/${uid}`, desc.file], { stdio: 'ignore', env });
  } else if (desc.manager === 'systemd-user') {
    spawnSync('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT_NAME], { stdio: 'ignore', env });
  }
  const existed = fs.existsSync(desc.file);
  if (existed) fs.unlinkSync(desc.file);
  if (desc.manager === 'systemd-user') {
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', env });
  }

  return {
    ok: true,
    dryRun: false,
    manager: desc.manager,
    file: desc.file,
    removed: existed,
  };
}
