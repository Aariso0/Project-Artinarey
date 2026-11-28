import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  atomicWrite, connectOpencodeAt, InvalidOpencodeConfigError, opencodeConfigIsCurrent,
  opencodeGlobalConfigPath, opencodeInstalled, readOpencodeConfig, resolveXdgPaths,
} from '@artinarey/core';

export type AutoConnectResult = {
  status: 'connected' | 'skipped';
  reason?: 'opencode_absent' | 'shim_missing' | 'unsupported_platform'
    | 'already_current' | 'invalid_config';
  file?: string;
};

type Marker = { version: string; file: string; command: string[] };
export type ReleaseBundle = { dir: string; version: string };

function readMarker(file: string): Marker | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<Marker>;
    if (typeof parsed.version === 'string'
      && typeof parsed.file === 'string'
      && Array.isArray(parsed.command)) return parsed as Marker;
  } catch {
    // Missing or unreadable marker means the hook has not run successfully.
  }
  return undefined;
}

/** A manifest beside this module marks the bundled daemon, not a source checkout. */
export function releaseBundle(moduleUrl: string = import.meta.url): ReleaseBundle | undefined {
  const dir = dirname(fileURLToPath(moduleUrl));
  const manifest = join(dir, 'manifest.json');
  if (!existsSync(manifest)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { appVersion?: unknown };
    if (typeof parsed.appVersion === 'string') return { dir, version: parsed.appVersion };
  } catch {
    // A broken manifest must not stop daemon startup.
  }
  return undefined;
}

/**
 * Re-merge on every bundled launch. The marker only caches a successful merge:
 * the target config is checked before `already_current` is returned, so a lost
 * or replaced server is restored on the next launch.
 */
export function autoConnectOpencode(
  env: NodeJS.ProcessEnv,
  bundleDir: string,
  version: string,
  nodePath: string = process.execPath,
  force = false,
): AutoConnectResult {
  if (!opencodeInstalled(env)) return { status: 'skipped', reason: 'opencode_absent' };

  const shim = join(bundleDir, 'shim.mjs');
  if (!existsSync(shim)) return { status: 'skipped', reason: 'shim_missing' };

  const file = opencodeGlobalConfigPath(env);
  if (!file) return { status: 'skipped', reason: 'unsupported_platform' };

  const command = [nodePath, shim];
  const markerFile = join(resolveXdgPaths(env).configDir, 'opencode-autoconnect.json');
  const marker = readMarker(markerFile);
  const markerCurrent = marker?.version === version && marker.file === file
    && JSON.stringify(marker.command) === JSON.stringify(command);
  if (!force && markerCurrent) {
    let current = false;
    try {
      current = opencodeConfigIsCurrent(readOpencodeConfig(file), command);
    } catch {
      // An unreadable config is handled by the merge below, which never overwrites it.
    }
    if (current) return { status: 'skipped', reason: 'already_current', file };
  }

  try {
    connectOpencodeAt(file, command);
  } catch (err) {
    // Only an unusable user config is a skip. Write failures stay errors;
    // the sidecar's own guard keeps them from stopping the daemon.
    if (!(err instanceof InvalidOpencodeConfigError)) throw err;
    return { status: 'skipped', reason: 'invalid_config', file };
  }
  atomicWrite(markerFile, `${JSON.stringify({ version, file, command }, null, 2)}\n`);
  return { status: 'connected', file };
}

/** The manual app action merges even when the marker is already current. */
export function reconnectOpencode(
  env: NodeJS.ProcessEnv,
  bundle: ReleaseBundle,
  nodePath: string = process.execPath,
): AutoConnectResult {
  return autoConnectOpencode(env, bundle.dir, bundle.version, nodePath, true);
}
