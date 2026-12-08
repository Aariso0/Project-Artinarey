import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  appendJournal, appendSession, buildIndex, CHAT_SENT_TEXT, chatAwaitingApprovalText,
  chatStartedText, createTask, ensureExcludeBlock,
  loadConfig, newId, openRegistry, PENDING_RECIPIENT_ID, readPersona, readSessions,
  resolveXdgPaths, serializeMail,
  sessionLogFile, writeMarker, writePersona, type SessionSummary,
} from '@artinarey/core';
import {
  handleGuiRequest, type GuiMail, type GuiMailBody, type GuiPersona, type GuiProject, type GuiWorktree,
} from './gui.ts';
import {
  moveFinalPath, moveIncomingPath, moveJournalPath, movePaths, readMove, resumeMove, startMove,
  type MoveStatus,
} from './move.ts';
import type { RpcResponse } from './server.ts';
import type { RpcContext } from './tools.ts';

function setup() {
  const root = join(tmpdir(), `artinarey-gui-${newId()}`);
  const runtime = join(root, 'runtime');
  for (const dir of [join(root, 'config'), join(root, 'data'), join(root, 'cache'), runtime]) {
    mkdirSync(dir, { recursive: true });
  }
  const paths = resolveXdgPaths({
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_RUNTIME_DIR: runtime,
  });
  const registry = openRegistry(paths.registryFile);
  const project = registry.projects.create({
    name: 'Gui', repoCommonDir: join(root, 'repo', '.git'), storeDir: join(paths.dataRoot, 'store'),
  });
  const worktreePaths = [join(root, 'wt1'), join(root, 'wt2')];
  const worktreeIds = worktreePaths.map(() => newId());
  worktreePaths.forEach((path, i) => {
    mkdirSync(path, { recursive: true });
    registry.worktrees.upsert({ id: worktreeIds[i]!, projectId: project.id, path, branch: null });
    writeMarker(path, project.id, worktreeIds[i]!);
  });
  const senior = registry.personas.create({ projectId: project.id, role: 'senior-dev', name: 'Senior Dev' });
  const dev = registry.personas.create({ projectId: project.id, role: 'dev0', name: 'Dev Zero' });
  registry.bindings.bind(senior.id, worktreeIds[0]!);
  registry.bindings.bind(dev.id, worktreeIds[1]!);
  return {
    root, paths, registry, project, worktreePaths, worktreeIds,
    personaIds: [senior.id, dev.id],
  };
}

type Fixture = ReturnType<typeof setup>;

/** Register cleanup before any assertion so a failed test cannot leak a fixture. */
function track(t: TestContext, s: Fixture) {
  t.after(() => {
    s.registry.close();
    rmSync(s.root, { recursive: true, force: true });
  });
}

function ctx(s: Fixture): RpcContext {
  return { registry: s.registry, paths: s.paths };
}

function seedRunningSession(s: Fixture, personaId: string, worktreeId: string): string {
  const session: SessionSummary = {
    id: newId(),
    projectId: s.project.id,
    worktreeId,
    personaId,
    vendor: 'opencode',
    vendorSessionId: 'vendor-session',
    pid: process.pid,
    startedAt: new Date().toISOString(),
    endedAt: null,
    status: 'running',
    logFile: sessionLogFile(s.paths.cacheRoot, s.project.id),
  };
  appendSession(session.logFile, session);
  return session.id;
}

function seedMail(
  s: Fixture, index: number, createdAt: string, recipient = 'dev0', cc: string[] = [],
  toIds: string[] = [],
): void {
  const id = `mail-${String(index).padStart(4, '0')}`;
  const file = join(s.project.storeDir, 'mail', '2026', '11', `${id}.md`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, serializeMail({
    id,
    thread: 'thread-1',
    in_reply_to: '',
    from: 'senior-dev',
    from_id: 'senior-dev',
    to: [recipient],
    to_ids: toIds,
    to_roles: [],
    cc,
    cc_ids: [],
    cc_roles: [],
    subject: `Subject ${index}`,
    kind: 'note',
    action: '',
    eta: '',
    worktree: '',
    body: 'private body',
    created_at: createdAt,
  }));
}

/** One project, one senior dev, two developers, three worktrees and one mail per agent. */
function setupAcceptance(t: TestContext): Fixture {
  const s = setup();
  track(t, s);
  const branches = ['main', 'artinarey/dev0', 'artinarey/dev1'];
  const thirdPath = join(s.root, 'wt3');
  mkdirSync(thirdPath, { recursive: true });
  const thirdId = newId();
  s.worktreePaths.push(thirdPath);
  s.worktreeIds.push(thirdId);
  s.worktreePaths.forEach((path, i) => {
    s.registry.worktrees.upsert({ id: s.worktreeIds[i]!, projectId: s.project.id, path, branch: branches[i] });
    writeMarker(path, s.project.id, s.worktreeIds[i]!);
  });
  const secondDev = s.registry.personas.create({
    projectId: s.project.id, role: 'dev1', name: 'Dev One',
  });
  s.personaIds.push(secondDev.id);
  s.registry.bindings.bind(secondDev.id, thirdId);

  const recipients = ['senior-dev', 'dev0', 'dev1'];
  recipients.forEach((recipient, i) => {
    seedMail(s, i + 1, new Date(Date.UTC(2026, 10, 24, 12, 0, i)).toISOString(), recipient);
  });
  buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);
  return s;
}

/** GUI results are snapshots: no body, token or secret key may be present. */
function assertReadOnlyResponse(response: RpcResponse): void {
  assert.equal(response.ok, true);
  const rows: unknown = response.ok ? response.result : [];
  let fieldCount = 0;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [field, nested] of Object.entries(value)) {
        fieldCount += 1;
        assert.doesNotMatch(field,
          /^(body|token|secret|unread|isRead|readAt|read_at|readState|hasRead|.*Body|.*Token|.*Secret)$/i,
          `forbidden field: ${field}`);
        visit(nested);
      }
    }
  };
  visit(rows);
  if (Array.isArray(rows) && rows.length > 0) assert.ok(fieldCount > 0);
  assert.doesNotMatch(JSON.stringify(rows), /private body/i);
}

function gitIn(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

test('gui.openProject and gui.cloneProject register both setup paths', async (t) => {
  const s = setup();
  track(t, s);
  const source = join(s.root, 'source');
  mkdirSync(source);
  gitIn(source, 'init', '-q', '-b', 'main');
  gitIn(source, 'config', 'user.email', 'test@example.com');
  gitIn(source, 'config', 'user.name', 'Test');
  writeFileSync(join(source, 'README.md'), 'hello\n');
  gitIn(source, 'add', 'README.md');
  gitIn(source, 'commit', '-q', '-m', 'initial');

  const opened = await handleGuiRequest({
    id: '1', method: 'gui.openProject', params: { path: source },
  }, ctx(s));
  assertReadOnlyResponse(opened);
  const first = opened.ok ? opened.result as { projectId: string; path: string; name: string } : null;
  assert.ok(first);
  assert.equal(first.path, source);
  assert.equal(first.name, 'source');
  assert.ok(s.registry.worktrees.list(first.projectId).some((row) => row.path === source));

  const target = join(s.root, 'fresh', 'copy');
  const cloned = await handleGuiRequest({
    id: '2', method: 'gui.cloneProject', params: { url: source, target },
  }, ctx(s));
  assertReadOnlyResponse(cloned);
  const second = cloned.ok ? cloned.result as { projectId: string; path: string } : null;
  assert.ok(second);
  assert.equal(second.path, target);
  assert.ok(s.registry.worktrees.list(second.projectId).some((row) => row.path === target));

  const projects = s.registry.projects.list();
  assert.equal(projects.length, 3, 'the seeded project plus both setup paths');
});

test('project setup methods reject missing input with a typed error', async (t) => {
  const s = setup();
  track(t, s);
  for (const method of ['gui.openProject', 'gui.cloneProject']) {
    const reply = await handleGuiRequest({ id: '1', method, params: {} }, ctx(s));
    assert.equal(reply.ok, false);
    if (!reply.ok) assert.equal(reply.error.code, 'INVALID_INPUT');
  }
});

test('gui.reconnectOpencode returns a typed status instead of throwing when skipped', async (t) => {
  const s = setup();
  track(t, s);
  const reply = await handleGuiRequest({ id: '1', method: 'gui.reconnectOpencode' }, ctx(s));
  assert.equal(reply.ok, true);
  // A source checkout has no bundled shim: the method reports the skip.
  assert.deepEqual(reply.ok ? reply.result : null, { status: 'skipped', reason: 'shim_missing' });
});

test('gui.projects marks a missing store offline and rejects non-gui methods', async (t) => {
  const s = setup();
  track(t, s);
  const ok = await handleGuiRequest({ id: '1', method: 'gui.projects' }, ctx(s));
  assert.equal(ok.ok, true);
  const projects = (ok.ok ? ok.result : []) as GuiProject[];
  assert.equal(projects[0]?.status, 'offline');

  const bad = await handleGuiRequest({ id: '2', method: 'send_mail' }, ctx(s));
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.code, 'FORBIDDEN_METHOD');

  const missing = await handleGuiRequest({ id: '3', method: 'gui.nope' }, ctx(s));
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.code, 'NOT_FOUND');

  mkdirSync(s.project.storeDir, { recursive: true });
  writeFileSync(join(s.project.storeDir, 'project.json'), '{"schema_version":1}\n');
  const active = await handleGuiRequest({ id: '4', method: 'gui.projects' }, ctx(s));
  assert.equal(active.ok, true);
  const activeProject = (active.ok ? active.result as GuiProject[] : [])[0];
  assert.equal(activeProject?.status, 'active');
  assert.ok(activeProject && activeProject.bytes > 0 && activeProject.freeBytes > 0);
});

