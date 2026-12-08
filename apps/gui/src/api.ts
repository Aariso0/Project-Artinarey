import type {
  GuiAgent, GuiChatThread, GuiMail, GuiMailBody, GuiPendingWake, GuiPersona, GuiProject,
  GuiQueueEntry, GuiReconnectResult, GuiWorktree, GuiWorktreeLock,
} from '../../../packages/daemon/src/gui.ts';
export type {
  GuiAgent, GuiChatThread, GuiMail, GuiMailBody, GuiPendingWake, GuiPersona, GuiProject,
  GuiQueueEntry, GuiReconnectResult, GuiWorktree, GuiWorktreeLock,
} from '../../../packages/daemon/src/gui.ts';

export type GuiProjectSetup = {
  projectId: string;
  worktreeId: string;
  path: string;
  name: string;
  hooksNote: string;
  globalIgnore: string;
};

export type DaemonError = { code: string; message: string };

type Envelope<T> = { ok: true; result: T } | { ok: false; error: DaemonError };

export type InvokeFn = (command: string, args: Record<string, unknown>) => Promise<unknown>;

export type MailQuery = {
  projectId: string;
  recipient?: string;
  thread?: string;
  limit?: number;
  personaId?: string;
};

export type GuiTask = {
  id: string; title: string; status: string; assignee: string | null;
  worktreeId: string | null; updatedAt: string;
};

export type GuiLease = {
  id: string; projectId: string; worktreeId: string; personaId: string;
  paths: string[]; reason: string; expiresAt: string | null;
};

export type GuiSession = {
  id: string; projectId: string; worktreeId: string; personaId: string;
  vendor: string; vendorSessionId: string | null; status: string;
  startedAt: string; endedAt: string | null;
};

export type GuiPreMerge = {
  id: string; worktreeId: string; status: string; summary: string; checkedAt: string;
};

export type GuiAudit = { id: string; at: string; type: string; text: string };

export type GuiApproval = {
  id: string; projectId: string; kind: string; summary: string; status: string;
  worktreeId: string | null; requestedAt: string;
};

export type GuiChatReply = {
  id: string;
  text: string;
  queued: false;
  copiedTo: null;
  sessionId: string;
  approvalId?: string;
};

export type GuiRemovalResult = {
  removed: true;
  auditWritten: boolean;
  auditError?: string;
};

export type GuiStorage = {
  dataRoot: string;
  projects: Array<{ id: string; name: string; storeDir: string; bytes: number; freeBytes: number }>;
};

export type GuiMovePhase =
  | 'idle' | 'preflight' | 'paused' | 'copying' | 'verifying' | 'switching'
  | 'rebuilding' | 'resuming' | 'done' | 'undo' | 'offline';

export type GuiMoveStatus = {
  phase: GuiMovePhase; projectId: string; source: string; target: string;
  bytesCopied: number; bytesTotal: number; verified: boolean; error: string | null;
  startedAt: string | null; updatedAt: string | null;
};

