import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  App, AppView, appendChatReply, cancelPendingChat, chatPersonaTargets, chatThread,
  confirmationCopy, createAgentHandlers, createMailHandlers, createPersonaWithOutcome,
  createScopeGuard, initialScopeState, loadSnapshots, mailRecipientOptions, myMailQuery,
  reconnectMcp, reconnectNotice, refreshLoadedScope, scopeReducer, scopedChatThread, scopedMailQuery,
  sendChatToPersona,
  typedError, type PendingChatDecide, type ScopeState, type Snapshots,
} from './App.tsx';
import { createApi, type DaemonError, type GuiApi, type InvokeFn } from './api.ts';
import {
  CHAT_SENT_TEXT, chatAwaitingApprovalText, chatStartedText,
} from '../../../packages/core/src/reply.ts';
import {
  AgentsView, ApprovalsView, AuditView, ChatView, MailReadingPane, MailView, MyMailView,
  canCreatePersona, chatEntries, newPersonaRoleOptions, PreMergeView, ProjectView, SessionsView,
  STANDARD_ROLES, StorageView, TasksView, WorktreeView,
} from './components.tsx';
import { WORKSPACE_TABS, matchShortcut } from './shortcuts.ts';

const here = dirname(fileURLToPath(import.meta.url));

const snapshots: Snapshots = {
  projects: [{
    id: 'project-1', name: 'Artinarey', storeDir: '/tmp/artinarey/store',
    bytes: 1_073_741_824, freeBytes: 536_870_912, status: 'active',
  }],
  personas: [
    { id: 'agent-0', role: 'senior-dev', name: 'Senior Dev', worktreeId: 'worktree-0', lastVendorSessionId: null, running: false },
    { id: 'agent-1', role: 'dev0', name: 'Dev Zero', worktreeId: 'worktree-1', lastVendorSessionId: 'vendor-1', running: true },
    { id: 'agent-2', role: 'dev1', name: 'Dev One', worktreeId: 'worktree-2', lastVendorSessionId: null, running: false },
  ],
  worktrees: [
    { id: 'worktree-0', path: '/tmp/artinarey/wt0', branch: 'main', locked: false, prunable: false, personaId: 'agent-0', autoApprove: false },
    { id: 'worktree-1', path: '/tmp/artinarey/wt1', branch: 'dev0', locked: false, prunable: false, personaId: 'agent-1', autoApprove: true },
    { id: 'worktree-2', path: '/tmp/artinarey/wt2', branch: 'dev1', locked: true, prunable: false, personaId: 'agent-2', autoApprove: false },
  ],
  mail: [{
    id: 'mail-1', thread: 'thread-1', from: 'senior-dev', fromId: 'agent-0',
    to: ['dev0', 'dev1'], toIds: ['agent-1', 'agent-2'],
    cc: ['senior-dev'], ccIds: ['agent-0'], subject: 'Subject: seeded route', kind: 'note',
    createdAt: '2026-11-24T10:00:00.000Z', pending: [], read: false,
  }],
  myMail: [{
    id: 'mail-user-1', thread: 'thread-2', from: 'Senior Dev', fromId: 'agent-0',
    to: ['user'], toIds: ['user'], cc: [], ccIds: [], subject: 'Report: gate shipped',
    kind: 'status', createdAt: '2026-11-26T08:00:00.000Z', pending: [], read: false,
  }, {
    id: 'mail-user-2', thread: 'thread-2', from: 'Tester', fromId: 'agent-3',
    to: ['user'], toIds: ['user'], cc: [], ccIds: [], subject: 'Report: loop clean',
    kind: 'status', createdAt: '2026-11-25T08:00:00.000Z', pending: [], read: true,
  }],
  tasks: [{
    id: 'task-1', title: 'Ship the gate', status: 'active', assignee: 'dev0',
    worktreeId: 'worktree-1', updatedAt: '2026-11-25T10:00:00.000Z',
  }],
  leases: [{
    id: 'lease-1', projectId: 'project-1', worktreeId: 'worktree-1', personaId: 'agent-1',
    paths: ['/tmp/artinarey/wt1/src'], reason: 'editing source', expiresAt: null,
  }],
  sessions: [{
    id: 'session-1', projectId: 'project-1', worktreeId: 'worktree-1', personaId: 'agent-1',
    vendor: 'opencode', vendorSessionId: 'vendor-1', status: 'running',
    startedAt: '2026-11-25T09:00:00.000Z', endedAt: null,
  }],
  preMerge: [{
    id: 'check-1', worktreeId: 'worktree-1', status: 'verified',
    summary: 'lease scopes verified', checkedAt: '2026-11-25T09:30:00.000Z',
  }],
  audit: [{
    id: 'event-1', at: '2026-11-25T09:31:00.000Z', type: 'approval',
    text: 'approved risky call',
  }],
  approvals: [{
    id: 'approval-1', projectId: 'project-1', kind: 'spawn_over_cap',
    summary: 'Spawn a fourth developer', status: 'pending',
    worktreeId: null, requestedAt: '2026-11-25T09:32:00.000Z',
  }],
  storage: {
    dataRoot: '/tmp/artinarey',
    projects: [{ id: 'project-1', name: 'Artinarey', storeDir: '/tmp/artinarey/store', bytes: 1024, freeBytes: 512 }],
  },
  agentsError: null,
  agents: [{
    id: 'agent-1', name: 'Dev Zero', role: 'dev0', projectId: 'project-1',
    homeWorktreeId: 'worktree-1', currentWorktreeId: 'worktree-1', running: true,
    sessionId: 'session-1', lockState: 'locked', queuePosition: null, todo: 'Ship the gate',
  }, {
    id: 'agent-2', name: 'Dev One', role: 'dev1', projectId: 'project-1',
    homeWorktreeId: 'worktree-2', currentWorktreeId: 'worktree-2', running: false,
    sessionId: null, lockState: 'queued', queuePosition: 1, todo: 'Wait for lock',
  }],
  locks: [
    { worktreeId: 'worktree-1', holder: 'agent-1', state: 'locked', queued: 1, master: false },
    { worktreeId: 'worktree-2', holder: 'agent-2', state: 'queued', queued: 1, master: true },
  ],
  queue: [{
    id: 'queue-1', projectId: 'project-1', worktreeId: 'worktree-2',
    personaId: 'agent-2', personaName: 'Dev One', role: 'dev1',
    mailId: 'mail-1', createdAt: '2026-11-25T10:00:00.000Z', position: 1,
  }],
  pendingWakes: [{
    personaId: 'agent-0', name: 'Senior Dev', role: 'senior-dev',
    worktreeId: 'worktree-0', mailId: 'mail-1', createdAt: '2026-11-25T10:05:00.000Z',
  }],
};

/** Server rendering must never touch the daemon, so any call is a test failure. */
const offlineApi: GuiApi = new Proxy({} as GuiApi, {
  get(_target, property) {
    return () => { throw new Error(`server render called ${String(property)}`); };
  },
});

function renderApp(overrides: Partial<Snapshots> = {}): string {
  return renderToStaticMarkup(createElement(App, {
    api: offlineApi,
    initial: { ...snapshots, ...overrides },
  }));
}

function renderView(component: React.ReactElement): string {
  return renderToStaticMarkup(component);
}

function renderAppView(state?: ScopeState): string {
  return renderToStaticMarkup(createElement(AppView, {
    api: offlineApi,
    snapshots,
    loadedScope: state?.loaded ?? initialScopeState('project-1').loaded,
    error: null,
    notice: null,
    loading: false,
    scopeLoading: false,
    section: 'workspace',
    onSection: () => {},
    onChooseProject: () => {},
    onChooseRecipient: () => {},
    onChooseReader: () => {},
    onRefresh: () => {},
    onActionError: () => {},
    onNotice: () => {},
    onReconnect: () => {},
  }));
}