test('gui.createPersona writes a new persona and rejects duplicate names', async (t) => {
  const s = setup();
  track(t, s);
  const created = await handleGuiRequest({
    id: '1', method: 'gui.createPersona',
    params: { projectId: s.project.id, role: 'developer', name: 'Dev Two' },
  }, ctx(s));
  assert.equal(created.ok, true);
  const { id } = created.ok ? created.result as { id: string } : { id: '' };
  assert.ok(id);
  assert.equal(readPersona(s.project.storeDir, id).name, 'Dev Two');
  assert.equal(s.registry.personas.get(id)?.role, 'developer');

  const second = await handleGuiRequest({
    id: '2', method: 'gui.createPersona',
    params: { projectId: s.project.id, role: 'developer', name: 'Developer B' },
  }, ctx(s));
  assert.equal(second.ok, true, 'a second persona may share the role');
  const duplicate = await handleGuiRequest({
    id: '2b', method: 'gui.createPersona',
    params: { projectId: s.project.id, role: 'developer', name: 'Dev Two' },
  }, ctx(s));
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) {
    assert.equal(duplicate.error.code, 'INVALID_INPUT');
    assert.match(duplicate.error.message, /name/i);
  }

  const secondSenior = await handleGuiRequest({
    id: '3', method: 'gui.createPersona',
    params: { projectId: s.project.id, role: 'senior-dev', name: 'Second Lead' },
  }, ctx(s));
  assert.equal(secondSenior.ok, false);
  if (!secondSenior.ok) {
    assert.equal(secondSenior.error.code, 'INVALID_INPUT');
    assert.match(secondSenior.error.message, /one senior-dev persona is allowed/);
  }
  assert.equal(s.registry.personas.list(s.project.id).filter((p) => p.role === 'developer').length, 2);
  assert.equal(s.registry.personas.list(s.project.id).filter((p) => p.role === 'senior-dev').length, 1);
});

test('gui.createPersona rejects an empty role with a typed error', async (t) => {
  const s = setup();
  track(t, s);
  const reply = await handleGuiRequest({
    id: '1', method: 'gui.createPersona', params: { projectId: s.project.id, role: '  ' },
  }, ctx(s));
  assert.equal(reply.ok, false);
  if (!reply.ok) assert.equal(reply.error.code, 'INVALID_INPUT');
});

