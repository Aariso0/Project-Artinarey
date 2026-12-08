import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Bell, ChatCircle, Gear, SquaresFour } from '@phosphor-icons/react';
import type {
  GuiAgent, GuiApproval, GuiAudit, GuiChatReply, GuiChatThread, GuiLease, GuiMail, GuiMoveStatus,
  GuiPendingWake, GuiPersona, GuiPreMerge, GuiProject, GuiProjectSetup, GuiQueueEntry,
  GuiReconnectResult, GuiSession, GuiStorage, GuiTask, GuiWorktree, GuiWorktreeLock,
} from './api.ts';
import { type DaemonError, type GuiApi, type MailQuery } from './api.ts';
import {
  AdoptDialog, AgentsView, ApprovalsView, AuditView, BlockerModal, ChatView, EditTodoDialog, Logo,
  MailView, MyMailView, NewPersonaDialog, NewWorktreeDialog, PersonaMissingDialog, PersonaView, PreMergeView,
  ProjectSetupDialog, ProjectView, RenameAgentDialog, SessionsView, StorageView, TasksView,
  WorktreeView, type AgentHandlers, type MailDraft, type MailHandlers,
} from './components.tsx';
import { Button, ErrorBanner, Modal, Select, Skeleton, TabBar, type TabItem } from './ui.tsx';
import { useMotionTransition } from './motion.ts';
import {
  WORKSPACE_TABS, consumeChatFocusSignal, createShortcutHandler, cycleWorkspaceTab,
  nextChatFocusSignal, type WorkspaceTab,
} from './shortcuts.ts';

export type Snapshots = {
  projects: GuiProject[];
  personas: GuiPersona[];
  worktrees: GuiWorktree[];
  mail: GuiMail[];
  myMail: GuiMail[];
  tasks: GuiTask[];
  leases: GuiLease[];
  sessions: GuiSession[];
  preMerge: GuiPreMerge[];
  audit: GuiAudit[];
  approvals: GuiApproval[];
  storage: GuiStorage | null;
  agents: GuiAgent[];
  agentsError: DaemonError | null;
  locks: GuiWorktreeLock[];
  queue: GuiQueueEntry[];
  pendingWakes: GuiPendingWake[];
};

export type AppProps = {
  api: GuiApi;
  initial?: Partial<Snapshots>;
  initialError?: DaemonError | null;
  initialTab?: WorkspaceTab;
};

export type Scope = { projectId: string; recipient: string; reader: string };
export type ScopeState = { loaded: Scope; request: Scope | null };
export type ScopeAction =
  | { type: 'chooseProject'; projectId: string }
  | { type: 'chooseRecipient'; recipient: string; reader: string }
  | { type: 'chooseReader'; reader: string }
  | { type: 'loadSucceeded'; scope: Scope }
  | { type: 'requestFailed' };

const ALL_RECIPIENTS = 'all';
const USER_READER = 'user';
const EMPTY: Snapshots = {
  projects: [], personas: [], worktrees: [], mail: [], myMail: [], tasks: [], leases: [],
  sessions: [], preMerge: [], audit: [], approvals: [], storage: null,
  agents: [], agentsError: null, locks: [], queue: [], pendingWakes: [],
};

export function initialScopeState(projectId: string): ScopeState {
  return { loaded: { projectId, recipient: ALL_RECIPIENTS, reader: USER_READER }, request: null };
}

/** A pending or failed selection leaves the displayed scope on the last loaded snapshot. */
export function scopeReducer(state: ScopeState, action: ScopeAction): ScopeState {
  switch (action.type) {
    case 'chooseProject':
      return { ...state, request: { projectId: action.projectId, recipient: ALL_RECIPIENTS, reader: USER_READER } };
    case 'chooseRecipient':
      if (!state.loaded.projectId) return state;
      return {
        ...state,
        request: {
          projectId: state.loaded.projectId, recipient: action.recipient, reader: action.reader,
        },
      };
    case 'chooseReader':
      if (!state.loaded.projectId) return state;
      return {
        ...state,
        request: {
          projectId: state.loaded.projectId, recipient: state.loaded.recipient, reader: action.reader,
        },
      };
    case 'loadSucceeded':
      return { loaded: action.scope, request: null };
    case 'requestFailed':
      return { ...state, request: null };
  }
}

export function typedError(value: unknown): DaemonError {
  if (value && typeof value === 'object' && 'code' in value && 'message' in value) {
    const error = value as { code: unknown; message: unknown };
    if (typeof error.code === 'string' && typeof error.message === 'string') return error as DaemonError;
  }
  return {
    code: 'INTERNAL_ERROR',
    message: value instanceof Error ? value.message : String(value),
  };
}

/** What the window tells the user after a manual MCP reconnect. */
export function reconnectNotice(result: GuiReconnectResult): string {
  if (result.status === 'connected') {
    return result.file
      ? `MCP reconnected. OpenCode config: ${result.file}`
      : 'MCP reconnected.';
  }
  if (result.reason === 'invalid_config') {
    return `MCP not reconnected: invalid OpenCode config at ${result.file ?? 'the target file'}. Repair it and try again.`;
  }
  return `MCP reconnect skipped (${result.reason ?? 'unavailable'}).`;
}

/** Callable reconnect action; a skipped connection is a notice, an RPC error is typed. */
export async function reconnectMcp(
  api: GuiApi,
  onNotice: (message: string | null) => void,
  onError: (error: DaemonError | null) => void,
): Promise<void> {
  try {
    const result = await api.reconnectOpencode();
    onError(null);
    onNotice(reconnectNotice(result));
  } catch (err) {
    onNotice(null);
    onError(typedError(err));
  }
}

/** The New persona dialog needs the outcome before it can close or keep the form. */
export async function createPersonaWithOutcome(
  api: GuiApi,
  projectId: string,
  role: string,
  name: string,
  onSuccess: (role: string) => void,
): Promise<DaemonError | null> {
  try {
    await api.createPersona(projectId, role, name || undefined);
    onSuccess(role);
    return null;
  } catch (err) {
    return typedError(err);
  }
}

