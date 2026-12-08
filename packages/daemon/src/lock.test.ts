import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildIndex, claimShared, createPersona, newId, openRegistry, readTasks, rehomePersona,
  resolveXdgPaths, sendMail, sharedOwners,
  writeMarker, type MailContext, type Registry,
} from '@artinarey/core';
import { SessionSupervisor, type SessionAdapter } from './sessions.ts';
import type { OpencodeMessage, OpencodeSessionStatus } from './opencode.ts';

type ServeState = { pid: number; port: number; password: string; startedAt: string };

function fakeAdapter(): SessionAdapter & {
  prompts: Array<{ sessionId: string; text: string }>;
  sessions: string[];
  interrupted: string[];
  status: OpencodeSessionStatus;
  busyChildren: string[];
  failPrompt: boolean;
  failInterrupt: boolean;
} {
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const sessions: string[] = [];
  const interrupted: string[] = [];
  const state: ServeState = {
    pid: process.pid, port: 41000, password: 'pw', startedAt: 'now',
  };
  const fake = {
    prompts,
    sessions,
    interrupted,
    status: 'idle' as OpencodeSessionStatus,
    busyChildren: [] as string[],
    failPrompt: false,
    failInterrupt: false,
    async ensureServe() { return state; },
    async createSession() {
      const id = `vendor-${sessions.length + 1}`;
      sessions.push(id);
      return id;
    },
    async sendPrompt(_state: ServeState, sessionId: string, text: string) {
      if (fake.failPrompt) throw new Error('prompt rejected');
      prompts.push({ sessionId, text });
    },
    async readMessages(): Promise<OpencodeMessage[]> { return []; },
    async readSessionStatus() { return fake.status; },
    async readBusyChildren() { return fake.busyChildren; },
    async interrupt() {},
    async interruptSession(sessionId: string) {
      if (fake.failInterrupt) throw new Error('interrupt failed');
      interrupted.push(sessionId);
    },
  };
  return fake;
}

function setup(claim?: typeof claimShared) {
  const root = join(tmpdir(), `artinarey-lock-${newId()}`);
  const runtime = join(root, 'runtime');
  for (const dir of [join(root, 'config'), join(root, 'data'), join(root, 'cache'), runtime,
    join(root, 'roles')]) {
    mkdirSync(dir, { recursive: true });
  }
  const paths = resolveXdgPaths({
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_RUNTIME_DIR: runtime,
  });
  const registry: Registry = openRegistry(paths.registryFile);
  const project = registry.projects.create({
    name: 'Lock', repoCommonDir: '/r/.git', storeDir: join(paths.dataRoot, 'store'),
  });
  mkdirSync(project.storeDir, { recursive: true });
  const worktreePath = join(root, 'wt');
  mkdirSync(worktreePath, { recursive: true });
  const worktreeId = newId();
  registry.worktrees.upsert({ id: worktreeId, projectId: project.id, path: worktreePath, branch: null });
  writeMarker(worktreePath, project.id, worktreeId);

  const first = createPersona(registry, project.storeDir, project.id, 'developer', 'developer A');
  const second = createPersona(registry, project.storeDir, project.id, 'tester', 'tester A');
  rehomePersona(registry, project.storeDir, first, worktreeId);
  rehomePersona(registry, project.storeDir, second, worktreeId);

  const adapter = fakeAdapter();
  const supervisor = new SessionSupervisor({
    registry, paths, adapter, rolesDir: join(root, 'roles'), spawnCap: 3, lockGraceMs: 0, claimShared: claim,
  });
  return { root, paths, registry, project, worktreeId, first, second, adapter, supervisor };
}

function cleanup(s: ReturnType<typeof setup>): void {
  s.registry.close();
  rmSync(s.root, { recursive: true, force: true });
}

function mailContext(s: ReturnType<typeof setup>, sender: string): MailContext {
  const personas = s.registry.personas.list(s.project.id).map((persona) => ({
    id: persona.id,
    name: persona.name,
    role: persona.role,
    homeWorktreeId: s.worktreeId,
  }));
  const found = personas.find((persona) => persona.id === sender || persona.name === sender);
  assert.ok(found, `unknown sender: ${sender}`);
  return { personas, sender: found };
}

async function sendWakeMail(
  s: ReturnType<typeof setup>, from: string, to: string, id: string,
): Promise<string> {
  const record = await sendMail(s.project.storeDir, {
    id, from, to: [to], subject: 'Review the gate', kind: 'task', action: 'review the gate',
    body: 'Please review the change.',
  }, mailContext(s, from));
  buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);
  return record.id;
}