export type GuiApi = {
  projects(): Promise<GuiProject[]>;
  personas(projectId: string): Promise<GuiPersona[]>;
  worktrees(projectId: string): Promise<GuiWorktree[]>;
  mail(query: MailQuery): Promise<GuiMail[]>;
  mailBody(projectId: string, mailId: string): Promise<GuiMailBody>;
  tasks(projectId: string): Promise<GuiTask[]>;
  leases(projectId: string): Promise<GuiLease[]>;
  sessions(projectId: string): Promise<GuiSession[]>;
  preMerge(projectId: string): Promise<GuiPreMerge[]>;
  audit(projectId: string, limit?: number): Promise<GuiAudit[]>;
  approvals(projectId?: string): Promise<GuiApproval[]>;
  approve(id: string, decision: 'approved' | 'rejected', by: string): Promise<{ id: string; status: string }>;
  autoApprove(worktreeId: string, enabled: boolean): Promise<{ worktreeId: string; enabled: boolean }>;
  stopSession(id: string): Promise<{ stopped: boolean }>;
  openProject(path: string): Promise<GuiProjectSetup>;
  cloneProject(url: string, target: string): Promise<GuiProjectSetup>;
  createWorktree(projectId: string, branch: string, path?: string): Promise<{ id: string; path: string }>;
  adoptWorktree(projectId: string, path: string): Promise<{ id: string; path: string }>;
  removeWorktree(projectId: string, worktreeId: string): Promise<GuiRemovalResult>;
  deleteWorktree(projectId: string, worktreeId: string): Promise<GuiRemovalResult>;
  removeProject(projectId: string): Promise<GuiRemovalResult>;
  deleteProject(projectId: string): Promise<GuiRemovalResult>;
  setHomeWorktree(projectId: string, personaId: string, worktreeId: string): Promise<{ ok: true }>;
  createPersona(projectId: string, role: string, name?: string): Promise<{ id: string }>;
  chat(projectId: string, message: string, personaId: string, sessionId?: string): Promise<GuiChatReply>;
  chatThread(projectId: string, personaId: string): Promise<GuiChatThread>;
  chatNewSession(projectId: string, personaId: string, confirm: boolean): Promise<GuiChatReply>;
  reconnectOpencode(): Promise<GuiReconnectResult>;
  storage(): Promise<GuiStorage>;
  setStorage(dataRoot: string): Promise<{ dataRoot: string }>;
  movePreflight(projectId: string, target: string): Promise<GuiMoveStatus>;
  moveStart(projectId: string, target: string): Promise<GuiMoveStatus>;
  moveStatus(projectId: string): Promise<GuiMoveStatus>;
  moveUndo(projectId: string): Promise<GuiMoveStatus>;
  moveDeleteOld(projectId: string): Promise<{ deleted: boolean }>;
  agents(projectId: string): Promise<GuiAgent[]>;
  locks(projectId: string): Promise<GuiWorktreeLock[]>;
  masterLock(projectId: string, worktreeId: string, enabled: boolean): Promise<{ worktreeId: string; enabled: boolean }>;
  queue(projectId: string): Promise<GuiQueueEntry[]>;
  queueMove(projectId: string, id: string, toIndex: number): Promise<{ moved: boolean }>;
  queueJump(projectId: string, id: string): Promise<{ jumped: boolean }>;
  queueCancel(projectId: string, id: string): Promise<{ cancelled: boolean }>;
  pendingWakes(projectId: string): Promise<GuiPendingWake[]>;
  startPendingWake(projectId: string, personaId: string): Promise<{ started: boolean; sessionId: string }>;
  renamePersona(projectId: string, personaId: string, name: string): Promise<{ id: string; name: string }>;
  editTodo(projectId: string, personaId: string, body: string): Promise<{ id: string }>;
  agentStop(projectId: string, personaId: string): Promise<{ stopped: boolean }>;
  agentRestart(projectId: string, personaId: string): Promise<{ restarted: boolean; sessionId: string }>;
  agentNewSession(projectId: string, personaId: string): Promise<{ started: boolean; sessionId: string }>;
  mailRead(projectId: string, mailId: string, read: boolean, personaId?: string): Promise<{ id: string; read: boolean }>;
  mailDelete(projectId: string, mailId: string): Promise<{ id: string; deleted: boolean }>;
  mailEdit(projectId: string, mailId: string, changes: { subject?: string; body?: string }): Promise<{ id: string; edited: boolean }>;
};

type CallArgs = { method: string; params: Record<string, unknown> };

const malformedReply: DaemonError = { code: 'BAD_RESPONSE', message: 'malformed daemon reply' };

function typedError(value: unknown): DaemonError | undefined {
  if (!value || typeof value !== 'object' || !('code' in value) || !('message' in value)) {
    return undefined;
  }
  const error = value as { code: unknown; message: unknown };
  if (typeof error.code !== 'string' || typeof error.message !== 'string') return undefined;
  return { code: error.code, message: error.message };
}

type PayloadShape = 'array' | 'object';