export function scopedMailQuery(projectId: string, recipient: string, reader = USER_READER): MailQuery {
  return recipient === ALL_RECIPIENTS
    ? { projectId, personaId: reader }
    : { projectId, recipient, personaId: reader };
}

export function myMailQuery(projectId: string): MailQuery {
  return { projectId, recipient: USER_READER, personaId: USER_READER };
}

export function mailRecipientOptions(personas: GuiPersona[]): string[] {
  return [ALL_RECIPIENTS, ...new Set(personas.map((persona) => persona.role).filter(Boolean))];
}

/** The reader decides whose read state the mail list shows. */
export function mailReaderOptions(personas: GuiPersona[]): Array<{ value: string; label: string }> {
  return [
    { value: USER_READER, label: 'User' },
    ...personas.map((persona) => ({ value: persona.id, label: `${persona.name} (${persona.role})` })),
  ];
}

/** A recipient filter names one persona, so that persona reads its own mail. */
export function mailReaderFor(personas: GuiPersona[], recipient: string, current: string): string {
  if (recipient === ALL_RECIPIENTS) return current;
  const found = personas.find((persona) => persona.id === recipient
    || persona.role === recipient
    || persona.name === recipient);
  return found?.id ?? current;
}

export type ChatPersonaTarget = { id: string; label: string };

export function chatPersonaTargets(personas: GuiPersona[]): ChatPersonaTarget[] {
  const roleCounts = new Map<string, number>();
  for (const persona of personas) {
    roleCounts.set(persona.role, (roleCounts.get(persona.role) ?? 0) + 1);
  }
  return personas.map((persona) => ({
    id: persona.id,
    label: (roleCounts.get(persona.role) ?? 0) > 1
      ? `${persona.role} (${persona.name})`
      : persona.role,
  }));
}

export type ChatRepliesByRole = Record<string, GuiChatReply[]>;

/** Each persona keeps its own thread; choosing a persona never mixes conversations. */
export function chatThread(repliesByRole: ChatRepliesByRole, role: string): GuiChatReply[] {
  return Object.hasOwn(repliesByRole, role) ? repliesByRole[role] : [];
}

export function appendChatReply(
  repliesByRole: ChatRepliesByRole,
  role: string,
  reply: GuiChatReply,
): ChatRepliesByRole {
  return { ...repliesByRole, [role]: [...chatThread(repliesByRole, role), reply] };
}

export type ScopedChatThread = { projectId: string; personaId: string; thread: GuiChatThread };

const EMPTY_CHAT_THREAD: GuiChatThread = { sessionId: null, thinking: false, messages: [] };

export function scopedChatThread(
  state: ScopedChatThread,
  projectId: string,
  personaId: string,
): GuiChatThread {
  return state.projectId === projectId && state.personaId === personaId
    ? state.thread
    : EMPTY_CHAT_THREAD;
}

export type PersonaChatSend = {
  api: GuiApi;
  projectId: string;
  message: string;
  personaId: string;
  role: string;
  personaExists: boolean;
  sessionId?: string;
  confirmCreate: () => Promise<boolean>;
  onReply: (reply: GuiChatReply) => void;
  onError: (error: DaemonError) => void;
  onCreated: () => void;
  onDelivered: () => void;
};

export type PendingChatDecide = (create: boolean) => void;

/** Resolve an abandoned persona dialog as No so its chat promise cannot hang. */
export function cancelPendingChat(ref: { current: PendingChatDecide | null }): void {
  ref.current?.(false);
  ref.current = null;
}

/** A missing persona is created only after an explicit Yes; No never writes. */
export async function sendChatToPersona(input: PersonaChatSend): Promise<boolean> {
  const { api, projectId, message, personaId, role, personaExists } = input;
  if (!message || !personaId) return false;
  let target = personaId;
  if (!personaExists) {
    if (!await input.confirmCreate()) return false;
    try {
      const created = await api.createPersona(projectId, role);
      target = created.id;
      input.onCreated();
    } catch (err) {
      input.onError(typedError(err));
      return false;
    }
  }
  try {
    input.onReply(await api.chat(projectId, message, target, input.sessionId));
    input.onDelivered();
    return true;
  } catch (err) {
    input.onError(typedError(err));
    return false;
  }
}

/** Loads a full snapshot without writing it: callers decide whether it is still current. */
export async function loadSnapshots(
  api: GuiApi,
  projectId: string,
  recipient: string,
  reader = USER_READER,
): Promise<Snapshots> {
  if (!projectId) {
    const [projects, storage] = await Promise.all([api.projects(), api.storage()]);
    return { ...EMPTY, projects, storage };
  }
  const agentsRequest = api.agents(projectId).then(
    (agents) => ({ agents, agentsError: null }),
    (err: unknown) => ({ agents: [] as GuiAgent[], agentsError: typedError(err) }),
  );
  const [
    projects, personas, worktrees, mail, myMail, tasks, leases, sessions, preMerge, audit,
    approvals, storage, locks, queue, pendingWakes,
  ] = await Promise.all([
    api.projects(), api.personas(projectId), api.worktrees(projectId),
    api.mail(scopedMailQuery(projectId, recipient, reader)),
    api.mail(myMailQuery(projectId)), api.tasks(projectId),
    api.leases(projectId), api.sessions(projectId), api.preMerge(projectId),
    api.audit(projectId), api.approvals(projectId), api.storage(),
    api.locks(projectId), api.queue(projectId),
    api.pendingWakes(projectId),
  ]);
  const { agents, agentsError } = await agentsRequest;
  return {
    projects, personas, worktrees, mail, myMail, tasks, leases, sessions, preMerge,
    audit, approvals, storage, agents, agentsError, locks, queue, pendingWakes,
  };
}

type LiveScope = { scope: Scope; version: number };

/** Only the newest scope load may publish snapshots; refresh never claims this guard. */
export function createScopeGuard() {
  let seq = 0;
  let mutationVersion = 0;
  return {
    next: () => ++seq,
    isCurrent: (claimed: number) => claimed === seq,
    snapshotsChanged: () => { mutationVersion++; },
    async loadRequested(
      claimed: number,
      isActive: () => boolean,
      load: () => Promise<Snapshots>,
      publish: (next: Snapshots) => void,
    ) {
      while (isActive() && claimed === seq) {
        const version = mutationVersion;
        const next = await load();
        if (!isActive() || claimed !== seq) return;
        // A successful action can invalidate any collection in the snapshot.
        if (version !== mutationVersion) continue;
        publish(next);
        return;
      }
    },
  };
}