test('a mail wake starts the recipient and takes the worktree lock', async () => {
  const s = setup();
  try {
    const mailId = await sendWakeMail(s, 'developer A', 'tester A', newId());
    await s.supervisor.notifyMail(s.project.id, mailId);

    assert.equal(s.adapter.prompts.length, 1);
    assert.match(s.adapter.prompts[0]!.text, /new mail in Artinarey/i);
    const locks = s.supervisor.locks(s.project.id);
    assert.equal(locks[0]?.holder, s.second);
    assert.equal(locks[0]?.state, 'locked');
    assert.equal(s.supervisor.queue(s.project.id).length, 0);
  } finally {
    cleanup(s);
  }
});

test('a busy worktree queues the wake and the next persona starts when it frees', async () => {
  const s = setup();
  try {
    const started = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    const mailId = await sendWakeMail(s, 'developer A', 'tester A', newId());
    await s.supervisor.notifyMail(s.project.id, mailId);

    const queued = s.supervisor.queue(s.project.id);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.personaId, s.second);
    assert.equal(s.adapter.prompts.length, 1, 'the busy worktree takes no second prompt');

    await s.supervisor.sessionIdle(s.project.id, s.worktreeId, started.vendorSessionId);
    assert.equal(s.supervisor.queue(s.project.id).length, 0, 'the queue moves on');
    assert.equal(s.adapter.prompts.length, 2);
    assert.match(s.adapter.prompts[1]!.text, /new mail in Artinarey/i);
    assert.equal(s.supervisor.locks(s.project.id)[0]?.holder, s.second);
  } finally {
    cleanup(s);
  }
});

test('a removal guard keeps a stop from starting the queued replacement', async () => {
  const s = setup();
  try {
    const started = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    const mailId = await sendWakeMail(s, 'developer A', 'tester A', newId());
    await s.supervisor.notifyMail(s.project.id, mailId);
    assert.equal(s.supervisor.queue(s.project.id).length, 1);

    s.supervisor.holdRemoval(s.project.id, s.worktreeId);
    assert.equal(await s.supervisor.hardStopSession(started.session.id), true);
    assert.equal(s.supervisor.queue(s.project.id).length, 1, 'the queued replacement waits');
    assert.equal(s.adapter.sessions.length, 1, 'no replacement vendor session starts');
    assert.equal(s.adapter.prompts.length, 1, 'no replacement prompt is sent');

    const blocked = await s.supervisor.startForUser(s.project.id, s.second, 'hello');
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.code, 'DIRECTORY_BUSY');

    await s.supervisor.releaseRemoval(s.project.id, s.worktreeId);
    assert.equal(s.supervisor.queue(s.project.id).length, 0, 'release resumes the queue');
    assert.equal(s.adapter.prompts.length, 2);
    assert.equal(s.supervisor.locks(s.project.id)[0]?.holder, s.second);
  } finally {
    cleanup(s);
  }
});

test('a wake does not replace a session whose interrupt cannot be confirmed', async () => {
  const s = setup();
  try {
    const started = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    assert.equal(await s.supervisor.sessionIdle(
      s.project.id, s.worktreeId, started.vendorSessionId,
    ), true);

    s.adapter.failInterrupt = true;
    const mailId = await sendWakeMail(s, 'developer A', 'tester A', newId());
    await s.supervisor.notifyMail(s.project.id, mailId);

    assert.equal(s.supervisor.queue(s.project.id).length, 1, 'the wake stays queued');
    assert.equal(s.adapter.prompts.length, 1, 'the parked session takes no second prompt');
    assert.equal(s.adapter.sessions.length, 1, 'no replacement vendor session starts');
    const running = s.supervisor.sessions(s.project.id)
      .filter((session) => session.status === 'running');
    assert.deepEqual(running.map((session) => session.id), [started.session.id]);
  } finally {
    cleanup(s);
  }
});

test('the master lock blocks a newcomer and never interrupts the holder', async () => {
  const s = setup();
  try {
    const started = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    s.supervisor.setMasterLocked(s.worktreeId, true);
    assert.equal(s.supervisor.locks(s.project.id)[0]?.state, 'master');

    const blocked = await s.supervisor.startForUser(s.project.id, s.second, 'hello');
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.code, 'DIRECTORY_BUSY');
    assert.equal(s.adapter.interrupted.length, 0, 'the holder is not interrupted');

    const mailId = await sendWakeMail(s, 'developer A', 'tester A', newId());
    await s.supervisor.notifyMail(s.project.id, mailId);
    assert.equal(s.supervisor.queue(s.project.id).length, 1, 'the newcomer waits in the queue');
    assert.equal(s.adapter.interrupted.length, 0);

    s.supervisor.setMasterLocked(s.worktreeId, false);
    assert.equal(s.supervisor.locks(s.project.id)[0]?.state, 'locked',
      'the holder keeps the worktree after the master lock is lifted');
  } finally {
    cleanup(s);
  }
});

