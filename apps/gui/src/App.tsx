import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Bell, ChatCircle, Gear, SquaresFour } from '@phosphor-icons/react';
import type {
  GuiApproval, GuiAudit, GuiChatReply, GuiLease, GuiMail, GuiMoveStatus, GuiPersona,
  GuiPreMerge, GuiProject, GuiProjectSetup, GuiReconnectResult, GuiSession, GuiStorage,
  GuiTask, GuiWorktree,
} from './api.ts';
import { type DaemonError, type GuiApi, type MailQuery } from './api.ts';
import {
  AdoptDialog, ApprovalsView, AuditView, BlockerModal, ChatView, Logo, NewPersonaDialog,
  NewWorktreeDialog, PersonaMissingDialog, PersonaView, PreMergeView, ProjectSetupDialog,
  ProjectView, SessionsView, STANDARD_ROLES, StorageView, TasksView, WorktreeView,
} from './components.tsx';
import { Button, ErrorBanner, Select, Skeleton, TabBar, type TabItem } from './ui.tsx';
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
  tasks: GuiTask[];
  leases: GuiLease[];
  sessions: GuiSession[];
  preMerge: GuiPreMerge[];
  audit: GuiAudit[];
  approvals: GuiApproval[];
  storage: GuiStorage | null;
};

export type AppProps = {
  api: GuiApi;
  initial?: Partial<Snapshots>;
  initialError?: DaemonError | null;
};

export type Scope = { projectId: string; recipient: string };
export type ScopeState = { loaded: Scope; request: Scope | null };
export type ScopeAction =
  | { type: 'chooseProject'; projectId: string }
  | { type: 'chooseRecipient'; recipient: string }
  | { type: 'loadSucceeded'; scope: Scope }
  | { type: 'requestFailed' };

const ALL_RECIPIENTS = 'all';
const EMPTY: Snapshots = {
  projects: [], personas: [], worktrees: [], mail: [], tasks: [], leases: [],
  sessions: [], preMerge: [], audit: [], approvals: [], storage: null,
};

export function initialScopeState(projectId: string): ScopeState {
  return { loaded: { projectId, recipient: ALL_RECIPIENTS }, request: null };
}