/**
 * Refresh reads the live loaded scope and drops replies whose scope changed while
 * the request was in flight, so a late action cannot overwrite a newer scope.
 */
export function refreshLoadedScope(
  loadAll: (projectId: string, recipient: string, reader: string) => Promise<Snapshots>,
  liveScope: { current: LiveScope },
  setSnapshots: (next: Snapshots) => void,
  setError: (error: DaemonError) => void,
): () => void {
  let seq = 0;
  return () => {
    const started = liveScope.current;
    const claimed = ++seq;
    void loadAll(started.scope.projectId, started.scope.recipient, started.scope.reader).then((next) => {
      if (claimed !== seq || liveScope.current.version !== started.version) return;
      setSnapshots(next);
    }).catch((err) => {
      if (claimed === seq && liveScope.current.version === started.version) setError(typedError(err));
    });
  };
}

type Section = 'workspace' | 'chat' | 'approvals' | 'storage';
type TabValue = WorkspaceTab;

type Blocker = { project: string; worktree: string; persona: string; action: string };
type PendingChat = { message: string; role: string; decide: PendingChatDecide };
type Confirmation = {
  title: string;
  description: string;
  label: string;
  action: () => Promise<unknown>;
  success: string;
  refresh?: boolean;
};

export type ConfirmationKind =
  | 'worktree-remove' | 'worktree-delete' | 'project-remove' | 'project-delete' | 'chat-restart'
  | 'mail-read' | 'mail-unread' | 'mail-delete' | 'mail-edit';

export function confirmationCopy(kind: ConfirmationKind, name: string): {
  title: string; description: string; label: string;
} {
  switch (kind) {
    case 'worktree-remove':
      return {
        title: 'Remove worktree from Artinarey?',
        description:
          `${name} will be unregistered. Its folder and Git worktree stay on disk. `
          + 'Personas homed here are unassigned.',
        label: 'Remove worktree',
      };
    case 'worktree-delete':
      return {
        title: 'Delete worktree folder?',
        description:
          `${name} and its Artinarey registration will be deleted. This cannot be undone. `
          + 'Personas homed here are unassigned.',
        label: 'Delete worktree',
      };
    case 'project-remove':
      return {
        title: 'Remove project from Artinarey?',
        description: `${name} will be unregistered. Its repository and store folders stay on disk.`,
        label: 'Remove project',
      };
    case 'project-delete':
      return {
        title: 'Delete project folders?',
        description: `${name}, its worktrees and its store will be deleted. This cannot be undone.`,
        label: 'Delete project',
      };
    case 'chat-restart':
      return {
        title: 'Stop the busy session?',
        description: `${name} is still working. Its session will be stopped before a new one starts in the same worktree.`,
        label: 'Stop and restart',
      };
    case 'mail-read':
      return {
        title: 'Mark this mail as read?',
        description: `${name} will be marked as read for the selected reader.`,
        label: 'Mark read',
      };
    case 'mail-unread':
      return {
        title: 'Mark this mail as unread?',
        description: `${name} will be marked as unread for the selected reader.`,
        label: 'Mark unread',
      };
    case 'mail-delete':
      return {
        title: 'Delete this mail permanently?',
        description: `${name} will be deleted from the store. This cannot be undone.`,
        label: 'Delete mail',
      };
    case 'mail-edit':
      return {
        title: 'Save this mail edit?',
        description: `${name} will be rewritten in place. Its id and addressing stay the same.`,
        label: 'Save edit',
      };
  }
}

export type ConfirmRequest = (
  kind: ConfirmationKind,
  name: string,
  action: () => Promise<unknown>,
  success: string,
) => void;

/** Every mail change goes through the confirmation the user has to accept. */
export function createMailHandlers(input: {
  api: GuiApi;
  projectId: string;
  readerId: string;
  confirm: ConfirmRequest;
}): MailHandlers {
  return {
    markRead: (mail, read) => input.confirm(
      read ? 'mail-read' : 'mail-unread',
      mail.subject,
      () => input.api.mailRead(input.projectId, mail.id, read, input.readerId),
      read ? 'Mail marked as read.' : 'Mail marked as unread.',
    ),
    remove: (mail) => input.confirm(
      'mail-delete',
      mail.subject,
      () => input.api.mailDelete(input.projectId, mail.id),
      'Mail deleted.',
    ),
    saveEdit: (draft) => input.confirm(
      'mail-edit',
      draft.subject,
      () => input.api.mailEdit(input.projectId, draft.mailId, {
        subject: draft.subject,
        ...(draft.body.trim() ? { body: draft.body } : {}),
      }),
      'Mail edited.',
    ),
  };
}

export function createAgentHandlers(input: {
  api: GuiApi;
  projectId: string;
  run: (action: () => Promise<unknown>, success?: string) => void;
  rename: (personaId: string) => void;
  editTodo: (personaId: string) => void;
}): AgentHandlers {
  return {
    stop: (personaId) => input.run(
      () => input.api.agentStop(input.projectId, personaId), 'Agent stopped.',
    ),
    restart: (personaId) => input.run(
      () => input.api.agentRestart(input.projectId, personaId), 'Agent restarted.',
    ),
    newSession: (personaId) => input.run(
      () => input.api.agentNewSession(input.projectId, personaId), 'New session started.',
    ),
    rename: (personaId) => input.rename(personaId),
    editTodo: (personaId) => input.editTodo(personaId),
    queueMove: (id, toIndex) => input.run(
      () => input.api.queueMove(input.projectId, id, toIndex), 'Queue reordered.',
    ),
    queueJump: (id) => input.run(
      () => input.api.queueJump(input.projectId, id), 'Queue entry moved to the front.',
    ),
    queueCancel: (id) => input.run(
      () => input.api.queueCancel(input.projectId, id), 'Queue entry cancelled.',
    ),
    startPendingWake: (personaId) => input.run(
      () => input.api.startPendingWake(input.projectId, personaId), 'Pending wake started.',
    ),
  };
}