test('gui.personas and gui.worktrees render registry state read-only', async (t) => {
  const s = setup();
  track(t, s);
  const people = await handleGuiRequest(
    { id: '1', method: 'gui.personas', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(people.ok, true);
  const rows = people.ok ? people.result as GuiPersona[] : [];
  assert.deepEqual(rows.map((p) => p.role), ['senior-dev', 'dev0']);
  assert.equal(rows.find((p) => p.role === 'dev0')?.worktreeId, s.worktreeIds[1]);
  const trees = await handleGuiRequest(
    { id: '2', method: 'gui.worktrees', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(trees.ok, true);
  assert.equal((trees.ok ? trees.result as GuiWorktree[] : [])[0]?.autoApprove, false);
});

test('gui.personas reports a matching running session', async (t) => {
  const s = setup();
  track(t, s);
  seedRunningSession(s, s.personaIds[1]!, s.worktreeIds[1]!);

  const response = await handleGuiRequest(
    { id: '1', method: 'gui.personas', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(response.ok, true);
  const rows = response.ok ? response.result as GuiPersona[] : [];
  assert.equal(rows.find((p) => p.id === s.personaIds[1])?.running, true);
  assert.equal(rows.find((p) => p.id === s.personaIds[0])?.running, false);
});

test('gui.mail returns metadata only, newest first, with a bounded limit', async (t) => {
  const s = setup();
  track(t, s);
  for (let i = 0; i <= 500; i++) {
    seedMail(s, i, new Date(Date.UTC(2026, 10, 24, 0, 0, i)).toISOString());
  }
  buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);

  const response = await handleGuiRequest({
    id: '3', method: 'gui.mail', params: { projectId: s.project.id, limit: 999 },
  }, ctx(s));
  assert.equal(response.ok, true);
  const rows = response.ok ? response.result as GuiMail[] : [];
  assert.equal(rows.length, 500);
  assert.deepEqual(Object.keys(rows[0]!).sort(),
    ['cc', 'ccIds', 'createdAt', 'from', 'fromId', 'id', 'kind', 'pending', 'read', 'subject',
      'thread', 'to', 'toIds'].sort());
  for (let i = 1; i < rows.length; i++) {
    assert.ok(rows[i - 1]!.createdAt >= rows[i]!.createdAt, `row ${i} is newer than its predecessor`);
  }
  assert.equal(rows[0]!.subject, 'Subject 500');

  const defaulted = await handleGuiRequest(
    { id: '5', method: 'gui.mail', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(defaulted.ok, true);
  const defaultRows = defaulted.ok ? defaulted.result as GuiMail[] : [];
  assert.equal(defaultRows.length, 100);
  assert.deepEqual(defaultRows.map((mail) => mail.subject),
    Array.from({ length: 100 }, (_, i) => `Subject ${500 - i}`));

  const filtered = await handleGuiRequest({
    id: '4', method: 'gui.mail', params: { projectId: s.project.id, recipient: 'dev0', limit: 2 },
  }, ctx(s));
  assert.equal(filtered.ok, true);
  assert.deepEqual(
    (filtered.ok ? filtered.result as GuiMail[] : []).map((mail) => mail.subject),
    ['Subject 500', 'Subject 499'],
  );
});

test('gui.createPersona resolves mail queued for its name', async (t) => {
  const s = setup();
  track(t, s);
  seedMail(s, 1, '2026-11-24T12:00:00.000Z', 'ghost', [], [PENDING_RECIPIENT_ID]);
  buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);

  const before = await handleGuiRequest({
    id: '1', method: 'gui.mail', params: { projectId: s.project.id },
  }, ctx(s));
  const queued = (before.ok ? before.result as GuiMail[] : [])[0]!;
  assert.deepEqual(queued.pending, ['ghost']);

  const created = await handleGuiRequest({
    id: '2', method: 'gui.createPersona',
    params: { projectId: s.project.id, role: 'tester', name: 'ghost' },
  }, ctx(s));
  assert.equal(created.ok, true, JSON.stringify(created));
  const personaId = (created.ok ? created.result as { id: string } : { id: '' }).id;

  const after = await handleGuiRequest({
    id: '3', method: 'gui.mail', params: { projectId: s.project.id },
  }, ctx(s));
  const delivered = (after.ok ? after.result as GuiMail[] : [])[0]!;
  assert.deepEqual(delivered.pending, []);
  assert.deepEqual(delivered.toIds, [personaId]);
});

test('gui.mailBody returns one body only when the mail is addressed to the user', async (t) => {
  const s = setupAcceptance(t);
  seedMail(s, 9, '2026-11-24T12:00:09.000Z', 'user');
  seedMail(s, 10, '2026-11-24T12:00:10.000Z', 'dev0', ['user']);
  seedMail(s, 11, '2026-11-24T12:00:11.000Z', 'user', [], ['dev0']);
  buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);

  const own = await handleGuiRequest({
    id: '1', method: 'gui.mailBody', params: { projectId: s.project.id, mailId: 'mail-0009' },
  }, ctx(s));
  assert.equal(own.ok, true);
  const body = own.ok ? own.result as GuiMailBody : undefined;
  assert.equal(body?.id, 'mail-0009');
  assert.equal(body?.body, 'private body');
  assert.equal(body?.from, 'senior-dev');

  const copied = await handleGuiRequest({
    id: '4', method: 'gui.mailBody', params: { projectId: s.project.id, mailId: 'mail-0010' },
  }, ctx(s));
  assert.equal(copied.ok, true);
  assert.equal(copied.ok ? (copied.result as GuiMailBody).body : undefined, 'private body');

  const impersonated = await handleGuiRequest({
    id: '5', method: 'gui.mailBody', params: { projectId: s.project.id, mailId: 'mail-0011' },
  }, ctx(s));
  assert.equal(impersonated.ok, false, 'the label does not override a foreign recipient id');
  if (!impersonated.ok) assert.equal(impersonated.error.code, 'FORBIDDEN');

  const listed = await handleGuiRequest({
    id: '6', method: 'gui.mail', params: { projectId: s.project.id, recipient: 'user' },
  }, ctx(s));
  assert.equal(listed.ok, true);
  const subjects = listed.ok ? (listed.result as GuiMail[]).map((mail) => mail.id) : [];
  assert.equal(subjects.includes('mail-0011'), false,
    'My mail does not offer a message whose body is refused');

  const other = await handleGuiRequest({
    id: '2', method: 'gui.mailBody', params: { projectId: s.project.id, mailId: 'mail-0001' },
  }, ctx(s));
  assert.equal(other.ok, false);
  if (!other.ok) assert.equal(other.error.code, 'FORBIDDEN');

  const missing = await handleGuiRequest({
    id: '3', method: 'gui.mailBody', params: { projectId: s.project.id, mailId: 'missing' },
  }, ctx(s));
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.code, 'NOT_FOUND');
});

test('gui.mail rejects missing, unknown and traversal project ids', async (t) => {
  const s = setup();
  track(t, s);
  seedMail(s, 0, '2026-11-24T00:00:00.000Z');
  buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);

  const cases: Array<[string, string | undefined]> = [
    ['1', undefined],
    ['2', 'no-such-project'],
    ['3', '..'],
    ['4', '../../etc'],
  ];
  for (const [id, projectId] of cases) {
    const response = await handleGuiRequest({
      id,
      method: 'gui.mail',
      params: projectId === undefined ? {} : { projectId },
    }, ctx(s));
    assert.equal(response.ok, false, id);
    if (!response.ok) assert.equal(response.error.code, 'INVALID_REQUEST', id);
  }

  const valid = await handleGuiRequest(
    { id: '5', method: 'gui.mail', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(valid.ok, true);
  assert.equal((valid.ok ? valid.result as GuiMail[] : []).length, 1);
});

test('removeWorktree and removeProject keep folders but clear registry rows', async (t) => {
  const s = setup();
  track(t, s);
  mkdirSync(s.project.storeDir, { recursive: true });
  for (const personaId of s.personaIds) s.registry.bindings.release(personaId);

  const removed = await handleGuiRequest(
    {
      id: '1', method: 'gui.removeWorktree',
      params: { projectId: s.project.id, worktreeId: s.worktreeIds[0] },
    },
    ctx(s),
  );
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(existsSync(s.worktreePaths[0]!), true);
  assert.equal(existsSync(join(s.worktreePaths[0]!, '.artinarey.json')), false);
  assert.equal(s.registry.worktrees.list(s.project.id)
    .some((worktree) => worktree.id === s.worktreeIds[0]), false);

  const project = await handleGuiRequest(
    { id: '2', method: 'gui.removeProject', params: { projectId: s.project.id } }, ctx(s),
  );
  assert.equal(project.ok, true, JSON.stringify(project));
  assert.equal(existsSync(s.project.storeDir), true);
  assert.equal(existsSync(s.worktreePaths[1]!), true);
  assert.deepEqual(s.registry.projects.list(), []);
});

test('removeWorktree aborts when a running session cannot be stopped', async (t) => {
  const s = setup();
  track(t, s);
  mkdirSync(s.project.storeDir, { recursive: true });
  seedRunningSession(s, s.personaIds[0]!, s.worktreeIds[0]!);
  const summaries = readSessions(sessionLogFile(s.paths.cacheRoot, s.project.id));
  const supervisor = supervisorCtx(s, {
    sessions: () => summaries,
    hardStopSession: async () => false,
  });

  const response = await handleGuiRequest({
    id: '1', method: 'gui.removeWorktree',
    params: { projectId: s.project.id, worktreeId: s.worktreeIds[0] },
  }, supervisor);

  assert.equal(response.ok, false);
  if (!response.ok) assert.equal(response.error.code, 'STORE_OFFLINE');
  assert.equal(s.registry.worktrees.list(s.project.id)
    .some((worktree) => worktree.id === s.worktreeIds[0]), true);
  assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[0]!)?.id, s.personaIds[0]);
});

test('removeWorktree releases a bound persona and unassigns its home', async (t) => {
  const s = setup();
  track(t, s);
  mkdirSync(s.project.storeDir, { recursive: true });
  const [seniorId, devId] = s.personaIds;
  const [firstId, secondId] = s.worktreeIds;
  writePersona(s.project.storeDir, seniorId!, {
    ...readPersona(s.project.storeDir, seniorId!), home_worktree_id: firstId!,
  });
  writePersona(s.project.storeDir, devId!, {
    ...readPersona(s.project.storeDir, devId!), home_worktree_id: secondId!,
  });

  const removed = await handleGuiRequest(
    {
      id: '1', method: 'gui.removeWorktree',
      params: { projectId: s.project.id, worktreeId: firstId },
    },
    ctx(s),
  );
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(existsSync(s.worktreePaths[0]!), true);
  assert.equal(s.registry.worktrees.list(s.project.id)
    .some((worktree) => worktree.id === firstId), false);
  assert.equal(s.registry.bindings.forWorktree(firstId!), undefined);
  assert.equal(readPersona(s.project.storeDir, seniorId!).home_worktree_id, null);
  assert.equal(readPersona(s.project.storeDir, devId!).home_worktree_id, secondId);
});

test('a failed worktree delete keeps a rehome made while the stop ran', async (t) => {
  const s = setup();
  track(t, s);
  mkdirSync(s.project.storeDir, { recursive: true });
  const devId = s.personaIds[1]!;
  const [firstId, secondId] = [s.worktreeIds[0]!, s.worktreeIds[1]!];
  writePersona(s.project.storeDir, devId, {
    ...readPersona(s.project.storeDir, devId), home_worktree_id: secondId,
  });
  seedRunningSession(s, devId, secondId);
  let rows = readSessions(sessionLogFile(s.paths.cacheRoot, s.project.id));
  const supervisor = supervisorCtx(s, {
    sessions: () => rows,
    hardStopSession: async () => {
      writePersona(s.project.storeDir, devId, {
        ...readPersona(s.project.storeDir, devId), home_worktree_id: firstId,
      });
      s.registry.bindings.release(devId);
      rows = [];
      return true;
    },
  });

  const response = await handleGuiRequest({
    id: '1', method: 'gui.deleteWorktree',
    params: { projectId: s.project.id, worktreeId: secondId },
  }, supervisor);

  assert.equal(response.ok, false);
  assert.equal(readPersona(s.project.storeDir, devId).home_worktree_id, firstId,
    'rollback does not overwrite a home changed while the stop ran');
  assert.equal(s.registry.bindings.forWorktree(secondId), undefined,
    'rollback does not recreate a binding the stop released');
  assert.equal(s.registry.worktrees.list(s.project.id)
    .some((worktree) => worktree.id === secondId), true);
});

test('a failed worktree delete restores a binding removed by detachment', async (t) => {
  const s = setup();
  track(t, s);
  mkdirSync(s.project.storeDir, { recursive: true });
  const seniorId = s.personaIds[0]!;
  const firstId = s.worktreeIds[0]!;
  seedRunningSession(s, seniorId, firstId);
  let rows = readSessions(sessionLogFile(s.paths.cacheRoot, s.project.id));
  const supervisor = supervisorCtx(s, {
    sessions: () => rows,
    hardStopSession: async () => {
      rows = [];
      return true;
    },
  });

  const response = await handleGuiRequest({
    id: '1', method: 'gui.deleteWorktree',
    params: { projectId: s.project.id, worktreeId: firstId },
  }, supervisor);

  assert.equal(response.ok, false);
  assert.equal(s.registry.bindings.forWorktree(firstId)?.id, seniorId,
    'rollback restores the binding detachment released');
  assert.equal(s.registry.worktrees.list(s.project.id)
    .some((worktree) => worktree.id === firstId), true);
});

test('deleteWorktree and deleteProject remove folders and registry rows', async (t) => {
  const dir = join(tmpdir(), `artinarey-gui-delete-${newId()}`);
  const runtime = join(dir, 'runtime');
  for (const sub of ['config', 'data', 'cache', runtime]) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  const paths = resolveXdgPaths({
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_DATA_HOME: join(dir, 'data'),
    XDG_CACHE_HOME: join(dir, 'cache'),
    XDG_RUNTIME_DIR: runtime,
  });
  const registry = openRegistry(paths.registryFile);
  t.after(() => {
    registry.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repo });

  const storeDir = join(paths.dataRoot, 'store');
  mkdirSync(storeDir, { recursive: true });
  const project = registry.projects.create({
    name: 'Delete', repoCommonDir: join(repo, '.git'), storeDir,
  });
  const worktreePath = join(dir, 'wt');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'artinarey/dev', worktreePath], { cwd: repo });
  const worktreeId = newId();
  registry.worktrees.upsert({
    id: worktreeId, projectId: project.id, path: worktreePath, branch: 'artinarey/dev',
  });
  ensureExcludeBlock(join(repo, '.git'));
  writeMarker(worktreePath, project.id, worktreeId);
  const persona = registry.personas.create({ projectId: project.id, role: 'dev0', name: 'Dev Zero' });
  registry.bindings.bind(persona.id, worktreeId);
  writePersona(storeDir, persona.id, {
    ...readPersona(storeDir, persona.id), home_worktree_id: worktreeId,
  });
  const rpc = { registry, paths };

  const removed = await handleGuiRequest(
    {
      id: '1', method: 'gui.deleteWorktree',
      params: { projectId: project.id, worktreeId },
    },
    rpc,
  );
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(existsSync(worktreePath), false);
  assert.deepEqual(registry.worktrees.list(project.id), []);
  assert.equal(registry.bindings.forWorktree(worktreeId), undefined);
  assert.equal(readPersona(storeDir, persona.id).home_worktree_id, null);

  const deleted = await handleGuiRequest(
    { id: '2', method: 'gui.deleteProject', params: { projectId: project.id } }, rpc,
  );
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(existsSync(repo), false);
  assert.equal(existsSync(storeDir), false);
  assert.deepEqual(registry.projects.list(), []);
});

test('acceptance fixture shows one senior dev and two developers with their mail', async (t) => {
  const s = setupAcceptance(t);
  const responses: Record<string, RpcResponse> = {};
  responses.projects = await handleGuiRequest({ id: '1', method: 'gui.projects' }, ctx(s));
  responses.personas = await handleGuiRequest(
    { id: '2', method: 'gui.personas', params: { projectId: s.project.id } }, ctx(s));
  responses.worktrees = await handleGuiRequest(
    { id: '3', method: 'gui.worktrees', params: { projectId: s.project.id } }, ctx(s));
  responses.mail = await handleGuiRequest(
    { id: '4', method: 'gui.mail', params: { projectId: s.project.id } }, ctx(s));
  for (const [method, response] of Object.entries(responses)) {
    assertReadOnlyResponse(response);
    assert.ok(response.ok, method);
  }

  const projects = responses.projects.ok ? responses.projects.result as GuiProject[] : [];
  assert.deepEqual(projects.map((project) => ({
    id: project.id, name: project.name, storeDir: project.storeDir, status: project.status,
  })), [{
    id: s.project.id, name: 'Gui', storeDir: s.project.storeDir, status: 'active',
  }]);

  const people = responses.personas.ok ? responses.personas.result as GuiPersona[] : [];
  assert.equal(people.length, 3);
  assert.deepEqual(people.map((persona) => persona.role).sort(), ['dev0', 'dev1', 'senior-dev']);
  assert.deepEqual(people.map((persona) => persona.name).sort(), ['Dev One', 'Dev Zero', 'Senior Dev']);
  assert.deepEqual(people.map((persona) => persona.worktreeId).sort(), [...s.worktreeIds].sort());

  const trees = responses.worktrees.ok ? responses.worktrees.result as GuiWorktree[] : [];
  assert.equal(trees.length, 3);
  assert.deepEqual(trees.map((tree) => tree.id).sort(), [...s.worktreeIds].sort());
  assert.deepEqual(trees.map((tree) => tree.path).sort(), [...s.worktreePaths].sort());
  assert.deepEqual(trees.map((tree) => tree.branch).sort(),
    ['artinarey/dev0', 'artinarey/dev1', 'main']);

  const mail = responses.mail.ok ? responses.mail.result as GuiMail[] : [];
  assert.equal(mail.length, 3);
  assert.deepEqual(mail.map((message) => message.to[0]).sort(), ['dev0', 'dev1', 'senior-dev']);
  assert.deepEqual(mail.map((message) => message.subject).sort(), [
    'Subject 1', 'Subject 2', 'Subject 3',
  ]);
  assert.deepEqual(mail.map((message) => message.createdAt).sort(), [
    '2026-11-24T12:00:00.000Z', '2026-11-24T12:00:01.000Z', '2026-11-24T12:00:02.000Z',
  ]);
});

function seedTask(s: Fixture, status: 'in_progress' | 'ready_for_review' = 'in_progress') {
  createTask(s.project.storeDir, {
    id: newId(), projectId: s.project.id, title: 'Ship the gate',
    scope: ['src/gate.ts'], assignee: 'dev0', status, branch: null,
    worktreeId: s.worktreeIds[1]!, createdAt: new Date().toISOString(),
  });
}

function supervisorCtx(s: Fixture, overrides: Record<string, unknown> = {}): RpcContext {
  const supervisor = {
    approvals: () => [],
    approve: async (id: string) => ({ approval: { id, status: 'approved' } }),
    toggle: () => {},
    sessions: () => [],
    stopSession: async () => true,
    cancelLaunches: () => {},
    holdRemoval: () => {},
    releaseRemoval: async () => {},
    sendMessage: async () => false,
    ...overrides,
  };
  return { ...ctx(s), supervisor: supervisor as unknown as RpcContext['supervisor'] };
}

test('gui.chat delivers to the chosen persona\'s live session and writes no mail', async (t) => {
  const s = setup();
  track(t, s);
  const liveId = seedRunningSession(s, s.personaIds[1]!, s.worktreeIds[1]!);
  const summaries = readSessions(sessionLogFile(s.paths.cacheRoot, s.project.id));
  const sent: Array<{ id: string; text: string }> = [];
  const started: unknown[] = [];
  const supervisor = supervisorCtx(s, {
    sessions: () => summaries,
    sendMessage: async (id: string, text: string) => { sent.push({ id, text }); return true; },
    startForUser: async (...args: unknown[]) => { started.push(args); return { ok: true }; },
  });

  const response = await handleGuiRequest({
    id: 'chat', method: 'gui.chat',
    params: { projectId: s.project.id, role: 'dev0', message: 'Continue the work.' },
  }, supervisor);
  assert.equal(response.ok, true, response.ok ? '' : response.error.message);
  const reply = response.ok ? response.result as Record<string, unknown> : {};
  assert.deepEqual(Object.keys(reply).sort(), ['copiedTo', 'id', 'queued', 'sessionId', 'text']);
  assert.equal(reply.text, CHAT_SENT_TEXT);
  assert.equal(reply.queued, false);
  assert.equal(reply.copiedTo, null);
  assert.equal(reply.sessionId, liveId);
  assert.deepEqual(sent, [{ id: liveId, text: 'Continue the work.' }]);
  assert.deepEqual(started, []);
  assert.equal(existsSync(join(s.project.storeDir, 'mail')), false, 'no mail file from Chat');
});

test('gui.chat targets a shared role by persona id, not by role alone', async (t) => {
  const s = setup();
  track(t, s);
  const twin = s.registry.personas.create({
    projectId: s.project.id, role: 'dev0', name: 'Dev Twin',
  });
  const liveId = seedRunningSession(s, twin.id, s.worktreeIds[0]!);
  const summaries = readSessions(sessionLogFile(s.paths.cacheRoot, s.project.id));
  const sent: Array<{ id: string; text: string }> = [];
  const supervisor = supervisorCtx(s, {
    sessions: () => summaries,
    sendMessage: async (id: string, text: string) => { sent.push({ id, text }); return true; },
  });

  const response = await handleGuiRequest({
    id: 'chat', method: 'gui.chat',
    params: { projectId: s.project.id, personaId: twin.id, message: 'Continue the work.' },
  }, supervisor);
  assert.equal(response.ok, true, response.ok ? '' : response.error.message);
  assert.equal(response.ok ? (response.result as { sessionId: string }).sessionId : null, liveId);
  assert.deepEqual(sent, [{ id: liveId, text: 'Continue the work.' }]);

  const mismatch = await handleGuiRequest({
    id: 'bad', method: 'gui.chat',
    params: { projectId: s.project.id, personaId: 'missing', role: 'dev0', message: 'hello' },
  }, supervisor);
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.error.code, 'NOT_FOUND');
});