/** A pending or failed selection leaves the displayed scope on the last loaded snapshot. */
export function scopeReducer(state: ScopeState, action: ScopeAction): ScopeState {
  switch (action.type) {
    case 'chooseProject':
      return { ...state, request: { projectId: action.projectId, recipient: ALL_RECIPIENTS } };
    case 'chooseRecipient':
      if (!state.loaded.projectId) return state;
      return { ...state, request: { projectId: state.loaded.projectId, recipient: action.recipient } };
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

export function scopedMailQuery(projectId: string, recipient: string): MailQuery {
  return recipient === ALL_RECIPIENTS ? { projectId } : { projectId, recipient };
}

export function mailRecipientOptions(personas: GuiPersona[]): string[] {
  return [ALL_RECIPIENTS, ...new Set(personas.map((persona) => persona.role).filter(Boolean))];
}

/** Existing personas come first; standard roles without a persona remain selectable. */
export function chatPersonaRoles(personas: GuiPersona[]): string[] {
  const present = [...new Set(personas.map((persona) => persona.role).filter(Boolean))];
  return [...present, ...STANDARD_ROLES.filter((role) => !present.includes(role))];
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

export type PersonaChatSend = {
  api: GuiApi;
  projectId: string;
  message: string;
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
  const { api, projectId, message, role, personaExists } = input;
  if (!message || !role) return false;
  if (!personaExists) {
    if (!await input.confirmCreate()) return false;
    try {
      await api.createPersona(projectId, role);
      input.onCreated();
    } catch (err) {
      input.onError(typedError(err));
      return false;
    }
  }
  try {
    input.onReply(await api.chat(projectId, message, role, input.sessionId));
    input.onDelivered();
    return true;
  } catch (err) {
    input.onError(typedError(err));
    return false;
  }
}

/** Loads a full snapshot without writing it: callers decide whether it is still current. */
export async function loadSnapshots(api: GuiApi, projectId: string, recipient: string): Promise<Snapshots> {
  if (!projectId) {
    const [projects, storage] = await Promise.all([api.projects(), api.storage()]);
    return { ...EMPTY, projects, storage };
  }
  const [projects, personas, worktrees, mail, tasks, leases, sessions, preMerge, audit, approvals, storage] =
    await Promise.all([
      api.projects(), api.personas(projectId), api.worktrees(projectId),
      api.mail(scopedMailQuery(projectId, recipient)), api.tasks(projectId),
      api.leases(projectId), api.sessions(projectId), api.preMerge(projectId),
      api.audit(projectId), api.approvals(projectId), api.storage(),
    ]);
  return {
    projects, personas, worktrees, mail, tasks, leases, sessions, preMerge,
    audit, approvals, storage,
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
  loadAll: (projectId: string, recipient: string) => Promise<Snapshots>,
  liveScope: { current: LiveScope },
  setSnapshots: (next: Snapshots) => void,
  setError: (error: DaemonError) => void,
): () => void {
  let seq = 0;
  return () => {
    const started = liveScope.current;
    const claimed = ++seq;
    void loadAll(started.scope.projectId, started.scope.recipient).then((next) => {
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

function parseBlocker(error: DaemonError): Blocker | null {
  if (error.code !== 'WORKTREE_BLOCKED') return null;
  const [project = '', worktree = '', persona = '', ...rest] = error.message.split('|');
  return { project, worktree, persona, action: rest.join('|') || 'continue' };
}

export function AppView({
  api, snapshots, loadedScope, error, notice, loading, scopeLoading, section, onSection,
  onChooseProject, onChooseRecipient, onRefresh, onActionError, onNotice, onReconnect,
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
  onRefresh: () => void;
  onActionError: (error: DaemonError) => void;
  onNotice: (message: string | null) => void;
  onReconnect: () => void;
}) {
  const transition = useMotionTransition('spring');
  const [tab, setTab] = useState<TabValue>('tasks');
  const [repliesByRole, setRepliesByRole] = useState<ChatRepliesByRole>({});
  const [chatBusy, setChatBusy] = useState(false);
  const [chatFocusSignal, setChatFocusSignal] = useState(0);
  const chatInputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState('');
  const [setup, setSetup] = useState(false);
  const [newWorktree, setNewWorktree] = useState(false);
  const [newPersona, setNewPersona] = useState(false);
  const [adopt, setAdopt] = useState(false);
  const [chatRole, setChatRole] = useState('');
  const replies = chatThread(repliesByRole, chatRole);
  const [pendingChat, setPendingChat] = useState<PendingChat | null>(null);
  const pendingChatDecide = useRef<PendingChatDecide | null>(null);
  const [blocker, setBlocker] = useState<Blocker | null>(null);
  const [move, setMove] = useState<GuiMoveStatus | null>(null);

  const selectedProject = snapshots.projects.find((p) => p.id === loadedScope.projectId)
    ?? snapshots.projects[0];
  const projectId = selectedProject?.id ?? '';
  const chatProjectGeneration = useRef(0);
  const pending = approvalsPending(snapshots.approvals);
  const visibleMove = move && move.projectId === projectId ? move : null;
  const modalOpen = setup || newWorktree || newPersona || pendingChat !== null || adopt || blocker !== null;

  useLayoutEffect(() => () => { chatProjectGeneration.current += 1; }, [projectId]);

  useEffect(() => {
    setMove(null);
    setTarget('');
    setRepliesByRole({});
    setChatRole('');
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
  }, () => modalOpen), [modalOpen, onSection, onReconnect]);

  const chatFocusHandled = useCallback(() => {
    setChatFocusSignal(consumeChatFocusSignal);
  }, []);

  useEffect(() => {
    window.addEventListener('keydown', shortcutHandler);
    return () => window.removeEventListener('keydown', shortcutHandler);
  }, [shortcutHandler]);

  async function run(action: () => Promise<unknown>, success?: string) {
    setBusy(true);
    try {
      await action();
      if (success) onNotice(success);
      onRefresh();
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
                  <ProjectView rows={snapshots.projects} />
                  <PersonaView rows={snapshots.personas} onNew={() => setNewPersona(true)} />
                  <WorktreeView rows={snapshots.worktrees} />
                </>
              )}
              {section === 'chat' && (
                <ChatView
                  key={projectId}
                  replies={replies}
                  roles={chatPersonaRoles(snapshots.personas)}
                  selectedRole={chatRole}
                  onSelectRole={setChatRole}
                  busy={chatBusy}
                  inputRef={chatInputRef}
                  focusSignal={chatFocusSignal}
                  onFocusHandled={chatFocusHandled}
                  modalOpen={modalOpen}
                  onSend={async (message, role) => {
                    const generation = chatProjectGeneration.current;
                    setChatBusy(true);
                    try {
                      return await sendChatToPersona({
                        api,
                        projectId,
                        message,
                        role,
                        personaExists: snapshots.personas.some((persona) => persona.role === role),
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
                            setRepliesByRole((current) => appendChatReply(current, role, reply));
                          }
                        },
                        onError: onActionError,
                        onCreated: onRefresh,
                        onDelivered: onRefresh,
                      });
                    } finally {
                      setChatBusy(false);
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

export function App({ api, initial, initialError }: AppProps) {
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
    (projectId: string, recipient: string) => loadSnapshots(api, projectId, recipient),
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
        const next = await loadAll(projectId, ALL_RECIPIENTS);
        if (!active || !scopeGuard.current.isCurrent(seq)) return;
        publishScope({ projectId, recipient: ALL_RECIPIENTS }, next);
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
      () => loadAll(scopeRequest.projectId, scopeRequest.recipient),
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
      onChooseRecipient={(recipient) => dispatchScope({ type: 'chooseRecipient', recipient })}
      onRefresh={refresh}
      onActionError={clearError}
      onNotice={setNotice}
      onReconnect={reconnect}
    />
  );
}
