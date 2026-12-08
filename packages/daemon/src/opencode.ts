import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import {
  ArtinareyError, isProcessAlive, readServeState, writeServeState, type ServeState,
} from '@artinarey/core';
import { MODEL_KEY_ENV } from './model-wire.ts';

/**
 * One `opencode serve` per daemon, reached over REST with fetch and Basic auth
 * (fixed username `opencode`, password from OPENCODE_PASSWORD). No SDK: the
 * typed client's session.create() cannot pass `location.directory`, which is
 * required so one server can handle many worktrees. The server process is
 * detached; the registry, not OpenCode's session list, is the source of truth.
 */

export type HttpResponse = {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
};

export type OpencodeMessagePart = { type?: string; text?: string };

export type OpencodeMessage = {
  id: string;
  role: string;
  time?: { created?: number; completed?: number };
  parts?: OpencodeMessagePart[];
};

export type OpencodeSessionStatus = 'busy' | 'idle' | 'retry' | 'unknown';

export type FetchFn = (url: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}) => Promise<HttpResponse>;

export type SpawnedProcess = {
  pid?: number;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  unref?(): unknown;
};

export type SpawnFn = (
  command: string,
  args: string[],
  options: Record<string, unknown>,
) => SpawnedProcess;

export type OpencodeAdapterOptions = {
  stateFile: string;
  logDir: string;
  command?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchFn;
  spawnImpl?: SpawnFn;
  writeStateImpl?: (file: string, state: ServeState) => void;
  pickPort?: () => Promise<number>;
  password?: () => string;
  readyTimeoutMs?: number;
};

