import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { atomicWrite } from './store.ts';

/** Tools the Artinarey shim exposes. Kept here so CLI and release hook agree. */
export const OPENCODE_TOOLS = [
  'check_in', 'claim_persona', 'inbox', 'read_mail',
  'send_mail', 'mark_done', 'report', 'worktrees',
  'task_update', 'request_scope', 'assign_task', 'request_session', 'todo', 'update_todo',
] as const;

export type OpenCodePermission = { action: string; resource: string; effect: string };
export type OpenCodeConfig = Record<string, unknown> & {
  mcp?: { servers?: Record<string, unknown> };
  permissions?: OpenCodePermission[];
};

/** A user config that cannot be parsed is reported, never repaired by writing. */
export class InvalidOpencodeConfigError extends Error {
  public readonly code = 'invalid_config' as const;

  constructor(public readonly file: string) {
    super(`invalid OpenCode config: ${file}`);
    this.name = 'InvalidOpencodeConfigError';
  }
}

/** A missing file is an empty config; an unusable file is a typed error. */
export function readOpencodeConfig(file: string): OpenCodeConfig {
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new InvalidOpencodeConfigError(file);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidOpencodeConfigError(file);
  }
  return parsed as OpenCodeConfig;
}

/** The marker is only a cache: the target itself decides whether we can skip. */
export function opencodeConfigIsCurrent(config: OpenCodeConfig, command: string[]): boolean {
  const server = config.mcp?.servers?.artinarey;
  if (!server || typeof server !== 'object' || Array.isArray(server)) return false;
  const record = server as Record<string, unknown>;
  if (record.type !== 'local' || record.disabled !== false) return false;
  if (!Array.isArray(record.command) || record.command.length !== command.length) return false;
  if (!record.command.every((part, index) => part === command[index])) return false;

  const rules = Array.isArray(config.permissions) ? config.permissions : [];
  return OPENCODE_TOOLS.every((tool) => rules.some((rule) => rule
    && rule.action === `artinarey_${tool}` && rule.resource === '*' && rule.effect === 'allow'));
}

/** Merge without clobbering unrelated config; safe to call on every launch. */
export function mergeOpencodeConfig(
  config: OpenCodeConfig,
  command: string[],
): OpenCodeConfig {
  const ours = new Set(OPENCODE_TOOLS.map((tool) => `artinarey_${tool}`));
  const existingRules = Array.isArray(config.permissions) ? config.permissions : [];
  return {
    ...config,
    mcp: {
      ...config.mcp,
      servers: {
        ...config.mcp?.servers,
        artinarey: { type: 'local', command, disabled: false },
      },
    },
    permissions: [
      ...existingRules.filter((rule) => rule && !ours.has(rule.action)),
      ...OPENCODE_TOOLS.map((tool) => ({
        action: `artinarey_${tool}`, resource: '*', effect: 'allow',
      })),
    ],
  };
}

/** Read, merge and atomically write an OpenCode config file. */
export function connectOpencodeAt(file: string, command: string[]): OpenCodeConfig {
  const exists = existsSync(file);
  // Global configs may hold credentials: never widen an existing file's mode,
  // and create new ones readable only by their owner.
  const mode = exists ? statSync(file).mode & 0o777 : 0o600;
  const merged = mergeOpencodeConfig(readOpencodeConfig(file), command);
  atomicWrite(file, `${JSON.stringify(merged, null, 2)}\n`, mode);
  return merged;
}

function absolute(value: string | undefined): string | undefined {
  return value && isAbsolute(value) ? value : undefined;
}

// OpenCode resolves its config through xdg-basedir, which uses os.homedir()
// when HOME is unset; on Windows that honours USERPROFILE.
function homeDirectory(env: NodeJS.ProcessEnv): string | undefined {
  return absolute(env.HOME) ?? absolute(os.homedir());
}

/** Where a released app should write the global OpenCode config. */
export function opencodeGlobalConfigPath(env: NodeJS.ProcessEnv): string | undefined {
  const home = homeDirectory(env);
  const preferred = absolute(env.XDG_CONFIG_HOME)
    ? join(env.XDG_CONFIG_HOME as string, 'opencode', 'opencode.json')
    : home ? join(home, '.config', 'opencode', 'opencode.json') : undefined;
  if (!preferred) return undefined;

  const legacy = home ? join(home, '.opencode.json') : undefined;
  if (legacy && existsSync(legacy) && !existsSync(preferred)) return legacy;
  return preferred;
}

function existsOnPath(env: NodeJS.ProcessEnv): boolean {
  const names = process.platform === 'win32'
    ? ['opencode.exe', 'opencode.cmd', 'opencode.bat', 'opencode']
    : ['opencode'];
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      try {
        const candidate = join(dir, name);
        if (statSync(candidate).isFile()) return true;
      } catch {
        // Not present in this PATH entry.
      }
    }
  }
  return false;
}

/** OpenCode is installed if its binary is reachable or it has a config dir. */
export function opencodeInstalled(env: NodeJS.ProcessEnv): boolean {
  if (existsOnPath(env)) return true;
  const home = homeDirectory(env);
  const candidates = [
    absolute(env.XDG_CONFIG_HOME) && join(env.XDG_CONFIG_HOME as string, 'opencode'),
    home && join(home, '.config', 'opencode'),
    home && join(home, '.opencode.json'),
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.some((candidate) => existsSync(candidate));
}