function isShape(value: unknown, shape: PayloadShape): boolean {
  return shape === 'array'
    ? Array.isArray(value)
    : Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A reply is either a bare payload from the native command or an ok/envelope.
 * Every method declares the payload shape it expects: a wrong-shaped reply is a
 * typed error, never an empty result that could be mistaken for real state.
 */
function unwrap<T>(reply: unknown, shape: PayloadShape): T {
  let result: unknown;
  if (Array.isArray(reply) || (reply && typeof reply === 'object')) {
    const envelope = reply as Envelope<T> & { result?: unknown; error?: unknown };
    if (envelope.ok === false) {
      const error = typedError(envelope.error);
      if (error) throw error;
      throw malformedReply;
    } else if (envelope.ok === true && 'result' in envelope) {
      result = envelope.result;
    } else {
      // A bare payload may itself carry `ok: true` (for example setHomeWorktree).
      result = reply;
    }
  } else {
    throw malformedReply;
  }
  if (!isShape(result, shape)) throw malformedReply;
  return result as T;
}

/** The webview knows exactly one command; every feature is a method on it. */
export function createApi(invokeFn: InvokeFn): GuiApi {
  async function call<T>(args: CallArgs, shape: PayloadShape): Promise<T> {
    let reply: unknown;
    try {
      reply = await invokeFn('daemon_call', args);
    } catch (err) {
      throw typedError(err) ?? {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : String(err),
      };
    }
    return unwrap<T>(reply, shape);
  }

  const get = <T>(method: string, params: Record<string, unknown> = {}, shape: PayloadShape = 'object') =>
    call<T>({ method: `gui.${method}`, params }, shape);

  return {
    projects: () => get<GuiProject[]>('projects', {}, 'array'),
    personas: (projectId) => get<GuiPersona[]>('personas', { projectId }, 'array'),
    worktrees: (projectId) => get<GuiWorktree[]>('worktrees', { projectId }, 'array'),
    mail: (query) => get<GuiMail[]>('mail', { ...query }, 'array'),
    mailBody: (projectId, mailId) => get<GuiMailBody>('mailBody', { projectId, mailId }),
    tasks: (projectId) => get<GuiTask[]>('tasks', { projectId }, 'array'),
    leases: (projectId) => get<GuiLease[]>('leases', { projectId }, 'array'),
    sessions: (projectId) => get<GuiSession[]>('sessions', { projectId }, 'array'),
    preMerge: (projectId) => get<GuiPreMerge[]>('preMerge', { projectId }, 'array'),
    audit: (projectId, limit) => get<GuiAudit[]>('audit', { projectId, ...(limit ? { limit } : {}) }, 'array'),
    approvals: (projectId) => get<GuiApproval[]>('approvals', projectId ? { projectId } : {}, 'array'),
    approve: (id, decision, by) => get('approve', { id, decision, by }),
    autoApprove: (worktreeId, enabled) => get('autoApprove', { worktreeId, enabled }),
    stopSession: (id) => get('stopSession', { id }),
    openProject: (path) => get<GuiProjectSetup>('openProject', { path }),
    cloneProject: (url, target) => get<GuiProjectSetup>('cloneProject', { url, target }),
    createWorktree: (projectId, branch, path) =>
      get('createWorktree', { projectId, branch, ...(path ? { path } : {}) }),
    adoptWorktree: (projectId, path) => get('adoptWorktree', { projectId, path }),
    removeWorktree: (projectId, worktreeId) => get('removeWorktree', { projectId, worktreeId }),
    deleteWorktree: (projectId, worktreeId) => get('deleteWorktree', { projectId, worktreeId }),
    removeProject: (projectId) => get('removeProject', { projectId }),
    deleteProject: (projectId) => get('deleteProject', { projectId }),
    setHomeWorktree: (projectId, personaId, worktreeId) =>
      get('setHomeWorktree', { projectId, personaId, worktreeId }),
    createPersona: (projectId, role, name) =>
      get('createPersona', { projectId, role, ...(name ? { name } : {}) }),
    chat: (projectId, message, personaId, sessionId) =>
      get('chat', {
        projectId, message, personaId, ...(sessionId ? { sessionId } : {}),
      }),
    chatThread: (projectId, personaId) =>
      get<GuiChatThread>('chatThread', { projectId, personaId }),
    chatNewSession: (projectId, personaId, confirm) =>
      get('chatNewSession', { projectId, personaId, confirm }),
    reconnectOpencode: () => get<GuiReconnectResult>('reconnectOpencode'),
    storage: () => get<GuiStorage>('storage'),
    setStorage: (dataRoot) => get('setStorage', { dataRoot }),
    movePreflight: (projectId, target) => get('movePreflight', { projectId, target }),
    moveStart: (projectId, target) => get('moveStart', { projectId, target }),
    moveStatus: (projectId) => get('moveStatus', { projectId }),
    moveUndo: (projectId) => get('moveUndo', { projectId }),
    moveDeleteOld: (projectId) => get('moveDeleteOld', { projectId }),
    agents: (projectId) => get<GuiAgent[]>('agents', { projectId }, 'array'),
    locks: (projectId) => get<GuiWorktreeLock[]>('locks', { projectId }, 'array'),
    masterLock: (projectId, worktreeId, enabled) => get('masterLock', { projectId, worktreeId, enabled }),
    queue: (projectId) => get<GuiQueueEntry[]>('queue', { projectId }, 'array'),
    queueMove: (projectId, id, toIndex) => get('queueMove', { projectId, id, toIndex }),
    queueJump: (projectId, id) => get('queueJump', { projectId, id }),
    queueCancel: (projectId, id) => get('queueCancel', { projectId, id }),
    pendingWakes: (projectId) => get<GuiPendingWake[]>('pendingWakes', { projectId }, 'array'),
    startPendingWake: (projectId, personaId) => get('startPendingWake', { projectId, personaId }),
    renamePersona: (projectId, personaId, name) => get('renamePersona', { projectId, personaId, name }),
    editTodo: (projectId, personaId, body) => get('editTodo', { projectId, personaId, body }),
    agentStop: (projectId, personaId) => get('agentStop', { projectId, personaId }),
    agentRestart: (projectId, personaId) => get('agentRestart', { projectId, personaId }),
    agentNewSession: (projectId, personaId) => get('agentNewSession', { projectId, personaId }),
    mailRead: (projectId, mailId, read, personaId) =>
      get('mailRead', { projectId, mailId, read, ...(personaId ? { personaId } : {}) }),
    mailDelete: (projectId, mailId) => get('mailDelete', { projectId, mailId }),
    mailEdit: (projectId, mailId, changes) => get('mailEdit', { projectId, mailId, ...changes }),
  };
}