test('the full window renders real state, controls and the six workspace tabs', () => {
  const html = renderApp();
  for (const value of ['Artinarey', 'Senior Dev', 'Dev Zero', 'Dev One', 'Ship the gate',
    '1,073,741,824', '536,870,912', 'worktree-1', '/tmp/artinarey/store']) {
    assert.ok(html.includes(value), `${value} is visible`);
  }
  for (const label of ['Overview', 'Chat', 'Approvals', 'Storage',
    'Tasks &amp; leases', 'Sessions', 'Pre-merge', 'Audit', 'Agents', 'My mail', 'Add project',
    'New worktree', 'New persona', 'Adopt', 'Reconnect MCP']) {
    assert.ok(html.includes(label), `${label} is present`);
  }
  assert.equal(html.match(/role="tab"/g)?.length, 6);
  assert.equal(html.match(/<select\b/g)?.length, 3);
  assert.match(html, /My mail<\/span>.*?tab-badge.*?>1</s, 'one unread message is badged');
  assert.ok(html.includes('logo-dark.svg'), 'the transparent in-app mark is used');
  assert.doesNotMatch(html, /#0d1117|#161b22|#30363d/);
  assert.match(html, /role="switch"/);
  assert.match(html, /auto-approve/i);
});

test('dialogs are closed by default and do not leak warning text into the window', () => {
  const html = renderApp();
  assert.doesNotMatch(html, /Adopting an unmanaged worktree/);
  assert.doesNotMatch(html, /Worktree blocked/);
  assert.doesNotMatch(html, /role="dialog"/);
});

test('the new-persona dialog requires an explicit role instead of preselecting senior-dev', () => {
  const options = newPersonaRoleOptions();
  assert.deepEqual(options[0], { value: '', label: 'Choose a role' });
  assert.deepEqual(options.slice(1).map((option) => option.value), [...STANDARD_ROLES]);
  assert.equal(canCreatePersona(options[0]!.value), false);
  assert.equal(canCreatePersona('senior-dev'), true);
});

test('view components render their own empty and loaded states', () => {
  const tasks = renderView(createElement(TasksView, {
    tasks: [], leases: [], worktrees: [], autoApprove: {}, onAutoApprove: () => {},
  }));
  assert.match(tasks, /No tasks/);
  assert.match(tasks, /No active leases/);

  const sessions = renderView(createElement(SessionsView, { sessions: snapshots.sessions, onStop: () => {} }));
  assert.match(sessions, /vendor-1/);
  assert.match(sessions, /Stop session session-1/);

  const approvals = renderView(createElement(ApprovalsView, { approvals: snapshots.approvals, onDecide: () => {} }));
  assert.match(approvals, /spawn_over_cap/);
  assert.match(approvals, /Approve/);
  assert.match(approvals, /Reject/);

  const audit = renderView(createElement(AuditView, { rows: snapshots.audit }));
  assert.match(audit, /approved risky call/);

  const premerge = renderView(createElement(PreMergeView, { rows: snapshots.preMerge }));
  assert.match(premerge, /lease scopes verified/);

  const emptyMail = renderView(createElement(MyMailView, {
    mail: [], api: offlineApi, projectId: 'project-1', onReadChange: () => {},
  }));
  assert.match(emptyMail, /No mail yet/);
  assert.match(emptyMail, /Select a message/);

  const myMail = renderView(createElement(MyMailView, {
    mail: snapshots.myMail, api: offlineApi, projectId: 'project-1', onReadChange: () => {},
  }));
  assert.match(myMail, /Report: gate shipped/);
  assert.match(myMail, /Report: loop clean/);
  assert.match(myMail, /2 messages · 1 unread/);
  assert.equal(myMail.match(/class="mailbox-row[ "]/g)?.length, 2);

  const chat = renderView(createElement(ChatView, {
    replies: [], personas: chatPersonaTargets(snapshots.personas), selectedPersonaId: '',
    onSelectPersona: () => {}, onSend: async () => true, busy: false,
  }));
  assert.match(chat, /Start a conversation/);
  assert.match(chat, /<input\b/);

  const storage = renderView(createElement(StorageView, {
    storage: snapshots.storage, move: null, target: '', onTarget: () => {},
    onSetRoot: () => {}, onPreflight: () => {}, onMove: () => {}, onReconnect: () => {},
    onUndo: () => {}, onDeleteOld: () => {}, busy: false,
  }));
  assert.match(storage, /Storage settings/);
  assert.match(storage, /Move store/);
  assert.match(storage, /\/tmp\/artinarey/);
});

test('the mail reading pane shows the full body, loading and error states', () => {
  const mail = snapshots.myMail[0]!;
  const readMail = { ...mail, read: true };
  const ready = renderView(createElement(MailReadingPane, {
    mail: readMail,
    reading: {
      status: 'ready',
      body: {
        id: mail.id, from: mail.from, fromId: mail.fromId, subject: mail.subject,
        kind: mail.kind, createdAt: mail.createdAt, body: 'Loop passed.\nShip it.',
      },
    },
    onRetry: () => {},
    onMarkUnread: () => {},
  }));
  assert.match(ready, /Report: gate shipped/);
  assert.match(ready, /Loop passed\.\nShip it\./);
  assert.match(ready, /aria-label="Message body"/);
  assert.match(ready, /Mark mail unread Report: gate shipped/);

  const loading = renderView(createElement(MailReadingPane, {
    mail, reading: { status: 'loading' }, onRetry: () => {}, onMarkUnread: () => {},
  }));
  assert.match(loading, /aria-busy="true"/);
  assert.match(loading, /aria-label="Loading"/);

  const failed = renderView(createElement(MailReadingPane, {
    mail,
    reading: { status: 'error', message: 'This message is not addressed to you.' },
    onRetry: () => {},
    onMarkUnread: () => {},
  }));
  assert.match(failed, /Message unavailable/);
  assert.match(failed, /not addressed to you/);
  assert.match(failed, /Try again/);
});

test('every worktree gets an auto-approve toggle, including worktrees without a lease', () => {
  const html = renderView(createElement(TasksView, {
    tasks: [], leases: [], worktrees: snapshots.worktrees,
    autoApprove: {}, onAutoApprove: () => {},
  }));
  assert.equal(html.match(/role="switch"/g)?.length, snapshots.worktrees.length);
  for (const worktree of snapshots.worktrees) {
    assert.ok(html.includes(`Auto-approve worktree ${worktree.id}`));
  }
});

