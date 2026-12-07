import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import {
  approvalFingerprint, appendSession, ArtinareyError, assertScopeAvailable, attachSessionTask,
  buildFirstPrompt,
  claimPersona, claimShared, createApproval, createTask, DEFAULT_SHARED_FILES, endSession,
  getAutoApprove, getMasterLock, isProcessAlive,
  newId, pendingApproval, queryMail, readApprovals, readPersona, readRoleCard, readSessions, writePersona,
  readTasks, rehomePersona, releasePersona, releaseShared, resolveApproval, resolveIdentity,
  riskyReasons, rollbackFailedClaim, sessionLogFile, setAutoApprove, setMasterLock, sharedOwners,
  updateTask,
  type Approval, type ApprovalKind,
  type ArtinareyErrorCode, type Identity,
  type Registry, type SessionSummary, type Task, type XdgPaths,
} from '@artinarey/core';
import type { OpencodeMessage, OpencodeSessionStatus } from './opencode.ts';
import {
  addressedTo, readIds, sentBy } from './mail-state.ts';
import {
  isWakeKind, wakeCandidates, WakeQueue, WAKE_PROMPT, WAKE_SESSION_MAX_AGE_MS,
  type PendingWake, type QueueEntry, type WorktreeLock,
} from './wake.ts';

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
  /** A vendor session younger than a day that keeps its context when reused. */
  reuse_session_id?: string;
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
  /** Subagent sessions that still run under the parent session. */
  readBusyChildren(state: ServeState, sessionId: string): Promise<string[]>;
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
  /** Test seam: how long a fresh lock is left alone by the status poll. */
  lockGraceMs?: number;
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

/** The status poll is the mandatory fallback for the experimental idle hook. */
export const LOCK_POLL_INTERVAL_MS = 5_000;
/** A lock that was just taken may still report idle before the prompt lands. */
export const LOCK_POLL_GRACE_MS = 10_000;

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