function parseBlocker(error: DaemonError): Blocker | null {
  if (error.code !== 'WORKTREE_BLOCKED') return null;
  const [project = '', worktree = '', persona = '', ...rest] = error.message.split('|');
  return { project, worktree, persona, action: rest.join('|') || 'continue' };
}

export function AppView({
  api, snapshots, loadedScope, error, notice, loading, scopeLoading, section, onSection,
  onChooseProject, onChooseRecipient, onChooseReader, onRefresh, onActionError, onNotice,
  onReconnect, initialTab = 'tasks',
}: {
  api: GuiApi;
  snapshots: Snapshots;
  loadedScope: Scope;
  error: DaemonError | null;
  notice: string | null;
  loading: boolean;
  scopeLoading: boolean;
  section: Section;
  onSection: (section: Section) => void;
  onChooseProject: (projectId: string) => void;
  onChooseRecipient: (recipient: string) => void;
  onChooseReader: (reader: string) => void;
  onRefresh: () => void;
  onActionError: (error: DaemonError) => void;
  onNotice: (message: string | null) => void;
  onReconnect: () => void;
  initialTab?: WorkspaceTab;
}) {
  const transition = useMotionTransition('spring');
  const [tab, setTab] = useState<TabValue>(initialTab);
  const [repliesByRole, setRepliesByRole] = useState<ChatRepliesByRole>({});
  const [chatBusy, setChatBusy] = useState(false);
  const chatBusyCount = useRef(0);
  const beginChatBusy = useCallback(() => {
    chatBusyCount.current += 1;
    setChatBusy(true);
  }, []);
  const endChatBusy = useCallback(() => {
    chatBusyCount.current = Math.max(0, chatBusyCount.current - 1);
    if (chatBusyCount.current === 0) setChatBusy(false);
  }, []);
  const [chatFocusSignal, setChatFocusSignal] = useState(0);
  const chatInputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState('');
  const [setup, setSetup] = useState(false);
  const [newWorktree, setNewWorktree] = useState(false);
  const [newPersona, setNewPersona] = useState(false);
  const [adopt, setAdopt] = useState(false);
  const [chatPersonaId, setChatPersonaId] = useState('');
  const replies = chatThread(repliesByRole, chatPersonaId);
  const [chatThreadState, setChatThreadState] = useState<ScopedChatThread>({
    projectId: '', personaId: '', thread: EMPTY_CHAT_THREAD,
  });
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const confirmationResolve = useRef<((accepted: boolean) => void) | null>(null);
  const [pendingChat, setPendingChat] = useState<PendingChat | null>(null);
  const pendingChatDecide = useRef<PendingChatDecide | null>(null);
  const [blocker, setBlocker] = useState<Blocker | null>(null);
  const [move, setMove] = useState<GuiMoveStatus | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState('');
  const [selectedMailId, setSelectedMailId] = useState('');
  const [mailDraft, setMailDraft] = useState<MailDraft | null>(null);
  const [renameAgent, setRenameAgent] = useState<{ id: string; name: string } | null>(null);
  const [todoAgent, setTodoAgent] = useState<{ id: string; todo: string } | null>(null);

  const selectedProject = snapshots.projects.find((p) => p.id === loadedScope.projectId)
    ?? snapshots.projects[0];
  const projectId = selectedProject?.id ?? '';
  const visibleChatThread = scopedChatThread(chatThreadState, projectId, chatPersonaId);
  const chatProjectGeneration = useRef(0);
  const chatSelection = useRef({ projectId, personaId: chatPersonaId });
  useLayoutEffect(() => {
    chatSelection.current = { projectId, personaId: chatPersonaId };
  }, [projectId, chatPersonaId]);
  function applyChatThread(id: string, personaId: string, next: GuiChatThread) {
    if (chatSelection.current.projectId !== id || chatSelection.current.personaId !== personaId) return;
    setChatThreadState({ projectId: id, personaId, thread: next });
  }
  const pending = approvalsPending(snapshots.approvals);
  const visibleMove = move && move.projectId === projectId ? move : null;
  const selectedAgent = snapshots.agents.find((agent) => agent.id === selectedAgentId)
    ?? snapshots.agents[0] ?? null;
  const selectedMail = snapshots.mail.find((mail) => mail.id === selectedMailId)
    ?? snapshots.mail[0] ?? null;
  const masterLocks = Object.fromEntries(snapshots.locks.map((lock) => [lock.worktreeId, lock.master]));
  const modalOpen = setup || newWorktree || newPersona || pendingChat !== null
    || adopt || blocker !== null || confirmation !== null
    || renameAgent !== null || todoAgent !== null;

  useLayoutEffect(() => () => { chatProjectGeneration.current += 1; }, [projectId]);

  useEffect(() => {
    setMove(null);
    setTarget('');
    setRepliesByRole({});
    setChatPersonaId('');
    setChatThreadState({ projectId, personaId: '', thread: EMPTY_CHAT_THREAD });
    finishConfirmation(false);
    setPendingChat(null);
    return () => cancelPendingChat(pendingChatDecide);
  }, [projectId]);

  useEffect(() => {
    if (section !== 'storage' || !projectId) return;
    let active = true;
    void api.moveStatus(projectId).then((status) => {
      if (!active) return;
      setMove((current) => current && current.projectId === projectId ? current : status);
    }).catch((err) => {
      if (active) onActionError(typedError(err));
    });
    return () => { active = false; };
  }, [api, section, projectId, onActionError]);

  useEffect(() => {
    if (section !== 'chat' || !projectId || !chatPersonaId) return;
    let active = true;
    const generation = chatProjectGeneration.current;
    const load = async () => {
      try {
        const next = await api.chatThread(projectId, chatPersonaId);
        if (active && chatProjectGeneration.current === generation) {
          applyChatThread(projectId, chatPersonaId, next);
        }
      } catch {
        return;
      }
    };
    void load();
    const timer = window.setInterval(() => { void load(); }, 1200);
    return () => { active = false; window.clearInterval(timer); };
  }, [api, section, projectId, chatPersonaId]);

  const chatFocusHandled = useCallback(() => {
    setChatFocusSignal(consumeChatFocusSignal);
  }, []);

  async function run(action: () => Promise<unknown>, success?: string, opts?: { refresh?: boolean }) {
    setBusy(true);
    try {
      await action();
      if (success) onNotice(success);
      if (opts?.refresh !== false) onRefresh();
    } catch (err) {
      const typed = typedError(err);
      const found = parseBlocker(typed);
      if (found) setBlocker(found);
      else onActionError(typed);
    } finally {
      setBusy(false);
    }
  }

  async function addProject(action: () => Promise<GuiProjectSetup>) {
    setBusy(true);
    try {
      const result = await action();
      onNotice(`Project ${result.name} added.`);
      onChooseProject(result.projectId);
      onRefresh();
    } catch (err) {
      onActionError(typedError(err));
    } finally {
      setBusy(false);
    }
  }

  function finishConfirmation(accepted: boolean) {
    const resolve = confirmationResolve.current;
    confirmationResolve.current = null;
    resolve?.(accepted);
    setConfirmation(null);
  }

  function requestConfirmation(
    kind: ConfirmationKind,
    name: string,
    action: () => Promise<unknown>,
    success: string,
    opts?: { refresh?: boolean },
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      confirmationResolve.current = resolve;
      setConfirmation({ ...confirmationCopy(kind, name), action, success, refresh: opts?.refresh });
    });
  }

  const mailHandlers = createMailHandlers({
    api,
    projectId,
    readerId: loadedScope.reader,
    confirm: requestConfirmation,
  });

  const agentHandlers = createAgentHandlers({
    api,
    projectId,
    run: (action, success) => { void run(action, success); },
    rename: (personaId) => {
      const agent = snapshots.agents.find((row) => row.id === personaId);
      setRenameAgent({ id: personaId, name: agent?.name ?? '' });
    },
    editTodo: (personaId) => {
      const agent = snapshots.agents.find((row) => row.id === personaId);
      setTodoAgent({ id: personaId, todo: agent?.todo ?? '' });
    },
  });

  const shortcutHandler = useMemo(() => createShortcutHandler({
    nextTab: () => setTab((current) => cycleWorkspaceTab(current, 1)),
    previousTab: () => setTab((current) => cycleWorkspaceTab(current, -1)),
    selectTab: (index) => {
      const next = WORKSPACE_TABS[index];
      if (next) setTab(next);
    },
    focusChat: () => {
      onSection('chat');
      setChatFocusSignal(nextChatFocusSignal);
    },
    reconnect: onReconnect,
    newSession: () => {
      if (section === 'chat') {
        const target = snapshots.agents.find((agent) => agent.id === chatPersonaId);
        if (target) void newChatSession(target.id);
        return;
      }
      if (selectedAgent) agentHandlers.newSession(selectedAgent.id);
    },
    toggleRead: () => {
      if (selectedMail) mailHandlers.markRead(selectedMail, !selectedMail.read);
    },
    editMail: () => {
      if (selectedMail) {
        setMailDraft((current) => current?.mailId === selectedMail.id
          ? current
          : { mailId: selectedMail.id, subject: selectedMail.subject, body: '' });
      }
    },
    deleteMail: () => {
      if (selectedMail) mailHandlers.remove(selectedMail);
    },
  }, () => modalOpen), [
    modalOpen, onSection, onReconnect, agentHandlers, mailHandlers, selectedAgent, selectedMail,
    section, chatPersonaId, snapshots.agents, projectId, visibleChatThread.thinking, api, onRefresh, onActionError,
  ]);

  useEffect(() => {
    window.addEventListener('keydown', shortcutHandler);
    return () => window.removeEventListener('keydown', shortcutHandler);
  }, [shortcutHandler]);

  async function reloadChatThread(id: string, personaId: string) {
    const generation = chatProjectGeneration.current;
    try {
      const next = await api.chatThread(id, personaId);
      if (chatProjectGeneration.current === generation) applyChatThread(id, personaId, next);
    } catch {
      return;
    }
  }

  async function startChatSession(id: string, personaId: string, confirm: boolean): Promise<'ok' | 'needs_confirmation'> {
    const generation = chatProjectGeneration.current;
    beginChatBusy();
    try {
      const reply = await api.chatNewSession(id, personaId, confirm);
      if (chatProjectGeneration.current === generation) {
        setRepliesByRole((current) => appendChatReply(current, personaId, reply));
        await reloadChatThread(id, personaId);
      }
      onRefresh();
      return 'ok';
    } catch (err) {
      const typed = typedError(err);
      if (typed.code === 'NEEDS_CONFIRMATION') return 'needs_confirmation';
      throw typed;
    } finally {
      endChatBusy();
    }
  }

  async function newChatSession(personaId: string): Promise<boolean> {
    if (!projectId || !personaId) return false;
    if (chatBusy) {
      onNotice('Wait for the current chat request to finish before starting a new session.');
      return false;
    }
    const persona = snapshots.agents.find((agent) => agent.id === personaId);
    const label = persona?.name || personaId;
    const confirmedRestart = async () => {
      const result = await startChatSession(projectId, personaId, true);
      if (result !== 'ok') throw { code: 'NEEDS_CONFIRMATION', message: 'Session still busy; confirm restart again.' };
    };
    try {
      if (visibleChatThread.thinking) {
        return requestConfirmation('chat-restart', label, confirmedRestart, 'New session started.');
      }
      const result = await startChatSession(projectId, personaId, false);
      if (result === 'ok') return true;
      if (chatSelection.current.projectId !== projectId
          || chatSelection.current.personaId !== personaId) {
        onNotice('The Chat target changed; start the new session again for the selected persona.');
        return false;
      }
      return requestConfirmation('chat-restart', label, confirmedRestart, 'New session started.');
    } catch (err) {
      onActionError(typedError(err));
      return false;
    }
  }

  const tabs: TabItem[] = [
    {
      value: 'tasks', label: 'Tasks & leases',
      content: <TasksView
        tasks={snapshots.tasks}
        leases={snapshots.leases}
        worktrees={snapshots.worktrees}
        autoApprove={Object.fromEntries(snapshots.worktrees.map((w) => [w.id, w.autoApprove]))}
        busy={busy}
        onAutoApprove={(worktreeId, enabled) => void run(
          () => api.autoApprove(worktreeId, enabled),
          `Auto-approve ${enabled ? 'enabled' : 'disabled'}.`,
        )}
      />,
    },
    {
      value: 'sessions', label: 'Sessions', badge: snapshots.sessions.filter((s) => s.status === 'running').length,
      content: <SessionsView
        sessions={snapshots.sessions}
        busy={busy}
        onStop={(id) => void run(() => api.stopSession(id), 'Session stopped.')}
      />,
    },
    {
      value: 'premerge', label: 'Pre-merge',
      content: <PreMergeView rows={snapshots.preMerge} />,
    },
    {
      value: 'audit', label: 'Audit',
      content: <AuditView rows={snapshots.audit} />,
    },
    {
      value: 'agents', label: 'Agents', badge: snapshots.queue.length,
      content: <AgentsView
        agents={snapshots.agents}
        error={snapshots.agentsError}
        queue={snapshots.queue}
        pendingWakes={snapshots.pendingWakes}
        projects={snapshots.projects}
        selectedAgentId={selectedAgent?.id ?? ''}
        onSelectAgent={setSelectedAgentId}
        handlers={agentHandlers}
        busy={busy}
      />,
    },
    {
      value: 'mail', label: 'My mail', badge: snapshots.myMail.filter((mail) => !mail.read).length,
      content: <MyMailView
        mail={snapshots.myMail}
        api={api}
        projectId={projectId}
        busy={busy}
        onReadChange={(mail, read) => {
          if (!projectId) return;
          void run(() => api.mailRead(projectId, mail.id, read, 'user'));
        }}
      />,
    },
  ];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <Logo />
          <div>
            <p className="brand-name">Artinarey</p>
            <p className="brand-note">Workspace</p>
          </div>
        </div>

        <nav className="source-list" aria-label="Sections">
          <button
            type="button"
            className={`source-item${section === 'workspace' ? ' is-selected' : ''}`}
            onClick={() => onSection('workspace')}
            aria-current={section === 'workspace' ? 'page' : undefined}
          ><SquaresFour size={16} aria-hidden="true" /><span>Overview</span></button>
          <button
            type="button"
            className={`source-item${section === 'chat' ? ' is-selected' : ''}`}
            onClick={() => onSection('chat')}
            aria-current={section === 'chat' ? 'page' : undefined}
          ><ChatCircle size={16} aria-hidden="true" /><span>Chat</span></button>
          <button
            type="button"
            className={`source-item${section === 'approvals' ? ' is-selected' : ''}`}
            onClick={() => onSection('approvals')}
            aria-current={section === 'approvals' ? 'page' : undefined}
          >
            <Bell size={16} aria-hidden="true" /><span>Approvals</span>
            {pending > 0 && <span className="source-badge">{pending}</span>}
          </button>
          <button
            type="button"
            className={`source-item${section === 'storage' ? ' is-selected' : ''}`}
            onClick={() => onSection('storage')}
            aria-current={section === 'storage' ? 'page' : undefined}
          ><Gear size={16} aria-hidden="true" /><span>Storage</span></button>
        </nav>

        <div className="sidebar-fields">
          <Select
            id="project-select"
            label="Project"
            value={loadedScope.projectId}
            options={snapshots.projects.map((p) => ({ value: p.id, label: p.name }))}
            onChange={onChooseProject}
          />
          {section === 'workspace' && (
            <Select
              id="recipient-select"
              label="Mail recipient"
              value={loadedScope.recipient}
              options={mailRecipientOptions(snapshots.personas).map((value) => ({
                value, label: value === ALL_RECIPIENTS ? 'All recipients' : value,
              }))}
              onChange={onChooseRecipient}
            />
          )}
        </div>

        <p className="sidebar-note">Local only. The daemon makes no outbound model call.</p>
      </aside>

      <main className="content">
        <header className="page-header">
          <div>
            <h1>{selectedProject?.name ?? 'No project selected'}</h1>
            <p>
              {selectedProject
                ? `Store ${selectedProject.storeDir} · ${selectedProject.status}`
                : 'Register a project to see its state here.'}
            </p>
          </div>
          <div className="header-actions">
            <Button onClick={() => setSetup(true)}>Add project</Button>
            <Button onClick={() => setNewWorktree(true)} disabled={!projectId}>New worktree</Button>
            <Button onClick={() => setAdopt(true)} disabled={!projectId}>Adopt</Button>
            <Button onClick={onReconnect}>Reconnect MCP</Button>
          </div>
        </header>

        {error && <ErrorBanner code={error.code} message={error.message} onDismiss={() => onActionError({ code: '', message: '' })} />}
        {notice && <div className="notice" role="status">{notice}</div>}
        {loading && <Skeleton rows={4} />}

        {!loading && (
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={section}
              className="surface"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -3 }}
              transition={transition}
            >
              {section === 'workspace' && (
                <>
                  {scopeLoading && <p className="loading" role="status">Reloading snapshot…</p>}
                  <TabBar items={tabs} value={tab} onValueChange={(value) => setTab(value as TabValue)} label="Workspace views" />
                  <ProjectView
                    rows={snapshots.projects}
                    busy={busy}
                    onRemove={(id) => {
                      const name = snapshots.projects.find((row) => row.id === id)?.name ?? id;
                      const removingSelected = id === projectId;
                      void requestConfirmation(
                        'project-remove', name,
                        async () => {
                          await api.removeProject(id);
                          if (removingSelected) {
                            const next = snapshots.projects.find((row) => row.id !== id);
                            onChooseProject(next?.id ?? '');
                          }
                        },
                        `Project ${name} removed.`,
                        removingSelected ? { refresh: false } : undefined,
                      );
                    }}
                    onDelete={(id) => {
                      const name = snapshots.projects.find((row) => row.id === id)?.name ?? id;
                      const removingSelected = id === projectId;
                      void requestConfirmation(
                        'project-delete', name,
                        async () => {
                          await api.deleteProject(id);
                          if (removingSelected) {
                            const next = snapshots.projects.find((row) => row.id !== id);
                            onChooseProject(next?.id ?? '');
                          }
                        },
                        `Project ${name} deleted.`,
                        removingSelected ? { refresh: false } : undefined,
                      );
                    }}
                  />
                  <PersonaView rows={snapshots.personas} onNew={() => setNewPersona(true)} />
                  <WorktreeView
                    rows={snapshots.worktrees}
                    masterLocks={masterLocks}
                    busy={busy}
                    onMasterLock={(worktreeId, enabled) => void run(
                      () => api.masterLock(projectId, worktreeId, enabled),
                      `Master lock ${enabled ? 'enabled' : 'disabled'}.`,
                    )}
                    onRemove={(id) => {
                      const name = snapshots.worktrees.find((row) => row.id === id)?.path ?? id;
                      void requestConfirmation(
                        'worktree-remove', name,
                        () => api.removeWorktree(projectId, id), `Worktree ${name} removed.`,
                      );
                    }}
                    onDelete={(id) => {
                      const name = snapshots.worktrees.find((row) => row.id === id)?.path ?? id;
                      void requestConfirmation(
                        'worktree-delete', name,
                        () => api.deleteWorktree(projectId, id), `Worktree ${name} deleted.`,
                      );
                    }}
                  />
                  <MailView
                    mail={snapshots.mail}
                    readers={mailReaderOptions(snapshots.personas)}
                    readerId={loadedScope.reader}
                    onReaderChange={onChooseReader}
                    selectedMailId={selectedMail?.id ?? ''}
                    onSelectMail={setSelectedMailId}
                    draft={mailDraft}
                    onDraft={setMailDraft}
                    handlers={mailHandlers}
                    busy={busy}
                  />
                </>
              )}
              {section === 'chat' && (
                <ChatView
                  key={projectId}
                  replies={replies}
                  personas={chatPersonaTargets(snapshots.personas)}
                  selectedPersonaId={chatPersonaId}
                  onSelectPersona={setChatPersonaId}
                  busy={chatBusy}
                  inputRef={chatInputRef}
                  focusSignal={chatFocusSignal}
                  onFocusHandled={chatFocusHandled}
                  modalOpen={modalOpen}
                  thread={visibleChatThread}
                  onNewSession={(personaId) => newChatSession(personaId)}
                  onSend={async (message, personaId) => {
                    const generation = chatProjectGeneration.current;
                    const persona = snapshots.personas.find((row) => row.id === personaId);
                    const role = persona?.role ?? '';
                    beginChatBusy();
                    try {
                      return await sendChatToPersona({
                        api,
                        projectId,
                        message,
                        personaId,
                        role,
                        personaExists: Boolean(persona),
                        confirmCreate: () => new Promise<boolean>((resolve) => {
                          const decide: PendingChatDecide = (create) => {
                            pendingChatDecide.current = null;
                            resolve(create);
                          };
                          pendingChatDecide.current = decide;
                          setPendingChat({ message, role, decide });
                        }),
                        onReply: (reply) => {
                          if (chatProjectGeneration.current === generation) {
                            setRepliesByRole((current) => appendChatReply(current, personaId, reply));
                            void reloadChatThread(projectId, personaId);
                          }
                        },
                        onError: onActionError,
                        onCreated: onRefresh,
                        onDelivered: onRefresh,
                      });
                    } finally {
                      endChatBusy();
                    }
                  }}
                />
              )}
              {section === 'approvals' && (
                <ApprovalsView
                  approvals={snapshots.approvals}
                  busy={busy}
                  onDecide={(id, decision) => void run(
                    () => api.approve(id, decision, 'user'),
                    `Approval ${decision}.`,
                  )}
                />
              )}
              {section === 'storage' && (
                <StorageView
                  storage={snapshots.storage}
                  move={visibleMove}
                  target={target}
                  onTarget={setTarget}
                  busy={busy}
                  onSetRoot={(root) => void run(() => api.setStorage(root), 'Data root saved.')}
                  onPreflight={() => void run(
                    async () => { setMove(await api.movePreflight(projectId, target)); },
                    'Preflight complete.',
                  )}
                  onMove={() => void run(
                    async () => {
                      setMove(await api.moveStart(projectId, target));
                      const status = await api.moveStatus(projectId);
                      setMove(status);
                    },
                    'Move finished.',
                  )}
                  onReconnect={() => void run(
                    async () => {
                      const resumeTarget = visibleMove?.target || target;
                      setMove(await api.moveStart(projectId, resumeTarget));
                    },
                    'Storage reconnected; move resumed.',
                  )}
                  onUndo={() => void run(async () => { setMove(await api.moveUndo(projectId)); }, 'Switch undone.')}
                  onDeleteOld={() => void run(async () => { await api.moveDeleteOld(projectId); setMove(null); }, 'Old store deleted.')}
                />
              )}
            </motion.div>
          </AnimatePresence>
        )}
      </main>

      <ProjectSetupDialog
        open={setup}
        onOpenChange={setSetup}
        onOpenProject={(path) => void addProject(() => api.openProject(path))}
        onCloneProject={(url, target) => void addProject(() => api.cloneProject(url, target))}
      />
      <NewWorktreeDialog
        open={newWorktree}
        onOpenChange={setNewWorktree}
        onCreate={(branch) => void run(() => api.createWorktree(projectId, branch), 'Worktree created.')}
      />
      <NewPersonaDialog
        open={newPersona}
        onOpenChange={setNewPersona}
        onCreate={(role, name) => createPersonaWithOutcome(
          api, projectId, role, name,
          (created) => {
            onNotice(`Persona ${created} created.`);
            onRefresh();
          },
        )}
      />
      {pendingChat && (
        <PersonaMissingDialog
          open
          role={pendingChat.role}
          onDecide={(create) => { pendingChat.decide(create); setPendingChat(null); }}
        />
      )}
      <AdoptDialog
        open={adopt}
        onOpenChange={setAdopt}
        onAdopt={(path) => void run(() => api.adoptWorktree(projectId, path), 'Worktree adopted.')}
      />
      <RenameAgentDialog
        open={renameAgent !== null}
        name={renameAgent?.name ?? ''}
        onName={(name) => setRenameAgent((current) => current ? { ...current, name } : current)}
        onCancel={() => setRenameAgent(null)}
        onSave={() => {
          const target = renameAgent;
          if (!target || !target.name.trim()) return;
          setRenameAgent(null);
          void run(() => api.renamePersona(projectId, target.id, target.name.trim()), 'Agent renamed.');
        }}
      />
      <EditTodoDialog
        open={todoAgent !== null}
        todo={todoAgent?.todo ?? ''}
        onTodo={(todo) => setTodoAgent((current) => current ? { ...current, todo } : current)}
        onCancel={() => setTodoAgent(null)}
        onSave={() => {
          const target = todoAgent;
          if (!target || !target.todo.trim()) return;
          setTodoAgent(null);
          void run(() => api.editTodo(projectId, target.id, target.todo), 'Todo saved.');
        }}
      />
      <Modal
        open={confirmation !== null}
        onOpenChange={(open) => { if (!open) finishConfirmation(false); }}
        title={confirmation?.title ?? ''}
        description={confirmation?.description}
        tone="warning"
        footer={
          <>
            <Button onClick={() => finishConfirmation(false)}>Cancel</Button>
            <Button
              variant="danger"
              busy={busy}
              onClick={() => {
                const action = confirmation?.action;
                const success = confirmation?.success;
                const refresh = confirmation?.refresh;
                finishConfirmation(true);
                if (action) void run(() => action(), success, { refresh });
              }}
            >{confirmation?.label ?? 'Confirm'}</Button>
          </>
        }
      />
      <BlockerModal
        open={Boolean(blocker)}
        project={blocker?.project ?? ''}
        worktree={blocker?.worktree ?? ''}
        persona={blocker?.persona ?? ''}
        action={blocker?.action ?? ''}
        onClose={() => setBlocker(null)}
      />
    </div>
  );
}