function authHeader(password: string): Record<string, string> {
  return { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` };
}

/** Every fetch gets a deadline, so a hung adapter cannot pin a daemon request. */
function deadlineSignal(timeoutMs: number): {
  signal: AbortSignal;
  abort(): void;
  clear(): void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    clear: () => clearTimeout(timer),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (!port) throw new ArtinareyError('STORE_OFFLINE', 'could not reserve a loopback port');
  return port;
}

export class OpencodeAdapter {
  private readonly stateFile: string;
  private readonly logDir: string;
  private readonly command: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: FetchFn;
  private readonly spawnImpl: SpawnFn;
  private readonly writeStateImpl: (file: string, state: ServeState) => void;
  private readonly pickPort: () => Promise<number>;
  private readonly password: () => string;
  private readonly readyTimeoutMs: number;
  private pendingServe?: Promise<ServeState>;

  constructor(options: OpencodeAdapterOptions) {
    this.stateFile = options.stateFile;
    this.logDir = options.logDir;
    this.command = options.command ?? 'opencode';
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? (fetch as FetchFn);
    this.spawnImpl = options.spawnImpl ?? (spawn as unknown as SpawnFn);
    this.writeStateImpl = options.writeStateImpl ?? writeServeState;
    this.pickPort = options.pickPort ?? freePort;
    this.password = options.password ?? (() => randomBytes(24).toString('hex'));
    this.readyTimeoutMs = options.readyTimeoutMs ?? 5000;
  }

  private base(state: ServeState): string {
    return `http://127.0.0.1:${state.port}`;
  }

  /** A caller-supplied signal shares the remaining readiness deadline. */
  async reachable(state: ServeState, signal?: AbortSignal): Promise<boolean> {
    if (!isProcessAlive(state.pid)) return false;
    const deadline = signal ? undefined : deadlineSignal(this.readyTimeoutMs);
    try {
      const response = await this.fetchImpl(`${this.base(state)}/api/info`, {
        headers: authHeader(state.password),
        signal: signal ?? deadline!.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      deadline?.clear();
    }
  }

  /** Concurrent callers share one start attempt instead of spawning rivals. */
  async ensureServe(): Promise<ServeState> {
    if (this.pendingServe) return this.pendingServe;
    const pending = this.startServe();
    this.pendingServe = pending;
    try {
      return await pending;
    } finally {
      if (this.pendingServe === pending) this.pendingServe = undefined;
    }
  }

  private launchFailure(message: string, pid?: number): ArtinareyError {
    if (pid) {
      try { process.kill(pid); } catch { /* it may already be gone */ }
    }
    return new ArtinareyError('STORE_OFFLINE', message);
  }

  private async startServe(): Promise<ServeState> {
    const existing = readServeState(this.stateFile);
    if (existing && await this.reachable(existing)) return existing;
    const port = await this.pickPort();
    const password = this.password();
    const log = join(this.logDir, 'opencode-serve.log');
    const logFd = openSync(log, 'a');
    const deadline = deadlineSignal(this.readyTimeoutMs);
    // The model key belongs to the adapter only; never pass it to `opencode serve`.
    const serveEnv: NodeJS.ProcessEnv = { ...this.env };
    delete serveEnv[MODEL_KEY_ENV];
    let child: SpawnedProcess | undefined;
    let childError: unknown;
    try {
      try {
        child = this.spawnImpl(this.command,
          ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
          {
            cwd: this.logDir,
            env: { ...serveEnv, OPENCODE_PASSWORD: password },
            stdio: ['ignore', logFd, logFd],
            detached: true,
          });
      } catch (err) {
        throw this.launchFailure(`opencode serve failed to spawn: ${errorMessage(err)}`);
      }
      // The child emits `error` asynchronously; without this listener Node exits.
      child.once('error', (arg: unknown) => {
        childError = arg ?? new Error('opencode serve emitted an error');
        deadline.abort();
      });
      if (childError) {
        throw this.launchFailure(`opencode serve failed to start: ${errorMessage(childError)}`, child.pid);
      }
      if (!child.pid) {
        throw this.launchFailure('opencode serve did not report a pid', child.pid);
      }
      const state: ServeState = {
        pid: child.pid, port, password, startedAt: new Date().toISOString(),
      };
      const until = Date.now() + this.readyTimeoutMs;
      let ready = false;
      while (Date.now() < until && !deadline.signal.aborted) {
        if (childError) {
          throw this.launchFailure(`opencode serve failed to start: ${errorMessage(childError)}`, child.pid);
        }
        if (await this.reachable(state, deadline.signal)) { ready = true; break; }
        if (childError) {
          throw this.launchFailure(`opencode serve failed to start: ${errorMessage(childError)}`, child.pid);
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(25, until - Date.now())));
      }
      if (childError) {
        throw this.launchFailure(`opencode serve failed to start: ${errorMessage(childError)}`, child.pid);
      }
      if (!ready) {
        throw this.launchFailure('opencode serve did not become ready', child.pid);
      }
      try {
        this.writeStateImpl(this.stateFile, state);
      } catch (err) {
        throw this.launchFailure(
          `opencode serve state could not be persisted: ${errorMessage(err)}`, child.pid);
      }
      child.unref?.();
      return state;
    } finally {
      // The child inherits its own descriptor after spawn; the parent closes its copy.
      closeSync(logFd);
      deadline.clear();
    }
  }

  private async request(
    state: ServeState,
    path: string,
    method: 'GET' | 'POST',
    body?: unknown,
  ): Promise<unknown> {
    const deadline = deadlineSignal(this.readyTimeoutMs);
    try {
      const response = await this.fetchImpl(`${this.base(state)}${path}`, {
        method,
        headers: { ...authHeader(state.password), 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: deadline.signal,
      });
      if (!response.ok) {
        throw new ArtinareyError('STORE_OFFLINE',
          `opencode ${method} ${path} failed with HTTP ${response.status}`);
      }
      const payload = await response.json();
      // Newer OpenCode servers wrap successful results in { data: ... }; older
      // ones return the result directly. Accept both shapes.
      if (payload && typeof payload === 'object' && 'data' in payload) {
        return (payload as { data: unknown }).data;
      }
      return payload;
    } catch (err) {
      if (err instanceof ArtinareyError) throw err;
      throw new ArtinareyError('STORE_OFFLINE',
        `opencode ${method} ${path} failed: ${errorMessage(err)}`);
    } finally {
      deadline.clear();
    }
  }

  /** The directory travels in the body; the SDK's create() has no such field. */
  async createSession(state: ServeState, directory: string): Promise<string> {
    const result = await this.request(state, '/api/session', 'POST', {
      location: { directory },
    }) as { id?: unknown };
    if (typeof result?.id !== 'string' || !result.id) {
      throw new ArtinareyError('STORE_OFFLINE', 'opencode did not return a session id');
    }
    return result.id;
  }

  async readMessages(state: ServeState, sessionId: string): Promise<OpencodeMessage[]> {
    const result = await this.request(
      state, `/api/session/${encodeURIComponent(sessionId)}/message`, 'GET',
    );
    if (!Array.isArray(result)) {
      throw new ArtinareyError('STORE_OFFLINE', 'opencode returned no message transcript');
    }
    return (result as Array<{
      info: Omit<OpencodeMessage, 'parts'>;
      parts?: OpencodeMessagePart[];
    }>).map((row) => ({ ...row.info, parts: row.parts }));
  }

  async readSessionStatus(state: ServeState, sessionId: string): Promise<OpencodeSessionStatus> {
    const result = await this.request(state, '/api/session/active', 'GET');
    if (!result || typeof result !== 'object' || Array.isArray(result)) return 'unknown';
    const active = (result as Record<string, unknown>)[sessionId];
    if (active === undefined) return 'idle';
    const type = (active as { type?: unknown }).type;
    return type === 'retry' ? 'retry' : 'busy';
  }

  /** Child sessions are the subagents; a busy child keeps the parent busy. */
  async readBusyChildren(state: ServeState, sessionId: string): Promise<string[]> {
    const result = await this.request(
      state, `/api/session?parentID=${encodeURIComponent(sessionId)}`, 'GET',
    );
    if (!Array.isArray(result)) {
      throw new ArtinareyError('STORE_OFFLINE', 'opencode returned no child session list');
    }
    if (result.length === 0) return [];
    const active = await this.request(state, '/api/session/active', 'GET');
    if (!active || typeof active !== 'object' || Array.isArray(active)) {
      throw new ArtinareyError('STORE_OFFLINE', 'opencode returned no activity map');
    }
    const activity = active as Record<string, { type?: unknown }>;
    return result
      .map((child) => String((child as { id?: unknown }).id ?? ''))
      .filter((id) => id !== '' && activity[id] !== undefined);
  }

  async sendPrompt(state: ServeState, sessionId: string, text: string, id?: string): Promise<void> {
    await this.request(state, `/api/session/${encodeURIComponent(sessionId)}/prompt`, 'POST', {
      ...(id ? { id } : {}), text,
    });
  }

  async interrupt(state: ServeState, sessionId: string): Promise<void> {
    await this.request(state, `/api/session/${encodeURIComponent(sessionId)}/interrupt`, 'POST', {});
  }

  /** Supervisor seam: resolve the persisted serve handle before interrupting. */
  async interruptSession(sessionId: string): Promise<void> {
    const state = readServeState(this.stateFile);
    if (!state) throw new ArtinareyError('STORE_OFFLINE', 'opencode serve is not running');
    await this.interrupt(state, sessionId);
  }

  /** Operator-only teardown of the shared server; daemon shutdown leaves it detached. */
  stopServe(): boolean {
    const state = readServeState(this.stateFile);
    if (!state) return false;
    try {
      process.kill(state.pid);
    } catch {
      // Already gone.
    }
    rmSync(this.stateFile, { force: true });
    return true;
  }
}