function launchKey(projectId: string, worktreeId: string): string {
  return `${projectId}\u0000${worktreeId}`;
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
  private readonly lockGraceMs: number;
  private readonly reminders = new Map<string, unknown[]>();
  /** In-flight launches reserve capacity and persona ownership before any await. */
  private readonly reservedByProject = new Map<string, number>();
  private readonly reservedPersonas = new Set<string>();
  /** Persona reservations kept after an unconfirmed vendor cleanup stay owned by the session. */
  private readonly heldBySession = new Map<string, string>();
  /** Chat tasks whose vendor execution may still be live; settled after a confirmed stop. */
  private readonly activeChatTasks = new Set<string>();
  /** A stop in progress keeps a second stop from releasing what it did not end. */
  private readonly stoppingSessions = new Set<string>();
  /** Prompts already handed to the vendor; a stop drains them before interrupting. */
  private readonly deliveringPrompts = new Map<string, Set<Promise<unknown>>>();
  /** One admission at a time per session, shared by Chat requests and wakes. */
  private readonly admissions = new Map<string, Promise<void>>();
  /** Launches that reached their reservation but have not recorded a summary yet. */
  private readonly launching = new Set<string>();
  /** Launches a stop or removal asked to abandon after their current await. */
  private readonly cancelledLaunches = new Set<string>();
  private readonly restoredWakeBindings = new Set<string>();
  /** Sessions whose already-released binding can never be released a second time. */
  private readonly consumedBindings = new Set<string>();
  private readonly chatSettlementRetries = new Set<string>();
  /** Scopes a removal is deleting; no new start may enter them until it finishes. */
  private readonly guardedProjects = new Set<string>();
  private readonly guardedWorktrees = new Set<string>();
  /** Worktrees waiting for their holder; one session tree at a time. */
  private readonly worktreeLocks = new Map<string, WorktreeLock>();
  private readonly wakeQueue = new WakeQueue();
  private readonly processingWorktrees = new Set<string>();
  private readonly rerunWorktrees = new Set<string>();
  /** Worktrees with a queued retry for a lease blocked outside their own lock. */
  private readonly queueRetries = new Set<string>();
  /** Whether the installed OpenCode build reports the experimental idle hook. */
  private hookSupported: boolean | null = null;
  private lockPollStarted = false;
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
    this.lockGraceMs = options.lockGraceMs ?? LOCK_POLL_GRACE_MS;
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

  /** A stop or removal cancels matching launches before their first prompt. */
  cancelLaunches(projectId: string, worktreeId?: string): void {
    for (const key of this.launching) {
      const [launchedProject, launchedWorktree] = key.split('\u0000');
      if (launchedProject !== projectId) continue;
      if (worktreeId && launchedWorktree !== worktreeId) continue;
      this.cancelledLaunches.add(key);
    }
  }

  private launchCancelled(projectId: string, worktreeId: string): boolean {
    return this.cancelledLaunches.has(launchKey(projectId, worktreeId));
  }

  /** A removal holds its target scope so a stop cannot start a replacement there. */
  holdRemoval(projectId: string, worktreeId?: string): void {
    if (worktreeId) this.guardedWorktrees.add(worktreeId);
    else this.guardedProjects.add(projectId);
  }

  /** The removal finished: clear the guard and let eligible queued work resume. */
  async releaseRemoval(projectId: string, worktreeId?: string): Promise<void> {
    if (worktreeId) this.guardedWorktrees.delete(worktreeId);
    else this.guardedProjects.delete(projectId);
    if (!this.registry.projects.get(projectId)) return;
    const worktrees = worktreeId
      ? [worktreeId]
      : this.registry.worktrees.list(projectId).map((worktree) => worktree.id);
    for (const id of worktrees) {
      if (this.removalGuarded(projectId, id)) continue;
      if (this.wakeQueue.forWorktree(id).length === 0) continue;
      await this.processQueue(id);
    }
  }

  private removalGuarded(projectId: string, worktreeId: string): boolean {
    return this.guardedProjects.has(projectId) || this.guardedWorktrees.has(worktreeId);
  }

  private finishLaunch(projectId: string, worktreeId: string): void {
    const key = launchKey(projectId, worktreeId);
    this.launching.delete(key);
    this.cancelledLaunches.delete(key);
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

  /** A running session tree keeps its worktree busy after a daemon restart. */
  private adoptLocks(projectId: string): void {
    for (const session of this.sessions(projectId)) {
      if (session.status !== 'running') continue;
      const lock = this.lockOf(session.worktreeId);
      lock.holder = session.personaId;
      lock.sessionId = session.id;
      lock.taskId = session.chatTaskId ?? null;
      lock.state = 'locked';
      lock.takenAt = Date.now();
    }
  }

  /** The daemon bootstrap starts the fallback poll; the tests drive it directly. */
  startPolling(): void {
    this.startLockPolling();
  }

  private startLockPolling(): void {
    if (this.lockPollStarted) return;
    this.lockPollStarted = true;
    this.scheduleLockPoll();
  }

  private scheduleLockPoll(): void {
    const handle = this.timers.set(() => {
      void this.pollLocks()
        .catch(() => {
          // The next poll retries; a failing poll never clears a lock.
        })
        .finally(() => {
          this.scheduleLockPoll();
        });
    }, LOCK_POLL_INTERVAL_MS);
    if (this.timers === defaultTimers) (handle as NodeJS.Timeout).unref();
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
    this.adoptLocks(projectId);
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
    options: { reuse?: boolean } = {},
  ): Promise<SpawnResult> {
    const storeDir = this.storeOf(projectId);
    const persona = this.registry.personas.get(personaId);
    if (!persona || persona.projectId !== projectId) {
      return fail('NOT_FOUND', `unknown persona: ${personaId}`);
    }
    const worktrees = this.registry.worktrees.list(projectId);
    const previousHome = readPersona(storeDir, personaId).home_worktree_id;
    let targetHome = previousHome;
    if (preferredWorktreeId) {
      if (!worktrees.some((wt) => wt.id === preferredWorktreeId)) {
        return fail('NOT_FOUND', `unknown worktree: ${preferredWorktreeId}`);
      }
      targetHome = preferredWorktreeId;
    }
    if (!targetHome) {
      // A persona created in the window has no home yet. Give its first Chat a
      // worktree that is both unbound and free of another persona's pending work.
      const free = worktrees.find((wt) => !this.registry.bindings.forWorktree(wt.id)
        && !readTasks(storeDir).some((task) => task.worktreeId === wt.id && task.status !== 'done'));
      if (!free) return fail('NOT_FOUND', `no free worktree for ${persona.role}'s first Chat`);
      targetHome = free.id;
    }
    const worktree = worktrees.find((wt) => wt.id === targetHome);
    if (!worktree) return fail('NOT_FOUND', 'the persona home worktree is not registered');
    if (this.removalGuarded(projectId, worktree.id)) {
      return fail('DIRECTORY_BUSY', `${worktree.path} is being removed`);
    }
    if (this.masterBlocks(projectId, worktree.id, personaId)) {
      return fail('DIRECTORY_BUSY',
        `${worktree.path} is locked by the user; unlock it before starting ${persona.name}`);
    }
    // Chat is a user action: an occupied home worktree is a refusal, not a
    // pending approval for the user to grant to themselves.
    const occupied = this.registry.bindings.forWorktree(worktree.id);
    if (occupied && occupied.id !== personaId) {
      return fail('DIRECTORY_BUSY',
        `${worktree.path} is bound to ${occupied.role}; stop or release it first`);
    }

    let didRehome = false;
    const restoreHome = (): void => {
      if (!didRehome) return;
      try {
        if (previousHome) rehomePersona(this.registry, storeDir, personaId, previousHome);
        else writePersona(storeDir, personaId, { ...readPersona(storeDir, personaId), home_worktree_id: null });
      } catch { /* keep the original failure */ }
    };
    if (targetHome !== previousHome) {
      const rehomed = rehomePersona(this.registry, storeDir, personaId, targetHome);
      if (!rehomed.ok) return fail(rehomed.code, rehomed.message);
      didRehome = true;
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
      restoreHome();
      const e = err as { code?: ArtinareyErrorCode; message?: string };
      return fail(e.code ?? 'LEASE_OVERLAP', e.message ?? 'scope overlaps a lease');
    }

    let result: SpawnResult;
    try {
      result = await this.requestSession(caller, {
        persona_id: personaId, task_id: taskId, worktree_id: worktree.id, user_message: message,
        ...(options.reuse === false ? {} : {
          reuse_session_id: this.reusableVendorSession(projectId, personaId, worktree.id),
        }),
      }, { userAuthorized: true });
    } catch (err) {
      // A launch that rejects before it creates a session still owns its Chat
      // task. Keep the original failure while releasing that lease.
      try { this.settleChatTask(storeDir, projectId, taskId); } catch { /* original error wins */ }
      restoreHome();
      throw err;
    }
    if (!result.ok && !result.approvalId) {
      // Nothing launched: settle unless an approval or a live vendor session owns the task.
      this.settleChatTask(storeDir, projectId, taskId);
      restoreHome();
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
    let status: OpencodeSessionStatus | 'unknown' = 'idle';
    if (session.vendorSessionId) {
      try {
        const state = await this.adapter.ensureServe();
        status = await this.adapter.readSessionStatus(state, session.vendorSessionId);
      } catch {
        status = 'unknown';
      }
    }
    if ((status === 'busy' || status === 'retry' || status === 'unknown') && !confirmed) {
      const reason = status === 'unknown'
        ? `session ${session.id} status could not be read; confirm restart`
        : `session ${session.id} is ${status}; confirm restart`;
      return fail('NEEDS_CONFIRMATION', reason);
    }
    const stopped = await this.stopSession(session.id);
    if (!stopped) return fail('STORE_OFFLINE', `could not stop session ${session.id}`);
    return this.startForUser(projectId, personaId, message, session.worktreeId, { reuse: false });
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
    if (this.removalGuarded(caller.projectId, worktree.id)) {
      return fail('DIRECTORY_BUSY', `${worktree.path} is being removed`);
    }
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
    if (this.masterBlocks(caller.projectId, worktree.id, persona.id)) {
      return fail('DIRECTORY_BUSY',
        `${worktree.path} is locked by the user; unlock it before starting ${persona.role}`);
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
    this.launching.add(launchKey(caller.projectId, worktree.id));
    const cancelIfRequested = () => {
      if (!this.launchCancelled(caller.projectId, worktree.id)) return;
      throw new Error('launch cancelled because the worktree is being removed');
    };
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
      this.finishLaunch(caller.projectId, worktree.id);
      return fail('STORE_OFFLINE', `spawn failed: ${(err as Error).message ?? String(err)}`);
    }
    if (!claim.ok) {
      rollbackClaim();
      releaseCapacity();
      releasePersona();
      this.finishLaunch(caller.projectId, worktree.id);
      return fail(claim.code, claim.message);
    }

    let sessionId: string | undefined;
    let vendorSessionId: string | undefined;
    let summary: SessionSummary | undefined;
    let summaryAppended = false;
    try {
      const serve = await this.adapter.ensureServe();
      cancelIfRequested();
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
      vendorSessionId = input.reuse_session_id
        ?? await this.adapter.createSession(serve, worktree.path);
      cancelIfRequested();
      summary.vendorSessionId = vendorSessionId;
      appendSession(this.summaryFile(caller.projectId), summary);
      summaryAppended = true;
      cancelIfRequested();
      // The lock is taken before the prompt: a worktree with a prompt in flight
      // is busy even if the vendor has not started the turn yet.
      const lock = this.lockOf(worktree.id);
      lock.holder = persona.id;
      lock.sessionId = sessionId;
      lock.taskId = chatTaskId ?? null;
      lock.state = 'locked';
      lock.takenAt = Date.now();
      mkdirSync(join(this.paths.cacheRoot, 'logs'), { recursive: true });
      const handoffFile = join(storeDir, 'personas', persona.id, 'handoff.md');
      const prompt = input.reuse_session_id
        ? input.user_message ?? ''
        : buildFirstPrompt({
          role: persona.role,
          roleCard: readRoleCard(this.rolesDir, persona.role),
          handoff: existsSync(handoffFile) ? readFileSync(handoffFile, 'utf8').trim() : '',
          task: { id: task.id, title: task.title, scope: task.scope, body: '' },
          message: input.user_message,
        });
      appendFileSync(logFile, `> first prompt (session ${vendorSessionId})\n${prompt}\n`);
      // OpenCode requires message ids to start with `msg_`; a fresh id avoids
      // reusing a vendor message id across launches.
      await this.adapter.sendPrompt(serve, vendorSessionId, prompt, `msg_${newId()}`);
      cancelIfRequested();
      const persisted = this.sessions(caller.projectId).find((s) => s.id === sessionId);
      if (!persisted || persisted.status !== 'running') {
        releasePersona();
        const settled = persisted ?? {
          ...summary, status: 'stopped' as const, endedAt: new Date().toISOString(),
        };
        this.settleChatTask(storeDir, caller.projectId, chatTaskId);
        const stale = this.worktreeLocks.get(worktree.id);
        if (stale?.sessionId === sessionId) this.worktreeLocks.delete(worktree.id);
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
        // A failed launch must not leave the worktree locked.
        const stale = this.worktreeLocks.get(worktree.id);
        if (stale?.sessionId === sessionId) this.worktreeLocks.delete(worktree.id);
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
    } finally {
      this.finishLaunch(caller.projectId, worktree.id);
    }
  }

  /** Deliver to a running vendor session; false means the session refused the message. */
  async sendMessage(sessionId: string, text: string): Promise<boolean> {
    const session = this.registry.projects.list()
      .flatMap((project) => readSessions(this.summaryFile(project.id))
        .map((row) => ({ row, projectId: project.id })))
      .find(({ row }) => row.id === sessionId && row.status === 'running' && row.vendorSessionId);
    if (!session) return false;
    const worktree = this.registry.worktrees.list(session.projectId)
      .find((candidate) => candidate.id === session.row.worktreeId);
    if (!worktree) return false;
    const persona = this.registry.personas.get(session.row.personaId);
    const title = `Chat with ${persona?.role ?? session.row.personaId}`;
    return this.promptRunningSession(session.projectId, session.row, worktree, text, title);
  }

  masterLocked(worktreeId: string): boolean {
    return getMasterLock(this.registry, worktreeId);
  }

  setMasterLocked(worktreeId: string, enabled: boolean): void {
    setMasterLock(this.registry, worktreeId, enabled);
    if (enabled) return;
    for (const project of this.registry.projects.list()) {
      if (!this.registry.worktrees.list(project.id).some((wt) => wt.id === worktreeId)) continue;
      void this.processQueue(worktreeId).catch((err) => {
        console.error(`wake queue for ${worktreeId} failed: ${(err as Error).message ?? String(err)}`);
      });
    }
  }

  locks(projectId: string): WorktreeLock[] {
    return this.registry.worktrees.list(projectId)
      .map((worktree) => {
        const lock = this.lockOf(worktree.id);
        lock.state = this.lockState(projectId, worktree.id);
        return { ...lock, background: [...lock.background] };
      });
  }

  queue(projectId: string): QueueEntry[] {
    return this.wakeQueue.forProject(projectId);
  }

  moveQueue(projectId: string, id: string, toIndex: number): boolean {
    return this.wakeQueue.moveWithin(projectId, id, toIndex);
  }

  cancelQueue(projectId: string, id: string): boolean {
    return this.wakeQueue.removeWithin(projectId, id);
  }

  /** The user jumps a queued persona to the front of its worktree queue. */
  async jumpQueue(projectId: string, id: string): Promise<boolean> {
    const entry = this.wakeQueue.all()
      .find((row) => row.projectId === projectId && row.id === id);
    if (!entry) return false;
    const moved = this.wakeQueue.moveWithin(projectId, id, 0);
    if (!moved) return false;
    await this.parkHolder(entry.worktreeId, entry.personaId);
    await this.processQueue(entry.worktreeId);
    return true;
  }

  /** A parked session is interrupted, not deleted; it resumes when the tree frees. */
  private async parkHolder(worktreeId: string, newcomerId: string): Promise<void> {
    const lock = this.worktreeLocks.get(worktreeId);
    if (!lock?.sessionId || lock.holder === newcomerId) return;
    const project = this.registry.projects.list()
      .find((candidate) => this.registry.worktrees.list(candidate.id).some((wt) => wt.id === worktreeId));
    if (!project) return;
    const session = this.sessions(project.id).find((row) => row.id === lock.sessionId);
    if (!session || session.status !== 'running') return;
    await this.stopSession(session.id);
    const pending = this.pendingWakes(project.id)
      .some((wake) => wake.personaId === session.personaId);
    if (pending) {
      this.wakeQueue.enqueue({
        projectId: project.id, worktreeId, personaId: session.personaId,
        mailId: this.pendingWakes(project.id).find((wake) => wake.personaId === session.personaId)!.mailId,
        createdAt: new Date().toISOString(),
      });
    }
  }

  /** Mail that asks for work and was never read is waiting for its recipient. */
  pendingWakes(projectId: string): PendingWake[] {
    const storeDir = this.storeOf(projectId);
    const mails = queryMail(join(this.paths.cacheRoot, projectId, 'index.sqlite'));
    const personas = this.registry.personas.list(projectId)
      .map((persona) => ({ id: persona.id, name: persona.name, role: persona.role }));
    const candidates = wakeCandidates(mails, personas, (persona) => readIds(storeDir, persona));
    const names = new Map(personas.map((persona) => [persona.id, persona]));
    return candidates.map((candidate) => ({
      personaId: candidate.personaId,
      name: names.get(candidate.personaId)?.name ?? '',
      role: names.get(candidate.personaId)?.role ?? '',
      worktreeId: candidate.worktreeId,
      mailId: candidate.mailId,
      createdAt: candidate.createdAt,
    }));
  }

  /** The user starts one pending wake; the queue and the lock still apply. */
  async startPendingWake(projectId: string, personaId: string): Promise<SpawnResult> {
    const storeDir = this.storeOf(projectId);
    const persona = this.registry.personas.get(personaId);
    if (!persona || persona.projectId !== projectId) {
      return fail('NOT_FOUND', `unknown persona: ${personaId}`);
    }
    const pending = this.pendingWakes(projectId).filter((wake) => wake.personaId === personaId);
    const first = pending[0];
    if (!first) return fail('NOT_FOUND', `no pending mail for ${persona.name}`);
    const worktreeId = readPersona(storeDir, personaId).home_worktree_id
      ?? first.worktreeId;
    if (!worktreeId) return fail('NOT_FOUND', `no worktree for ${persona.name}`);
    const entry = this.wakeQueue.enqueue({
      projectId, worktreeId, personaId, mailId: first.mailId, createdAt: first.createdAt,
    });
    await this.processQueue(worktreeId);
    const started = this.sessions(projectId)
      .some((session) => session.status === 'running' && session.personaId === personaId
        && session.worktreeId === worktreeId);
    if (started) {
      return {
        ok: true,
        session: this.sessions(projectId).find((session) => session.status === 'running'
          && session.personaId === personaId && session.worktreeId === worktreeId)!,
        vendorSessionId: this.sessions(projectId).find((session) => session.status === 'running'
          && session.personaId === personaId && session.worktreeId === worktreeId)?.vendorSessionId ?? '',
        message: `Started ${persona.name} in ${worktreeId}.`,
      };
    }
    this.wakeQueue.remove(entry.id);
    return fail('DIRECTORY_BUSY', `${persona.name} waits for its worktree`);
  }

  /** A mail that asks for work wakes its recipients; the rest stays silent. */
  async notifyMail(projectId: string, mailId: string): Promise<void> {
    const mail = queryMail(join(this.paths.cacheRoot, projectId, 'index.sqlite'))
      .find((entry) => entry.id === mailId);
    if (!mail || !isWakeKind(mail.kind)) return;
    const storeDir = this.storeOf(projectId);
    const personas = this.registry.personas.list(projectId)
      .map((persona) => ({ id: persona.id, name: persona.name, role: persona.role }));
    for (const recipient of personas) {
      if (!addressedTo(mail, recipient) || sentBy(mail, recipient)) continue;
      const worktreeId = readPersona(storeDir, recipient.id).home_worktree_id
        || mail.worktree;
      if (!worktreeId) continue;
      this.wakeQueue.enqueue({
        projectId, worktreeId, personaId: recipient.id, mailId: mail.id,
        createdAt: mail.createdAt,
      });
      await this.processQueue(worktreeId);
    }
  }

  /**
   * The plugin reports that a session tree finished. Background shells and
   * subagents keep the lock; an empty list frees the worktree.
   */
  async sessionIdle(
    projectId: string, worktreeId: string, vendorSessionId: string, background: string[] = [],
  ): Promise<boolean> {
    const lock = this.worktreeLocks.get(worktreeId);
    if (!lock || !lock.sessionId) return false;
    const session = this.sessions(projectId).find((row) => row.id === lock.sessionId);
    if (!session || session.vendorSessionId !== vendorSessionId) return false;
    lock.background = [...background];
    if (background.length > 0) return false;
    await this.releaseWorktreeLock(projectId, worktreeId);
    return true;
  }

  /** The idle hook is experimental; the daemon records whether it is available. */
  noteIdleHook(supported: boolean): void {
    if (this.hookSupported === supported) return;
    this.hookSupported = supported;
    if (!supported) {
      console.error('opencode does not support the experimental.idle hook; '
        + 'the daemon falls back to the session status poll');
    }
  }

  idleHookSupported(): boolean | null {
    return this.hookSupported;
  }

  /**
   * The mandatory fallback: the hook does not fire after an interruption or a
   * failure, so the daemon polls the parent status and its child sessions.
   */
  async pollLocks(): Promise<void> {
    const projects = this.registry.projects.list();
    const worktreeOwner = new Map<string, string>();
    for (const project of projects) {
      for (const worktree of this.registry.worktrees.list(project.id)) {
        worktreeOwner.set(worktree.id, project.id);
      }
    }
    for (const lock of [...this.worktreeLocks.values()]) {
      if (!lock.sessionId) continue;
      const projectId = worktreeOwner.get(lock.worktreeId);
      if (!projectId) continue;
      if (this.worktreeLocks.get(lock.worktreeId) !== lock) continue;
      const session = this.sessions(projectId).find((row) => row.id === lock.sessionId);
      if (!session || session.status !== 'running') {
        await this.releaseWorktreeLock(projectId, lock.worktreeId);
        continue;
      }
      if (Date.now() - lock.takenAt < this.lockGraceMs) continue;
      if (!session.vendorSessionId) continue;
      try {
        const state = await this.adapter.ensureServe();
        const status = await this.adapter.readSessionStatus(state, session.vendorSessionId);
        if (status === 'busy' || status === 'retry' || status === 'unknown') continue;
        if (lock.background.length > 0) continue;
        const busy = await this.adapter.readBusyChildren(state, session.vendorSessionId);
        if (busy.length > 0) continue;
        if (this.worktreeLocks.get(lock.worktreeId) === lock) {
          await this.releaseWorktreeLock(projectId, lock.worktreeId);
        }
      } catch {
        // The vendor is unreachable; the lock waits for the next poll.
      }
    }
  }

  private trackDelivery(sessionId: string, delivery: Promise<unknown>): void {
    const set = this.deliveringPrompts.get(sessionId) ?? new Set<Promise<unknown>>();
    set.add(delivery);
    this.deliveringPrompts.set(sessionId, set);
  }

  private untrackDelivery(sessionId: string, delivery: Promise<unknown>): void {
    const set = this.deliveringPrompts.get(sessionId);
    if (!set) return;
    set.delete(delivery);
    if (set.size === 0) this.deliveringPrompts.delete(sessionId);
  }

  private async drainDeliveries(sessionId: string): Promise<void> {
    const set = this.deliveringPrompts.get(sessionId);
    if (!set || set.size === 0) return;
    await Promise.allSettled([...set]);
  }

  private lockOf(worktreeId: string): WorktreeLock {
    const existing = this.worktreeLocks.get(worktreeId);
    if (existing) return existing;
    const created: WorktreeLock = {
      worktreeId, holder: null, sessionId: null, taskId: null,
      state: 'free', takenAt: 0, background: [],
    };
    this.worktreeLocks.set(worktreeId, created);
    return created;
  }

  /** The master lock gates newcomers; the holder keeps its place. */
  private masterBlocks(projectId: string, worktreeId: string, personaId: string): boolean {
    if (!getMasterLock(this.registry, worktreeId)) return false;
    const lock = this.worktreeLocks.get(worktreeId);
    if (lock?.holder === personaId) return false;
    const bound = this.registry.bindings.forWorktree(worktreeId);
    if (bound?.id === personaId) return false;
    return true;
  }

  /** The lock state the GUI shows: master wins over a running holder. */
  private lockState(projectId: string, worktreeId: string): WorktreeLock['state'] {
    if (getMasterLock(this.registry, worktreeId)) return 'master';
    const lock = this.worktreeLocks.get(worktreeId);
    if (lock?.pendingSettlement || lock?.holder) return 'locked';
    if (this.wakeQueue.forWorktree(worktreeId).length > 0) return 'queued';
    return 'free';
  }

  private async releaseWorktreeLock(projectId: string, worktreeId: string): Promise<void> {
    const lock = this.worktreeLocks.get(worktreeId);
    if (!lock) return;
    this.worktreeLocks.delete(worktreeId);
    const taskId = lock.taskId;
    const holder = lock.holder;
    const sessionId = lock.sessionId;
    lock.taskId = null;
    if (taskId) {
      const storeDir = this.storeOf(projectId);
      this.activeChatTasks.delete(taskId);
      try {
        updateTask(storeDir, taskId, { status: 'done' });
        releaseShared(storeDir, taskId);
      } catch {
        this.worktreeLocks.set(worktreeId, {
          worktreeId, holder: null, sessionId: null, taskId: null,
          state: 'locked', takenAt: Date.now(), background: [],
          pendingSettlement: { projectId, taskId, personaId: holder, sessionId },
        });
        this.scheduleSettlementRetry(worktreeId);
        return;
      }
    }
    if (holder && sessionId) {
      const session = this.sessions(projectId).find((row) => row.id === sessionId);
      if (session) this.releaseSessionBinding(session, sessionId);
    }
    await this.processQueue(worktreeId);
  }

  /** A failed handoff puts back the binding it displaced. */
  private restoreBinding(worktreeId: string, personaId: string | undefined): void {
    if (!personaId) return;
    if (this.registry.bindings.forWorktree(worktreeId)) return;
    try {
      this.registry.bindings.bind(personaId, worktreeId);
    } catch {
      // The wake stays queued; the worktree guard still protects it.
    }
  }

  private scheduleSettlementRetry(worktreeId: string): void {
    const handle = this.timers.set(() => {
      this.retrySettlement(worktreeId).catch((err) => {
        console.error(`settlement retry for ${worktreeId} failed: ${(err as Error).message ?? String(err)}`);
      });
    }, 5000);
    if (this.timers === defaultTimers) (handle as NodeJS.Timeout).unref();
  }

  /** A shared lease may clear without touching this worktree; retry the queue. */
  private scheduleQueueRetry(worktreeId: string): void {
    if (this.queueRetries.has(worktreeId)) return;
    this.queueRetries.add(worktreeId);
    const handle = this.timers.set(() => {
      this.queueRetries.delete(worktreeId);
      this.processQueue(worktreeId).catch((err) => {
        console.error(`wake queue for ${worktreeId} failed: ${(err as Error).message ?? String(err)}`);
      });
    }, 5000);
    if (this.timers === defaultTimers) (handle as NodeJS.Timeout).unref();
  }

  private async retrySettlement(worktreeId: string): Promise<void> {
    const lock = this.worktreeLocks.get(worktreeId);
    const pending = lock?.pendingSettlement;
    if (!lock || !pending) return;
    let storeDir: string;
    try {
      storeDir = this.storeOf(pending.projectId);
    } catch {
      // The project was unregistered after the failed settlement. Keep the
      // marker: its task may still be active in a store we can no longer read.
      return;
    }
    try {
      updateTask(storeDir, pending.taskId, { status: 'done' });
      releaseShared(storeDir, pending.taskId);
    } catch {
      this.scheduleSettlementRetry(worktreeId);
      return;
    }
    this.worktreeLocks.delete(worktreeId);
    if (pending.personaId && pending.sessionId) {
      const session = this.sessions(pending.projectId).find((row) => row.id === pending.sessionId);
      if (session) this.releaseSessionBinding(session, pending.sessionId);
    }
    await this.processQueue(worktreeId);
  }

  /**
   * A parked session is interrupted, not deleted: the record survives so the
   * same persona can resume it when the worktree frees.
   */
  private async parkSession(projectId: string, session: SessionSummary): Promise<boolean> {
    if (session.vendorSessionId) {
      try {
        await this.adapter.interruptSession(session.vendorSessionId);
      } catch {
        return false;
      }
    }
    endSession(this.summaryFile(projectId), session.id, 'stopped');
    this.registry.sessions.end(session.id, new Date().toISOString());
    if (session.chatTaskId) {
      this.activeChatTasks.delete(session.chatTaskId);
      try {
        this.settleChatTask(this.storeOf(projectId), projectId, session.chatTaskId);
      } catch {
        // The lease waits for its own retry; the queue still moves on.
      }
    }
    this.releaseSessionBinding(session, session.id);
    return true;
  }

  private async processQueue(worktreeId: string): Promise<void> {
    if (this.processingWorktrees.has(worktreeId)) {
      this.rerunWorktrees.add(worktreeId);
      return;
    }
    this.processingWorktrees.add(worktreeId);
    try {
      do {
        this.rerunWorktrees.delete(worktreeId);
        const entry = this.wakeQueue.forWorktree(worktreeId)[0];
        if (!entry) break;
        const outcome = await this.startWake(entry);
        if (outcome === 'started' || outcome === 'dropped') this.wakeQueue.remove(entry.id);
        else if (!this.rerunWorktrees.has(worktreeId)) break;
      } while (this.rerunWorktrees.has(worktreeId));
    } catch (err) {
      console.error(`wake queue for ${worktreeId} failed: ${(err as Error).message ?? String(err)}`);
    } finally {
      this.processingWorktrees.delete(worktreeId);
      this.rerunWorktrees.delete(worktreeId);
    }
  }

  private async startWake(entry: QueueEntry): Promise<'started' | 'retry' | 'dropped'> {
    const projectId = entry.projectId;
    const storeDir = this.storeOf(projectId);
    const persona = this.registry.personas.get(entry.personaId);
    if (!persona) return 'dropped';
    const worktree = this.registry.worktrees.list(projectId)
      .find((candidate) => candidate.id === entry.worktreeId);
    if (!worktree) return 'dropped';
    if (this.removalGuarded(projectId, worktree.id)) return 'retry';
    if (this.masterBlocks(projectId, worktree.id, persona.id)) return 'retry';
    const lock = this.lockOf(worktree.id);
    if (lock.pendingSettlement) return 'retry';
    if (lock.holder && lock.holder !== persona.id) return 'retry';
    // The worktree is free: park whoever still holds its session or its binding.
    const running = this.sessions(projectId)
      .find((session) => session.status === 'running' && session.worktreeId === worktree.id);
    if (running && running.personaId === persona.id) {
      const prompted = await this.promptRunningSession(projectId, running, worktree);
      return prompted ? 'started' : 'retry';
    }
    if (running) {
      if (!await this.parkSession(projectId, running)) {
        setTimeout(() => {
          this.processQueue(worktree.id).catch((err) => {
            console.error(`wake queue for ${worktree.id} failed: ${(err as Error).message ?? String(err)}`);
          });
        }, 5000).unref?.();
        return 'retry';
      }
    }
    const bound = this.registry.bindings.forWorktree(worktree.id);
    const previousBinding = bound && bound.id !== persona.id ? bound.id : undefined;
    // The lock outlived its session; the worktree is free again.
    if (lock.sessionId) this.worktreeLocks.delete(worktree.id);

    const taskId = newId();
    try {
      assertScopeAvailable(storeDir, ['**/*'], undefined, worktree.id);
      createTask(storeDir, {
        id: taskId, projectId, title: `Mail wake for ${persona.name}`, scope: ['**/*'],
        assignee: persona.role, status: 'in_progress', worktreeId: worktree.id,
        branch: worktree.branch, createdAt: new Date().toISOString(),
      });
      this.claimShared(storeDir, taskId, DEFAULT_SHARED_FILES);
    } catch {
      try { this.settleChatTask(storeDir, projectId, taskId); } catch { /* keep wake queued */ }
      this.scheduleQueueRetry(worktree.id);
      return 'retry';
    }
    if (previousBinding) {
      try {
        releasePersona(this.registry, storeDir, previousBinding);
      } catch {
        try { this.settleChatTask(storeDir, projectId, taskId); } catch { /* keep wake queued */ }
        this.scheduleQueueRetry(worktree.id);
        return 'retry';
      }
    }
    const caller: Identity = {
      projectId, worktreeId: worktree.id, markerDir: worktree.path,
      storeDir, personaId: undefined, role: 'user',
    };
    const result = await this.requestSession(caller, {
      persona_id: persona.id,
      task_id: taskId,
      worktree_id: worktree.id,
      user_message: WAKE_PROMPT,
      reuse_session_id: this.reusableVendorSession(projectId, persona.id, worktree.id),
    }, { userAuthorized: true });
    if (!result.ok) {
      this.settleChatTask(storeDir, projectId, taskId);
      this.restoreBinding(worktree.id, previousBinding);
      return 'retry';
    }
    lock.holder = persona.id;
    lock.sessionId = result.session.id;
    lock.taskId = taskId;
    return 'started';
  }

  /** One in-flight delivery per session; a second caller waits, then re-checks. */
  private async acquireAdmission(sessionId: string): Promise<() => void> {
    let pending = this.admissions.get(sessionId);
    while (pending) {
      await pending;
      pending = this.admissions.get(sessionId);
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.admissions.set(sessionId, gate);
    return () => {
      if (this.admissions.get(sessionId) === gate) this.admissions.delete(sessionId);
      release();
    };
  }

  /** A busy agent reads the mail itself; an idle one gets the short prompt. */
  private async promptRunningSession(
    projectId: string, session: SessionSummary, worktree: { path: string; branch: string | null },
    prompt = WAKE_PROMPT, taskTitle = `Mail wake for ${session.personaId}`,
  ): Promise<boolean> {
    const { vendorSessionId, worktreeId, personaId } = session;
    if (!vendorSessionId) return false;
    if (this.stoppingSessions.has(session.id)) return false;
    const releaseAdmission = await this.acquireAdmission(session.id);
    try {
      if (this.stoppingSessions.has(session.id)) return false;
      const state = await this.adapter.ensureServe();
      const status = await this.adapter.readSessionStatus(state, vendorSessionId);
      if (status !== 'idle') return false;
      const current = this.sessions(projectId).find((row) => row.id === session.id);
      if (current?.status !== 'running') return false;
      const previousLock = this.worktreeLocks.get(worktreeId);
      if (previousLock?.holder && previousLock.sessionId !== session.id) return false;
      if (this.masterBlocks(projectId, worktreeId, personaId)) return false;
      const bound = this.registry.bindings.forWorktree(worktreeId);
      if (bound && bound.id !== personaId) return false;

      const storeDir = this.storeOf(projectId);
      const summaryFile = this.summaryFile(projectId);
      const activeTask = readTasks(storeDir).find((task) => task.id === current.chatTaskId
        && task.status !== 'done');
      const taskId = activeTask?.id ?? newId();
      const lock: WorktreeLock = {
        worktreeId, holder: personaId, sessionId: session.id, taskId,
        state: 'locked', takenAt: Date.now(), background: previousLock?.background ?? [],
      };
      let rollbackBinding: (() => void) | undefined;
      let dispatched = false;
      try {
        if (!bound) {
          if (this.boundWorktree(personaId)) return false;
          const target = resolveIdentity(this.registry, worktree.path);
          if (!target.ok) return false;
          const previousState = readPersona(storeDir, personaId);
          rollbackBinding = () => rollbackFailedClaim(
            this.registry, target.identity, personaId, undefined, previousState, undefined, false,
          );
          const claim = claimPersona(this.registry, storeDir, target.identity, {
            personaId, confirmMove: true,
          });
          if (!claim.ok) return false;
          this.restoredWakeBindings.add(session.id);
        }
        if (!activeTask) {
          const scope = ['**/*'];
          assertScopeAvailable(storeDir, scope, undefined, worktreeId);
          createTask(storeDir, {
            id: taskId, projectId, title: taskTitle, scope,
            assignee: personaId, status: 'in_progress', worktreeId,
            branch: worktree.branch, createdAt: new Date().toISOString(),
          });
          this.claimShared(storeDir, taskId, DEFAULT_SHARED_FILES);
          attachSessionTask(summaryFile, session.id, taskId);
        }
        this.worktreeLocks.set(worktreeId, lock);
        if (this.stoppingSessions.has(session.id)) {
          throw new ArtinareyError('SESSION_STOPPING', 'the session is stopping');
        }
        const delivery = this.adapter.sendPrompt(state, vendorSessionId, prompt);
        dispatched = true;
        this.trackDelivery(session.id, delivery);
        try {
          await delivery;
        } finally {
          this.untrackDelivery(session.id, delivery);
        }
      } catch {
        if (dispatched) {
          // The prompt may already run; keep the lock, binding and lease until a
          // stop or the idle path confirms execution ended.
          return true;
        }
        const currentLock = this.worktreeLocks.get(worktreeId);
        if (currentLock === lock) {
          if (previousLock) this.worktreeLocks.set(worktreeId, previousLock);
          else this.worktreeLocks.delete(worktreeId);
        }
        if (!currentLock || currentLock === previousLock || currentLock === lock) {
          try {
            rollbackBinding?.();
          } catch { /* keep wake queued */ }
          if (rollbackBinding) this.restoredWakeBindings.delete(session.id);
        }
        if (!activeTask) {
          try {
            if (currentLock === lock) {
              attachSessionTask(summaryFile, session.id, current.chatTaskId);
            }
            this.settleChatTask(storeDir, projectId, taskId);
          } catch { /* keep wake queued */ }
        }
        return false;
      }
      return true;
    } finally {
      releaseAdmission();
    }
  }

  /** A session younger than one day keeps its context; older ones start fresh. */
  private reusableVendorSession(
    projectId: string, personaId: string, worktreeId: string,
  ): string | undefined {
    const recent = this.sessions(projectId)
      .filter((session) => session.personaId === personaId
        && session.worktreeId === worktreeId && session.vendorSessionId
        && session.status === 'stopped')
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    if (!recent) return undefined;
    const age = Date.now() - Date.parse(recent.startedAt);
    if (!Number.isFinite(age) || age >= WAKE_SESSION_MAX_AGE_MS) return undefined;
    return recent.vendorSessionId ?? undefined;
  }

  async stopSession(id: string): Promise<boolean> {
    const summaries = this.registry.projects.list()
      .flatMap((project) => readSessions(this.summaryFile(project.id)));
    const session = summaries.find((s) => s.id === id && s.status === 'running');
    if (!session || this.stoppingSessions.has(id)) return false;
    this.stoppingSessions.add(id);
    await this.drainDeliveries(id);
    try {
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
      const lock = this.worktreeLocks.get(session.worktreeId);
      if (lock?.sessionId === id) {
        await this.releaseWorktreeLock(session.projectId, session.worktreeId);
      }
      return true;
    } finally {
      this.stoppingSessions.delete(id);
    }
  }

  /**
   * The hard stop ends the record for good. The ordinary stop is a one-shot
   * interrupt that keeps the session reusable; the hard stop serves worktree
   * deletion, where no resume may follow.
   */
  async hardStopSession(id: string): Promise<boolean> {
    const summaries = this.registry.projects.list()
      .flatMap((project) => readSessions(this.summaryFile(project.id)));
    const session = summaries.find((s) => s.id === id && s.status === 'running');
    if (!session || this.stoppingSessions.has(id)) return false;
    this.stoppingSessions.add(id);
    await this.drainDeliveries(id);
    try {
      if (session.vendorSessionId) {
        try {
          await this.adapter.interruptSession(session.vendorSessionId);
        } catch {
          return false;
        }
      }
      endSession(this.summaryFile(session.projectId), id, 'failed');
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
      const lock = this.worktreeLocks.get(session.worktreeId);
      if (lock?.sessionId === id) {
        await this.releaseWorktreeLock(session.projectId, session.worktreeId);
      }
      return true;
    } finally {
      this.stoppingSessions.delete(id);
    }
  }

  /**
   * A stopped session releases the worktree binding its launch created, like the
   * CLI run does on exit. A binding that predated the session stays.
   */
  private releaseSessionBinding(session: SessionSummary, sessionId: string): void {
    const personaId = session.personaId;
    const worktreeId = session.worktreeId;
    if (!personaId || !worktreeId) return;
    if (this.consumedBindings.has(sessionId)) return;
    if (this.reservedPersonas.has(personaId)) return;
    const rows = this.registry.sessions.list(session.projectId)
      .filter((row) => row.worktreeId === worktreeId && row.personaId === personaId);
    const ownsBinding = this.restoredWakeBindings.has(sessionId)
      || rows.some((row) => row.id === sessionId && row.createdBinding);
    if (!ownsBinding) return;
    if (rows.some((row) => row.id !== sessionId && !row.endedAt)) return;
    this.restoredWakeBindings.delete(sessionId);
    const bound = this.registry.bindings.forWorktree(worktreeId);
    if (!bound || bound.id !== personaId) {
      this.consumedBindings.add(sessionId);
      return;
    }
    try {
      releasePersona(this.registry, this.storeOf(session.projectId), personaId);
      this.consumedBindings.add(sessionId);
    } catch {
      // A failed release must not fail the stop; the worktree guard still protects it.
    }
  }
}
