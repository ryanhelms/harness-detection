// Tiny zero-dependency consumer helper for reading ~/.config/harness-detection/ from any plugin or script.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolveSharedDetectionHome(env = process.env) {
  if (env.HARNESS_DETECTION_HOME) return path.resolve(env.HARNESS_DETECTION_HOME);
  if (env.XDG_CONFIG_HOME) return path.resolve(env.XDG_CONFIG_HOME, 'harness-detection');
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.config', 'harness-detection');
}

export function readHarnessRegistry(env = process.env) {
  const file = path.join(resolveSharedDetectionHome(env), 'registry.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function getDetectedHarnesses(env = process.env) {
  const reg = readHarnessRegistry(env);
  if (!reg || !Array.isArray(reg.detectedIds)) return null;
  return reg.detectedIds;
}

export function readWorkspaceHarnesses(repoRoot, env = process.env) {
  const hash = crypto.createHash('sha256').update(path.resolve(repoRoot), 'utf8').digest('hex').slice(0, 12);
  const file = path.join(resolveSharedDetectionHome(env), 'workspaces', `${hash}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
