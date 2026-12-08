import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowsLeftRight, CheckCircle, ClockClockwise, FolderOpen, GitBranch, HardDrives,
  ListChecks, Warning,
} from '@phosphor-icons/react';
import type {
  DaemonError, GuiAgent, GuiApproval, GuiAudit, GuiChatReply, GuiChatThread, GuiApi, GuiLease,
  GuiMail, GuiMailBody, GuiMoveStatus, GuiPendingWake, GuiPreMerge, GuiProject, GuiQueueEntry,
  GuiSession, GuiStorage, GuiTask, GuiWorktree,
} from './api.ts';
import {
  Button, Chip, EmptyState, IconButton, Modal, Select, Skeleton, TextArea, TextField, Toggle,
} from './ui.tsx';
import { useMotionEnabled, useMotionTransition } from './motion.ts';
import { CHAT_INPUT_ID, isChatSendShortcut, takeChatFocus } from './shortcuts.ts';
// Shared with the daemon so Chat keeps one reply form; the window declares no
// package dependency on core, so the helper is imported by path.
import { isChatAwaitingApproval, isChatSessionStart } from '../../../packages/core/src/reply.ts';

export const STANDARD_ROLES = ['senior-dev', 'developer', 'researcher', 'tester'] as const;

/** A persona role is never preselected: choosing senior-dev can be a duplicate. */
export function newPersonaRoleOptions(): Array<{ value: string; label: string }> {
  return [
    { value: '', label: 'Choose a role' },
    ...STANDARD_ROLES.map((value) => ({ value, label: value })),
  ];
}

export function canCreatePersona(role: string): boolean {
  return Boolean(role);
}

export function Logo() {
  return <img className="logo" src="/logo-dark.svg" alt="Artinarey" width={32} height={32} />;
}

function Panel({ id, title, meta, children }: {
  id: string;
  title: string;
  meta?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="panel" id={id} aria-labelledby={`${id}-heading`}>
      <div className="panel-heading">
        <h2 id={`${id}-heading`}>{title}</h2>
        {meta && <span className="panel-meta">{meta}</span>}
      </div>
      {children}
    </section>
  );
}