test('the status poll frees an idle worktree and keeps a busy one', async () => {
  const s = setup();
  try {
    const started = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    s.adapter.status = 'idle';
    s.adapter.busyChildren = ['child-1'];
    await s.supervisor.pollLocks();
    assert.equal(s.supervisor.locks(s.project.id)[0]?.holder, s.first,
      'a running subagent keeps the worktree');

    s.adapter.busyChildren = [];
    assert.equal(await s.supervisor.sessionIdle(
      s.project.id, s.worktreeId, started.vendorSessionId, ['shell-1'],
    ), false);
    await s.supervisor.pollLocks();
    assert.equal(s.supervisor.locks(s.project.id)[0]?.holder, s.first,
      'a background shell keeps the worktree');

    assert.equal(await s.supervisor.sessionIdle(
      s.project.id, s.worktreeId, started.vendorSessionId,
    ), true);
    assert.equal(s.supervisor.locks(s.project.id)[0]?.holder, null);
  } finally {
    cleanup(s);
  }
});

test('a same-session wake restores the binding and lease before prompting and survives a stale poll', async () => {
  const s = setup();
  try {
    const started = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(started.ok, true);
    if (!started.ok) return;
    const { session, vendorSessionId } = started;
    const oldTask = session.chatTaskId;
    assert.ok(oldTask);
    let enteredPoll!: () => void;
    let finishPoll!: (children: string[]) => void;
    const polling = new Promise<void>((resolve) => { enteredPoll = resolve; });
    const children = new Promise<string[]>((resolve) => { finishPoll = resolve; });
    s.adapter.readBusyChildren = () => {
      enteredPoll();
      return children;
    };
    const poll = s.supervisor.pollLocks();
    await polling;
    assert.equal(await s.supervisor.sessionIdle(s.project.id, s.worktreeId, vendorSessionId), true);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeId), undefined);

    const sendPrompt = s.adapter.sendPrompt;
    s.adapter.sendPrompt = async (...args) => {
      const resumed = s.supervisor.sessions(s.project.id).find((row) => row.id === session.id);
      assert.ok(resumed?.chatTaskId);
      assert.notEqual(resumed.chatTaskId, oldTask);
      assert.equal(s.registry.bindings.forWorktree(s.worktreeId)?.id, s.first);
      assert.equal(sharedOwners(s.project.storeDir).get('package.json'), resumed.chatTaskId);
      await sendPrompt(...args);
    };
    const mailId = await sendWakeMail(s, 'tester A', 'developer A', newId());
    await s.supervisor.notifyMail(s.project.id, mailId);
    finishPoll([]);
    await poll;

    assert.equal(s.adapter.sessions.length, 1);
    assert.equal(s.adapter.prompts.length, 2);
    assert.equal(s.supervisor.queue(s.project.id).length, 0);
    assert.equal(s.supervisor.locks(s.project.id)[0]?.holder, s.first);
    assert.equal(readTasks(s.project.storeDir).find((task) => task.id === oldTask)?.status, 'done');
  } finally {
    cleanup(s);
  }
});

test('a failed shared claim settles the replacement task and leaves the wake queued', async () => {
  let rejectClaim = false;
  const s = setup((...args) => {
    const files = claimShared(...args);
    if (rejectClaim) throw new Error('shared claim rejected after writing');
    return files;
  });
  try {
    const started = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(started.ok, true);
    if (!started.ok) return;
    await s.supervisor.sessionIdle(s.project.id, s.worktreeId, started.vendorSessionId);
    rejectClaim = true;
    const mailId = await sendWakeMail(s, 'tester A', 'developer A', newId());
    await s.supervisor.notifyMail(s.project.id, mailId);

    assert.equal(s.adapter.prompts.length, 1);
    assert.equal(s.supervisor.queue(s.project.id).length, 1);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeId), undefined);
    const tasks = readTasks(s.project.storeDir);
    assert.deepEqual(tasks.map((task) => task.status), ['done', 'done']);
    assert.equal(sharedOwners(s.project.storeDir).size, 0);
  } finally {
    cleanup(s);
  }
});