test('gui.chat starts a supervisor session with a typed reply and no mail fallback', async (t) => {
  const s = setup();
  track(t, s);
  const started: unknown[][] = [];
  const supervisor = supervisorCtx(s, {
    sessions: () => [],
    startForUser: async (...args: unknown[]) => {
      started.push(args);
      return { ok: true, session: { id: 'session-fresh' } };
    },
  });
  const response = await handleGuiRequest({
    id: 'chat', method: 'gui.chat',
    params: { projectId: s.project.id, role: 'dev0', message: 'Start the work.' },
  }, supervisor);
  assert.equal(response.ok, true, response.ok ? '' : response.error.message);
  assert.deepEqual(response.ok ? response.result : null, {
    id: (response.ok ? response.result as { id: string } : null)?.id,
    text: chatStartedText('session-fresh'), queued: false, copiedTo: null,
    sessionId: 'session-fresh',
  });
  assert.deepEqual(started, [[s.project.id, s.personaIds[1], 'Start the work.']]);
  assert.equal(existsSync(join(s.project.storeDir, 'mail')), false);

  const unknownPersona = await handleGuiRequest({
    id: 'unknown', method: 'gui.chat',
    params: { projectId: s.project.id, role: 'nobody', message: 'hello' },
  }, supervisor);
  assert.equal(unknownPersona.ok, false);
  if (!unknownPersona.ok) assert.equal(unknownPersona.error.code, 'NOT_FOUND');

  const capped = supervisorCtx(s, {
    sessions: () => [],
    startForUser: async () => ({ ok: false, code: 'CAP_REACHED', message: 'cap reached', approvalId: 'a-1' }),
  });
  const blocked = await handleGuiRequest({
    id: 'capped', method: 'gui.chat',
    params: { projectId: s.project.id, role: 'dev0', message: 'hello' },
  }, capped);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.error.code, 'CAP_REACHED');
  assert.equal(existsSync(join(s.project.storeDir, 'mail')), false);
});

test('gui.chat reports a user Chat awaiting approval without throwing an error', async (t) => {
  const s = setup();
  track(t, s);
  const pending = supervisorCtx(s, {
    sessions: () => [],
    startForUser: async () => ({
      ok: false, pending: true, code: 'CAP_REACHED',
      approvalId: 'a-pending',
      message: 'Chat awaiting approval a-pending; the message will be sent when it is approved.',
    }),
  });
  const response = await handleGuiRequest({
    id: 'pending', method: 'gui.chat',
    params: { projectId: s.project.id, role: 'dev0', message: 'hello' },
  }, pending);
  assert.equal(response.ok, true, response.ok ? '' : response.error.message);
  assert.deepEqual(response.ok ? response.result : null, {
    id: (response.ok ? response.result as { id: string } : null)?.id,
    text: chatAwaitingApprovalText('a-pending'), queued: false, copiedTo: null,
    sessionId: '', approvalId: 'a-pending',
  });
  assert.equal(existsSync(join(s.project.storeDir, 'mail')), false);
});

test('gui.chat refuses a failed live send instead of queuing mail', async (t) => {
  const s = setup();
  track(t, s);
  seedRunningSession(s, s.personaIds[1]!, s.worktreeIds[1]!);
  const summaries = readSessions(sessionLogFile(s.paths.cacheRoot, s.project.id));
  let starts = 0;
  const supervisor = supervisorCtx(s, {
    sessions: () => summaries,
    sendMessage: async () => false,
    startForUser: async () => { starts++; return { ok: true }; },
  });
  const response = await handleGuiRequest({
    id: 'chat', method: 'gui.chat',
    params: { projectId: s.project.id, role: 'dev0', message: 'hello' },
  }, supervisor);
  assert.equal(response.ok, false);
  if (!response.ok) assert.equal(response.error.code, 'SESSION_SEND_FAILED');
  assert.equal(starts, 0);
  assert.equal(existsSync(join(s.project.storeDir, 'mail')), false);
});

test('gui.chatThread reads the real transcript and thinking state for one persona', async (t) => {
  const s = setup();
  track(t, s);
  const messages = [
    {
      id: 'msg_1', role: 'user', time: { created: 1000 },
      parts: [{ type: 'text', text: 'hello' }],
    },
    {
      id: 'msg_2', role: 'assistant', time: { created: 2000, completed: 2500 },
      parts: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'real reply' }],
    },
  ];
  let readPersonaId = '';
  const supervisor = supervisorCtx(s, {
    readChatMessages: async (projectId: string, personaId: string) => {
      assert.equal(projectId, s.project.id);
      readPersonaId = personaId;
      return messages;
    },
    readChatStatus: async () => ({ sessionId: 'session-live', thinking: true }),
  });

  const response = await handleGuiRequest({
    id: 'thread', method: 'gui.chatThread',
    params: { projectId: s.project.id, role: 'dev0' },
  }, supervisor);
  assert.equal(response.ok, true, response.ok ? '' : response.error.message);
  assert.deepEqual(response.ok ? response.result : null, {
    sessionId: 'session-live',
    thinking: true,
    messages: [
      { id: 'msg_1', role: 'user', text: 'hello', time: 1000 },
      { id: 'msg_2', role: 'assistant', text: 'real reply', time: 2000 },
    ],
  });
  assert.equal(readPersonaId, s.personaIds[1]);
});

test('gui.chatNewSession restarts the same persona in its worktree after confirmation', async (t) => {
  const s = setup();
  track(t, s);
  const calls: unknown[][] = [];
  const supervisor = supervisorCtx(s, {
    restartForUser: async (...args: unknown[]) => {
      calls.push(args);
      return { ok: true, session: { id: 'session-new' } };
    },
  });

  const response = await handleGuiRequest({
    id: 'new', method: 'gui.chatNewSession',
    params: { projectId: s.project.id, role: 'dev0', confirm: true },
  }, supervisor);
  assert.equal(response.ok, true, response.ok ? '' : response.error.message);
  assert.equal((response.ok ? response.result as { sessionId?: string } : {}).sessionId, 'session-new');
  assert.deepEqual(calls, [[
    s.project.id, s.personaIds[1],
    'You are dev0. Continue from the last thing you were doing in this worktree, then ask the user for further instructions.',
    null, true,
  ]]);

  const refused = supervisorCtx(s, {
    restartForUser: async () => ({
      ok: false, code: 'NEEDS_CONFIRMATION', message: 'session is busy',
    }),
  });
  const busy = await handleGuiRequest({
    id: 'busy', method: 'gui.chatNewSession',
    params: { projectId: s.project.id, role: 'dev0', confirm: false },
  }, refused);
  assert.equal(busy.ok, false);
  if (!busy.ok) assert.equal(busy.error.code, 'NEEDS_CONFIRMATION');
});