function Table({ headers, children }: { headers: string[]; children: ReactNode }) {
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>{headers.map((header) => <th key={header} scope="col">{header}</th>)}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function tone(status: string): 'active' | 'offline' | 'warning' | 'success' | 'neutral' {
  const value = status.toLowerCase();
  if (['active', 'running', 'approved', 'verified', 'done'].includes(value)) return 'active';
  if (['offline', 'failed', 'rejected'].includes(value)) return 'offline';
  if (['pending', 'waiting', 'paused', 'blocked'].includes(value)) return 'warning';
  return 'neutral';
}

export function ProjectView({ rows, onRemove, onDelete, busy = false }: {
  rows: GuiProject[];
  onRemove: (projectId: string) => void;
  onDelete: (projectId: string) => void;
  busy?: boolean;
}) {
  return (
    <Panel id="projects" title="Projects" meta={`${rows.length} total`}>
      {rows.length === 0
        ? <EmptyState title="No projects" message="Register a project to see its store health here." />
        : (
          <Table headers={['Project', 'Store path', 'Bytes', 'Free bytes', 'Status', 'Actions']}>
            {rows.map((project) => (
              <tr key={project.id}>
                <th scope="row">{project.name}</th>
                <td><code>{project.storeDir}</code></td>
                <td className="numeric">{project.bytes.toLocaleString('en-US')}</td>
                <td className="numeric">{project.freeBytes.toLocaleString('en-US')}</td>
                <td><Chip tone={tone(project.status)}>{project.status}</Chip></td>
                <td>
                  <div className="row-actions">
                    <Button
                      onClick={() => onRemove(project.id)}
                      disabled={busy}
                      ariaLabel={`Remove project ${project.name}`}
                    >Remove</Button>
                    <Button
                      variant="danger"
                      onClick={() => onDelete(project.id)}
                      disabled={busy}
                      ariaLabel={`Delete project ${project.name}`}
                    >Delete</Button>
                  </div>
                </td>
              </tr>
            ))}
          </Table>
        )}
    </Panel>
  );
}

export function PersonaView({ rows, onNew }: {
  rows: Array<{ id: string; role: string; name: string; worktreeId: string | null; running: boolean }>;
  onNew: () => void;
}) {
  return (
    <Panel id="personas" title="Personas" meta={`${rows.length} total`}>
      <div className="form-actions">
        <Button onClick={onNew}>New persona</Button>
      </div>
      {rows.length === 0
        ? <EmptyState title="No personas" message="Personas appear here once a project has agents." />
        : (
          <Table headers={['Role', 'Name', 'Worktree', 'State']}>
            {rows.map((persona) => (
              <tr key={persona.id}>
                <th scope="row">{persona.role}</th>
                <td>{persona.name}</td>
                <td><code>{persona.worktreeId ?? 'unbound'}</code></td>
                <td><Chip tone={persona.running ? 'active' : 'neutral'}>
                  {persona.running ? 'running' : 'idle'}
                </Chip></td>
              </tr>
            ))}
          </Table>
        )}
    </Panel>
  );
}

export function WorktreeView({ rows, masterLocks, onMasterLock, onRemove, onDelete, busy = false }: {
  rows: GuiWorktree[];
  masterLocks: Record<string, boolean>;
  onMasterLock: (worktreeId: string, enabled: boolean) => void;
  onRemove: (worktreeId: string) => void;
  onDelete: (worktreeId: string) => void;
  busy?: boolean;
}) {
  return (
    <Panel id="worktrees" title="Worktrees" meta={`${rows.length} total`}>
      {rows.length === 0
        ? <EmptyState title="No worktrees" message="Create or adopt a worktree to get started." />
        : (
          <Table headers={['Path', 'Branch', 'Persona', 'Locked', 'Prunable', 'Auto-approve', 'Master lock', 'Actions']}>
            {rows.map((worktree) => (
              <tr key={worktree.id}>
                <th scope="row"><code>{worktree.path}</code></th>
                <td>{worktree.branch ?? 'detached'}</td>
                <td><code>{worktree.personaId ?? 'unbound'}</code></td>
                <td>{worktree.locked ? 'locked' : 'unlocked'}</td>
                <td>{worktree.prunable ? 'prunable' : 'kept'}</td>
                <td>{worktree.autoApprove ? 'on' : 'off'}</td>
                <td>
                  <Toggle
                    checked={Boolean(masterLocks[worktree.id])}
                    onChange={(next) => onMasterLock(worktree.id, next)}
                    label={`Master lock worktree ${worktree.id}`}
                    disabled={busy}
                  />
                </td>
                <td>
                  <div className="row-actions">
                    <Button
                      onClick={() => onRemove(worktree.id)}
                      disabled={busy}
                      ariaLabel={`Remove worktree ${worktree.path}`}
                    >Remove</Button>
                    <Button
                      variant="danger"
                      onClick={() => onDelete(worktree.id)}
                      disabled={busy}
                      ariaLabel={`Delete worktree ${worktree.path}`}
                    >Delete</Button>
                  </div>
                </td>
              </tr>
            ))}
          </Table>
        )}
    </Panel>
  );
}

export type AgentHandlers = {
  stop: (personaId: string) => void;
  restart: (personaId: string) => void;
  newSession: (personaId: string) => void;
  rename: (personaId: string) => void;
  editTodo: (personaId: string) => void;
  queueMove: (id: string, toIndex: number) => void;
  queueJump: (id: string) => void;
  queueCancel: (id: string) => void;
  startPendingWake: (personaId: string) => void;
};

function lockTone(state: string): 'active' | 'offline' | 'warning' | 'neutral' {
  if (state === 'locked') return 'active';
  if (state === 'queued') return 'warning';
  if (state === 'master') return 'offline';
  return 'neutral';
}

function projectName(projects: GuiProject[], projectId: string): string {
  return projects.find((project) => project.id === projectId)?.name ?? projectId;
}

export function AgentsView({
  agents, error = null, queue, pendingWakes, projects, selectedAgentId, onSelectAgent, handlers,
  busy = false,
}: {
  agents: GuiAgent[];
  error?: DaemonError | null;
  queue: GuiQueueEntry[];
  pendingWakes: GuiPendingWake[];
  projects: GuiProject[];
  selectedAgentId: string;
  onSelectAgent: (personaId: string) => void;
  handlers: AgentHandlers;
  busy?: boolean;
}) {
  return (
    <div className="stack">
      <Panel id="agents" title="Agents" meta={`${agents.length} agents`}>
        {error
          ? <EmptyState title="Agents unavailable" message={error.message} />
          : agents.length === 0
          ? <EmptyState title="No agents" message="Agents appear here once the project has personas." />
          : (
            <Table headers={['Name', 'Role', 'Project', 'Home worktree', 'Current worktree', 'Session', 'Lock', 'Queue', 'Todo', 'Actions']}>
              {agents.map((agent) => (
                <tr key={agent.id}>
                  <th scope="row">
                    <label className="row-select">
                      <input
                        type="radio"
                        name="agent-selection"
                        checked={selectedAgentId === agent.id}
                        onChange={() => onSelectAgent(agent.id)}
                        aria-label={`Select agent ${agent.name}`}
                      />
                      <span>{agent.name}</span>
                    </label>
                  </th>
                  <td>{agent.role}</td>
                  <td>{projectName(projects, agent.projectId)}</td>
                  <td><code>{agent.homeWorktreeId ?? 'unbound'}</code></td>
                  <td><code>{agent.currentWorktreeId ?? 'none'}</code></td>
                  <td><Chip tone={agent.running ? 'active' : 'neutral'}>
                    {agent.running ? 'running' : 'idle'}
                  </Chip></td>
                  <td><Chip tone={lockTone(agent.lockState)}>{agent.lockState}</Chip></td>
                  <td className="numeric">{agent.queuePosition ?? '—'}</td>
                  <td>{agent.todo || 'no todo'}</td>
                  <td>
                    <div className="row-actions">
                      <Button onClick={() => handlers.stop(agent.id)} disabled={busy} ariaLabel={`Stop agent ${agent.name}`}>Stop</Button>
                      <Button onClick={() => handlers.restart(agent.id)} disabled={busy} ariaLabel={`Restart agent ${agent.name}`}>Restart</Button>
                      <Button onClick={() => handlers.newSession(agent.id)} disabled={busy} ariaLabel={`New session for agent ${agent.name}`}>New session</Button>
                      <Button onClick={() => handlers.rename(agent.id)} disabled={busy} ariaLabel={`Rename agent ${agent.name}`}>Rename</Button>
                      <Button onClick={() => handlers.editTodo(agent.id)} disabled={busy} ariaLabel={`Edit todo for agent ${agent.name}`}>Edit todo</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </Table>
          )}
      </Panel>

      <Panel id="queue" title="Queue" meta={`${queue.length} waiting`}>
        {queue.length === 0
          ? <EmptyState title="Nothing queued" message="A persona that waits for a locked worktree appears here." />
          : (
            <Table headers={['Position', 'Persona', 'Role', 'Worktree', 'Mail', 'Actions']}>
              {queue.map((entry) => (
                <tr key={entry.id}>
                  <th scope="row" className="numeric">{entry.position}</th>
                  <td>{entry.personaName}</td>
                  <td>{entry.role}</td>
                  <td><code>{entry.worktreeId}</code></td>
                  <td><code>{entry.mailId}</code></td>
                  <td>
                    <div className="row-actions">
                      <Button
                        onClick={() => handlers.queueMove(entry.id, entry.position - 2)}
                        disabled={busy || entry.position <= 1}
                        ariaLabel={`Move up ${entry.personaName}`}
                      >Up</Button>
                      <Button
                        onClick={() => handlers.queueMove(entry.id, entry.position)}
                        disabled={busy || entry.position >= queue.length}
                        ariaLabel={`Move down ${entry.personaName}`}
                      >Down</Button>
                      <Button onClick={() => handlers.queueJump(entry.id)} disabled={busy} ariaLabel={`Jump ${entry.personaName}`}>Jump</Button>
                      <Button
                        variant="danger"
                        onClick={() => handlers.queueCancel(entry.id)}
                        disabled={busy}
                        ariaLabel={`Cancel ${entry.personaName}`}
                      >Cancel</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </Table>
          )}
      </Panel>

      <Panel id="pending-wakes" title="Pending wakes" meta={`${pendingWakes.length} waiting`}>
        {pendingWakes.length === 0
          ? <EmptyState title="No pending wakes" message="Mail that arrives while the worktree is busy waits here until you start it." />
          : (
            <Table headers={['Persona', 'Role', 'Worktree', 'Mail', 'Created', 'Actions']}>
              {pendingWakes.map((wake) => (
                <tr key={wake.personaId}>
                  <th scope="row">{wake.name}</th>
                  <td>{wake.role}</td>
                  <td><code>{wake.worktreeId ?? 'unbound'}</code></td>
                  <td><code>{wake.mailId}</code></td>
                  <td className="numeric">{wake.createdAt}</td>
                  <td>
                    <Button
                      variant="primary"
                      onClick={() => handlers.startPendingWake(wake.personaId)}
                      disabled={busy}
                      ariaLabel={`Start pending wake for ${wake.name}`}
                    >Start</Button>
                  </td>
                </tr>
              ))}
            </Table>
          )}
      </Panel>
    </div>
  );
}

export type MailDraft = { mailId: string; subject: string; body: string };

export type MailHandlers = {
  markRead: (mail: GuiMail, read: boolean) => void;
  remove: (mail: GuiMail) => void;
  saveEdit: (draft: MailDraft) => void;
};

export function MailView({
  mail, readers, readerId, onReaderChange, selectedMailId, onSelectMail, draft, onDraft,
  handlers, busy = false,
}: {
  mail: GuiMail[];
  readers: Array<{ value: string; label: string }>;
  readerId: string;
  onReaderChange: (readerId: string) => void;
  selectedMailId: string;
  onSelectMail: (mailId: string) => void;
  draft: MailDraft | null;
  onDraft: (draft: MailDraft | null) => void;
  handlers: MailHandlers;
  busy?: boolean;
}) {
  return (
    <Panel id="mail" title="Mail" meta={`${mail.length} messages`}>
      <div className="mail-controls">
        <Select
          id="mail-reader"
          label="Read as"
          value={readerId}
          options={readers}
          onChange={onReaderChange}
        />
      </div>
      {mail.length === 0
        ? <EmptyState title="No mail" message="Messages between agents appear here." />
        : (
          <ul className="mail-list">
            {mail.map((item) => (
              <li key={item.id} className={`mail-row${selectedMailId === item.id ? ' is-selected' : ''}`}>
                <div className="mail-head">
                  <label className="row-select">
                    <input
                      type="radio"
                      name="mail-selection"
                      checked={selectedMailId === item.id}
                      onChange={() => onSelectMail(item.id)}
                      aria-label={`Select mail ${item.subject}`}
                    />
                    <span className="mail-subject">{item.subject}</span>
                  </label>
                  {item.pending.length > 0 && (
                    <Chip tone="warning">{`awaiting ${item.pending.join(', ')}`}</Chip>
                  )}
                  <Chip tone={item.read ? 'neutral' : 'warning'}>{item.read ? 'read' : 'unread'}</Chip>
                </div>
                <p className="mail-meta">
                  from {item.from} · to {item.to.join(', ')} · {item.createdAt}
                </p>
                <div className="row-actions">
                  <Button
                    onClick={() => handlers.markRead(item, !item.read)}
                    disabled={busy}
                    ariaLabel={item.read ? `Mark mail unread ${item.subject}` : `Mark mail read ${item.subject}`}
                  >{item.read ? 'Mark unread' : 'Mark read'}</Button>
                  <Button
                    onClick={() => onDraft({ mailId: item.id, subject: item.subject, body: '' })}
                    disabled={busy}
                    ariaLabel={`Edit mail ${item.subject}`}
                  >Edit</Button>
                  <Button
                    variant="danger"
                    onClick={() => handlers.remove(item)}
                    disabled={busy}
                    ariaLabel={`Delete mail ${item.subject}`}
                  >Delete</Button>
                </div>
                {draft && draft.mailId === item.id && (
                  <div className="mail-edit">
                    <TextField
                      id={`mail-subject-${item.id}`}
                      label="Subject"
                      value={draft.subject}
                      onChange={(value) => onDraft({ ...draft, subject: value })}
                    />
                    <TextArea
                      id={`mail-body-${item.id}`}
                      label="Body"
                      value={draft.body}
                      onChange={(value) => onDraft({ ...draft, body: value })}
                      hint="Leave the body empty to keep the current body."
                    />
                    <div className="form-actions">
                      <Button onClick={() => onDraft(null)} ariaLabel={`Cancel mail edit ${item.subject}`}>Cancel</Button>
                      <Button
                        variant="primary"
                        onClick={() => handlers.saveEdit(draft)}
                        disabled={busy || !draft.subject.trim()}
                        ariaLabel={`Save mail edit ${item.subject}`}
                      >Save edit</Button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
    </Panel>
  );
}

export function formatMailTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

export type MyMailReading =
  | { status: 'empty' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; body: GuiMailBody };

export type MyMailViewProps = {
  mail: GuiMail[];
  api: GuiApi;
  projectId: string;
  busy?: boolean;
  onReadChange: (mail: GuiMail, read: boolean) => void;
};

export function MyMailView({
  mail, api, projectId, busy = false, onReadChange,
}: MyMailViewProps) {
  const [selectedId, setSelectedId] = useState('');
  const [reading, setReading] = useState<MyMailReading>({ status: 'empty' });
  const [attempt, setAttempt] = useState(0);
  const selected = mail.find((item) => item.id === selectedId) ?? null;
  const unread = mail.filter((item) => !item.read).length;

  useEffect(() => {
    setSelectedId('');
    setReading({ status: 'empty' });
  }, [projectId]);

  useEffect(() => {
    if (!selectedId || !projectId) {
      setReading({ status: 'empty' });
      return;
    }
    let active = true;
    setReading({ status: 'loading' });
    void api.mailBody(projectId, selectedId).then((body) => {
      if (active) setReading({ status: 'ready', body });
    }).catch((err: unknown) => {
      if (active) {
        setReading({
          status: 'error',
          message: err instanceof Error ? err.message : 'This message could not be read.',
        });
      }
    });
    return () => { active = false; };
  }, [api, projectId, selectedId, attempt]);

  function open(item: GuiMail): void {
    if (item.id !== selectedId) setReading({ status: 'loading' });
    setSelectedId(item.id);
    if (!item.read) onReadChange(item, true);
  }

  return (
    <div className="mailbox">
      <section className="mailbox-list" aria-label="My mail">
        <header className="mailbox-head">
          <div>
            <h2>My mail</h2>
            <p>{mail.length === 0 ? 'No messages' : `${mail.length} messages · ${unread} unread`}</p>
          </div>
        </header>
        {mail.length === 0
          ? <EmptyState title="No mail yet" message="Reports and important mail addressed to you appear here." />
          : (
            <ul className="mailbox-rows">
              {mail.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`mailbox-row${selectedId === item.id ? ' is-selected' : ''}${item.read ? '' : ' is-unread'}`}
                    onClick={() => open(item)}
                    aria-current={selectedId === item.id ? 'true' : undefined}
                  >
                    <span className="mailbox-avatar" aria-hidden="true">
                      {(item.from.trim()[0] ?? '?').toUpperCase()}
                    </span>
                    <span className="mailbox-row-main">
                      <span className="mailbox-row-top">
                        <span className="mailbox-from">{item.from}</span>
                        <time className="mailbox-time" dateTime={item.createdAt}>
                          {formatMailTime(item.createdAt)}
                        </time>
                      </span>
                      <span className="mailbox-subject">{item.subject}</span>
                      <span className="mailbox-snippet">
                        {item.kind} · to {item.to.join(', ')}
                      </span>
                    </span>
                    {!item.read && <span className="mailbox-unread" role="img" aria-label="Unread" />}
                  </button>
                </li>
              ))}
            </ul>
          )}
      </section>
      <MailReadingPane
        mail={selected}
        reading={reading}
        busy={busy}
        onRetry={() => setAttempt((current) => current + 1)}
        onMarkUnread={(item) => onReadChange(item, false)}
      />
    </div>
  );
}

export function MailReadingPane({
  mail, reading, busy = false, onRetry, onMarkUnread,
}: {
  mail: GuiMail | null;
  reading: MyMailReading;
  busy?: boolean;
  onRetry: () => void;
  onMarkUnread: (mail: GuiMail) => void;
}) {
  if (!mail) {
    return (
      <section className="mailbox-read" aria-label="Message">
        <EmptyState title="Select a message" message="Choose a message to read the full report." />
      </section>
    );
  }
  return (
    <section
      className="mailbox-read"
      aria-label={`Message ${mail.subject}`}
      aria-live="polite"
      aria-busy={reading.status === 'loading' || undefined}
    >
      <header className="mailbox-read-head">
        <div>
          <h2>{mail.subject}</h2>
          <p className="mailbox-read-meta">
            <span className="mailbox-from">{mail.from}</span>
            <span>to {mail.to.join(', ')}</span>
            <time dateTime={mail.createdAt}>{formatMailTime(mail.createdAt)}</time>
          </p>
        </div>
        <div className="mailbox-read-actions">
          <Chip>{mail.kind}</Chip>
          {mail.read && (
            <Button
              onClick={() => onMarkUnread(mail)}
              disabled={busy}
              ariaLabel={`Mark mail unread ${mail.subject}`}
            >Mark unread</Button>
          )}
        </div>
      </header>
      {reading.status === 'loading' && <Skeleton rows={6} />}
      {reading.status === 'error' && (
        <EmptyState title="Message unavailable" message={reading.message}>
          <Button onClick={onRetry}>Try again</Button>
        </EmptyState>
      )}
      {reading.status === 'ready' && (
        <article className="mailbox-body" aria-label="Message body">{reading.body.body}</article>
      )}
      {reading.status === 'empty' && (
        <EmptyState title="Message not loaded" message="Select this message again to read it." />
      )}
    </section>
  );
}

export function TasksView({ tasks, leases, worktrees, autoApprove, onAutoApprove, busy = false }: {
  tasks: GuiTask[];
  leases: GuiLease[];
  worktrees: GuiWorktree[];
  autoApprove: Record<string, boolean>;
  onAutoApprove: (worktreeId: string, enabled: boolean) => void;
  busy?: boolean;
}) {
  const worktreeIds = [...new Set(worktrees.map((worktree) => worktree.id))];
  return (
    <div className="stack">
      <Panel id="tasks" title="Tasks and leases" meta={`${tasks.length} tasks`}>
        {tasks.length === 0
          ? <EmptyState title="No tasks" message="Tasks assigned to agents appear here." />
          : (
            <Table headers={['Task', 'Status', 'Assignee', 'Worktree', 'Updated']}>
              {tasks.map((task) => (
                <tr key={task.id}>
                  <th scope="row">{task.title}</th>
                  <td><Chip tone={tone(task.status)}>{task.status}</Chip></td>
                  <td>{task.assignee ?? 'unassigned'}</td>
                  <td><code>{task.worktreeId ?? 'unbound'}</code></td>
                  <td className="numeric">{task.updatedAt}</td>
                </tr>
              ))}
            </Table>
          )}
      </Panel>
      <Panel id="leases" title="Active leases" meta={`${leases.length} leases`}>
        {leases.length === 0
          ? <EmptyState title="No active leases" message="A lease appears when a persona claims a worktree." />
          : (
            <Table headers={['Worktree', 'Persona', 'Reason', 'Until']}>
              {leases.map((lease) => (
                <tr key={lease.id}>
                  <th scope="row"><code>{lease.worktreeId}</code></th>
                  <td><code>{lease.personaId}</code></td>
                  <td>{lease.reason}</td>
                  <td className="numeric">{lease.expiresAt ?? 'no expiry'}</td>
                </tr>
              ))}
            </Table>
          )}
      </Panel>
      {worktreeIds.length > 0 && (
        <Panel id="approvals-settings" title="Worktree auto-approve">
          <div className="toggle-list">
            {worktreeIds.map((id) => (
              <div className="toggle-row" key={id}>
                <span><GitBranch size={15} aria-hidden="true" /> <code>{id}</code></span>
                <Toggle
                  checked={Boolean(autoApprove[id])}
                  onChange={(next) => onAutoApprove(id, next)}
                  label={`Auto-approve worktree ${id}`}
                  disabled={busy}
                />
              </div>
            ))}
          </div>
        </Panel>
      )}
    </div>
  );
}

export function SessionsView({ sessions, onStop, busy = false }: {
  sessions: GuiSession[];
  onStop: (id: string) => void;
  busy?: boolean;
}) {
  return (
    <Panel id="sessions" title="Sessions" meta={`${sessions.length} sessions`}>
      {sessions.length === 0
        ? <EmptyState title="No sessions" message="Sessions appear here when a persona starts work." />
        : (
          <Table headers={['Session', 'Persona', 'Vendor', 'State', 'Started', '']}>
            {sessions.map((session) => (
              <tr key={session.id}>
                <th scope="row"><code>{session.id}</code></th>
                <td><code>{session.personaId}</code></td>
                <td>{session.vendor}{session.vendorSessionId && <> <code>{session.vendorSessionId}</code></>}</td>
                <td><Chip tone={tone(session.status)}>{session.status}</Chip></td>
                <td className="numeric">{session.startedAt}</td>
                <td>
                  {session.status === 'running' && (
                    <IconButton label={`Stop session ${session.id}`} onClick={() => onStop(session.id)} disabled={busy}>
                      <span className="stop-icon" aria-hidden="true" />
                    </IconButton>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
    </Panel>
  );
}

export function PreMergeView({ rows }: { rows: GuiPreMerge[] }) {
  return (
    <Panel id="premerge" title="Pre-merge" meta={`${rows.length} checks`}>
      {rows.length === 0
        ? <EmptyState title="Nothing to verify" message="Lease verification results appear here before a merge." />
        : (
          <Table headers={['Worktree', 'State', 'Summary', 'Checked']}>
            {rows.map((row) => (
              <tr key={row.id}>
                <th scope="row"><code>{row.worktreeId}</code></th>
                <td><Chip tone={tone(row.status)}>{row.status}</Chip></td>
                <td>{row.summary}</td>
                <td className="numeric">{row.checkedAt}</td>
              </tr>
            ))}
          </Table>
        )}
    </Panel>
  );
}

export function AuditView({ rows }: { rows: GuiAudit[] }) {
  return (
    <Panel id="audit" title="Audit" meta={`${rows.length} events`}>
      {rows.length === 0
        ? <EmptyState title="No audit events" message="Decisions are recorded here as they happen." />
        : (
          <ul className="audit-list">
            {rows.map((row) => (
              <li key={row.id} className="audit-row">
                <span className="audit-time numeric">{row.at}</span>
                <Chip tone="neutral">{row.type}</Chip>
                <span>{row.text}</span>
              </li>
            ))}
          </ul>
        )}
    </Panel>
  );
}

export function ApprovalsView({ approvals, onDecide, busy = false }: {
  approvals: GuiApproval[];
  onDecide: (id: string, decision: 'approved' | 'rejected') => void;
  busy?: boolean;
}) {
  const open = approvals.filter((item) => item.status === 'pending');
  return (
    <Panel id="approvals" title="Approvals" meta={`${open.length} waiting`}>
      {open.length === 0
        ? <EmptyState title="No pending approvals" message="Risky calls and spawn requests land here for a decision." />
        : (
          <ul className="approval-list">
            {open.map((item) => (
              <li key={item.id} className="approval-row">
                <div className="approval-copy">
                  <p className="approval-title"><Warning size={15} aria-hidden="true" /> {item.kind}</p>
                  <p className="approval-summary">{item.summary}</p>
                  <p className="approval-meta">
                    <code>{item.worktreeId ?? 'no worktree'}</code>
                    <span className="numeric">{item.requestedAt}</span>
                  </p>
                </div>
                <div className="approval-actions">
                  <Button variant="secondary" onClick={() => onDecide(item.id, 'rejected')} disabled={busy}>Reject</Button>
                  <Button variant="primary" onClick={() => onDecide(item.id, 'approved')} disabled={busy}>Approve</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
    </Panel>
  );
}

export type ChatEntry = {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  meta: string;
};

export function chatEntries(replies: GuiChatReply[], thread: GuiChatThread): ChatEntry[] {
  const scoped = replies.filter((reply) => !thread.sessionId
    || reply.sessionId === thread.sessionId
    || Boolean(reply.approvalId));
  const real: ChatEntry[] = thread.messages.map((message) => ({
    id: `message-${message.id}`,
    role: message.role === 'assistant' ? 'assistant' : 'user',
    text: message.text,
    meta: message.role === 'assistant' ? 'assistant' : 'you',
  }));
  const notices: ChatEntry[] = scoped.map((reply) => {
    let meta = 'sent to session';
    if (reply.approvalId && isChatAwaitingApproval(reply.text, reply.approvalId)) {
      meta = `awaiting approval ${reply.approvalId}`;
    } else if (isChatSessionStart(reply.text, reply.sessionId)) {
      meta = 'started session';
    }
    return { id: `notice-${reply.id}`, role: 'system', text: reply.text, meta };
  });
  return [...real, ...notices];
}

function ThinkingIndicator({ visible, transition }: {
  visible: boolean;
  transition: ReturnType<typeof useMotionTransition>;
}) {
  const enabled = useMotionEnabled();
  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          className="chat-thinking"
          role="status"
          aria-label="thinking"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -3 }}
          transition={transition}
        >
          <motion.span
            className="chat-thinking-dot"
            aria-hidden="true"
            animate={enabled
              ? { opacity: [0.35, 1, 0.35], scale: [0.85, 1, 0.85] }
              : { opacity: 1, scale: 1 }}
            transition={enabled
              ? { duration: 1.2, repeat: Infinity, ease: [0.4, 0, 0.2, 1] }
              : { duration: 0 }}
          />
          <span>thinking</span>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function ChatView({ replies, personas, selectedPersonaId, onSelectPersona, onSend, busy, inputRef, focusSignal = 0, onFocusHandled, modalOpen = false, thread, onNewSession }: {
  replies: GuiChatReply[];
  personas: Array<{ id: string; label: string }>;
  selectedPersonaId: string;
  onSelectPersona: (personaId: string) => void;
  onSend: (message: string, personaId: string) => Promise<boolean>;
  busy: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
  focusSignal?: number;
  onFocusHandled?: () => void;
  modalOpen?: boolean;
  thread?: GuiChatThread;
  onNewSession?: (personaId: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState('');
  const editGeneration = useRef(0);
  const transition = useMotionTransition('quick');
  const entries = chatEntries(replies, thread ?? { sessionId: null, thinking: false, messages: [] });
  useEffect(() => {
    takeChatFocus(focusSignal, () => inputRef?.current?.focus(), () => onFocusHandled?.());
  }, [focusSignal, inputRef, onFocusHandled]);
  async function submit() {
    const message = draft.trim();
    if (!message || !selectedPersonaId || busy) return;
    const generation = editGeneration.current;
    if (await onSend(message, selectedPersonaId) && editGeneration.current === generation) setDraft('');
  }
  return (
    <Panel id="chat" title="Chat" meta={entries.length ? `${entries.length} messages` : undefined}>
      <div className="chat-thread" aria-live="polite">
        {entries.length === 0
          ? <EmptyState title="Start a conversation" message="Messages go to the selected persona's live session, or start a session when none is running." />
          : entries.map((entry) => (
            <div className={`chat-reply chat-reply-${entry.role}`} key={entry.id}>
              <p>{entry.text}</p>
              <span className="chat-meta">{entry.meta}</span>
            </div>
          ))}
        <ThinkingIndicator visible={Boolean(thread?.thinking)} transition={transition} />
      </div>
      <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <Select
          id="chat-persona"
          label="Persona"
          value={selectedPersonaId}
          options={[
            { value: '', label: 'Choose a persona' },
            ...personas.map((persona) => ({ value: persona.id, label: persona.label })),
          ]}
          onChange={onSelectPersona}
        />
        <TextField
          id={CHAT_INPUT_ID}
          label="Message"
          value={draft}
          onChange={(value) => {
            editGeneration.current += 1;
            setDraft(value);
          }}
          placeholder="Ask the persona to do something…"
          inputRef={inputRef}
          onKeyDown={(event) => {
            if (isChatSendShortcut(event, event.currentTarget.id, modalOpen)) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <Button
          variant="primary"
          type="submit"
          busy={busy}
          disabled={!draft.trim() || !selectedPersonaId}
        >Send</Button>
        {onNewSession && (
          <Button
            type="button"
            busy={busy}
            disabled={!selectedPersonaId}
            onClick={() => { void onNewSession(selectedPersonaId); }}
          >New session</Button>
        )}
      </form>
    </Panel>
  );
}

export function StorageView({
  storage, move, target, onTarget, onSetRoot, onPreflight, onMove, onReconnect,
  onUndo, onDeleteOld, busy,
}: {
  storage: GuiStorage | null;
  move: GuiMoveStatus | null;
  target: string;
  onTarget: (value: string) => void;
  onSetRoot: (value: string) => void;
  onPreflight: () => void;
  onMove: () => void;
  onReconnect: () => void;
  onUndo: () => void;
  onDeleteOld: () => void;
  busy: boolean;
}) {
  const [rootDraft, setRootDraft] = useState(storage?.dataRoot ?? '');
  const phase = move?.phase ?? 'idle';
  const progress = move && move.bytesTotal > 0
    ? Math.min(100, Math.round((move.bytesCopied / move.bytesTotal) * 100)) : 0;

  return (
    <div className="stack">
      <Panel id="storage" title="Storage settings">
        <div className="form-row">
          <TextField
            id="data-root"
            label="Data root"
            value={rootDraft}
            onChange={setRootDraft}
            placeholder="/absolute/path/to/artinarey"
            hint="An absolute path. The daemon validates it before applying."
          />
          <div className="form-actions">
            <Button onClick={() => onSetRoot(rootDraft)} disabled={!rootDraft.trim() || busy}>Save root</Button>
          </div>
        </div>
        {storage && (
          <Table headers={['Project', 'Store path', 'Bytes', 'Free bytes']}>
            {storage.projects.map((project) => (
              <tr key={project.id}>
                <th scope="row">{project.name}</th>
                <td><code>{project.storeDir}</code></td>
                <td className="numeric">{project.bytes.toLocaleString('en-US')}</td>
                <td className="numeric">{project.freeBytes.toLocaleString('en-US')}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
      <Panel id="move" title="Move store" meta={<><ArrowsLeftRight size={14} aria-hidden="true" /> wizard</>}>
        <div className="form-row">
          <TextField
            id="move-target"
            label="Target directory"
            value={target}
            onChange={onTarget}
            placeholder="/Volumes/NewDisk/artinarey"
            hint="Copy, verify, then switch. The old store stays intact until verification passes."
          />
          <div className="form-actions">
            <Button onClick={onPreflight} disabled={!target.trim() || busy}>Check</Button>
            <Button variant="primary" onClick={onMove} disabled={!target.trim() || busy}>Start move</Button>
          </div>
        </div>
        {move && (
          <div className={`move-status move-${phase}`}>
            <div className="move-line">
              <Chip tone={phase === 'offline' ? 'offline' : phase === 'done' ? 'success' : tone(phase)}>
                {phase}
              </Chip>
              <span className="move-path"><code>{move.source}</code> → <code>{move.target}</code></span>
            </div>
            <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
              <span style={{ width: `${progress}%` }} />
            </div>
            <p className="move-detail">
              {move.bytesCopied.toLocaleString('en-US')} / {move.bytesTotal.toLocaleString('en-US')} bytes
              {move.verified ? ' · verified' : ''}
              {move.error ? ` · ${move.error}` : ''}
            </p>
            <div className="form-actions">
              <Button
                variant="primary"
                onClick={onReconnect}
                disabled={busy || phase !== 'offline'}
              >
                Reconnect
              </Button>
              <Button onClick={onUndo} disabled={busy || !['done', 'switching', 'rebuilding'].includes(phase)}>
                Undo switch
              </Button>
              <Button variant="danger" onClick={onDeleteOld} disabled={busy || phase !== 'done'}>
                Delete old store
              </Button>
            </div>
          </div>
        )}
      </Panel>
    </div>
  );
}

const C4_WARNING = 'Adopting an unmanaged worktree can bind a directory that another process still owns. ' +
  'Only adopt a worktree whose path you control and whose lease is free.';

export function NewWorktreeDialog({ open, onOpenChange, onCreate }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (branch: string) => void;
}) {
  const [branch, setBranch] = useState('');
  function close() {
    setBranch('');
    onOpenChange(false);
  }
  return (
    <Modal
      open={open}
      onOpenChange={(next) => { if (next) onOpenChange(true); else close(); }}
      title="New worktree"
      description="Create a managed worktree for a persona to work in."
      footer={<>
        <Button onClick={close}>Cancel</Button>
        <Button variant="primary" disabled={!branch.trim()} onClick={() => { onCreate(branch.trim()); close(); }}>
          Create worktree
        </Button>
      </>}
    >
      <TextField
        id="new-worktree-branch"
        label="Branch name"
        value={branch}
        onChange={setBranch}
        placeholder="artinarey/dev2"
      />
    </Modal>
  );
}

export function NewPersonaDialog({ open, onOpenChange, onCreate }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (role: string, name: string) => Promise<DaemonError | null>;
}) {
  const [role, setRole] = useState<string>('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<DaemonError | null>(null);
  function close() {
    setRole('');
    setName('');
    setFailure(null);
    setBusy(false);
    onOpenChange(false);
  }
  async function create() {
    if (!canCreatePersona(role) || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const failure = await onCreate(role, name.trim());
      if (failure) setFailure(failure);
      else close();
    } catch (err) {
      setFailure({
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      open={open}
      onOpenChange={(next) => { if (next) onOpenChange(true); else close(); }}
      title="New persona"
      description="Add a persona to this project."
      footer={<>
        <Button onClick={close}>Cancel</Button>
        <Button
          variant="primary"
          disabled={!canCreatePersona(role) || busy}
          onClick={() => void create()}
        >
          Create persona
        </Button>
      </>}
    >
      <Select
        id="new-persona-role"
        label="Role"
        value={role}
        options={newPersonaRoleOptions()}
        onChange={(next) => { setRole(next); setFailure(null); }}
      />
      <TextField
        id="new-persona-name"
        label="Name"
        value={name}
        onChange={(next) => { setName(next); setFailure(null); }}
        placeholder="Optional"
        hint="Leave empty to use the role as the name."
      />
      {failure && <p role="alert">{failure.message}</p>}
    </Modal>
  );
}

export function RenameAgentDialog({ open, name, onName, onSave, onCancel, busy = false }: {
  open: boolean;
  name: string;
  onName: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  return (
    <Modal
      open={open}
      onOpenChange={(next) => { if (!next) onCancel(); }}
      title="Rename agent"
      description="The name is the persona identity that mail addresses."
      footer={<>
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={!name.trim() || busy} onClick={onSave}>Rename</Button>
      </>}
    >
      <TextField
        id="rename-agent-name"
        label="Name"
        value={name}
        onChange={onName}
        placeholder="developer A"
      />
    </Modal>
  );
}

const TODO_WARNING = 'The agent reads this todo and can write it back. '
  + 'The last write wins, so an edit here can be overwritten.';

export function EditTodoDialog({ open, todo, onTodo, onSave, onCancel, busy = false }: {
  open: boolean;
  todo: string;
  onTodo: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  return (
    <Modal
      open={open}
      onOpenChange={(next) => { if (!next) onCancel(); }}
      title="Edit todo"
      description="The todo is injected into the agent's next prompt."
      footer={<>
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={!todo.trim() || busy} onClick={onSave}>Save todo</Button>
      </>}
    >
      <TextArea id="edit-todo-body" label="Todo" value={todo} onChange={onTodo} rows={8} />
      <div className="warning-note"><Warning size={18} aria-hidden="true" /><span>{TODO_WARNING}</span></div>
    </Modal>
  );
}

export function PersonaMissingDialog({ open, role, onDecide }: {
  open: boolean;
  role: string;
  onDecide: (create: boolean) => void;
}) {
  return (
    <Modal
      open={open}
      onOpenChange={(next) => { if (!next) onDecide(false); }}
      title="Persona not found"
      description={`No ${role} persona exists in this project yet.`}
      footer={<>
        <Button onClick={() => onDecide(false)}>No</Button>
        <Button variant="primary" onClick={() => onDecide(true)}>Yes, create persona</Button>
      </>}
    >
      <p className="blocker-copy">Create {role} and send this message?</p>
    </Modal>
  );
}

export function AdoptDialog({ open, onOpenChange, onAdopt }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdopt: (path: string) => void;
}) {
  const [path, setPath] = useState('');
  function close() {
    setPath('');
    onOpenChange(false);
  }
  return (
    <Modal
      open={open}
      onOpenChange={(next) => { if (next) onOpenChange(true); else close(); }}
      title="Adopt worktree"
      tone="warning"
      footer={<>
        <Button onClick={close}>Cancel</Button>
        <Button variant="danger" disabled={!path.trim()} onClick={() => { onAdopt(path.trim()); close(); }}>
          Adopt anyway
        </Button>
      </>}
    >
      <div className="warning-note"><Warning size={18} aria-hidden="true" /><span>{C4_WARNING}</span></div>
      <TextField
        id="adopt-path"
        label="Worktree path"
        value={path}
        onChange={setPath}
        placeholder="/absolute/path/to/worktree"
      />
    </Modal>
  );
}

type ProjectSetupMode = 'open' | 'clone';

export function ProjectSetupDialog({ open, onOpenChange, onOpenProject, onCloneProject }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenProject: (path: string) => void;
  onCloneProject: (url: string, target: string) => void;
}) {
  const [mode, setMode] = useState<ProjectSetupMode>('open');
  const [path, setPath] = useState('');
  const [url, setUrl] = useState('');
  const [target, setTarget] = useState('');

  function close() {
    setPath('');
    setUrl('');
    setTarget('');
    onOpenChange(false);
  }

  const valid = mode === 'open'
    ? Boolean(path.trim())
    : Boolean(url.trim() && target.trim());

  return (
    <Modal
      open={open}
      onOpenChange={(next) => { if (next) onOpenChange(true); else close(); }}
      title="Add project"
      description="Open a repository you already have, or clone one into a new folder."
      footer={<>
        <Button onClick={close}>Cancel</Button>
        <Button
          variant="primary"
          disabled={!valid}
          onClick={() => {
            if (mode === 'open') onOpenProject(path.trim());
            else onCloneProject(url.trim(), target.trim());
            close();
          }}
        >{mode === 'open' ? 'Open project' : 'Clone project'}</Button>
      </>}
    >
      <Select
        id="project-setup-mode"
        label="How would you like to add it?"
        value={mode}
        options={[
          { value: 'open', label: 'Open an existing repository' },
          { value: 'clone', label: 'Clone into a new folder' },
        ]}
        onChange={(value) => setMode(value as ProjectSetupMode)}
      />
      {mode === 'open' ? (
        <TextField
          id="project-setup-path"
          label="Repository path"
          value={path}
          onChange={setPath}
          placeholder="/absolute/path/to/repository"
          hint="The repository's main worktree is registered."
        />
      ) : (
        <>
          <TextField
            id="project-setup-url"
            label="Repository URL"
            value={url}
            onChange={setUrl}
            placeholder="https://example.com/team/repo.git"
          />
          <TextField
            id="project-setup-target"
            label="New folder"
            value={target}
            onChange={setTarget}
            placeholder="/absolute/path/to/new-folder"
            hint="The folder must be empty or not exist yet."
          />
        </>
      )}
    </Modal>
  );
}

export function BlockerModal({ open, project, worktree, persona, action, onClose }: {
  open: boolean;
  project: string;
  worktree: string;
  persona: string;
  action: string;
  onClose: () => void;
}) {
  return (
    <Modal
      open={open}
      onOpenChange={(next) => { if (!next) onClose(); }}
      title="Worktree blocked"
      tone="warning"
      footer={<Button variant="primary" onClick={onClose}>OK</Button>}
    >
      <p className="blocker-copy">
        <code>{project}</code> / <code>{worktree}</code> is blocked by <strong>{persona}</strong>.
        Stop or delete {persona} to {action}.
      </p>
    </Modal>
  );
}

export function SaveNotice({ children }: { children: ReactNode }) {
  return <span className="save-notice"><CheckCircle size={14} aria-hidden="true" /> {children}</span>;
}

export function StorageIcon() { return <HardDrives size={16} aria-hidden="true" />; }
export function TasksIcon() { return <ListChecks size={16} aria-hidden="true" />; }
export function AuditIcon() { return <ClockClockwise size={16} aria-hidden="true" />; }
export function FolderIcon() { return <FolderOpen size={16} aria-hidden="true" />; }
