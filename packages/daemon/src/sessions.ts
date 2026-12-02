import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import {
  approvalFingerprint, appendSession, ArtinareyError, assertScopeAvailable, buildFirstPrompt,
  claimPersona, claimShared, createApproval, createTask, DEFAULT_SHARED_FILES, endSession,
  getAutoApprove, isProcessAlive,
  newId, pendingApproval, readApprovals, readPersona, readRoleCard, readSessions, readTasks,
  readTodo, rehomePersona, releasePersona, releaseShared, resolveApproval, resolveIdentity,
  riskyReasons, rollbackFailedClaim, sessionLogFile, setAutoApprove, sharedOwners, updateTask,
  type Approval, type ApprovalKind,
  type ArtinareyErrorCode, type Identity,
  type Registry, type SessionSummary, type Task, type XdgPaths,
} from '@artinarey/core';
import type { OpencodeMessage, OpencodeSessionStatus } from './opencode.ts';

/**
 * The daemon is the only component that launches processes. The senior dev
 * requests a session through a tool; every spawn check (lease, worktree, cap,
 * pending work, approval) happens here, never in an agent. Supervisor state is
 * derived from the registry plus append-only files, so a daemon restart can
 * re-adopt live sessions and mark dead ones failed.
 */

export type SpawnRequest = {
  role?: string;
  persona_id?: string;
  task_id: string;
  vendor?: string;
  worktree_id?: string;
  /** User Chat message, delivered with the first prompt of a new session. */
  user_message?: string;
};

export type SpawnResult =
  | { ok: true; session: SessionSummary; vendorSessionId: string; message: string }
  | { ok: false; code: ArtinareyErrorCode; approvalId?: string; message: string; pending?: true };

export type ChatStatus = { sessionId: string | null; thinking: boolean };

export type PermissionRequest = {
  projectId: string;
  worktreeId: string;
  sessionId: string;
  action?: string;
  resources?: string[];
  command?: string;
};

export type PermissionDecision = {
  effect: 'allow' | 'ask' | 'deny';
  message?: string;
  approvalId?: string;
};

type ServeState = { pid: number; port: number; password: string; startedAt: string };

/** The subset of OpencodeAdapter the supervisor needs; lets tests inject a fake. */
export type SessionAdapter = {
  ensureServe(): Promise<ServeState>;
  createSession(state: ServeState, directory: string): Promise<string>;
  sendPrompt(state: ServeState, sessionId: string, text: string, id?: string): Promise<void>;
  readMessages(state: ServeState, sessionId: string): Promise<OpencodeMessage[]>;
  readSessionStatus(state: ServeState, sessionId: string): Promise<OpencodeSessionStatus>;
  interrupt(state: ServeState, sessionId: string): Promise<void>;
  interruptSession(sessionId: string): Promise<void>;
};