test('the full GUI surface returns typed read-only snapshots with no bodies or secrets', async (t) => {
  const s = setupAcceptance(t);
  seedTask(s);
  seedTask(s, 'ready_for_review');
  mkdirSync(join(s.project.storeDir, 'events'), { recursive: true });
  appendJournal(join(s.project.storeDir, 'events', 'audit.jsonl'), {
    type: 'approval', id: 'event-1', summary: 'approved risky call',
    body: 'private body', token: 'super-secret', created_at: '2026-11-25T09:00:00.000Z',
  });
  buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);

  const methods = [
    'gui.projects', 'gui.personas', 'gui.worktrees', 'gui.mail', 'gui.tasks', 'gui.leases',
    'gui.sessions', 'gui.preMerge', 'gui.audit', 'gui.approvals',
  ];
  const readCtx = supervisorCtx(s, {
    approvals: () => [{
      id: 'approval-1', projectId: s.project.id, kind: 'risky_call',
      summary: 'Approved risky call', status: 'pending', worktreeId: null,
      createdAt: '2026-11-25T09:00:00.000Z',
    }],
  });
  for (const method of methods) {
    const response = await handleGuiRequest({
      id: method, method, params: { projectId: s.project.id },
    }, readCtx);
    assertReadOnlyResponse(response);
    if (!response.ok) assert.fail(`${method}: ${response.error.message}`);
  }

  const tasks = await handleGuiRequest(
    { id: 'tasks', method: 'gui.tasks', params: { projectId: s.project.id } }, ctx(s));
  assert.equal((tasks.ok ? tasks.result as unknown[] : []).length, 2);

  const preMerge = await handleGuiRequest(
    { id: 'pre', method: 'gui.preMerge', params: { projectId: s.project.id } }, ctx(s));
  const preMergeRow = (preMerge.ok ? preMerge.result as Array<{ status: string; summary: string }> : [])[0];
  // These fixtures are not git repositories: a failed comparison must never be
  // reported as a verified lease.
  assert.equal(preMergeRow?.status, 'unavailable');
  assert.match(preMergeRow?.summary ?? '', /unavailable/);

  const audit = await handleGuiRequest(
    { id: 'audit', method: 'gui.audit', params: { projectId: s.project.id } }, ctx(s));
  const rows = audit.ok ? audit.result as Array<{ text: string }> : [];
  assert.equal(rows[0]?.text, 'approved risky call');
  assert.doesNotMatch(JSON.stringify(rows), /private body|super-secret/i);
});

test('GUI actions validate input and keep user decisions on the daemon side', async (t) => {
  const s = setupAcceptance(t);
  const supervisor = supervisorCtx(s, {
    approve: async (id: string) => ({ approval: { id, status: 'rejected' } }),
    startForUser: async () => ({ ok: true, session: {
      id: 'session-fresh', personaId: s.personaIds[1], worktreeId: s.worktreeIds[1],
    } }),
  });

  const approved = await handleGuiRequest({
    id: '1', method: 'gui.approve', params: { id: 'approval-1', decision: 'rejected' },
  }, supervisor);
  assert.deepEqual(approved.ok ? approved.result : null, { id: 'approval-1', status: 'rejected' });

  const invalidDecision = await handleGuiRequest({
    id: '2', method: 'gui.approve', params: { id: 'approval-1', decision: 'maybe' },
  }, supervisor);
  assert.equal(invalidDecision.ok, false);
  if (!invalidDecision.ok) assert.equal(invalidDecision.error.code, 'INVALID_INPUT');

  const auto = await handleGuiRequest(
    { id: '3', method: 'gui.autoApprove', params: { worktreeId: s.worktreeIds[0], enabled: true } },
    ctx(s));
  assert.equal(auto.ok, true);
  const trees = await handleGuiRequest(
    { id: '4', method: 'gui.worktrees', params: { projectId: s.project.id } }, ctx(s));
  assert.equal((trees.ok ? trees.result as Array<{ autoApprove: boolean }> : [])
    .find((tree) => tree.autoApprove)?.autoApprove, true);

  const rehome = await handleGuiRequest({
    id: '5', method: 'gui.setHomeWorktree',
    params: { projectId: s.project.id, personaId: s.personaIds[1], worktreeId: s.worktreeIds[0] },
  }, ctx(s));
  assert.equal(rehome.ok, true);

  const stopped = await handleGuiRequest(
    { id: '6', method: 'gui.stopSession', params: { id: 'session-1' } }, supervisor);
  assert.deepEqual(stopped.ok ? stopped.result : null, { stopped: true });

  const mailBefore = readdirSync(join(s.project.storeDir, 'mail'), { recursive: true }).length;
  const chat = await handleGuiRequest({
    id: '7', method: 'gui.chat',
    params: { projectId: s.project.id, role: 'dev0', message: 'Please send the plan.' },
  }, supervisor);
  assert.equal(chat.ok, true, chat.ok ? '' : chat.error.message);
  assert.deepEqual(chat.ok ? chat.result : null, {
    id: (chat.ok ? chat.result as { id: string } : null)?.id,
    text: chatStartedText('session-fresh'), queued: false, copiedTo: null,
    sessionId: 'session-fresh',
  });
  assert.equal(readdirSync(join(s.project.storeDir, 'mail'), { recursive: true }).length, mailBefore,
    'Chat never writes mail');

  const missingRole = await handleGuiRequest({
    id: '7b', method: 'gui.chat',
    params: { projectId: s.project.id, message: 'Please send the plan.' },
  }, supervisor);
  assert.equal(missingRole.ok, false);
  if (!missingRole.ok) assert.equal(missingRole.error.code, 'INVALID_INPUT');

  const root = join(s.root, 'new-data-root');
  const setRoot = await handleGuiRequest(
    { id: '8', method: 'gui.setStorage', params: { dataRoot: root } }, ctx(s));
  assert.deepEqual(setRoot.ok ? setRoot.result : null, { dataRoot: root });
  assert.equal(loadConfig(join(s.paths.configDir, 'config.json')).dataRoot, root);

  const storage = await handleGuiRequest({ id: '9', method: 'gui.storage' }, ctx(s));
  assert.equal((storage.ok ? storage.result as { dataRoot: string } : null)?.dataRoot, root);

  const rejectedRoot = await handleGuiRequest(
    { id: '10', method: 'gui.setStorage', params: { dataRoot: 'relative/root' } }, ctx(s));
  assert.equal(rejectedRoot.ok, false);
  if (!rejectedRoot.ok) assert.equal(rejectedRoot.error.code, 'INVALID_INPUT');

  const relativeMove = await handleGuiRequest(
    { id: '11', method: 'gui.movePreflight', params: { projectId: s.project.id, target: 'relative/root' } },
    ctx(s));
  assert.equal(relativeMove.ok, false);
  if (!relativeMove.ok) assert.equal(relativeMove.error.code, 'INVALID_INPUT');
});