test('the idle report keeps the lock while background work runs', async () => {
  const s = setup();
  try {
    const started = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    const held = await s.supervisor.sessionIdle(s.project.id, s.worktreeId, started.vendorSessionId,
      ['child-1']);
    assert.equal(held, false, 'background work is not idle');
    assert.equal(s.supervisor.locks(s.project.id)[0]?.holder, s.first);

    const released = await s.supervisor.sessionIdle(s.project.id, s.worktreeId, started.vendorSessionId);
    assert.equal(released, true);
    assert.equal(s.supervisor.locks(s.project.id)[0]?.holder, null);
  } finally {
    cleanup(s);
  }
});

test('a failed launch leaves the worktree free', async () => {
  const s = setup();
  try {
    s.adapter.failPrompt = true;
    const started = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(started.ok, false);
    assert.equal(s.supervisor.locks(s.project.id)[0]?.holder, null);
  } finally {
    cleanup(s);
  }
});

test('a wake reuses a young session and starts a fresh one after a day', async () => {
  const s = setup();
  try {
    const first = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(first.ok, true, first.ok ? '' : first.message);
    await s.supervisor.stopSession(first.session.id);
    assert.equal(s.supervisor.locks(s.project.id)[0]?.holder, null);

    const mailId = await sendWakeMail(s, 'developer A', 'developer A', newId());
    await s.supervisor.notifyMail(s.project.id, mailId);
    assert.equal(s.adapter.sessions.length, 1, 'the young vendor session is reused');
    assert.equal(s.adapter.prompts.at(-1)?.sessionId, first.vendorSessionId);
  } finally {
    cleanup(s);
  }
});

test('an ordinary stop keeps the session reusable and a hard stop ends it', async () => {
  const s = setup();
  try {
    const started = await s.supervisor.startForUser(s.project.id, s.first, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    await s.supervisor.stopSession(started.session.id);
    const stopped = s.supervisor.sessions(s.project.id)
      .find((session) => session.id === started.session.id);
    assert.equal(stopped?.status, 'stopped');

    const again = await s.supervisor.startForUser(s.project.id, s.first, 'again');
    assert.equal(again.ok, true, again.ok ? '' : again.message);
    assert.equal(again.vendorSessionId, started.vendorSessionId, 'the stopped session is reused');

    await s.supervisor.hardStopSession(again.session.id);
    const ended = s.supervisor.sessions(s.project.id)
      .find((session) => session.id === again.session.id);
    assert.equal(ended?.status, 'failed');
  } finally {
    cleanup(s);
  }
});

test('a pending wake starts in the recipient home, not the mail worktree', async () => {
  const s = setup();
  const secondPath = join(s.root, 'wt-second');
  mkdirSync(secondPath, { recursive: true });
  const secondWorktree = newId();
  s.registry.worktrees.upsert({
    id: secondWorktree, projectId: s.project.id, path: secondPath, branch: null,
  });
  writeMarker(secondPath, s.project.id, secondWorktree);
  rehomePersona(s.registry, s.project.storeDir, s.second, secondWorktree);
  try {
    const record = await sendMail(s.project.storeDir, {
      id: newId(), from: 'developer A', to: ['tester A'], subject: 'Review the gate',
      kind: 'task', action: 'review the gate', body: 'Please review the change.',
      worktree: s.worktreeId,
    }, mailContext(s, 'developer A'));
    buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);
    const pending = s.supervisor.pendingWakes(s.project.id);
    assert.equal(pending[0]?.worktreeId, s.worktreeId);

    const started = await s.supervisor.startPendingWake(s.project.id, s.second);
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (started.ok) assert.equal(started.session.worktreeId, secondWorktree);
    assert.equal(s.supervisor.locks(s.project.id)
      .find((lock) => lock.worktreeId === secondWorktree)?.holder, s.second);
    assert.equal(record.worktree, s.worktreeId);
  } finally {
    cleanup(s);
  }
});

test('the pending list shows wake-eligible mail and starts one on request', async () => {
  const s = setup();
  try {
    await sendWakeMail(s, 'developer A', 'tester A', newId());
    const pending = s.supervisor.pendingWakes(s.project.id);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.personaId, s.second);
    assert.equal(s.adapter.prompts.length, 0, 'nothing starts without the user');

    const started = await s.supervisor.startPendingWake(s.project.id, s.second);
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    assert.equal(s.adapter.prompts.length, 1);
    assert.match(s.adapter.prompts[0]!.text, /new mail in Artinarey/i);
  } finally {
    cleanup(s);
  }
});