function approvalsPending(rows: GuiApproval[]): number {
  return rows.filter((row) => row.status === 'pending').length;
}

export function App({ api, initial, initialError, initialTab }: AppProps) {
  const [snapshots, setSnapshots] = useState<Snapshots>({ ...EMPTY, ...initial });
  const [error, setError] = useState<DaemonError | null>(initialError ?? null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(!initial && !initialError);
  const [scopeLoading, setScopeLoading] = useState(false);
  const [section, setSection] = useState<Section>('workspace');
  const [scopeState, dispatchScope] = useReducer(
    scopeReducer,
    initial?.projects?.[0]?.id ?? '',
    initialScopeState,
  );
  const scopeRequest = scopeState.request;
  const scopeGuard = useRef(createScopeGuard());
  const liveScope = useRef<LiveScope>({ scope: scopeState.loaded, version: 0 });

  const loadAll = useCallback(
    (projectId: string, recipient: string, reader: string) => loadSnapshots(api, projectId, recipient, reader),
    [api],
  );

  const publishScope = useCallback((scope: Scope, next: Snapshots) => {
    liveScope.current = { scope, version: liveScope.current.version + 1 };
    setSnapshots(next);
    dispatchScope({ type: 'loadSucceeded', scope });
  }, []);

  useEffect(() => {
    if (initial || initialError) return;
    let active = true;
    const seq = scopeGuard.current.next();
    void (async () => {
      try {
        const projects = await api.projects();
        const projectId = projects[0]?.id ?? '';
        if (!active || !scopeGuard.current.isCurrent(seq)) return;
        const next = await loadAll(projectId, ALL_RECIPIENTS, USER_READER);
        if (!active || !scopeGuard.current.isCurrent(seq)) return;
        publishScope({ projectId, recipient: ALL_RECIPIENTS, reader: USER_READER }, next);
      } catch (err) {
        if (active) setError(typedError(err));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [api, initial, initialError, loadAll, publishScope]);

  useEffect(() => {
    if (!scopeRequest) return;
    let active = true;
    const seq = scopeGuard.current.next();
    setScopeLoading(true);
    void scopeGuard.current.loadRequested(
      seq,
      () => active,
      () => loadAll(scopeRequest.projectId, scopeRequest.recipient, scopeRequest.reader),
      (next) => {
        setScopeLoading(false);
        setError(null);
        publishScope(scopeRequest, next);
      },
    ).catch((err) => {
      if (!active || !scopeGuard.current.isCurrent(seq)) return;
      setScopeLoading(false);
      setError(typedError(err));
      dispatchScope({ type: 'requestFailed' });
    });
    return () => { active = false; };
  }, [scopeRequest, loadAll, publishScope]);

  const refresh = useMemo(
    () => {
      const refreshLoaded = refreshLoadedScope(loadAll, liveScope, setSnapshots, setError);
      return () => {
        scopeGuard.current.snapshotsChanged();
        refreshLoaded();
      };
    },
    [loadAll],
  );

  const clearError = useCallback((next: DaemonError | null) => {
    setError(next?.code && next.message ? next : null);
  }, []);

  const reconnect = useCallback(() => {
    void reconnectMcp(api, setNotice, clearError);
  }, [api, clearError]);

  return (
    <AppView
      api={api}
      snapshots={snapshots}
      loadedScope={scopeState.loaded}
      error={error}
      notice={notice}
      loading={loading}
      scopeLoading={scopeLoading}
      section={section}
      onSection={setSection}
      onChooseProject={(projectId) => dispatchScope({ type: 'chooseProject', projectId })}
      onChooseRecipient={(recipient) => dispatchScope({
        type: 'chooseRecipient',
        recipient,
        reader: mailReaderFor(snapshots.personas, recipient, scopeState.loaded.reader),
      })}
      onChooseReader={(reader) => dispatchScope({ type: 'chooseReader', reader })}
      onRefresh={refresh}
      onActionError={clearError}
      onNotice={setNotice}
      onReconnect={reconnect}
      initialTab={initialTab}
    />
  );
}