export type Notifier = (message: string) => void;
export type TimerApi = {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

export type SupervisorOptions = {
  registry: Registry;
  paths: XdgPaths;
  adapter: SessionAdapter;
  rolesDir: string;
  spawnCap?: number;
  notifier?: Notifier;
  timers?: TimerApi;
  /** Test seam: the Chat lease claim is injected like the vendor adapter. */
  claimShared?: typeof claimShared;
  /** Test seam: one project-state read per terminal reconciliation pass. */
  readChatState?: typeof readChatSettlementState;
};

/** Test seam: the async error listener must exist before unref, or ENOENT kills the daemon. */
export function spawnNotifier(message: string): ChildProcess {
  const child = spawn('/usr/bin/notify-send', ['Artinarey', message], {
    stdio: 'ignore', detached: true,
  });
  child.on('error', () => {
    // A missing desktop notifier must never block an agent or an approval.
  });
  child.unref();
  return child;
}

export const defaultNotifier: Notifier = (message) => {
  try {
    spawnNotifier(message);
  } catch {
    // Synchronous spawn failures are equally non-fatal.
  }
};

const defaultTimers: TimerApi = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

function fail(code: ArtinareyErrorCode, message: string, approvalId?: string): SpawnResult {
  return { ok: false, code, message, ...(approvalId ? { approvalId } : {}) };
}

/** A user Chat held by an approval keeps the text; it is not a failed delivery. */
function pendingApprovalResult(
  code: ArtinareyErrorCode,
  message: string,
  approvalId: string,
): SpawnResult {
  return { ok: false, pending: true, code, message, approvalId };
}

/** One consistent view of the journals a Chat settlement pass needs. */
export type ChatSettlementState = {
  approvals: Approval[];
  sessions: SessionSummary[];
  tasks: Task[];
  owners: Map<string, string>;
};

export function readChatSettlementState(
  storeDir: string,
  summaryFile: string,
): ChatSettlementState {
  return {
    approvals: readApprovals(storeDir),
    sessions: readSessions(summaryFile),
    tasks: readTasks(storeDir),
    owners: sharedOwners(storeDir),
  };
}

function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export class SessionSupervisor {
  private readonly registry: Registry;
  private readonly paths: XdgPaths;
  private readonly adapter: SessionAdapter;
  private readonly rolesDir: string;
  private readonly spawnCap: number;
  private readonly notify: Notifier;
  private readonly timers: TimerApi;
  private readonly claimShared: typeof claimShared;
  private readonly readChatState: typeof readChatSettlementState;
  private readonly reminders = new Map<string, unknown[]>();
  /** In-flight launches reserve capacity and persona ownership before any await. */
  private readonly reservedByProject = new Map<string, number>();
  private readonly reservedPersonas = new Set<string>();
  /** Persona reservations kept after an unconfirmed vendor cleanup stay owned by the session. */
  private readonly heldBySession = new Map<string, string>();
  /** Chat tasks whose vendor execution may still be live; settled after a confirmed stop. */
  private readonly activeChatTasks = new Set<string>();
  private readonly chatSettlementRetries = new Set<string>();
  /** Projects whose startup settlement could not read their journals. */
  private readonly startupRetries = new Set<string>();

  constructor(options: SupervisorOptions) {
    this.registry = options.registry;
    this.paths = options.paths;
    this.adapter = options.adapter;
    this.rolesDir = options.rolesDir;
    this.spawnCap = options.spawnCap ?? 3;
    this.notify = options.notifier ?? defaultNotifier;
    this.timers = options.timers ?? defaultTimers;
    this.claimShared = options.claimShared ?? claimShared;
    this.readChatState = options.readChatState ?? readChatSettlementState;
  }

  private storeOf(projectId: string): string {
    const project = this.registry.projects.get(projectId);
    if (!project) throw new ArtinareyError('NOT_FOUND', `unknown project: ${projectId}`);
    return project.storeDir;
  }

  private summaryFile(projectId: string): string {
    return sessionLogFile(this.paths.cacheRoot, projectId);
  }

  private reserve(projectId: string, personaId: string): void {
    this.reservedByProject.set(projectId, (this.reservedByProject.get(projectId) ?? 0) + 1);
    this.reservedPersonas.add(personaId);
  }

  private dropCapacity(projectId: string): void {
    const remaining = (this.reservedByProject.get(projectId) ?? 0) - 1;
    if (remaining > 0) this.reservedByProject.set(projectId, remaining);
    else this.reservedByProject.delete(projectId);
  }

  private dropPersona(personaId: string): void {
    this.reservedPersonas.delete(personaId);
  }

  private settleChatTask(storeDir: string, projectId: string, taskId: string | undefined): void {
    this.settleChatTaskFrom(storeDir, projectId, taskId);
  }

  /** A Chat lease stays open only while an approval or a live session still owns the task. */
  private settleChatTaskFrom(
    storeDir: string,
    projectId: string,
    taskId: string | undefined,
    state?: ChatSettlementState,
  ): void {
    if (!taskId || this.activeChatTasks.has(taskId)) return;
    try {
      const approvals = state?.approvals ?? readApprovals(storeDir);
      const sessions = state?.sessions ?? readSessions(this.summaryFile(projectId));
      const tasks = state?.tasks ?? readTasks(storeDir);
      const ownedByApproval = approvals.some((approval) => approval.status === 'pending'
        && approval.payload?.task_id === taskId);
      if (ownedByApproval) return;
      const live = sessions.some((session) => session.status === 'running'
        && session.chatTaskId === taskId);
      if (live) return;
      const task = tasks.find((row) => row.id === taskId);
      if (!task) return;
      if (task.status !== 'done') {
        // Read the lease journal only after the status update: an unavailable
        // lease store must not prevent the task from being marked done.
        updateTask(storeDir, taskId, { status: 'done' });
        if (state) {
          const index = state.tasks.findIndex((row) => row.id === taskId);
          if (index >= 0) state.tasks[index] = { ...task, status: 'done' };
        }
      } else {
        const owners = state?.owners ?? sharedOwners(storeDir);
        if (![...owners.values()].includes(taskId)) return;
      }
      releaseShared(storeDir, taskId);
      if (state) {
        for (const [file, owner] of state.owners) {
          if (owner === taskId) state.owners.delete(file);
        }
      }
    } catch (err) {
      if (!this.chatSettlementRetries.has(taskId)) {
        this.chatSettlementRetries.add(taskId);
        const handle = this.timers.set(() => {
          this.chatSettlementRetries.delete(taskId);
          try {
            this.settleChatTask(this.storeOf(projectId), projectId, taskId);
          } catch {
            // Settlement has queued another attempt; the original caller saw the failure.
          }
        }, 5_000);
        if (this.timers === defaultTimers) (handle as NodeJS.Timeout).unref();
      }
      throw err;
    }
  }

  /** Terminal rows are not adopted; retry any Chat lease they still own after a restart. */
  private retryTerminalChatTasks(projectId: string): void {
    const storeDir = this.storeOf(projectId);
    const state = this.readChatState(storeDir, this.summaryFile(projectId));
    const seen = new Set<string>();
    for (const session of state.sessions) {
      if (session.status === 'running' || !session.chatTaskId) continue;
      if (seen.has(session.chatTaskId)) continue;
      seen.add(session.chatTaskId);
      this.settleChatTaskFrom(storeDir, projectId, session.chatTaskId, state);
    }
  }

  /** A resolved user Chat approval can outlive the daemon before it settles. */
  private settleResolvedApprovalChatTasks(projectId: string): void {
    const storeDir = this.storeOf(projectId);
    for (const approval of readApprovals(storeDir)) {
      if (approval.status === 'pending') continue;
      const payload = approval.payload;
      if (payload?.user_authorized !== true) continue;
      const taskId = payload.task_id;
      if (typeof taskId !== 'string') continue;
      try {
        this.settleChatTask(storeDir, projectId, taskId);
      } catch {
        // Settlement has queued another attempt; startup continues with other tasks.
      }
    }
  }

  private boundWorktree(personaId: string): { id: string; path: string } | undefined {
    for (const project of this.registry.projects.list()) {
      for (const worktree of this.registry.worktrees.list(project.id)) {
        if (this.registry.bindings.forWorktree(worktree.id)?.id === personaId) {
          return { id: worktree.id, path: worktree.path };
        }
      }
    }
    return undefined;
  }

  /** Dead handles are failed once at startup; live ones keep their registry session. */
  adopt(): void {
    for (const project of this.registry.projects.list()) {
      try {
        this.adoptProject(project.id, project.storeDir);
      } catch {
        // One project's unreadable journal must not stop the others; retry it later.
        this.scheduleStartupRetry(project.id);
      }
    }
  }

  private adoptProject(projectId: string, storeDir: string): void {
    const file = this.summaryFile(projectId);
    const summaries = readSessions(file);
    for (const session of summaries) {
      if (session.status !== 'running') continue;
      if (isProcessAlive(session.pid)) continue;
      endSession(file, session.id, 'failed');
      this.registry.sessions.end(session.id, new Date().toISOString());
      try {
        this.settleChatTask(storeDir, projectId, session.chatTaskId);
      } catch {
        // settleChatTask has queued this task's own retry.
      }
    }
    // Only load settlement state when a terminal Chat summary actually needs it.
    if (summaries.some((session) => session.status !== 'running' && session.chatTaskId)) {
      try {
        this.retryTerminalChatTasks(projectId);
      } catch {
        this.scheduleStartupRetry(projectId);
      }
    }
    try {
      this.settleResolvedApprovalChatTasks(projectId);
    } catch {
      this.scheduleStartupRetry(projectId);
    }
  }

  /** Retry a whole project's startup recovery when its journals were unavailable. */
  private scheduleStartupRetry(projectId: string): void {
    if (this.startupRetries.has(projectId)) return;
    this.startupRetries.add(projectId);
    const handle = this.timers.set(() => {
      this.startupRetries.delete(projectId);
      const project = this.registry.projects.list().find((row) => row.id === projectId);
      if (!project) return;
      try {
        this.adoptProject(projectId, project.storeDir);
      } catch {
        this.scheduleStartupRetry(projectId);
      }
    }, 5_000);
    if (this.timers === defaultTimers) (handle as NodeJS.Timeout).unref();
  }

  sessions(projectId: string): SessionSummary[] {
    const file = this.summaryFile(projectId);
    const summaries = readSessions(file);
    const ended = new Set(this.registry.sessions.list(projectId)
      .filter((session) => session.endedAt).map((session) => session.id));
    let reconciled = false;
    for (const summary of summaries) {
      // Only a registry-ended session is authoritative; no agent-exit guess here.
      if (summary.status === 'running' && ended.has(summary.id)) {
        endSession(file, summary.id, 'failed');
        reconciled = true;
        try {
          this.settleChatTask(this.storeOf(projectId), projectId, summary.chatTaskId);
        } catch {
          // This row's lease is queued for retry; it must not fail a caller
          // checking its own newly delivered session.
        }
      }
    }
    try {
      this.retryTerminalChatTasks(projectId);
    } catch {
      // settleChatTask queued a retry; a terminal row stays eligible on the next recovery.
    }
    return reconciled ? readSessions(file) : summaries;
  }

  liveCount(projectId: string): number {
    return this.registry.sessions.list(projectId).filter((session) => !session.endedAt).length
      + (this.reservedByProject.get(projectId) ?? 0);
  }

  approvals(projectId?: string): Approval[] {
    const projects = projectId
      ? this.registry.projects.list().filter((p) => p.id === projectId)
      : this.registry.projects.list();
    return projects.flatMap((p) => readApprovals(p.storeDir));
  }

  /** Approval decisions are user actions; the CLI is the only caller. */
  async approve(
    id: string,
    decision: 'approved' | 'rejected',
    by = 'user',
  ): Promise<{ approval: Approval; spawn?: SpawnResult }> {
    const approval = this.approvals().find((a) => a.id === id);
    if (!approval) throw new ArtinareyError('NOT_FOUND', `unknown approval: ${id}`);
    const wasPending = approval.status === 'pending';
    let auditError: unknown;
    let resolved: Approval;
    try {
      resolved = resolveApproval(this.storeOf(approval.projectId), id, decision, by);
    } catch (err) {
      // The decision is committed before its audit append. If the append failed,
      // settle the Chat task but keep the audit failure visible to the caller.
      const committed = this.approvals().find((a) => a.id === id);
      if (!wasPending || !committed || committed.status !== decision
          || committed.resolvedBy !== by) throw err;
      auditError = err;
      resolved = committed;
    }
    for (const handle of this.reminders.get(id) ?? []) this.timers.clear(handle);
    this.reminders.delete(id);
    const result: { approval: Approval; spawn?: SpawnResult } = { approval: resolved };
    const chatTaskId = resolved.payload?.user_authorized === true
      && typeof resolved.payload.task_id === 'string' ? resolved.payload.task_id : undefined;
    if (decision === 'approved' && resolved.kind === 'spawn_cap' && resolved.payload) {
      try {
        const caller = this.callerFromPayload(resolved);
        result.spawn = await this.requestSession(caller, resolved.payload as unknown as SpawnRequest,
          { approved: true, userAuthorized: resolved.payload.user_authorized === true });
      } catch (err) {
        // A lost approving context cannot resume the launch; its Chat lease must not linger.
        result.spawn = fail('STORE_OFFLINE',
          `approval resume failed: ${(err as Error).message ?? String(err)}`);
      }
      if (chatTaskId && result.spawn.ok !== true && !result.spawn.approvalId) {
        this.settleChatTask(this.storeOf(approval.projectId), approval.projectId, chatTaskId);
      }
    } else if (chatTaskId) {
      // No spawn was resumed: close the user's Chat task and release its lease.
      // A conflict approval does not override the worktree or pending-work rule.
      this.settleChatTask(this.storeOf(approval.projectId), approval.projectId, chatTaskId);
    }
    if (auditError !== undefined) throw auditError;
    return result;
  }

  private callerFromPayload(approval: Approval): Identity {
    const payload = approval.payload ?? {};
    const worktreeId = String(payload.caller_worktree_id ?? '');
    const worktree = this.registry.worktrees.list(approval.projectId)
      .find((wt) => wt.id === worktreeId);
    if (payload.user_authorized === true) {
      // A user-approved Chat spawn has no agent caller to restore.
      if (!worktree) {
        throw new ArtinareyError('NOT_FOUND', 'the approving worktree no longer exists');
      }
      return {
        projectId: approval.projectId,
        worktreeId: worktree.id,
        markerDir: worktree.path,
        storeDir: this.storeOf(approval.projectId),
        personaId: undefined,
        role: 'user',
      };
    }
    const personaId = String(payload.caller_persona_id ?? '');
    const persona = this.registry.personas.get(personaId);
    if (!persona || !worktree) {
      throw new ArtinareyError('NOT_FOUND', 'the approving session context no longer exists');
    }
    return {
      projectId: approval.projectId,
      worktreeId: worktree.id,
      markerDir: worktree.path,
      storeDir: this.storeOf(approval.projectId),
      personaId: persona.id,
      role: persona.role,
    };
  }

  toggle(worktreeId: string, enabled: boolean): void {
    let found = false;
    for (const project of this.registry.projects.list()) {
      if (this.registry.worktrees.list(project.id).some((wt) => wt.id === worktreeId)) {
        setAutoApprove(this.registry, worktreeId, enabled);
        found = true;
        break;
      }
    }
    if (!found) throw new ArtinareyError('NOT_FOUND', `unknown worktree: ${worktreeId}`);
  }

  isAutoApprove(worktreeId: string): boolean {
    return getAutoApprove(this.registry, worktreeId);
  }

  /** The shim/plugin hook asks the daemon for the decision and audit trail. */
  evaluatePermission(input: PermissionRequest): PermissionDecision {
    const worktree = this.registry.worktrees.list(input.projectId)
      .find((wt) => wt.id === input.worktreeId);
    if (!worktree) return { effect: 'deny', message: 'unknown worktree for this session' };
    const root = resolve(worktree.path);
    const resources = input.resources ?? [];
    const outside = resources.filter((resource) => {
      const target = resolve(isAbsolute(resource) ? resource : join(root, resource));
      return !inside(root, target);
    });
    const reasons = riskyReasons(input.command ?? '', worktree.path);
    if (outside.length > 0) reasons.push(`outside worktree: ${outside.join(', ')}`);
    if (reasons.length === 0) return { effect: 'allow' };
    if (this.isAutoApprove(worktree.id)
        && !reasons.some((reason) => reason.includes('outside worktree'))) {
      return { effect: 'allow' };
    }
    const storeDir = this.storeOf(input.projectId);
    const fingerprint = approvalFingerprint({
      projectId: input.projectId,
      worktreeId: worktree.id,
      action: input.action,
      resources,
      command: input.command,
      sessionId: input.sessionId,
    });
    const key = { projectId: input.projectId, kind: 'risky_call' as ApprovalKind,
      worktreeId: worktree.id, fingerprint };
    const existing = pendingApproval(storeDir, key);
    const summary = `${worktree.path} [sessionId=${input.sessionId} action=${input.action ?? ''} resources=${JSON.stringify(resources)} command=${input.command ?? ''}]: ${reasons.join('; ')}`;
    const approval = existing ?? createApproval(storeDir, {
      ...key,
      id: newId(),
      summary,
      payload: {
        action: input.action ?? '',
        resources: [...resources],
        command: input.command ?? '',
        sessionId: input.sessionId,
      },
    });
    if (!existing) this.schedule(approval.id, summary);
    return {
      effect: 'ask',
      approvalId: approval.id,
      message: `Waiting for user approval ${approval.id}: ${reasons.join('; ')}`,
    };
  }

  private schedule(id: string, summary: string): void {
    this.notify(`Approval needed: ${summary} (artinarey approve ${id})`);
    const handles = [5 * 60_000, 15 * 60_000].map((ms) => this.timers.set(() => {
      const stillPending = this.approvals().some((a) => a.id === id && a.status === 'pending');
      if (stillPending) this.notify(`Approval still waiting: ${id} — ${summary}`);
    }, ms));
    this.reminders.set(id, handles);
  }

  /** Escalate a blocked spawn to the user; agents cannot self-approve. */
  private blockingApproval(
    input: SpawnRequest,
    caller: Identity,
    kind: 'active_worktree' | 'pending_work',
    summary: string,
    userAuthorized: boolean,
  ): SpawnResult {
    const storeDir = this.storeOf(caller.projectId);
    const key = { projectId: caller.projectId, kind, worktreeId: input.worktree_id ?? null };
    const existing = pendingApproval(storeDir, key);
    const approval = existing ?? createApproval(storeDir, {
      ...key,
      id: newId(),
      personaId: input.persona_id ?? input.role ?? null,
      summary,
      payload: { ...input, caller_persona_id: userAuthorized ? null : caller.personaId,
        caller_worktree_id: caller.worktreeId, user_authorized: userAuthorized },
    });
    if (!existing) this.schedule(approval.id, summary);
    return fail('NEEDS_CONFIRMATION',
      `Only the user may approve this session (approval ${approval.id}): ${summary}`, approval.id);
  }

  private latestChatSession(projectId: string, personaId: string): SessionSummary | undefined {
    return this.sessions(projectId)
      .filter((session) => session.personaId === personaId && session.status === 'running')
      .at(-1);
  }

  async readChatMessages(projectId: string, personaId: string): Promise<OpencodeMessage[]> {
    const session = this.latestChatSession(projectId, personaId);
    if (!session?.vendorSessionId) return [];
    const state = await this.adapter.ensureServe();
    return this.adapter.readMessages(state, session.vendorSessionId);
  }

  async readChatStatus(projectId: string, personaId: string): Promise<ChatStatus> {
    const session = this.latestChatSession(projectId, personaId);
    if (!session) return { sessionId: null, thinking: false };
    if (!session.vendorSessionId) return { sessionId: session.id, thinking: false };
    const state = await this.adapter.ensureServe();
    const vendorStatus = await this.adapter.readSessionStatus(state, session.vendorSessionId);
    return { sessionId: session.id, thinking: vendorStatus === 'busy' || vendorStatus === 'retry' };
  }

  /**
   * User-authorized Chat entry: launch the persona in its home worktree through
   * the same spawn path, with a worktree-wide lease carrying the user's message.
   */
  async startForUser(
    projectId: string,
    personaId: string,
    message: string,
    preferredWorktreeId?: string,
  ): Promise<SpawnResult> {
    const storeDir = this.storeOf(projectId);
    const persona = this.registry.personas.get(personaId);
    if (!persona || persona.projectId !== projectId) {
      return fail('NOT_FOUND', `unknown persona: ${personaId}`);
    }
    const worktrees = this.registry.worktrees.list(projectId);
    if (preferredWorktreeId) {
      if (!worktrees.some((wt) => wt.id === preferredWorktreeId)) {
        return fail('NOT_FOUND', `unknown worktree: ${preferredWorktreeId}`);
      }
      const rehomed = rehomePersona(this.registry, storeDir, personaId, preferredWorktreeId);
      if (!rehomed.ok) return fail(rehomed.code, rehomed.message);
    }
    let home = readPersona(storeDir, personaId).home_worktree_id;
    if (!home) {
      // A persona created in the window has no home yet. Give its first Chat a
      // worktree that is both unbound and free of another persona's pending work.
      const free = worktrees.find((wt) => !this.registry.bindings.forWorktree(wt.id)
        && !readTasks(storeDir).some((task) => task.worktreeId === wt.id && task.status !== 'done'));
      if (!free) return fail('NOT_FOUND', `no free worktree for ${persona.role}'s first Chat`);
      const rehomed = rehomePersona(this.registry, storeDir, personaId, free.id);
      if (!rehomed.ok) return fail(rehomed.code, rehomed.message);
      home = free.id;
    }
    const worktree = worktrees.find((wt) => wt.id === home);
    if (!worktree) return fail('NOT_FOUND', 'the persona home worktree is not registered');
    // Chat is a user action: an occupied home worktree is a refusal, not a
    // pending approval for the user to grant to themselves.
    const occupied = this.registry.bindings.forWorktree(worktree.id);
    if (occupied && occupied.id !== personaId) {
      return fail('DIRECTORY_BUSY',
        `${worktree.path} is bound to ${occupied.role}; stop or release it first`);
    }

    const caller: Identity = {
      projectId, worktreeId: worktree.id, markerDir: worktree.path,
      storeDir, personaId: undefined, role: 'user',
    };
    const taskId = newId();
    const scope = ['**/*'];
    try {
      assertScopeAvailable(storeDir, scope, undefined, worktree.id);
      createTask(storeDir, {
        id: taskId, projectId, title: `Chat with ${persona.role}`, scope,
        assignee: persona.role, status: 'in_progress', worktreeId: worktree.id,
        branch: worktree.branch, createdAt: new Date().toISOString(),
      });
      // A whole-tree glob matches no exact shared file in claimShared. Claim the
      // real project-wide shared files explicitly so another Chat worktree is
      // serialised by the lease journal, not just by same-worktree task overlap.
      this.claimShared(storeDir, taskId, DEFAULT_SHARED_FILES);
    } catch (err) {
      // A task created before a failed claim must not block every later Chat.
      try { this.settleChatTask(storeDir, projectId, taskId); } catch { /* keep the original error */ }
      const e = err as { code?: ArtinareyErrorCode; message?: string };
      return fail(e.code ?? 'LEASE_OVERLAP', e.message ?? 'scope overlaps a lease');
    }

    let result: SpawnResult;
    try {
      result = await this.requestSession(caller, {
        persona_id: personaId, task_id: taskId, worktree_id: worktree.id, user_message: message,
      }, { userAuthorized: true });
    } catch (err) {
      // A launch that rejects before it creates a session still owns its Chat
      // task. Keep the original failure while releasing that lease.
      try { this.settleChatTask(storeDir, projectId, taskId); } catch { /* original error wins */ }
      throw err;
    }
    if (!result.ok && !result.approvalId) {
      // Nothing launched: settle unless an approval or a live vendor session owns the task.
      this.settleChatTask(storeDir, projectId, taskId);
    }
    return result;
  }

  async restartForUser(
    projectId: string,
    personaId: string,
    message: string,
    worktreeId: string | null,
    confirmed: boolean,
  ): Promise<SpawnResult> {
    const session = this.latestChatSession(projectId, personaId);
    if (!session) return this.startForUser(projectId, personaId, message, worktreeId ?? undefined);
    if (worktreeId && worktreeId !== session.worktreeId) {
      return fail('INVALID_INPUT', 'restart must use the latest session worktree');
    }
    let status: OpencodeSessionStatus = 'idle';
    if (session.vendorSessionId) {
      try {
        const state = await this.adapter.ensureServe();
        status = await this.adapter.readSessionStatus(state, session.vendorSessionId);
      } catch {
        status = 'idle';
      }
    }
    if ((status === 'busy' || status === 'retry') && !confirmed) {
      return fail('NEEDS_CONFIRMATION', `session ${session.id} is ${status}; confirm restart`);
    }
    const stopped = await this.stopSession(session.id);
    if (!stopped) return fail('STORE_OFFLINE', `could not stop session ${session.id}`);
    return this.startForUser(projectId, personaId, message, session.worktreeId);
  }

  async requestSession(
    caller: Identity,
    input: SpawnRequest,
    options: { approved?: boolean; userAuthorized?: boolean } = {},
  ): Promise<SpawnResult> {
    // The GUI is a separate user-authorized door; it never impersonates a persona.
    if (!options.userAuthorized && caller.role !== 'senior-dev') {
      return fail('FORBIDDEN_ROLE', 'only the senior dev may request sessions');
    }
    const storeDir = this.storeOf(caller.projectId);
    const task = readTasks(storeDir).find((t) => t.id === input.task_id);
    if (!task) return fail('NOT_FOUND', `no task with id ${input.task_id}`);
    if (task.status === 'done' || task.scope.length === 0) {
      return fail('INVALID_INPUT', 'task has no active lease');
    }
    const chatTaskId = options.userAuthorized ? input.task_id : undefined;
    const worktrees = this.registry.worktrees.list(caller.projectId);
    const worktree = (input.worktree_id
      ? worktrees.find((wt) => wt.id === input.worktree_id)
      : worktrees.find((wt) => wt.id === task.worktreeId)
        ?? worktrees.find((wt) => wt.branch === task.branch)
        ?? worktrees.find((wt) => wt.id === caller.worktreeId));
    if (!worktree) return fail('NOT_FOUND', 'task has no registered worktree');
    if (input.worktree_id) {
      if (task.worktreeId && worktree.id !== task.worktreeId) {
        return fail('INVALID_INPUT', 'explicit worktree does not match the task lease');
      }
      if (!task.worktreeId && task.branch && worktree.branch !== task.branch) {
        return fail('INVALID_INPUT', 'explicit worktree does not match the task branch');
      }
    }
    updateTask(storeDir, task.id, { worktreeId: worktree.id });

    const personas = this.registry.personas.list(caller.projectId);
    const persona = (input.persona_id
      ? personas.find((p) => p.id === input.persona_id)
      : personas.find((p) => p.role === input.role));
    if (!persona) return fail('NOT_FOUND', `unknown persona: ${input.persona_id ?? input.role}`);

    const bound = this.registry.bindings.forWorktree(worktree.id);
    if (bound && bound.id !== persona.id) {
      return this.blockingApproval(input, caller, 'active_worktree',
        `${worktree.path} is active as ${bound.role}; stop or release it first`,
        Boolean(options.userAuthorized));
    }
    const pending = readTasks(storeDir).some((t) => t.worktreeId === worktree.id
      && t.status !== 'done' && t.assignee !== persona.role);
    if (pending) {
      return this.blockingApproval(input, caller, 'pending_work',
        `${worktree.path} has pending work for another persona`, Boolean(options.userAuthorized));
    }
    const liveElsewhere = this.registry.sessions.list(caller.projectId)
      .some((session) => !session.endedAt && session.personaId === persona.id)
      || this.reservedPersonas.has(persona.id);
    if (liveElsewhere) return fail('DIRECTORY_BUSY', `${persona.role} already has a live session`);

    if (!options.approved && this.liveCount(caller.projectId) >= this.spawnCap) {
      const store = this.storeOf(caller.projectId);
      const existing = readApprovals(store).find((approval) => approval.status === 'pending'
        && approval.projectId === caller.projectId && approval.kind === 'spawn_cap'
        && approval.payload?.task_id === input.task_id
        && (approval.payload.user_authorized === true) === Boolean(options.userAuthorized));
      const approval = existing ?? createApproval(store, {
        id: newId(), projectId: caller.projectId, kind: 'spawn_cap',
        worktreeId: worktree.id, personaId: persona.id,
        summary: `Spawn cap ${this.spawnCap} reached; ${persona.role} waits for user approval`,
        payload: { ...input, caller_persona_id: options.userAuthorized ? null : caller.personaId,
          caller_worktree_id: caller.worktreeId, user_authorized: Boolean(options.userAuthorized) },
      });
      if (!existing) this.schedule(approval.id, approval.summary);
      const message = `Spawn cap ${this.spawnCap} reached (token consumption rises with parallel sessions). Approval ${approval.id} is pending.`;
      return options.userAuthorized
        ? pendingApprovalResult('CAP_REACHED',
          `Chat awaiting approval ${approval.id}; the message will be sent when it is approved.`,
          approval.id)
        : fail('CAP_REACHED', message, approval.id);
    }

    const target = resolveIdentity(this.registry, worktree.path);
    if (!target.ok) return fail(target.code, target.message);

    // Snapshot first: claimPersona may bind, lock and write persona state before
    // its audit append throws. The same snapshot restores a failed launch.
    const previousBinding = this.registry.bindings.forWorktree(target.identity.worktreeId)?.id;
    const previousState = readPersona(storeDir, persona.id);
    const originalWorktree = this.boundWorktree(persona.id);
    this.reserve(caller.projectId, persona.id);
    let capacityHeld = true;
    let personaHeld = true;
    const releaseCapacity = () => {
      if (!capacityHeld) return;
      capacityHeld = false;
      this.dropCapacity(caller.projectId);
    };
    const releasePersona = () => {
      if (!personaHeld) return;
      personaHeld = false;
      this.dropPersona(persona.id);
    };
    const rollbackClaim = () => {
      try {
        rollbackFailedClaim(this.registry, target.identity, persona.id,
          previousBinding, previousState, originalWorktree, false);
      } catch {
        // Rollback itself must never mask the original failure.
      }
    };

    // The senior dev is exempt from the home-worktree confirmation (plan.md §6).
    let claim;
    try {
      claim = claimPersona(this.registry, storeDir, target.identity, {
        personaId: persona.id, confirmMove: true,
      });
    } catch (err) {
      rollbackClaim();
      releaseCapacity();
      releasePersona();
      return fail('STORE_OFFLINE', `spawn failed: ${(err as Error).message ?? String(err)}`);
    }
    if (!claim.ok) {
      rollbackClaim();
      releaseCapacity();
      releasePersona();
      return fail(claim.code, claim.message);
    }

    let sessionId: string | undefined;
    let vendorSessionId: string | undefined;
    let summary: SessionSummary | undefined;
    let summaryAppended = false;
    try {
      const serve = await this.adapter.ensureServe();
      sessionId = this.registry.sessions.append({
        projectId: caller.projectId,
        worktreeId: worktree.id,
        personaId: persona.id,
        vendor: input.vendor ?? 'opencode',
        startedAt: new Date().toISOString(),
        createdBinding: !bound,
      });
      // The appended registry row counts the launch from here; only the persona
      // claim stays reserved until the launch settles.
      releaseCapacity();
      const logFile = join(this.paths.cacheRoot, 'logs', `${sessionId}.log`);
      summary = {
        id: sessionId,
        projectId: caller.projectId,
        worktreeId: worktree.id,
        personaId: persona.id,
        vendor: input.vendor ?? 'opencode',
        vendorSessionId: null,
        pid: serve.pid,
        startedAt: new Date().toISOString(),
        endedAt: null,
        status: 'running',
        logFile,
        ...(chatTaskId ? { chatTaskId } : {}),
      };
      vendorSessionId = await this.adapter.createSession(serve, worktree.path);
      summary.vendorSessionId = vendorSessionId;
      appendSession(this.summaryFile(caller.projectId), summary);
      summaryAppended = true;
      mkdirSync(join(this.paths.cacheRoot, 'logs'), { recursive: true });
      const handoffFile = join(storeDir, 'personas', persona.id, 'handoff.md');
      const prompt = buildFirstPrompt({
        role: persona.role,
        roleCard: readRoleCard(this.rolesDir, persona.role),
        todo: readTodo(storeDir, persona.id),
        handoff: existsSync(handoffFile) ? readFileSync(handoffFile, 'utf8').trim() : '',
        task: { id: task.id, title: task.title, scope: task.scope, body: '' },
        message: input.user_message,
      });
      appendFileSync(logFile, `> first prompt (session ${vendorSessionId})\n${prompt}\n`);
      // OpenCode requires message ids to start with `msg_`; a fresh id avoids
      // reusing a vendor message id across launches.
      await this.adapter.sendPrompt(serve, vendorSessionId, prompt, `msg_${newId()}`);
      const persisted = this.sessions(caller.projectId).find((s) => s.id === sessionId);
      if (!persisted || persisted.status !== 'running') {
        releasePersona();
        const settled = persisted ?? {
          ...summary, status: 'stopped' as const, endedAt: new Date().toISOString(),
        };
        this.settleChatTask(storeDir, caller.projectId, chatTaskId);
        // Only the success shape carries a session summary, so report the
        // persisted state there instead of inventing a spawn failure.
        return {
          ok: true,
          session: settled,
          vendorSessionId,
          message: `Session ${sessionId} is ${settled.status} after the prompt; vendor session ${vendorSessionId} was not bound.`,
        };
      }
      this.registry.personas.setVendor(persona.id, summary.vendor, vendorSessionId);
      releasePersona();
      return {
        ok: true,
        session: persisted,
        vendorSessionId,
        message: `Started ${persona.role} in ${worktree.path} (session ${vendorSessionId}).`,
      };
    } catch (err) {
      // A vendor session created before the failure must be reconciled first;
      // an unconfirmed interrupt leaves the execution visible and owned.
      let cleanupConfirmed = true;
      if (vendorSessionId) {
        try {
          await this.adapter.interruptSession(vendorSessionId);
        } catch {
          cleanupConfirmed = false;
        }
      }
      if (cleanupConfirmed) {
        try { if (sessionId) this.registry.sessions.end(sessionId, new Date().toISOString()); } catch { /* best effort */ }
        try {
          if (sessionId && summary && summaryAppended) {
            endSession(this.summaryFile(caller.projectId), sessionId, 'failed');
          }
        } catch { /* best effort */ }
        rollbackClaim();
        releaseCapacity();
        releasePersona();
        if (chatTaskId) this.settleChatTask(storeDir, caller.projectId, chatTaskId);
      } else {
        try {
          if (summary && !summaryAppended) {
            appendSession(this.summaryFile(caller.projectId), summary);
            summaryAppended = true;
          }
        } catch { /* registry row already keeps the launch visible */ }
        // A stop may have settled the persisted row while the cleanup interrupt
        // was still pending, before a held entry could be stored.
        const stopped = sessionId
          && readSessions(this.summaryFile(caller.projectId))
            .some((s) => s.id === sessionId && s.status === 'stopped');
        if (stopped) {
          releasePersona();
          if (chatTaskId) {
            this.activeChatTasks.delete(chatTaskId);
            this.settleChatTask(storeDir, caller.projectId, chatTaskId);
          }
        } else if (sessionId) {
          this.heldBySession.set(sessionId, persona.id);
          // The vendor may still be running: keep the Chat lease until a confirmed stop.
          if (chatTaskId) this.activeChatTasks.add(chatTaskId);
        }
      }
      return fail('STORE_OFFLINE', `spawn failed: ${(err as Error).message ?? String(err)}`);
    }
  }

  /** Deliver to a running vendor session; false means the session refused the message. */
  async sendMessage(sessionId: string, text: string): Promise<boolean> {
    const session = this.registry.projects.list()
      .flatMap((project) => readSessions(this.summaryFile(project.id)))
      .find((row) => row.id === sessionId && row.status === 'running' && row.vendorSessionId);
    if (!session?.vendorSessionId) return false;
    const state = await this.adapter.ensureServe();
    await this.adapter.sendPrompt(state, session.vendorSessionId, text);
    return true;
  }

  async stopSession(id: string): Promise<boolean> {
    const summaries = this.registry.projects.list()
      .flatMap((project) => readSessions(this.summaryFile(project.id)));
    const session = summaries.find((s) => s.id === id && s.status === 'running');
    if (!session) return false;
    if (session.vendorSessionId) {
      try {
        await this.adapter.interruptSession(session.vendorSessionId);
      } catch {
        return false;
      }
    }
    endSession(this.summaryFile(session.projectId), id, 'stopped');
    this.registry.sessions.end(id, new Date().toISOString());
    try {
      if (session.chatTaskId) {
        this.activeChatTasks.delete(session.chatTaskId);
        this.settleChatTask(this.storeOf(session.projectId), session.projectId, session.chatTaskId);
      }
    } finally {
      const held = this.heldBySession.get(id);
      if (held) {
        this.dropPersona(held);
        this.heldBySession.delete(id);
      }
      this.releaseSessionBinding(session, id);
    }
    return true;
  }

  /**
   * A stopped session releases the worktree binding its launch created, like the
   * CLI run does on exit. A binding that predated the session stays.
   */
  private releaseSessionBinding(session: SessionSummary, sessionId: string): void {
    const personaId = session.personaId;
    const worktreeId = session.worktreeId;
    if (!personaId || !worktreeId) return;
    const rows = this.registry.sessions.list(session.projectId)
      .filter((row) => row.worktreeId === worktreeId && row.personaId === personaId);
    if (!rows.some((row) => row.createdBinding)) return;
    if (rows.some((row) => row.id !== sessionId && !row.endedAt)) return;
    const bound = this.registry.bindings.forWorktree(worktreeId);
    if (!bound || bound.id !== personaId) return;
    try {
      releasePersona(this.registry, this.storeOf(session.projectId), personaId);
    } catch {
      // A failed release must not fail the stop; the worktree guard still protects it.
    }
  }
}