test('pre-merge compares a branch against main and applies lease coverage', async (t) => {
  const s = setupAcceptance(t);
  const repo = join(s.root, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (args: string[], cwd = repo) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const commit = (cwd: string) => git([
    '-c', 'user.name=Tester', '-c', 'user.email=tester@example.com',
    'commit', '-q', '-m', 'fixture',
  ], cwd);
  git(['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(['add', 'base.txt']);
  commit(repo);
  const branch = 'artinarey/dev0';
  const worktreePath = join(s.root, 'branch-wt');
  git(['worktree', 'add', '-q', '-b', branch, worktreePath]);
  writeFileSync(join(worktreePath, 'outside.ts'), 'outside the lease\n');
  mkdirSync(join(worktreePath, 'src', 'nested'), { recursive: true });
  writeFileSync(join(worktreePath, 'src', 'nested', 'gate.ts'), 'nested file\n');
  git(['add', 'outside.ts', 'src/nested/gate.ts'], worktreePath);
  commit(worktreePath);
  s.registry.worktrees.upsert({
    id: s.worktreeIds[1]!, projectId: s.project.id, path: worktreePath, branch,
  });
  const tasks = [['src/gate.ts'], ['src/', './outside.ts']].map((scope) => createTask(
    s.project.storeDir, {
      id: newId(), projectId: s.project.id, title: 'Review', scope,
      assignee: 'dev0', status: 'ready_for_review', branch,
      worktreeId: s.worktreeIds[1]!, createdAt: new Date().toISOString(),
    },
  ));

  const response = await handleGuiRequest(
    { id: '1', method: 'gui.preMerge', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(response.ok, true);
  const rows = response.ok
    ? response.result as Array<{ id: string; status: string; summary: string }> : [];
  assert.equal(
    rows.find((row) => row.id === tasks[0]!.id)?.status, 'needs-review', JSON.stringify(rows),
  );
  // A normalized literal directory scope covers descendants; an exact-path
  // comparison would leave both committed files flagged as outside the lease.
  assert.equal(
    rows.find((row) => row.id === tasks[1]!.id)?.status, 'verified', JSON.stringify(rows),
  );
});

test('chat never sends to another persona\'s named session', async (t) => {
  const s = setup();
  track(t, s);
  const otherSession = seedRunningSession(s, s.personaIds[0]!, s.worktreeIds[0]!);
  const summaries = readSessions(sessionLogFile(s.paths.cacheRoot, s.project.id));
  const sent: string[] = [];
  const started: unknown[][] = [];
  const supervisor = supervisorCtx(s, {
    sessions: () => summaries,
    sendMessage: async (id: string) => { sent.push(id); return true; },
    startForUser: async (...args: unknown[]) => {
      started.push(args);
      return { ok: true, session: { id: 'session-fresh' } };
    },
  });

  const response = await handleGuiRequest({
    id: '1', method: 'gui.chat',
    params: {
      projectId: s.project.id, role: 'dev0', message: 'hello',
      sessionId: otherSession,
    },
  }, supervisor);
  assert.equal(response.ok, true, response.ok ? '' : response.error.message);
  assert.deepEqual(sent, [], 'the selected persona must not inherit another session');
  assert.equal(started.length, 1);
  assert.equal((response.ok ? response.result as { sessionId: string } : null)?.sessionId,
    'session-fresh');
  assert.equal(existsSync(join(s.project.storeDir, 'mail')), false);
});

test('chat refuses an unregistered persona without creating mail', async (t) => {
  const s = setup();
  track(t, s);
  const fresh = s.registry.projects.create({
    name: 'Fresh', repoCommonDir: join(s.root, 'fresh', '.git'),
    storeDir: join(s.paths.dataRoot, 'fresh'),
  });
  assert.equal(s.registry.personas.list(fresh.id).length, 0);

  const reply = await handleGuiRequest({
    id: '1', method: 'gui.chat',
    params: { projectId: fresh.id, role: 'dev0', message: 'Hello before any persona' },
  }, supervisorCtx(s, { sessions: () => [] }));
  assert.equal(reply.ok, false);
  if (!reply.ok) assert.equal(reply.error.code, 'NOT_FOUND');
  assert.equal(existsSync(join(fresh.storeDir, 'mail')), false);
});

test('chat cannot turn a supervisor failure into a mail write', async (t) => {
  const s = setup();
  track(t, s);
  const index = join(s.paths.cacheRoot, s.project.id, 'index.sqlite');
  mkdirSync(dirname(index), { recursive: true });
  mkdirSync(index); // a broken index would have produced MAIL_PARTIAL on the old path

  const reply = await handleGuiRequest({
    id: '1', method: 'gui.chat',
    params: { projectId: s.project.id, role: 'dev0', message: 'Index will fail' },
  }, supervisorCtx(s, {
    sessions: () => [],
    startForUser: async () => ({ ok: false, code: 'STORE_OFFLINE', message: 'supervisor offline' }),
  }));
  assert.equal(reply.ok, false);
  if (!reply.ok) assert.equal(reply.error.code, 'STORE_OFFLINE');
  assert.equal(existsSync(join(s.project.storeDir, 'mail')), false);
});

test('gui.locks, gui.masterLock and the queue endpoints expose the worktree gate', async (t) => {
  const s = setup();
  track(t, s);
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const supervisor = supervisorCtx(s, {
    locks: () => [{
      worktreeId: s.worktreeIds[0]!, holder: s.personaIds[0]!, sessionId: 'session-1',
      taskId: null, state: 'locked', takenAt: 0, background: [],
    }],
    queue: () => [{
      id: 'queue-1', projectId: s.project.id, worktreeId: s.worktreeIds[0]!,
      personaId: s.personaIds[1]!, mailId: 'mail-1', createdAt: '2026-12-03T10:00:00Z',
    }],
    moveQueue: (...args: unknown[]) => { calls.push({ method: 'move', args }); return true; },
    cancelQueue: (...args: unknown[]) => { calls.push({ method: 'cancel', args }); return true; },
    setMasterLocked: (...args: unknown[]) => { calls.push({ method: 'master', args }); },
  });

  const locks = await handleGuiRequest({
    id: '1', method: 'gui.locks', params: { projectId: s.project.id },
  }, supervisor);
  assert.equal(locks.ok, true);
  const lockRows = locks.ok ? locks.result as Array<{ state: string; queued: number }> : [];
  assert.equal(lockRows[0]?.state, 'locked');
  assert.equal(lockRows[0]?.queued, 1);

  const master = await handleGuiRequest({
    id: '2', method: 'gui.masterLock',
    params: { projectId: s.project.id, worktreeId: s.worktreeIds[0]!, enabled: true },
  }, supervisor);
  assert.equal(master.ok, true);
  assert.deepEqual(calls[0], { method: 'master', args: [s.worktreeIds[0], true] });

  const queue = await handleGuiRequest({
    id: '3', method: 'gui.queue', params: { projectId: s.project.id },
  }, supervisor);
  assert.equal(queue.ok, true);
  const queueRows = queue.ok ? queue.result as Array<{ personaName: string; position: number }> : [];
  assert.equal(queueRows[0]?.personaName, 'Dev Zero');
  assert.equal(queueRows[0]?.position, 1);

  const moved = await handleGuiRequest({
    id: '4', method: 'gui.queueMove',
    params: { projectId: s.project.id, id: 'queue-1', toIndex: 0 },
  }, supervisor);
  assert.equal(moved.ok, true);
  assert.deepEqual(calls[1], { method: 'move', args: [s.project.id, 'queue-1', 0] });

  const cancelled = await handleGuiRequest({
    id: '5', method: 'gui.queueCancel',
    params: { projectId: s.project.id, id: 'queue-1' },
  }, supervisor);
  assert.equal(cancelled.ok, true);
  assert.deepEqual(calls[2], { method: 'cancel', args: [s.project.id, 'queue-1'] });
});

test('gui.pendingWakes and gui.startPendingWake wait for the user', async (t) => {
  const s = setup();
  track(t, s);
  const started: string[] = [];
  const supervisor = supervisorCtx(s, {
    pendingWakes: () => [{
      personaId: s.personaIds[1]!, name: 'Dev Zero', role: 'dev0',
      worktreeId: s.worktreeIds[1]!, mailId: 'mail-1', createdAt: '2026-12-03T10:00:00Z',
    }],
    startPendingWake: async (_projectId: string, personaId: string) => {
      started.push(personaId);
      return {
        ok: true,
        session: { id: 'session-9' },
        vendorSessionId: 'vendor-9',
        message: 'started',
      };
    },
  });

  const pending = await handleGuiRequest({
    id: '1', method: 'gui.pendingWakes', params: { projectId: s.project.id },
  }, supervisor);
  assert.equal(pending.ok, true);
  const rows = pending.ok ? pending.result as Array<{ mailId: string }> : [];
  assert.equal(rows[0]?.mailId, 'mail-1');
  assert.deepEqual(started, [], 'nothing starts before the user asks');

  const reply = await handleGuiRequest({
    id: '2', method: 'gui.startPendingWake',
    params: { projectId: s.project.id, personaId: s.personaIds[1]! },
  }, supervisor);
  assert.equal(reply.ok, true);
  assert.deepEqual(started, [s.personaIds[1]]);
});

test('gui.agents lists personas with their worktree, lock state and todo', async (t) => {
  const s = setup();
  track(t, s);
  writePersona(s.project.storeDir, s.personaIds[1]!, {
    role: 'dev0', name: 'Dev Zero', home_worktree_id: s.worktreeIds[1]!, state: 'active',
    vendor: 'opencode', last_vendor_session_id: null,
  });
  writeFileSync(join(s.project.storeDir, 'personas', s.personaIds[1]!, 'todo.md'), 'Doing: the gate.\n');
  const supervisor = supervisorCtx(s, {
    locks: () => [{
      worktreeId: s.worktreeIds[1]!, holder: s.personaIds[1]!, sessionId: 'session-1',
      taskId: null, state: 'locked', takenAt: 0, background: [],
    }],
    queue: () => [{
      id: 'queue-1', projectId: s.project.id, worktreeId: s.worktreeIds[1]!,
      personaId: s.personaIds[1]!, mailId: 'mail-1', createdAt: '2026-12-03T10:00:00Z',
    }],
  });

  const reply = await handleGuiRequest({
    id: '1', method: 'gui.agents', params: { projectId: s.project.id },
  }, supervisor);
  assert.equal(reply.ok, true);
  const rows = reply.ok ? reply.result as Array<{
    id: string; homeWorktreeId: string | null; lockState: string; queuePosition: number | null;
    todo: string;
  }> : [];
  const dev = rows.find((row) => row.id === s.personaIds[1]);
  assert.equal(dev?.homeWorktreeId, s.worktreeIds[1]);
  assert.equal(dev?.lockState, 'locked');
  assert.equal(dev?.queuePosition, 1);
  assert.match(dev?.todo ?? '', /Doing: the gate/);
});

test('the user renames a persona, edits its todo and edits, reads and deletes mail', async (t) => {
  const s = setup();
  track(t, s);
  seedMail(s, 1, '2026-11-24T10:00:00Z');
  buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);

  const renamed = await handleGuiRequest({
    id: '1', method: 'gui.renamePersona',
    params: { projectId: s.project.id, personaId: s.personaIds[1]!, name: 'Dev Zero Prime' },
  }, ctx(s));
  assert.equal(renamed.ok, true);
  assert.equal(readPersona(s.project.storeDir, s.personaIds[1]!).name, 'Dev Zero Prime');

  const todo = await handleGuiRequest({
    id: '2', method: 'gui.editTodo',
    params: { projectId: s.project.id, personaId: s.personaIds[1]!, body: 'Doing: the review.' },
  }, ctx(s));
  assert.equal(todo.ok, true);
  assert.equal(readFileSync(join(s.project.storeDir, 'personas', s.personaIds[1]!, 'todo.md'), 'utf8')
    .trim(), 'Doing: the review.');

  const read = await handleGuiRequest({
    id: '3', method: 'gui.mailRead',
    params: { projectId: s.project.id, mailId: 'mail-0001', personaId: 'user', read: true },
  }, ctx(s));
  assert.equal(read.ok, true);
  const list = await handleGuiRequest({
    id: '4', method: 'gui.mail', params: { projectId: s.project.id, personaId: 'user' },
  }, ctx(s));
  assert.equal(list.ok, true);
  const mails = list.ok ? list.result as GuiMail[] : [];
  assert.equal(mails[0]?.read, true);

  const edited = await handleGuiRequest({
    id: '5', method: 'gui.mailEdit',
    params: { projectId: s.project.id, mailId: 'mail-0001', subject: 'Edited subject' },
  }, ctx(s));
  assert.equal(edited.ok, true);
  const after = await handleGuiRequest({
    id: '6', method: 'gui.mail', params: { projectId: s.project.id },
  }, ctx(s));
  assert.equal(after.ok, true);
  const editedRows = after.ok ? after.result as GuiMail[] : [];
  assert.equal(editedRows[0]?.subject, 'Edited subject');

  const deleted = await handleGuiRequest({
    id: '7', method: 'gui.mailDelete',
    params: { projectId: s.project.id, mailId: 'mail-0001' },
  }, ctx(s));
  assert.equal(deleted.ok, true);
  const empty = await handleGuiRequest({
    id: '8', method: 'gui.mail', params: { projectId: s.project.id },
  }, ctx(s));
  assert.equal(empty.ok, true);
  assert.equal((empty.ok ? empty.result as GuiMail[] : []).length, 0);
});

test('a failed persona file write restores the registry name', async (t) => {
  const s = setup();
  track(t, s);
  const personaId = s.personaIds[1]!;
  writePersona(s.project.storeDir, personaId, {
    role: 'dev0', name: 'Dev Zero', home_worktree_id: null, state: 'new', vendor: null,
    last_vendor_session_id: null,
  });
  const dir = join(s.project.storeDir, 'personas', personaId);
  chmodSync(dir, 0o555);
  try {
    const response = await handleGuiRequest({
      id: '1', method: 'gui.renamePersona',
      params: { projectId: s.project.id, personaId, name: 'Blocked Name' },
    }, ctx(s));

    assert.equal(response.ok, false);
    assert.equal(s.registry.personas.get(personaId)?.name, 'Dev Zero');
    assert.equal(readPersona(s.project.storeDir, personaId).name, 'Dev Zero');
  } finally {
    chmodSync(dir, 0o755);
  }
});

test('a failed rename reports when restoring the registry name also fails', async (t) => {
  const s = setup();
  track(t, s);
  const personaId = s.personaIds[1]!;
  writePersona(s.project.storeDir, personaId, {
    role: 'dev0', name: 'Dev Zero', home_worktree_id: null, state: 'new', vendor: null,
    last_vendor_session_id: null,
  });
  const dir = join(s.project.storeDir, 'personas', personaId);
  chmodSync(dir, 0o555);
  try {
    const realRename = s.registry.personas.rename.bind(s.registry.personas);
    let calls = 0;
    s.registry.personas.rename = (id: string, value: string) => {
      calls += 1;
      if (calls === 2) throw new Error('registry unavailable');
      realRename(id, value);
    };

    const response = await handleGuiRequest({
      id: '1', method: 'gui.renamePersona',
      params: { projectId: s.project.id, personaId, name: 'Changed Name' },
    }, ctx(s));

    assert.equal(response.ok, false);
    if (!response.ok) {
      assert.equal(response.error.code, 'STORE_OFFLINE');
      assert.match(response.error.message, /restoring "Dev Zero" failed/);
    }
    assert.equal(s.registry.personas.get(personaId)?.name, 'Changed Name');
  } finally {
    chmodSync(dir, 0o755);
  }
});

test('Move preflight is read-only; a crash mid-copy resumes and verifies', async (t) => {
  const s = setupAcceptance(t);
  const sourceFile = join(s.project.storeDir, 'project.json');
  writeFileSync(sourceFile, '{"schema_version":1}\n');
  const target = join(s.root, 'destination');
  mkdirSync(target, { recursive: true });

  const preview = await handleGuiRequest({
    id: '1', method: 'gui.movePreflight', params: { projectId: s.project.id, target },
  }, ctx(s));
  assert.equal(preview.ok, true);
  const planned = preview.ok ? preview.result as MoveStatus : undefined;
  assert.equal(planned?.phase, 'preflight');
  assert.equal(existsSync(moveJournalPath(s.paths, s.project.id)), false);

  // A real child process dies with SIGKILL mid-move, leaving a torn journal and
  // a partial `.incoming`. The survivor must discard both, not trust them.
  const journal: MoveStatus = {
    ...planned!, phase: 'copying', startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const [journalPath, incomingPath, state] = JSON.parse(process.argv[1]);
    fs.mkdirSync(path.dirname(journalPath), { recursive: true });
    fs.mkdirSync(incomingPath, { recursive: true });
    fs.writeFileSync(journalPath, JSON.stringify(state) + '\\n');
    fs.writeFileSync(path.join(incomingPath, 'project.json'), 'partial bytes');
    process.kill(process.pid, 'SIGKILL');
  `;
  const killed = spawnSync(process.execPath, ['--import', 'tsx', '-e', script, JSON.stringify([
    moveJournalPath(s.paths, s.project.id), moveIncomingPath(journal), journal,
  ])], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(killed.signal, 'SIGKILL');

  const resumed = await startMove(ctx(s), s.project.id, target);
  assert.equal(resumed.phase, 'done', resumed.error ?? '');
  assert.equal(resumed.verified, true);
  const finalFile = join(moveFinalPath(resumed), 'project.json');
  assert.equal(readFileSync(finalFile, 'utf8'), readFileSync(sourceFile, 'utf8'));
  assert.ok(existsSync(join(moveFinalPath(resumed), 'manifest.json')));
  assert.equal(s.registry.projects.get(s.project.id)?.storeDir, moveFinalPath(resumed));

  const undone = await handleGuiRequest(
    { id: '2', method: 'gui.moveUndo', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(undone.ok, true);
  assert.equal(s.registry.projects.get(s.project.id)?.storeDir, s.project.storeDir);
});

test('an offline drive is typed, durable, and resumes on Reconnect', async (t) => {
  const s = setupAcceptance(t);
  writeFileSync(join(s.project.storeDir, 'project.json'), '{"schema_version":1}\n');
  const target = join(s.root, 'offline-destination');
  mkdirSync(target, { recursive: true });

  const preview = await handleGuiRequest({
    id: '1', method: 'gui.movePreflight', params: { projectId: s.project.id, target },
  }, ctx(s));
  const planned = preview.ok ? preview.result as MoveStatus : undefined;
  const journal: MoveStatus = {
    ...planned!, phase: 'copying', startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  mkdirSync(dirname(moveJournalPath(s.paths, s.project.id)), { recursive: true });
  writeFileSync(moveJournalPath(s.paths, s.project.id), `${JSON.stringify(journal)}\n`);
  rmSync(target, { recursive: true, force: true });

  const offline = await resumeMove(ctx(s), s.project.id);
  assert.equal(offline.phase, 'offline');
  assert.match(offline.error ?? '', /STORE_OFFLINE/);
  const status = await handleGuiRequest(
    { id: '2', method: 'gui.moveStatus', params: { projectId: s.project.id } }, ctx(s));
  assert.equal((status.ok ? status.result as MoveStatus : undefined)?.phase, 'offline');

  mkdirSync(target, { recursive: true });
  const reconnected = await startMove(ctx(s), s.project.id, target);
  assert.equal(reconnected.phase, 'done');
  assert.equal(readMove(ctx(s), s.project.id).phase, 'done');
});

test('delete-old is an explicit second confirmation after a completed move', async (t) => {
  const s = setupAcceptance(t);
  writeFileSync(join(s.project.storeDir, 'project.json'), '{"schema_version":1}\n');
  const target = join(s.root, 'delete-target');
  mkdirSync(target, { recursive: true });

  const moved = await startMove(ctx(s), s.project.id, target);
  assert.equal(moved.phase, 'done');
  assert.ok(existsSync(s.project.storeDir));

  const deleted = await handleGuiRequest(
    { id: '1', method: 'gui.moveDeleteOld', params: { projectId: s.project.id } }, ctx(s));
  assert.deepEqual(deleted.ok ? deleted.result : null, { deleted: true });
  assert.equal(existsSync(s.project.storeDir), false);
  assert.equal(readMove(ctx(s), s.project.id).oldDeleted, true);

  const secondDelete = await handleGuiRequest(
    { id: '2', method: 'gui.moveDeleteOld', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(secondDelete.ok, false);
});

test('moving an already moved store excludes only the root manifest from the inventory', async (t) => {
  const s = setupAcceptance(t);
  const firstTarget = join(s.root, 'first-target');
  const secondTarget = join(s.root, 'second-target');
  mkdirSync(firstTarget);
  mkdirSync(secondTarget);
  mkdirSync(join(s.project.storeDir, 'nested'));
  writeFileSync(join(s.project.storeDir, 'nested', 'manifest.json'), 'payload\n');

  const first = await startMove(ctx(s), s.project.id, firstTarget);
  assert.equal(first.phase, 'done', first.error ?? '');
  const second = await startMove(ctx(s), s.project.id, secondTarget);
  assert.equal(second.phase, 'done', second.error ?? '');
  const manifest = JSON.parse(readFileSync(join(moveFinalPath(second), 'manifest.json'), 'utf8'));
  assert.equal(Object.hasOwn(manifest.files, 'manifest.json'), false);
  assert.equal(manifest.files['nested/manifest.json'],
    createHash('sha256').update('payload\n').digest('hex'));

  const deleted = await handleGuiRequest(
    { id: '1', method: 'gui.moveDeleteOld', params: { projectId: s.project.id } }, ctx(s));
  assert.deepEqual(deleted.ok ? deleted.result : deleted.error, { deleted: true });
  assert.equal(existsSync(moveFinalPath(first)), false);
});

test('delete-old refuses when the moved store lost a manifest file', async (t) => {
  const s = setupAcceptance(t);
  const target = join(s.root, 'missing-final-file-target');
  mkdirSync(target, { recursive: true });
  const guarded = 'guarded file\n';
  writeFileSync(join(s.project.storeDir, 'guard.md'), guarded);
  const moved = await startMove(ctx(s), s.project.id, target);
  assert.equal(moved.phase, 'done', moved.error ?? '');
  const final = moveFinalPath(moved);

  rmSync(join(final, 'guard.md'));
  const missing = await handleGuiRequest(
    { id: '1', method: 'gui.moveDeleteOld', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.code, 'MOVE_CHANGED');
  assert.ok(existsSync(s.project.storeDir), 'the last copy must not be deleted');

  writeFileSync(join(final, 'guard.md'), 'tampered file\n');
  const changed = await handleGuiRequest(
    { id: '2', method: 'gui.moveDeleteOld', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.error.code, 'MOVE_CHANGED');
  assert.ok(existsSync(s.project.storeDir));

  writeFileSync(join(final, 'guard.md'), guarded);
  const deleted = await handleGuiRequest(
    { id: '3', method: 'gui.moveDeleteOld', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(deleted.ok, true, deleted.ok ? '' : deleted.error.message);
});

test('mail written between verification and the switch is carried into the moved store', async (t) => {
  const s = setupAcceptance(t);
  const target = join(s.root, 'late-target');
  mkdirSync(target, { recursive: true });
  const preview = await handleGuiRequest({
    id: '1', method: 'gui.movePreflight', params: { projectId: s.project.id, target },
  }, ctx(s));
  assert.equal(preview.ok, true, preview.ok ? '' : preview.error.message);
  const planned = preview.ok ? preview.result as MoveStatus : undefined;
  const paths = movePaths(target, s.project.id);
  mkdirSync(paths.final, { recursive: true });
  const seed = '{"schema_version":1}\n';
  writeFileSync(join(s.project.storeDir, 'project.json'), seed);
  writeFileSync(join(paths.final, 'project.json'), seed);
  writeFileSync(join(paths.final, 'manifest.json'), `${JSON.stringify({
    schema: 1, files: { 'project.json': createHash('sha256').update(seed).digest('hex') },
  })}\n`);
  writeFileSync(join(s.project.storeDir, 'late-mail.md'), 'accepted while switching\n');
  mkdirSync(dirname(moveJournalPath(s.paths, s.project.id)), { recursive: true });
  writeFileSync(moveJournalPath(s.paths, s.project.id), `${JSON.stringify({
    ...planned!, phase: 'switching', checkpoint: 'switching',
  })}\n`);

  const resumed = await resumeMove(ctx(s), s.project.id);
  assert.equal(resumed.phase, 'done', resumed.error ?? '');
  assert.equal(readFileSync(join(paths.final, 'late-mail.md'), 'utf8'), 'accepted while switching\n');
  const deleted = await handleGuiRequest(
    { id: '2', method: 'gui.moveDeleteOld', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(deleted.ok, true, deleted.ok ? '' : deleted.error.message);
});

test('a late-write sync failure stays offline at the switching checkpoint', async (t) => {
  const s = setupAcceptance(t);
  const target = join(s.root, 'late-sync-failure-target');
  mkdirSync(target, { recursive: true });
  const preview = await handleGuiRequest({
    id: '1', method: 'gui.movePreflight', params: { projectId: s.project.id, target },
  }, ctx(s));
  assert.equal(preview.ok, true, preview.ok ? '' : preview.error.message);
  const planned = preview.ok ? preview.result as MoveStatus : undefined;
  const paths = movePaths(target, s.project.id);
  mkdirSync(paths.final, { recursive: true });
  const seed = 'seed\n';
  writeFileSync(join(paths.final, 'manifest.json'), `${JSON.stringify({
    schema: 1, files: { 'a-late.md': createHash('sha256').update(seed).digest('hex') },
  })}\n`);
  // A directory where the late file should land makes the sync fail before it
  // can write anything, leaving the manifest and source untouched.
  mkdirSync(join(paths.final, 'a-late.md'));
  writeFileSync(join(s.project.storeDir, 'a-late.md'), 'accepted while switching\n');
  mkdirSync(dirname(moveJournalPath(s.paths, s.project.id)), { recursive: true });
  writeFileSync(moveJournalPath(s.paths, s.project.id), `${JSON.stringify({
    ...planned!, phase: 'switching', checkpoint: 'switching',
  })}\n`);

  const stalled = await resumeMove(ctx(s), s.project.id);
  assert.equal(stalled.phase, 'offline', stalled.error ?? '');
  assert.match(stalled.error ?? '', /STORE_OFFLINE/);
  const journal = readMove(ctx(s), s.project.id);
  assert.equal(journal.phase, 'offline');
  assert.equal(journal.checkpoint, 'switching');
  assert.ok(existsSync(s.project.storeDir), 'the original store must remain for recovery');
  assert.equal(existsSync(join(paths.final, 'a-late.md')), true);
  const refusedDelete = await handleGuiRequest(
    { id: '2', method: 'gui.moveDeleteOld', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(refusedDelete.ok, false);

  rmSync(join(paths.final, 'a-late.md'), { recursive: true, force: true });
  const resumed = await resumeMove(ctx(s), s.project.id);
  assert.equal(resumed.phase, 'done', resumed.error ?? '');
  assert.equal(readFileSync(join(paths.final, 'a-late.md'), 'utf8'), 'accepted while switching\n');
  assert.equal(readMove(ctx(s), s.project.id).phase, 'done');
});

test('a resumed move merges source and destination journal appends after a failed sync', async (t) => {
  const s = setupAcceptance(t);
  const target = join(s.root, 'late-journal-target');
  mkdirSync(target, { recursive: true });
  const preview = await handleGuiRequest({
    id: '1', method: 'gui.movePreflight', params: { projectId: s.project.id, target },
  }, ctx(s));
  assert.equal(preview.ok, true, preview.ok ? '' : preview.error.message);
  const planned = preview.ok ? preview.result as MoveStatus : undefined;
  const paths = movePaths(target, s.project.id);
  const journal = 'events/audit.jsonl';
  const base = '{"event":"base"}\n';
  const late = '{"event":"source-late"}\n';
  const fresh = '{"event":"destination-fresh"}\n';
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');

  mkdirSync(dirname(join(paths.final, journal)), { recursive: true });
  mkdirSync(dirname(join(s.project.storeDir, journal)), { recursive: true });
  writeFileSync(join(paths.final, journal), base);
  writeFileSync(join(s.project.storeDir, journal), base + late);
  writeFileSync(join(paths.final, 'manifest.json'), `${JSON.stringify({
    schema: 1, files: { [journal]: hash(base), 'a-late.md': hash('seed\n') },
  })}\n`);
  // This blocker fails the first sync before the journal is merged.
  writeFileSync(join(s.project.storeDir, 'a-late.md'), 'accepted while switching\n');
  mkdirSync(join(paths.final, 'a-late.md'));
  mkdirSync(dirname(moveJournalPath(s.paths, s.project.id)), { recursive: true });
  writeFileSync(moveJournalPath(s.paths, s.project.id), `${JSON.stringify({
    ...planned!, phase: 'switching', checkpoint: 'switching',
  })}\n`);

  const stalled = await resumeMove(ctx(s), s.project.id);
  assert.equal(stalled.phase, 'offline', stalled.error ?? '');
  // A new append lands in the live store while the move is offline.
  writeFileSync(join(paths.final, journal), base + fresh);
  rmSync(join(paths.final, 'a-late.md'), { recursive: true, force: true });
  const beforeInode = statSync(join(paths.final, journal)).ino;

  const resumed = await resumeMove(ctx(s), s.project.id);
  assert.equal(resumed.phase, 'done', resumed.error ?? '');
  // A truncated in-place rewrite would keep the inode; atomicWrite replaces it.
  assert.notEqual(statSync(join(paths.final, journal)).ino, beforeInode);
  assert.deepEqual(
    readFileSync(join(paths.final, journal), 'utf8').trim().split('\n'),
    ['{"event":"base"}', '{"event":"source-late"}', '{"event":"destination-fresh"}'],
  );
  const manifest = JSON.parse(readFileSync(join(paths.final, 'manifest.json'), 'utf8'));
  assert.equal(manifest.files[journal], hash(base + late + fresh));
});

test('a resumed move replaces approval snapshots instead of merging them', async (t) => {
  const s = setupAcceptance(t);
  const target = join(s.root, 'late-approval-target');
  mkdirSync(target, { recursive: true });
  const preview = await handleGuiRequest({
    id: '1', method: 'gui.movePreflight', params: { projectId: s.project.id, target },
  }, ctx(s));
  assert.equal(preview.ok, true, preview.ok ? '' : preview.error.message);
  const planned = preview.ok ? preview.result as MoveStatus : undefined;
  const paths = movePaths(target, s.project.id);
  const approvals = 'events/approvals.jsonl';
  const pending = '{"id":"a1","status":"pending"}\n';
  const rejected = '{"id":"a1","status":"rejected"}\n';
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');

  mkdirSync(dirname(join(paths.final, approvals)), { recursive: true });
  mkdirSync(dirname(join(s.project.storeDir, approvals)), { recursive: true });
  writeFileSync(join(paths.final, approvals), pending);
  writeFileSync(join(s.project.storeDir, approvals), rejected);
  writeFileSync(join(paths.final, 'manifest.json'), `${JSON.stringify({
    schema: 1, files: { [approvals]: hash(pending), 'a-late.md': hash('seed\n') },
  })}\n`);
  // Fail the first sync before approvals are handled.
  writeFileSync(join(s.project.storeDir, 'a-late.md'), 'accepted while switching\n');
  mkdirSync(join(paths.final, 'a-late.md'));
  mkdirSync(dirname(moveJournalPath(s.paths, s.project.id)), { recursive: true });
  writeFileSync(moveJournalPath(s.paths, s.project.id), `${JSON.stringify({
    ...planned!, phase: 'switching', checkpoint: 'switching',
  })}\n`);

  const stalled = await resumeMove(ctx(s), s.project.id);
  assert.equal(stalled.phase, 'offline', stalled.error ?? '');
  rmSync(join(paths.final, 'a-late.md'), { recursive: true, force: true });

  const resumed = await resumeMove(ctx(s), s.project.id);
  assert.equal(resumed.phase, 'done', resumed.error ?? '');
  assert.equal(readFileSync(join(paths.final, approvals), 'utf8'), rejected,
    'a resolved approval must replace its stale pending snapshot, not merge with it');
});

test('a failure after the switch keeps its checkpoint and resumes finalisation', async (t) => {
  const s = setupAcceptance(t);
  const target = join(s.root, 'checkpoint-target');
  mkdirSync(target, { recursive: true });
  const preview = await handleGuiRequest({
    id: '1', method: 'gui.movePreflight', params: { projectId: s.project.id, target },
  }, ctx(s));
  assert.equal(preview.ok, true);
  const planned = preview.ok ? preview.result as MoveStatus : undefined;
  mkdirSync(dirname(moveJournalPath(s.paths, s.project.id)), { recursive: true });
  writeFileSync(moveJournalPath(s.paths, s.project.id), `${JSON.stringify({
    ...planned!, phase: 'switching', checkpoint: 'switching',
  })}\n`);

  const offline = await startMove(ctx(s), s.project.id, target);
  assert.equal(offline.phase, 'offline');
  assert.equal(readMove(ctx(s), s.project.id).checkpoint, 'switching');

  const paths = movePaths(target, s.project.id);
  mkdirSync(paths.final, { recursive: true });
  const seed = 'seed\n';
  writeFileSync(join(paths.final, 'project.json'), seed);
  writeFileSync(join(paths.final, 'manifest.json'), `${JSON.stringify({
    schema: 1, files: { 'project.json': createHash('sha256').update(seed).digest('hex') },
  })}\n`);
  const resumed = await resumeMove(ctx(s), s.project.id);
  assert.equal(resumed.phase, 'done', resumed.error ?? '');
  assert.equal(s.registry.projects.get(s.project.id)?.storeDir, paths.final);
});

test('undo and delete-old require unchanged stores, and a new move clears oldDeleted', async (t) => {
  const s = setupAcceptance(t);
  const target = join(s.root, 'guard-target');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(s.project.storeDir, 'guard.md'), 'guarded file\n');
  const moved = await startMove(ctx(s), s.project.id, target);
  assert.equal(moved.phase, 'done');

  writeFileSync(join(moveFinalPath(moved), 'extra.md'), 'new mail in the moved store\n');
  const refusedUndo = await handleGuiRequest(
    { id: '1', method: 'gui.moveUndo', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(refusedUndo.ok, false);
  if (!refusedUndo.ok) assert.equal(refusedUndo.error.code, 'MOVE_CHANGED');
  rmSync(join(moveFinalPath(moved), 'extra.md'));

  rmSync(join(moveFinalPath(moved), 'guard.md'));
  const refusedDeletedUndo = await handleGuiRequest(
    { id: '2', method: 'gui.moveUndo', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(refusedDeletedUndo.ok, false);
  if (!refusedDeletedUndo.ok) assert.equal(refusedDeletedUndo.error.code, 'MOVE_CHANGED');
  writeFileSync(join(moveFinalPath(moved), 'guard.md'), 'guarded file\n');

  writeFileSync(join(s.project.storeDir, 'late.md'), 'late mail in the old store\n');
  const refusedDelete = await handleGuiRequest(
    { id: '2', method: 'gui.moveDeleteOld', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(refusedDelete.ok, false);
  if (!refusedDelete.ok) assert.equal(refusedDelete.error.code, 'MOVE_CHANGED');
  assert.ok(existsSync(s.project.storeDir));
  rmSync(join(s.project.storeDir, 'late.md'));

  const deleted = await handleGuiRequest(
    { id: '3', method: 'gui.moveDeleteOld', params: { projectId: s.project.id } }, ctx(s));
  assert.equal(deleted.ok, true);

  const nextTarget = join(s.root, 'next-target');
  mkdirSync(nextTarget, { recursive: true });
  const second = await startMove(ctx(s), s.project.id, nextTarget);
  assert.equal(second.phase, 'done');
  assert.equal(second.oldDeleted, false);
  assert.equal(readMove(ctx(s), s.project.id).oldDeleted, false);
});