test('project and worktree rows expose remove and delete controls with distinct labels', () => {
  const projects = renderView(createElement(ProjectView, {
    rows: snapshots.projects, onRemove: () => {}, onDelete: () => {},
  }));
  assert.match(projects, /aria-label="Remove project Artinarey"/);
  assert.match(projects, /aria-label="Delete project Artinarey"/);
  assert.match(projects, /Remove<\/span>/);
  assert.match(projects, /Delete<\/span>/);

  const worktrees = renderView(createElement(WorktreeView, {
    rows: snapshots.worktrees,
    masterLocks: {},
    onMasterLock: () => {},
    onRemove: () => {},
    onDelete: () => {},
  }));
  assert.match(worktrees, /aria-label="Remove worktree/);
  assert.match(worktrees, /aria-label="Delete worktree/);
});

test('destructive confirmations say which folders survive or are deleted', () => {
  assert.match(confirmationCopy('worktree-remove', '/tmp/wt').description, /folder and Git worktree stay/i);
  assert.match(confirmationCopy('worktree-remove', '/tmp/wt').description, /unassigned/i);
  assert.match(confirmationCopy('worktree-delete', '/tmp/wt').description, /deleted/i);
  assert.match(confirmationCopy('worktree-delete', '/tmp/wt').description, /unassigned/i);
  assert.match(confirmationCopy('project-remove', 'Demo').description, /folders stay on disk/i);
  assert.match(confirmationCopy('project-delete', 'Demo').description, /worktrees and its store/i);
  assert.equal(confirmationCopy('project-delete', 'Demo').label, 'Delete project');
});

test('approval, session and auto-approve controls are disabled while an action is pending', () => {
  const approvals = renderView(createElement(ApprovalsView, {
    approvals: snapshots.approvals, onDecide: () => {}, busy: true,
  }));
  assert.equal(approvals.match(/disabled=""/g)?.length, 2);
  assert.match(approvals, /Reject<\/span><\/button>/);

  const sessions = renderView(createElement(SessionsView, {
    sessions: snapshots.sessions, onStop: () => {}, busy: true,
  }));
  assert.match(sessions, /class="icon-btn" disabled="" aria-label="Stop session session-1"/);

  const tasks = renderView(createElement(TasksView, {
    tasks: [], leases: [], worktrees: snapshots.worktrees,
    autoApprove: {}, onAutoApprove: () => {}, busy: true,
  }));
  assert.equal(tasks.match(/role="switch"[^>]*disabled=""/g)?.length, snapshots.worktrees.length);
});

test('a typed daemon error renders visibly instead of an empty window', () => {
  const html = renderToStaticMarkup(createElement(App, {
    api: offlineApi,
    initial: snapshots,
    initialError: { code: 'BAD_ORIGIN', message: 'Origin not allowed on /rpc' },
  }));
  assert.match(html, /BAD_ORIGIN/);
  assert.match(html, /Origin not allowed on &#x2F;rpc|Origin not allowed on \/rpc/);
  assert.match(html, /role="alert"/);
});

test('App without seeded props is renderable without Tauri globals', () => {
  const html = renderToStaticMarkup(createElement(App, { api: offlineApi }));
  assert.match(html, /Loading|skeleton/i);
});

test('createApi invokes only the daemon_call command for every feature', async () => {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const rowMethods = new Set([
    'gui.projects', 'gui.personas', 'gui.worktrees', 'gui.mail', 'gui.tasks', 'gui.leases',
    'gui.sessions', 'gui.preMerge', 'gui.audit', 'gui.approvals', 'gui.agents', 'gui.locks',
    'gui.queue', 'gui.pendingWakes',
  ]);
  const invoke: InvokeFn = async (command, args) => {
    calls.push({ command, args });
    return rowMethods.has(String(args.method)) ? [] : {};
  };
  const api = createApi(invoke);

  await api.projects();
  await api.personas('project-1');
  await api.worktrees('project-1');
  await api.mail({ projectId: 'project-1', recipient: 'dev0' });
  await api.tasks('project-1');
  await api.leases('project-1');
  await api.sessions('project-1');
  await api.preMerge('project-1');
  await api.audit('project-1', 20);
  await api.approvals('project-1');
  await api.approve('approval-1', 'approved', 'user');
  await api.autoApprove('worktree-1', true);
  await api.stopSession('session-1');
  await api.openProject('/tmp/existing');
  await api.cloneProject('https://example.com/repo.git', '/tmp/fresh');
  await api.createWorktree('project-1', 'artinarey/dev2');
  await api.adoptWorktree('project-1', '/tmp/wt');
  await api.setHomeWorktree('project-1', 'agent-1', 'worktree-1');
  await api.createPersona('project-1', 'developer', 'Dev Two');
  await api.chat('project-1', 'hello', 'agent-1');
  await api.storage();
  await api.setStorage('/tmp/new');
  await api.movePreflight('project-1', '/tmp/target');
  await api.moveStart('project-1', '/tmp/target');
  await api.moveStatus('project-1');
  await api.moveUndo('project-1');
  await api.moveDeleteOld('project-1');
  await api.removeWorktree('project-1', 'worktree-1');
  await api.deleteWorktree('project-1', 'worktree-1');
  await api.removeProject('project-1');
  await api.deleteProject('project-1');
  await api.chatThread('project-1', 'agent-1');
  await api.chatNewSession('project-1', 'agent-1', true);
  await api.agents('project-1');
  await api.locks('project-1');
  await api.masterLock('project-1', 'worktree-1', true);
  await api.queue('project-1');
  await api.queueMove('project-1', 'queue-1', 0);
  await api.queueJump('project-1', 'queue-1');
  await api.queueCancel('project-1', 'queue-1');
  await api.pendingWakes('project-1');
  await api.startPendingWake('project-1', 'agent-1');
  await api.renamePersona('project-1', 'agent-1', 'Dev Renamed');
  await api.editTodo('project-1', 'agent-1', 'New todo');
  await api.agentStop('project-1', 'agent-1');
  await api.agentRestart('project-1', 'agent-1');
  await api.agentNewSession('project-1', 'agent-1');
  await api.mailRead('project-1', 'mail-1', true, 'agent-1');
  await api.mailDelete('project-1', 'mail-1');
  await api.mailEdit('project-1', 'mail-1', { subject: 'New subject', body: 'New body' });
  await api.mailBody('project-1', 'mail-1');

  assert.equal(calls.length, 51);
  assert.deepEqual([...new Set(calls.map((call) => call.command))], ['daemon_call']);
  assert.deepEqual(calls[18], {
    command: 'daemon_call', args: {
      method: 'gui.createPersona',
      params: { projectId: 'project-1', role: 'developer', name: 'Dev Two' },
    },
  });
  assert.deepEqual(calls[13], {
    command: 'daemon_call', args: { method: 'gui.openProject', params: { path: '/tmp/existing' } },
  });
  assert.deepEqual(calls[14], {
    command: 'daemon_call', args: {
      method: 'gui.cloneProject', params: { url: 'https://example.com/repo.git', target: '/tmp/fresh' },
    },
  });
  assert.deepEqual(calls.slice(0, 4), [
    { command: 'daemon_call', args: { method: 'gui.projects', params: {} } },
    { command: 'daemon_call', args: { method: 'gui.personas', params: { projectId: 'project-1' } } },
    { command: 'daemon_call', args: { method: 'gui.worktrees', params: { projectId: 'project-1' } } },
    { command: 'daemon_call', args: { method: 'gui.mail', params: { projectId: 'project-1', recipient: 'dev0' } } },
  ]);
  assert.deepEqual(calls[10], {
    command: 'daemon_call', args: { method: 'gui.approve', params: { id: 'approval-1', decision: 'approved', by: 'user' } },
  });
  assert.deepEqual(calls[19], {
    command: 'daemon_call', args: { method: 'gui.chat', params: { projectId: 'project-1', message: 'hello', personaId: 'agent-1' } },
  });
  assert.deepEqual(calls[20], {
    command: 'daemon_call', args: { method: 'gui.storage', params: {} },
  });
  assert.deepEqual(calls.slice(27, 33), [
    { command: 'daemon_call', args: { method: 'gui.removeWorktree', params: { projectId: 'project-1', worktreeId: 'worktree-1' } } },
    { command: 'daemon_call', args: { method: 'gui.deleteWorktree', params: { projectId: 'project-1', worktreeId: 'worktree-1' } } },
    { command: 'daemon_call', args: { method: 'gui.removeProject', params: { projectId: 'project-1' } } },
    { command: 'daemon_call', args: { method: 'gui.deleteProject', params: { projectId: 'project-1' } } },
    { command: 'daemon_call', args: { method: 'gui.chatThread', params: { projectId: 'project-1', personaId: 'agent-1' } } },
    { command: 'daemon_call', args: { method: 'gui.chatNewSession', params: { projectId: 'project-1', personaId: 'agent-1', confirm: true } } },
  ]);
  assert.deepEqual(calls.slice(33), [
    { command: 'daemon_call', args: { method: 'gui.agents', params: { projectId: 'project-1' } } },
    { command: 'daemon_call', args: { method: 'gui.locks', params: { projectId: 'project-1' } } },
    { command: 'daemon_call', args: { method: 'gui.masterLock', params: { projectId: 'project-1', worktreeId: 'worktree-1', enabled: true } } },
    { command: 'daemon_call', args: { method: 'gui.queue', params: { projectId: 'project-1' } } },
    { command: 'daemon_call', args: { method: 'gui.queueMove', params: { projectId: 'project-1', id: 'queue-1', toIndex: 0 } } },
    { command: 'daemon_call', args: { method: 'gui.queueJump', params: { projectId: 'project-1', id: 'queue-1' } } },
    { command: 'daemon_call', args: { method: 'gui.queueCancel', params: { projectId: 'project-1', id: 'queue-1' } } },
    { command: 'daemon_call', args: { method: 'gui.pendingWakes', params: { projectId: 'project-1' } } },
    { command: 'daemon_call', args: { method: 'gui.startPendingWake', params: { projectId: 'project-1', personaId: 'agent-1' } } },
    { command: 'daemon_call', args: { method: 'gui.renamePersona', params: { projectId: 'project-1', personaId: 'agent-1', name: 'Dev Renamed' } } },
    { command: 'daemon_call', args: { method: 'gui.editTodo', params: { projectId: 'project-1', personaId: 'agent-1', body: 'New todo' } } },
    { command: 'daemon_call', args: { method: 'gui.agentStop', params: { projectId: 'project-1', personaId: 'agent-1' } } },
    { command: 'daemon_call', args: { method: 'gui.agentRestart', params: { projectId: 'project-1', personaId: 'agent-1' } } },
    { command: 'daemon_call', args: { method: 'gui.agentNewSession', params: { projectId: 'project-1', personaId: 'agent-1' } } },
    { command: 'daemon_call', args: { method: 'gui.mailRead', params: { projectId: 'project-1', mailId: 'mail-1', read: true, personaId: 'agent-1' } } },
    { command: 'daemon_call', args: { method: 'gui.mailDelete', params: { projectId: 'project-1', mailId: 'mail-1' } } },
    { command: 'daemon_call', args: { method: 'gui.mailEdit', params: { projectId: 'project-1', mailId: 'mail-1', subject: 'New subject', body: 'New body' } } },
    { command: 'daemon_call', args: { method: 'gui.mailBody', params: { projectId: 'project-1', mailId: 'mail-1' } } },
  ]);
});

test('createApi rejects with the daemon error object, not a blank result', async () => {
  const error: DaemonError = { code: 'BAD_ORIGIN', message: 'rejected' };
  const api = createApi(async () => ({ ok: false, error }));
  for (const call of [
    () => api.projects(), () => api.approvals(), () => api.storage(),
    () => api.createPersona('project-1', 'developer'),
  ]) {
    await assert.rejects(call(), (rejected: unknown) => {
      assert.deepEqual(rejected, error);
      return true;
    });
  }
});

test('createApi accepts a bare object or array result from the native command', async () => {
  assert.deepEqual(await createApi(async () => snapshots.projects).projects(), snapshots.projects);
  assert.deepEqual(await createApi(async () => snapshots.storage).storage(), snapshots.storage);
  assert.deepEqual(await createApi(async () => []).tasks('project-1'), []);
});

test('createApi resolves a bare ok payload but still throws typed failure envelopes', async () => {
  const ok = createApi(async () => ({ ok: true }));
  assert.deepEqual(
    await ok.setHomeWorktree('project-1', 'agent-1', 'worktree-1'),
    { ok: true },
  );
  const bare = createApi(async () => ({ ok: true, extra: 'kept' }));
  assert.deepEqual(await bare.approve('approval-1', 'approved', 'user'), { ok: true, extra: 'kept' });

  const error: DaemonError = { code: 'WORKTREE_BLOCKED', message: 'blocked' };
  const failed = createApi(async () => ({ ok: false, error }));
  await assert.rejects(failed.setHomeWorktree('project-1', 'agent-1', 'worktree-1'),
    (rejected: unknown) => {
      assert.deepEqual(rejected, error);
      return true;
    });
});

function recordingApi(calls: string[]): GuiApi {
  return new Proxy({} as GuiApi, {
    get(_target, property) {
      return async () => {
        calls.push(String(property));
        if (property === 'projects') return snapshots.projects;
        if (property === 'storage') return snapshots.storage;
        return [];
      };
    },
  });
}

test('loadSnapshots returns data and skips scoped calls without a project', async () => {
  const emptyCalls: string[] = [];
  const empty = await loadSnapshots(recordingApi(emptyCalls), '', 'all');
  assert.deepEqual(emptyCalls, ['projects', 'storage']);
  assert.deepEqual(empty.projects, snapshots.projects);
  assert.deepEqual(empty.storage, snapshots.storage);
  assert.deepEqual(empty.mail, []);
  assert.deepEqual(empty.approvals, []);

  const scopedCalls: string[] = [];
  const scoped = await loadSnapshots(recordingApi(scopedCalls), 'project-1', 'dev0');
  assert.equal(scopedCalls.length, 16);
  assert.ok(scopedCalls.includes('mail'));
  assert.ok(scopedCalls.includes('tasks'));
  assert.ok(scopedCalls.includes('agents'));
  assert.ok(scopedCalls.includes('locks'));
  assert.ok(scopedCalls.includes('queue'));
  assert.ok(scopedCalls.includes('pendingWakes'));
  assert.deepEqual(scoped.projects, snapshots.projects);
  assert.deepEqual(scoped.personas, []);
  assert.deepEqual(scoped.myMail, []);
  assert.equal(scoped.agentsError, null);
});

test('loadSnapshots keeps the workspace snapshot when the Agents read fails', async () => {
  const failure: DaemonError = { code: 'STORE_OFFLINE', message: 'persona.json is invalid' };
  const api = new Proxy({} as GuiApi, {
    get(_target, property) {
      return async () => {
        if (property === 'agents') throw failure;
        if (property === 'projects') return snapshots.projects;
        if (property === 'storage') return snapshots.storage;
        return [];
      };
    },
  });

  const loaded = await loadSnapshots(api, 'project-1', 'dev0');

  assert.deepEqual(loaded.projects, snapshots.projects);
  assert.deepEqual(loaded.storage, snapshots.storage);
  assert.deepEqual(loaded.agents, []);
  assert.deepEqual(loaded.agentsError, failure);
});

test('createApi rejects every malformed reply with BAD_RESPONSE', async () => {
  for (const reply of [{ nested: ['v'] }, { ok: true, result: { nested: true } }, { ok: true, result: null }, 42, null]) {
    const api = createApi(async () => reply);
    await assert.rejects(api.projects(), (rejected: unknown) => {
      assert.deepEqual(rejected, { code: 'BAD_RESPONSE', message: 'malformed daemon reply' });
      return true;
    });
  }
});

test('createApi normalizes thrown errors into typed errors', async () => {
  await assert.rejects(createApi(async () => { throw { code: 'FORBIDDEN', message: 'no' }; }).projects(),
    (rejected: unknown) => {
      assert.deepEqual(rejected, { code: 'FORBIDDEN', message: 'no' });
      return true;
    });
  await assert.rejects(createApi(async () => { throw 'native failure'; }).projects(),
    (rejected: unknown) => {
      assert.deepEqual(rejected, { code: 'INTERNAL_ERROR', message: 'native failure' });
      return true;
    });
});

test('reconnectOpencode is one native call with a typed status result', async () => {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const api = createApi(async (command, args) => {
    calls.push({ command, args });
    return { status: 'connected', file: '/tmp/opencode.json' };
  });
  assert.deepEqual(await api.reconnectOpencode(),
    { status: 'connected', file: '/tmp/opencode.json' });
  assert.deepEqual(calls, [{
    command: 'daemon_call',
    args: { method: 'gui.reconnectOpencode', params: {} },
  }]);
});

test('the reconnect action shows connected, skipped and typed error results', async () => {
  const connected: Array<string | null> = [];
  await reconnectMcp(
    createApi(async () => ({ status: 'connected', file: '/tmp/opencode.json' })),
    (message) => connected.push(message),
    () => {},
  );
  assert.deepEqual(connected, ['MCP reconnected. OpenCode config: /tmp/opencode.json']);

  const skipped: Array<string | null> = [];
  const cleared: Array<DaemonError | null> = [];
  await reconnectMcp(
    createApi(async () => ({
      status: 'skipped', reason: 'invalid_config', file: '/tmp/opencode.json',
    })),
    (message) => skipped.push(message),
    (error) => cleared.push(error),
  );
  assert.deepEqual(skipped, [
    reconnectNotice({ status: 'skipped', reason: 'invalid_config', file: '/tmp/opencode.json' }),
  ]);
  assert.match(skipped[0]!, /invalid OpenCode config at \/tmp\/opencode\.json/);
  assert.deepEqual(cleared, [null]);

  const errors: Array<DaemonError | null> = [];
  await reconnectMcp(
    createApi(async () => ({ ok: false, error: { code: 'INVALID_REQUEST', message: 'rejected' } })),
    () => {},
    (error) => errors.push(error),
  );
  assert.deepEqual(errors, [{ code: 'INVALID_REQUEST', message: 'rejected' }]);
  assert.match(reconnectNotice({ status: 'skipped', reason: 'shim_missing' }), /shim_missing/);
});

test('a failed reconnect clears the notice left by an earlier success', async () => {
  const notices: Array<string | null> = [];
  const errors: Array<DaemonError | null> = [];
  let call = 0;
  const api = createApi(async () => {
    call += 1;
    if (call === 1) return { status: 'connected', file: '/tmp/opencode.json' };
    throw { code: 'INVALID_REQUEST', message: 'rejected' };
  });

  await reconnectMcp(api, (message) => notices.push(message), (error) => errors.push(error));
  await reconnectMcp(api, (message) => notices.push(message), (error) => errors.push(error));

  assert.equal(notices[0], 'MCP reconnected. OpenCode config: /tmp/opencode.json');
  assert.equal(notices[1], null, 'the stale success notice is cleared on failure');
  assert.deepEqual(errors, [null, { code: 'INVALID_REQUEST', message: 'rejected' }]);
});

test('a failed scope change keeps the loaded project on the selectors', () => {
  const loaded = initialScopeState('project-1');
  const requested = scopeReducer(loaded, { type: 'chooseProject', projectId: 'project-2' });
  assert.deepEqual(requested.loaded, { projectId: 'project-1', recipient: 'all', reader: 'user' });
  const failed = scopeReducer(requested, { type: 'requestFailed' });
  assert.deepEqual(failed.loaded, loaded.loaded);
  assert.equal(failed.request, null);

  const html = renderAppView(failed);
  const select = html.slice(html.indexOf('<select id="project-select"'));
  assert.match(select.slice(0, select.indexOf('</select>')), /value="project-1" selected=""/);
  assert.doesNotMatch(html, /value="project-2" selected=""/);
});

test('scope helpers derive mail recipients and typed errors', () => {
  assert.deepEqual(mailRecipientOptions(snapshots.personas), ['all', 'senior-dev', 'dev0', 'dev1']);
  assert.deepEqual(scopedMailQuery('project-1', 'all'), { projectId: 'project-1', personaId: 'user' });
  assert.deepEqual(scopedMailQuery('project-1', 'dev0'), { projectId: 'project-1', recipient: 'dev0', personaId: 'user' });
  assert.deepEqual(myMailQuery('project-1'), { projectId: 'project-1', recipient: 'user', personaId: 'user' });
  assert.deepEqual(typedError({ code: 'X', message: 'y' }), { code: 'X', message: 'y' });
  assert.deepEqual(typedError('bad'), { code: 'INTERNAL_ERROR', message: 'bad' });
});

test('the chat selector lists every registered persona in the project', () => {
  const targets = chatPersonaTargets(snapshots.personas);
  assert.deepEqual(targets, [
    { id: 'agent-0', label: 'senior-dev' },
    { id: 'agent-1', label: 'dev0' },
    { id: 'agent-2', label: 'dev1' },
  ]);
  const chat = renderView(createElement(ChatView, {
    replies: [], personas: targets, selectedPersonaId: '',
    onSelectPersona: () => {}, onSend: async () => true, busy: false,
  }));
  assert.match(chat, /Choose a persona/);
  assert.match(chat, /<option value="agent-2">dev1<\/option>/);
  assert.doesNotMatch(chat, /<option value="researcher">researcher<\/option>/);
  assert.doesNotMatch(chat, /value="agent-0" selected=""/, 'senior-dev is not a hidden default');
  assert.match(chat, /disabled=""[^>]*><span>Send<\/span><\/button>/);
  assert.doesNotMatch(chat, /queued as mail|senior dev/i);
});

test('chat targets two personas that share a role by their own ids', () => {
  const shared = chatPersonaTargets([
    ...snapshots.personas,
    { ...snapshots.personas[1]!, id: 'agent-3', name: 'Dev Two' },
  ]);
  assert.deepEqual(shared.slice(1), [
    { id: 'agent-1', label: 'dev0 (Dev Zero)' },
    { id: 'agent-2', label: 'dev1' },
    { id: 'agent-3', label: 'dev0 (Dev Two)' },
  ]);
});

test('chat labels follow the shared reply form, never reply prose', () => {
  const chat = renderView(createElement(ChatView, {
    replies: [
      { id: 'r1', text: CHAT_SENT_TEXT, queued: false, copiedTo: null, sessionId: 's1' },
      { id: 'r2', text: chatStartedText('s2'), queued: false, copiedTo: null, sessionId: 's2' },
      {
        id: 'r3', text: 'Started work but sent to the session.', queued: false, copiedTo: null,
        sessionId: 's3',
      },
    ],
    personas: [{ id: 'dev0', label: 'dev0' }], selectedPersonaId: 'dev0',
    onSelectPersona: () => {}, onSend: async () => true, busy: false,
  }));
  assert.equal(chat.match(/sent to session/g)?.length, 2);
  assert.equal(chat.match(/started session/g)?.length, 1);
  assert.doesNotMatch(chat, /queued as mail|copied to/i);
});

test('Chat renders the real transcript, thinking state and a new-session control', () => {
  const replies = [{
    id: 'r1', text: CHAT_SENT_TEXT, queued: false as const, copiedTo: null, sessionId: 'session-1',
  }];
  const thread = {
    sessionId: 'session-1', thinking: true,
    messages: [
      { id: 'msg_1', role: 'user', text: 'hello', time: 1000 },
      { id: 'msg_2', role: 'assistant', text: 'real reply', time: 2000 },
    ],
  };
  assert.deepEqual(chatEntries(replies, thread), [
    { id: 'message-msg_1', role: 'user', text: 'hello', meta: 'you' },
    { id: 'message-msg_2', role: 'assistant', text: 'real reply', meta: 'assistant' },
    { id: 'notice-r1', role: 'system', text: CHAT_SENT_TEXT, meta: 'sent to session' },
  ]);
  const html = renderView(createElement(ChatView, {
    replies, personas: [{ id: 'dev0', label: 'dev0' }], selectedPersonaId: 'dev0',
    onSelectPersona: () => {}, onSend: async () => true, busy: false, thread, onNewSession: async () => true,
  }));
  assert.match(html, /class="chat-reply chat-reply-assistant"/);
  assert.match(html, /real reply/);
  assert.match(html, /aria-label="thinking"/);
  assert.match(html, /New session<\/span><\/button>/);
});

test('Chat hides delivery notices from sessions it no longer displays', () => {
  const stale = {
    id: 'old', text: CHAT_SENT_TEXT, queued: false as const,
    copiedTo: null, sessionId: 'old-session',
  };
  const fresh = {
    id: 'new', text: CHAT_SENT_TEXT, queued: false as const,
    copiedTo: null, sessionId: 'session-1',
  };
  assert.deepEqual(chatEntries([stale, fresh], {
    sessionId: 'session-1', thinking: false, messages: [],
  }), [{ id: 'notice-new', role: 'system', text: CHAT_SENT_TEXT, meta: 'sent to session' }]);
});

test('Chat replies stay with the persona that received them', () => {
  const first = {
    id: 'r1', text: CHAT_SENT_TEXT, queued: false as const, copiedTo: null, sessionId: 's1',
  };
  const second = {
    id: 'r2', text: chatStartedText('s2'), queued: false as const, copiedTo: null, sessionId: 's2',
  };
  const byRole = appendChatReply({}, 'dev0', first);
  assert.deepEqual(chatThread(byRole, 'dev0'), [first]);
  assert.deepEqual(chatThread(byRole, 'researcher'), [], 'switching personas cannot reuse another thread');
  assert.deepEqual(appendChatReply(byRole, 'dev0', second), { dev0: [first, second] });
  assert.deepEqual(appendChatReply(byRole, 'researcher', second), { dev0: [first], researcher: [second] });
});

test('the Chat transcript shows only the selected project and persona', () => {
  const thread = {
    sessionId: 's1', thinking: false,
    messages: [{ id: 'm1', role: 'user', text: 'hi', time: null }],
  };
  const state = { projectId: 'p1', personaId: 'dev0', thread };
  assert.equal(scopedChatThread(state, 'p1', 'dev0'), thread);
  assert.deepEqual(scopedChatThread(state, 'p1', 'dev1'), {
    sessionId: null, thinking: false, messages: [],
  }, 'switching persona hides the previous transcript');
  assert.deepEqual(scopedChatThread(state, 'p2', 'dev0'), {
    sessionId: null, thinking: false, messages: [],
  }, 'switching project hides the previous transcript');
});

test('chatThread ignores inherited Object members as reply threads', () => {
  for (const role of ['constructor', 'hasOwnProperty', 'toString']) {
    assert.deepEqual(chatThread({}, role), [], `${role} is not a thread`);
  }
  const reply = {
    id: 'r1', text: CHAT_SENT_TEXT, queued: false as const, copiedTo: null, sessionId: 's1',
  };
  const byRole = appendChatReply({}, 'constructor', reply);
  assert.equal(Object.hasOwn(byRole, 'constructor'), true);
  assert.deepEqual(chatThread(byRole, 'constructor'), [reply]);
  const chat = renderView(createElement(ChatView, {
    replies: chatThread(byRole, 'constructor'),
    personas: [{ id: 'constructor', label: 'constructor' }], selectedPersonaId: 'constructor',
    onSelectPersona: () => {}, onSend: async () => true, busy: false,
  }));
  assert.match(chat, /Sent to the live session\./);
});

test('actions confirm destructive work before calling the daemon', () => {
  const source = readFileSync(join(here, 'App.tsx'), 'utf8');
  for (const call of [
    'api.removeWorktree(projectId, id)', 'api.deleteWorktree(projectId, id)',
    'api.removeProject(id)', 'api.deleteProject(id)',
  ]) {
    assert.ok(source.includes(call), `${call} is wired`);
  }
  assert.match(source, /'worktree-delete', name/);
  assert.match(source, /'project-delete', name/);
});

test('Chat polls the real thread and confirms a busy restart', () => {
  const source = readFileSync(join(here, 'App.tsx'), 'utf8');
  assert.match(source, /api\.chatThread\(projectId, chatPersonaId\)/);
  assert.match(source, /api\.chatNewSession\(id, personaId, confirm\)/);
  assert.match(source, /'chat-restart', label/);
  assert.match(source, /'NEEDS_CONFIRMATION'/);
  assert.match(source, /chatSelection\.current\.projectId !== projectId/);
  assert.match(source, /chatSelection\.current\.personaId !== personaId/);
  assert.match(source, /persona\?\.name \|\| personaId/);
});

test('ChatView remounts per project so an unsent draft cannot cross projects', () => {
  const source = readFileSync(join(here, 'App.tsx'), 'utf8');
  const start = source.indexOf('<ChatView');
  const element = source.slice(start, source.indexOf('/>', start));
  assert.match(element, /key=\{projectId\}/);
});

test('ChatView labels an approval-waiting reply without calling it delivered', () => {
  const chat = renderView(createElement(ChatView, {
    replies: [{
      id: 'pending', text: chatAwaitingApprovalText('a-1'), queued: false as const,
      copiedTo: null, sessionId: '', approvalId: 'a-1',
    }],
    personas: [{ id: 'dev0', label: 'dev0' }], selectedPersonaId: 'dev0',
    onSelectPersona: () => {}, onSend: async () => true, busy: false,
  }));
  assert.match(chat, /awaiting approval a-1/i);
  assert.match(chat, /awaiting approval a-1<\/span>/);
  assert.doesNotMatch(chat, /sent to session/);
});

test('the Chat composer clears its draft only after delivery succeeds without further edits', () => {
  const source = readFileSync(join(here, 'components.tsx'), 'utf8');
  assert.match(source, /if \(await onSend\(message, selectedPersonaId\) && editGeneration\.current === generation\) setDraft\(''\);/);
});

type ChatTestApi = {
  api: GuiApi;
  created: string[];
  chats: Array<{ message: string; personaId: string; sessionId?: string }>;
};

function fakeChatApi(failure?: { create?: DaemonError; chat?: DaemonError }): ChatTestApi {
  const created: string[] = [];
  const chats: ChatTestApi['chats'] = [];
  const api = {
    createPersona: async (_projectId: string, role: string) => {
      created.push(role);
      if (failure?.create) throw failure.create;
      return { id: 'new-persona' };
    },
    chat: async (_projectId: string, message: string, personaId: string, sessionId?: string) => {
      chats.push({ message, personaId, sessionId });
      if (failure?.chat) throw failure.chat;
      return {
        id: 'reply-1', text: 'Sent to the live session.', queued: false,
        copiedTo: null, sessionId: 'session-1',
      };
    },
  } as unknown as GuiApi;
  return { api, created, chats };
}

test('sendChatToPersona reports delivery so a cancelled or failed send keeps the draft', async () => {
  const failure: DaemonError = { code: 'SESSION_SEND_FAILED', message: 'session refused' };
  const failed = fakeChatApi({ chat: failure });
  const errors: DaemonError[] = [];
  assert.equal(await sendChatToPersona({
    api: failed.api, projectId: 'project-1', message: 'hello', personaId: 'agent-1', role: 'dev0',
    personaExists: true, confirmCreate: async () => true,
    onReply: () => {}, onError: (error) => errors.push(error),
    onCreated: () => {}, onDelivered: () => { throw new Error('no delivery on failure'); },
  }), false);
  assert.deepEqual(errors, [failure]);

  let delivered = 0;
  const ok = fakeChatApi();
  assert.equal(await sendChatToPersona({
    api: ok.api, projectId: 'project-1', message: 'hello', personaId: 'agent-1', role: 'dev0',
    personaExists: true, confirmCreate: async () => true,
    onReply: () => {}, onError: () => {}, onCreated: () => {},
    onDelivered: () => { delivered++; },
  }), true);
  assert.equal(delivered, 1);
});

test('createPersonaWithOutcome reports daemon rejection without calling onSuccess', async () => {
  const failure: DaemonError = { code: 'INVALID_INPUT', message: 'role developer already exists' };
  const failed = fakeChatApi({ create: failure });
  let successes = 0;
  assert.deepEqual(
    await createPersonaWithOutcome(failed.api, 'project-1', 'developer', 'Dev Two', () => { successes++; }),
    failure,
  );
  assert.equal(successes, 0);

  const ok = fakeChatApi();
  assert.equal(
    await createPersonaWithOutcome(ok.api, 'project-1', 'developer', 'Dev Two', () => { successes++; }),
    null,
  );
  assert.equal(successes, 1);
  assert.deepEqual(ok.created, ['developer']);
});

test('the new persona dialog waits for creation and keeps the form open on rejection', () => {
  const source = readFileSync(join(here, 'components.tsx'), 'utf8');
  const dialog = source.slice(
    source.indexOf('export function NewPersonaDialog'),
    source.indexOf('export function PersonaMissingDialog'),
  );
  assert.match(dialog, /onCreate: \(role: string, name: string\) => Promise<DaemonError \| null>/);
  assert.match(dialog, /const failure = await onCreate\(role, name\.trim\(\)\)/);
  assert.match(dialog, /disabled=\{!canCreatePersona\(role\) \|\| busy\}/);
  assert.match(dialog, /role="alert"/);
  assert.doesNotMatch(dialog, /onCreate\(role, name\.trim\(\)\); close\(\)/);
});

test('chat sends to an existing persona without asking to create or writing a persona', async () => {
  const fake = fakeChatApi();
  const replies: string[] = [];
  await sendChatToPersona({
    api: fake.api, projectId: 'project-1', message: 'hello', personaId: 'agent-1', role: 'dev0',
    personaExists: true, sessionId: 'session-1',
    confirmCreate: async () => { throw new Error('an existing persona needs no dialog'); },
    onReply: (reply) => replies.push(reply.id), onError: () => {}, onCreated: () => {},
    onDelivered: () => {},
  });
  assert.deepEqual(fake.created, []);
  assert.deepEqual(fake.chats, [{ message: 'hello', personaId: 'agent-1', sessionId: 'session-1' }]);
  assert.deepEqual(replies, ['reply-1']);
});

test('a missing persona is created only on Yes; No cancels without writing or sending', async () => {
  const fake = fakeChatApi();
  const replies: string[] = [];
  const errors: DaemonError[] = [];
  let createdSnapshots = 0;
  const input = {
    api: fake.api, projectId: 'project-1', message: 'hello', personaId: 'missing-researcher', role: 'researcher',
    personaExists: false, sessionId: 'session-1',
    onReply: (reply: { id: string }) => replies.push(reply.id),
    onError: (error: DaemonError) => errors.push(error),
    onCreated: () => { createdSnapshots++; },
    onDelivered: () => {},
  };

  await sendChatToPersona({ ...input, confirmCreate: async () => false });
  assert.deepEqual(fake.created, [], 'No must not create a persona');
  assert.deepEqual(fake.chats, [], 'No must not send the message');
  assert.equal(createdSnapshots, 0);
  assert.deepEqual(replies, []);
  assert.deepEqual(errors, []);

  await sendChatToPersona({ ...input, confirmCreate: async () => true });
  assert.deepEqual(fake.created, ['researcher'], 'Yes creates the selected role');
  assert.deepEqual(fake.chats, [{ message: 'hello', personaId: 'new-persona', sessionId: 'session-1' }]);
  assert.equal(createdSnapshots, 1, 'the snapshot refresh follows a successful create');
  assert.deepEqual(replies, ['reply-1']);
  assert.deepEqual(errors, []);
});

test('a project switch or unmount cancels a pending persona dialog and releases chat', async () => {
  const fake = fakeChatApi();
  const ref: { current: PendingChatDecide | null } = { current: null };
  const replies: string[] = [];
  const errors: DaemonError[] = [];
  let settled = false;
  let refreshed = 0;
  const sending = sendChatToPersona({
    api: fake.api, projectId: 'project-1', message: 'hello', personaId: 'missing-researcher', role: 'researcher',
    personaExists: false, sessionId: 'session-1',
    confirmCreate: () => new Promise<boolean>((resolve) => {
      const decide: PendingChatDecide = (create) => {
        ref.current = null;
        resolve(create);
      };
      ref.current = decide;
    }),
    onReply: (reply) => replies.push(reply.id),
    onError: (error) => errors.push(error),
    onCreated: () => { refreshed++; },
    onDelivered: () => {},
  }).finally(() => { settled = true; });

  assert.ok(ref.current, 'the dialog confirmation is pending');
  cancelPendingChat(ref); // the cleanup AppView runs on project change and unmount
  await sending;

  assert.equal(settled, true, 'the caller finally block runs, so Send is not left busy');
  assert.equal(ref.current, null);
  assert.deepEqual(fake.created, [], 'No writes no persona');
  assert.deepEqual(fake.chats, [], 'No sends no message');
  assert.deepEqual(replies, []);
  assert.deepEqual(errors, []);
  assert.equal(refreshed, 0);
  cancelPendingChat(ref); // a second cleanup is harmless
});

test('a failed persona create stops chat and reports the typed error', async () => {
  const failure: DaemonError = { code: 'INVALID_INPUT', message: 'role researcher already exists' };
  const fake = fakeChatApi({ create: failure });
  const errors: DaemonError[] = [];
  await sendChatToPersona({
    api: fake.api, projectId: 'project-1', message: 'hello', personaId: 'missing-researcher', role: 'researcher',
    personaExists: false, confirmCreate: async () => true,
    onReply: () => {}, onError: (error) => errors.push(error), onCreated: () => {},
    onDelivered: () => {},
  });
  assert.deepEqual(errors, [failure]);
  assert.deepEqual(fake.chats, [], 'chat must not run when creation failed');

  const chatFailure: DaemonError = { code: 'STORE_OFFLINE', message: 'no session' };
  const chatFake = fakeChatApi({ chat: chatFailure });
  const chatErrors: DaemonError[] = [];
  await sendChatToPersona({
    api: chatFake.api, projectId: 'project-1', message: 'hello', personaId: 'agent-1', role: 'dev0',
    personaExists: true, confirmCreate: async () => false,
    onReply: () => {}, onError: (error) => chatErrors.push(error), onCreated: () => {},
    onDelivered: () => {},
  });
  assert.deepEqual(chatErrors, [chatFailure]);
});

test('modal centering does not rely on a transform that motion overwrites', () => {
  const css = readFileSync(join(here, 'styles.css'), 'utf8');
  const modal = css.slice(css.indexOf('.modal {'), css.indexOf('.modal-warning'));
  assert.match(modal, /inset: 0/);
  assert.match(modal, /margin: auto/);
  assert.doesNotMatch(modal, /transform:/);
});

test('frontend sources keep the webview free of credentials, ports and HTTP', () => {
  const apiSource = readFileSync(join(here, 'api.ts'), 'utf8');
  const methods = [...new Set([...apiSource.matchAll(/get(?:<[^>]*>)?\('([^']+)'/g)].map((match) => match[1]))].sort();
  assert.deepEqual(methods, [
    'agentNewSession', 'agentRestart', 'agentStop', 'agents', 'approvals', 'approve', 'audit',
    'autoApprove', 'chat', 'chatNewSession', 'chatThread', 'cloneProject', 'createPersona',
    'createWorktree', 'adoptWorktree', 'deleteProject', 'deleteWorktree', 'editTodo', 'leases',
    'locks', 'mail', 'mailBody', 'mailDelete', 'mailEdit', 'mailRead', 'masterLock', 'moveDeleteOld',
    'movePreflight', 'moveStart', 'moveStatus', 'moveUndo', 'openProject', 'pendingWakes',
    'personas', 'preMerge', 'projects', 'queue', 'queueCancel', 'queueJump', 'queueMove',
    'reconnectOpencode', 'removeProject', 'removeWorktree', 'renamePersona', 'sessions',
    'setHomeWorktree', 'setStorage', 'startPendingWake', 'stopSession', 'storage', 'tasks',
    'worktrees',
  ].sort());
  assert.doesNotMatch(apiSource, /\b(token|port|fetch|localStorage|http|rpc|apiKey|api_key)\b/i);

  for (const file of ['App.tsx', 'components.tsx', 'ui.tsx', 'main.tsx', 'motion.ts']) {
    const source = readFileSync(join(here, file), 'utf8');
    assert.doesNotMatch(source, /\binvoke\s*\(|\btoken\b|\bport\b|\bapiKey\b|fetch\(|localStorage/i, file);
  }
});

test('mail metadata never renders a private body or read-state field', () => {
  const html = renderApp();
  assert.doesNotMatch(html, /private body/i);
  assert.doesNotMatch(html, /\b(readAt|readState|hasRead|isRead)\b/i);
});

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function liveScope(projectId: string, version = 0) {
  return { current: { scope: { projectId, recipient: 'all', reader: 'user' }, version } };
}

test('a refresh started in one scope does not write snapshots or errors after the loaded scope switches', async () => {
  const scope = liveScope('project-1');
  const requests: Array<{ scope: string; result: Deferred<Snapshots> }> = [];
  const written: Snapshots[] = [];
  const errors: DaemonError[] = [];
  const refresh = refreshLoadedScope(
    (projectId, recipient) => {
      const result = deferred<Snapshots>();
      requests.push({ scope: `${projectId}:${recipient}`, result });
      return result.promise;
    },
    scope,
    (next) => { written.push(next); },
    (error) => { errors.push(error); },
  );

  refresh();
  refresh();
  assert.deepEqual(requests.map((request) => request.scope), ['project-1:all', 'project-1:all']);

  scope.current = { scope: { projectId: 'project-2', recipient: 'all', reader: 'user' }, version: 1 };
  requests[0].result.resolve({ ...snapshots, tasks: [] });
  requests[1].result.reject({ code: 'STALE_SCOPE', message: 'old scope' });
  await flush();
  assert.equal(written.length, 0, 'a late reply from the old scope must not overwrite the new one');
  assert.deepEqual(errors, [], 'a late error from the old scope must not be reported');

  refresh();
  assert.deepEqual(requests.map((request) => request.scope),
    ['project-1:all', 'project-1:all', 'project-2:all']);
  requests[2].result.resolve({ ...snapshots, storage: null });
  await flush();
  assert.equal(written.length, 1, 'a refresh in the current scope still writes');
  assert.equal(written[0].storage, null);

  refresh();
  requests[3].result.reject({ code: 'CURRENT_SCOPE', message: 'new scope' });
  await flush();
  assert.deepEqual(errors, [{ code: 'CURRENT_SCOPE', message: 'new scope' }],
    'a refresh error in the current scope is still reported');
});

test('a mutation refresh during a pending scope load preserves the scope change and reloads its full snapshot', async () => {
  const guard = createScopeGuard();
  const scopeResult = deferred<Snapshots>();
  const retryResult = deferred<Snapshots>();
  const scope = liveScope('project-1');
  const refreshResult = deferred<Snapshots>();
  const written: Snapshots[] = [];
  const refresh = refreshLoadedScope(
    () => refreshResult.promise,
    scope,
    (next) => { written.push(next); },
    () => {},
  );

  const scopeResults = [scopeResult, retryResult];
  const load = guard.loadRequested(
    guard.next(), () => true, () => scopeResults.shift()!.promise,
    (next) => { written.push(next); },
  );
  guard.snapshotsChanged();
  refresh();
  refreshResult.resolve({ ...snapshots, tasks: [] });
  await flush();
  assert.equal(written.length, 1, 'the refresh applies when the loaded scope is unchanged');

  scopeResult.resolve({ ...snapshots, mail: [] });
  await flush();
  assert.equal(written.length, 1, 'the stale requested snapshot is never published');

  const latest: Snapshots = {
    ...snapshots,
    mail: [],
    worktrees: snapshots.worktrees.map((worktree) => ({ ...worktree, autoApprove: true })),
    tasks: [],
    sessions: snapshots.sessions.map((session) => ({ ...session, status: 'stopped' })),
  };
  retryResult.resolve(latest);
  await load;
  assert.deepEqual(written.slice(1), [latest], 'the requested scope publishes all updated collections');
});

test('Ctrl+5 selects the Agents tab', () => {
  assert.equal(WORKSPACE_TABS[4], 'agents');
  assert.deepEqual(matchShortcut({ key: '5', ctrlKey: true }), { type: 'tab', index: 4 });
});

test('Agents tab renders an agent row with its fields and actions', () => {
  const calls: string[] = [];
  const html = renderView(createElement(AgentsView, {
    agents: snapshots.agents,
    queue: snapshots.queue,
    pendingWakes: snapshots.pendingWakes,
    projects: snapshots.projects,
    selectedAgentId: 'agent-1',
    onSelectAgent: (id) => calls.push(`select:${id}`),
    handlers: {
      stop: (id) => calls.push(`stop:${id}`),
      restart: (id) => calls.push(`restart:${id}`),
      newSession: (id) => calls.push(`new:${id}`),
      rename: (id) => calls.push(`rename:${id}`),
      editTodo: (id) => calls.push(`edit:${id}`),
      queueMove: (id, toIndex) => calls.push(`move:${id}:${toIndex}`),
      queueJump: (id) => calls.push(`jump:${id}`),
      queueCancel: (id) => calls.push(`cancel:${id}`),
      startPendingWake: (id) => calls.push(`wake:${id}`),
    },
  }));
  assert.match(html, /Dev Zero/);
  assert.match(html, /dev0/);
  assert.match(html, /Artinarey/);
  assert.match(html, /worktree-1/);
  assert.match(html, /running/);
  assert.match(html, /locked/);
  assert.match(html, /Ship the gate/);
  assert.match(html, /Stop/);
  assert.match(html, /Restart/);
  assert.match(html, /New session/);
  assert.match(html, /Rename/);
  assert.match(html, /Edit todo/);
  assert.match(html, /Dev One/);
  assert.equal(calls.length, 0);
});

test('Agents view reports a failed snapshot without hiding the queue', () => {
  const html = renderView(createElement(AgentsView, {
    agents: [],
    error: { code: 'STORE_OFFLINE', message: 'persona.json is invalid' },
    queue: snapshots.queue,
    pendingWakes: snapshots.pendingWakes,
    projects: snapshots.projects,
    selectedAgentId: '',
    onSelectAgent: () => {},
    handlers: createAgentHandlers({
      api: offlineApi,
      projectId: 'project-1',
      run: () => {},
      rename: () => {},
      editTodo: () => {},
    }),
  }));
  assert.match(html, /Agents unavailable/);
  assert.match(html, /persona\.json is invalid/);
  assert.match(html, /Dev One/);
});

test('queue panel renders and its buttons call the right API method', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const api = {
    agentStop: async (...args: unknown[]) => { calls.push({ method: 'agentStop', args }); return { stopped: true }; },
    agentRestart: async (...args: unknown[]) => { calls.push({ method: 'agentRestart', args }); return { restarted: true, sessionId: 's1' }; },
    agentNewSession: async (...args: unknown[]) => { calls.push({ method: 'agentNewSession', args }); return { started: true, sessionId: 's1' }; },
    queueMove: async (...args: unknown[]) => { calls.push({ method: 'queueMove', args }); return { moved: true }; },
    queueJump: async (...args: unknown[]) => { calls.push({ method: 'queueJump', args }); return { jumped: true }; },
    queueCancel: async (...args: unknown[]) => { calls.push({ method: 'queueCancel', args }); return { cancelled: true }; },
    startPendingWake: async (...args: unknown[]) => { calls.push({ method: 'startPendingWake', args }); return { started: true, sessionId: 's1' }; },
  } as unknown as GuiApi;
  const ran: Array<Promise<unknown>> = [];
  const handlers = createAgentHandlers({
    api,
    projectId: 'project-1',
    run: (action) => { ran.push(Promise.resolve(action())); },
    rename: () => {},
    editTodo: () => {},
  });
  handlers.queueMove('queue-1', 0);
  handlers.queueJump('queue-1');
  handlers.queueCancel('queue-1');
  handlers.startPendingWake('agent-0');
  await Promise.all(ran);
  assert.deepEqual(calls, [
    { method: 'queueMove', args: ['project-1', 'queue-1', 0] },
    { method: 'queueJump', args: ['project-1', 'queue-1'] },
    { method: 'queueCancel', args: ['project-1', 'queue-1'] },
    { method: 'startPendingWake', args: ['project-1', 'agent-0'] },
  ]);
});

test('mail actions call the right API method and show a confirmation whose copy names the change', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const confirmations: Array<{ kind: string; name: string; success: string }> = [];
  const api = {
    mailRead: async (...args: unknown[]) => { calls.push({ method: 'mailRead', args }); return { id: 'mail-1', read: true }; },
    mailDelete: async (...args: unknown[]) => { calls.push({ method: 'mailDelete', args }); return { id: 'mail-1', deleted: true }; },
    mailEdit: async (...args: unknown[]) => { calls.push({ method: 'mailEdit', args }); return { id: 'mail-1', edited: true }; },
  } as unknown as GuiApi;
  const handlers = createMailHandlers({
    api,
    projectId: 'project-1',
    readerId: 'user',
    confirm: (kind, name, action, success) => {
      confirmations.push({ kind, name, success });
      void action();
    },
  });
  const mail = snapshots.mail[0]!;
  handlers.markRead(mail, false);
  handlers.markRead(mail, true);
  handlers.remove(mail);
  handlers.saveEdit({ mailId: mail.id, subject: 'Edited', body: 'Body' });
  await flush();
  assert.deepEqual(confirmations.map((c) => c.kind), ['mail-unread', 'mail-read', 'mail-delete', 'mail-edit']);
  for (const c of confirmations) {
    const copy = confirmationCopy(c.kind as 'mail-read' | 'mail-unread' | 'mail-delete' | 'mail-edit', c.name);
    assert.match(copy.description, new RegExp(c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.deepEqual(calls, [
    { method: 'mailRead', args: ['project-1', 'mail-1', false, 'user'] },
    { method: 'mailRead', args: ['project-1', 'mail-1', true, 'user'] },
    { method: 'mailDelete', args: ['project-1', 'mail-1'] },
    { method: 'mailEdit', args: ['project-1', 'mail-1', { subject: 'Edited', body: 'Body' }] },
  ]);

  const html = renderView(createElement(MailView, {
    mail: snapshots.mail,
    readers: [{ value: 'user', label: 'User' }],
    readerId: 'user',
    onReaderChange: () => {},
    selectedMailId: mail.id,
    onSelectMail: () => {},
    draft: null,
    onDraft: () => {},
    handlers: {
      markRead: () => {},
      remove: () => {},
      saveEdit: () => {},
    },
  }));
  assert.match(html, /Mark unread|Mark read/);
  assert.match(html, /Delete/);
  assert.match(html, /Edit/);
});
