import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildIndex, claimShared, createPersona, createTask, newId, openRegistry, readPersona, readTasks,
  readTodo, rehomePersona, releaseShared, resolveApproval, resolveXdgPaths, sendMail, sharedOwners,
  uncoveredFiles, updateTask, writeMarker, writePersona, writeTodo,
  type Identity, type MailContext,
} from '@artinarey/core';
import {
  readChatSettlementState, SessionSupervisor, spawnNotifier,
  type Notifier, type SessionAdapter, type TimerApi,
} from './sessions.ts';
import type { OpencodeMessage, OpencodeSessionStatus } from './opencode.ts';
import { dispatchTool, type RpcContext } from './tools.ts';

type ServeState = { pid: number; port: number; password: string; startedAt: string };

type FakeAdapter = SessionAdapter & {
  prompts: Array<{ sessionId: string; text: string; id?: string }>;
  sessions: string[];
  interrupted: string[];
  messages: OpencodeMessage[];
  status: OpencodeSessionStatus;
  busyChildren: string[];
  failPrompt: boolean;
  failInterrupt: boolean;
};

function fakeAdapter(): FakeAdapter {
  const prompts: Array<{ sessionId: string; text: string; id?: string }> = [];
  const sessions: string[] = [];
  const interrupted: string[] = [];
  const messages: OpencodeMessage[] = [];
  const state: ServeState = {
    pid: process.pid, port: 41000, password: 'pw', startedAt: 'now',
  };
  const fake: FakeAdapter = {
    prompts,
    sessions,
    interrupted,
    messages,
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
    async sendPrompt(_state, sessionId, text, id) {
      if (fake.failPrompt) throw new Error('prompt rejected');
      prompts.push({ sessionId, text, id });
    },
    async readMessages() { return fake.messages; },
    async readSessionStatus() { return fake.status; },
    async readBusyChildren() { return fake.busyChildren; },
    async interrupt() {},
    async interruptSession(sessionId) {
      if (fake.failInterrupt) throw new Error('interrupt failed');
      interrupted.push(sessionId);
    },
  };
  return fake;
}

/** Hold launches at the first await so synchronous reservations are observable. */
function gateServe(adapter: FakeAdapter): () => void {
  let release!: () => void;
  const pending = new Promise<ServeState>((resolve) => {
    release = () => resolve({ pid: process.pid, port: 41000, password: 'pw', startedAt: 'now' });
  });
  adapter.ensureServe = async () => pending;
  return release;
}

/** Hold launches after the registry row is appended but before the vendor is ready. */
function gateCreateSession(adapter: FakeAdapter): () => void {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  adapter.createSession = async () => {
    await pending;
    const id = `vendor-${adapter.sessions.length + 1}`;
    adapter.sessions.push(id);
    return id;
  };
  return release;
}

/** Hold launches at sendPrompt so stopSession can settle the persisted row. */
function gatePrompt(adapter: FakeAdapter): () => void {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  adapter.sendPrompt = async () => { await pending; };
  return release;
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20 && !condition(); attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.ok(condition(), 'condition was not met');
}

function fakeTimers(): TimerApi & { handles: unknown[]; cleared: unknown[] } {
  const handles: unknown[] = [];
  const cleared: unknown[] = [];
  return {
    handles,
    cleared,
    set(callback, ms) {
      void ms;
      const handle = { callback };
      handles.push(handle);
      return handle;
    },
    clear(handle) { cleared.push(handle); },
  };
}

function setup(worktreeCount = 5) {
  const root = join(tmpdir(), `artinarey-sessions-${newId()}`);
  for (const dir of ['config', 'data', 'cache', 'runtime', 'roles']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const paths = resolveXdgPaths({
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_RUNTIME_DIR: join(root, 'runtime'),
  });
  const registry = openRegistry(paths.registryFile);
  const project = registry.projects.create({
    name: 'Sessions', repoCommonDir: '/r/.git', storeDir: join(paths.dataRoot, 'store'),
  });
  mkdirSync(project.storeDir, { recursive: true });

  const worktreeIds: string[] = [];
  const pathsByIndex: string[] = [];
  for (let i = 0; i < worktreeCount; i++) {
    const path = join(root, `wt${i}`);
    mkdirSync(path, { recursive: true });
    const id = newId();
    registry.worktrees.upsert({ id, projectId: project.id, path, branch: null });
    writeMarker(path, project.id, id);
    worktreeIds.push(id);
    pathsByIndex.push(path);
  }

  const senior = createPersona(registry, project.storeDir, project.id, 'senior-dev', 'Lead');
  const devs: string[] = [];
  for (let i = 0; i < worktreeCount - 1; i++) {
    devs.push(createPersona(registry, project.storeDir, project.id, `dev${i}`, `Dev ${i}`));
  }
  for (let i = 0; i < worktreeCount - 1; i++) {
    createTask(project.storeDir, {
      id: `T-${i}`, projectId: project.id, title: `Task ${i}`, scope: ['src/**'],
      assignee: `dev${i}`, status: 'in_progress', worktreeId: worktreeIds[i + 1]!,
      branch: null, createdAt: new Date().toISOString(),
    });
  }
  writeFileSync(join(root, 'roles', 'dev0.md'), 'You are Dev 0.\n');

  const caller: Identity = {
    projectId: project.id,
    worktreeId: worktreeIds[0]!,
    markerDir: pathsByIndex[0]!,
    storeDir: project.storeDir,
    personaId: senior,
    role: 'senior-dev',
  };

  const notices: string[] = [];
  const notifier: Notifier = (message) => { notices.push(message); };
  const adapter = fakeAdapter();
  const timers = fakeTimers();
  const supervisor = new SessionSupervisor({
    registry, paths, adapter, rolesDir: join(root, 'roles'),
    notifier, timers, spawnCap: 3,
  });
  return {
    root, paths, registry, project, worktreeIds, devs, caller, notices, adapter, timers,
    supervisor,
  };
}

function cleanup(s: ReturnType<typeof setup>): void {
  s.registry.close();
  rmSync(s.root, { recursive: true, force: true });
}

test('a senior dev spawns a developer in a worktree with the full first prompt', async () => {
  const s = setup();
  try {
    const result = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(result.ok, true, result.ok ? '' : result.message);
    if (!result.ok) return;
    assert.equal(result.session.status, 'running');
    assert.equal(result.session.personaId, s.devs[0]);
    assert.equal(result.session.worktreeId, s.worktreeIds[1]);
    assert.equal(result.vendorSessionId, 'vendor-1');
    assert.equal(s.registry.sessions.list(s.project.id).length, 1);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!)?.id, s.devs[0]);
    assert.equal(s.registry.personas.get(s.devs[0]!)?.lastVendorSessionId, 'vendor-1');
    assert.equal(readTasks(s.project.storeDir).find((t) => t.id === 'T-0')?.worktreeId,
      s.worktreeIds[1], 'the resolved worktree is persisted on the task');

    const prompt = s.adapter.prompts[0]!.text;
    assert.match(prompt, /You are Dev 0\./);
    assert.match(prompt, /Task T-0: Task 0/);
    assert.match(prompt, /- src\/\*\*/);
    assert.match(prompt, /[Cc]all `check_in` first/);
    assert.equal(s.supervisor.liveCount(s.project.id), 1);
  } finally {
    cleanup(s);
  }
});

test('tool 12 request_session reaches the supervisor through the caller identity', async () => {
  const s = setup();
  try {
    s.registry.bindings.bind(s.caller.personaId!, s.caller.worktreeId);
    const ctx = {
      registry: s.registry, paths: s.paths, identity: s.caller, supervisor: s.supervisor,
    } as unknown as RpcContext;
    const response = await dispatchTool({
      id: '1', method: 'request_session',
      params: { persona_id: s.devs[0]!, task_id: 'T-0' },
    }, ctx);
    assert.equal(response.ok, true, JSON.stringify(response));
    if (response.ok) {
      assert.match((response.result as { text: string }).text, /Started dev0/);
    }
    assert.equal(s.adapter.sessions.length, 1);
  } finally {
    cleanup(s);
  }
});

test('the cap holds at three: the fourth spawn needs user approval and then resumes', async () => {
  const s = setup(5);
  try {
    for (let i = 0; i < 3; i++) {
      const spawned = await s.supervisor.requestSession(s.caller, {
        persona_id: s.devs[i]!, task_id: `T-${i}`,
      });
      assert.equal(spawned.ok, true, spawned.ok ? '' : spawned.message);
    }
    assert.equal(s.supervisor.liveCount(s.project.id), 3);

    const blocked = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[3]!, task_id: 'T-3',
    });
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.code, 'CAP_REACHED');
    assert.equal(blocked.pending, undefined, 'agent approvals stay errors, not pending delivery');
    assert.match(blocked.message, /token consumption/);
    assert.ok(blocked.approvalId);
    assert.equal(s.adapter.sessions.length, 3);
    assert.equal(s.notices.length, 1);
    assert.match(s.notices[0]!, /artinarey approve/);

    const approved = await s.supervisor.approve(blocked.approvalId!, 'approved');
    assert.equal(approved.approval.status, 'approved');
    assert.equal(approved.spawn?.ok, true);
    assert.equal(s.supervisor.liveCount(s.project.id), 4);
    assert.equal(s.adapter.sessions.length, 4);
    assert.equal(s.timers.cleared.length, 2, 'approving cancels the 5 and 15 minute reminders');
  } finally {
    cleanup(s);
  }
});

test('rejecting an over-cap spawn leaves the cap intact', async () => {
  const s = setup(5);
  try {
    for (let i = 0; i < 3; i++) {
      await s.supervisor.requestSession(s.caller, { persona_id: s.devs[i]!, task_id: `T-${i}` });
    }
    const blocked = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[3]!, task_id: 'T-3',
    });
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    const rejected = await s.supervisor.approve(blocked.approvalId!, 'rejected');
    assert.equal(rejected.approval.status, 'rejected');
    assert.equal(rejected.spawn, undefined);
    assert.equal(s.supervisor.liveCount(s.project.id), 3);
    assert.equal(s.adapter.sessions.length, 3);
  } finally {
    cleanup(s);
  }
});

test('only the senior dev may spawn', async () => {
  const s = setup();
  try {
    const developer: Identity = { ...s.caller, personaId: s.devs[0]!, role: 'dev0' };
    const result = await s.supervisor.requestSession(developer, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, 'FORBIDDEN_ROLE');
    assert.equal(s.adapter.sessions.length, 0);
  } finally {
    cleanup(s);
  }
});

test('spawning into a worktree with an active persona needs user approval', async () => {
  const s = setup(5);
  try {
    const first = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(first.ok, true);
    // A fresh request for dev1 into wt1 occupies dev0's directory.
    const blocked = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[1]!, task_id: 'T-0', worktree_id: s.worktreeIds[1],
    });
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.code, 'NEEDS_CONFIRMATION');
    assert.ok(blocked.approvalId);
    const resolved = await s.supervisor.approve(blocked.approvalId!, 'rejected');
    assert.equal(resolved.approval.status, 'rejected');
    assert.equal(resolved.spawn, undefined);
  } finally {
    cleanup(s);
  }
});

test('risky calls ask, auto-approve covers only worktree-confined calls, and out-of-worktree always asks', () => {
  const s = setup();
  try {
    const base = { projectId: s.project.id, worktreeId: s.worktreeIds[1]!, sessionId: 's1' };
    const network = s.supervisor.evaluatePermission({ ...base, command: 'curl https://example.com' });
    assert.equal(network.effect, 'ask');
    assert.ok(network.approvalId);

    const local = s.supervisor.evaluatePermission({ ...base, command: 'pnpm test' });
    assert.equal(local.effect, 'allow');

    s.supervisor.toggle(s.worktreeIds[1]!, true);
    assert.equal(s.supervisor.isAutoApprove(s.worktreeIds[1]!), true);
    assert.equal(s.supervisor.evaluatePermission({ ...base, command: 'curl https://x.test' }).effect, 'allow');
    const outside = s.supervisor.evaluatePermission({
      ...base, resources: ['/etc/passwd'],
    });
    assert.equal(outside.effect, 'ask');
    const wtPath = s.registry.worktrees.list(s.project.id)
      .find((wt) => wt.id === base.worktreeId)!.path;
    assert.equal(s.supervisor.evaluatePermission({
      ...base, resources: [`${wtPath}/../secret`],
    }).effect, 'ask', 'absolute traversal is normalized before containment');
    assert.equal(s.supervisor.evaluatePermission({
      ...base, resources: ['../secret'],
    }).effect, 'ask', 'relative traversal is normalized before containment');
    assert.equal(s.supervisor.evaluatePermission({
      ...base, command: `cat ${wtPath}/../secret`,
    }).effect, 'ask', 'command-token escapes are not auto-approved');
  } finally {
    cleanup(s);
  }
});

test('a duplicate risky call reuses the pending approval instead of spamming the user', () => {
  const s = setup();
  try {
    const base = { projectId: s.project.id, worktreeId: s.worktreeIds[1]!,
      sessionId: 's1', command: 'git push' };
    const first = s.supervisor.evaluatePermission(base);
    const second = s.supervisor.evaluatePermission(base);
    assert.equal(first.approvalId, second.approvalId);
    assert.equal(s.notices.length, 1, 'notified once at 0 minutes');
    assert.equal(s.timers.handles.length, 2, 'scheduled the 5 and 15 minute reminders');
  } finally {
    cleanup(s);
  }
});

test('a different risky call in one worktree gets its own approval and operator summary', () => {
  const s = setup();
  try {
    const base = {
      projectId: s.project.id, worktreeId: s.worktreeIds[1]!, sessionId: 's1',
      action: 'shell', resources: ['src/a.ts'], command: 'curl https://example.com',
    };
    const first = s.supervisor.evaluatePermission(base);
    const duplicate = s.supervisor.evaluatePermission({
      ...base, resources: ['src/a.ts', 'src/a.ts'],
    });
    assert.equal(duplicate.approvalId, first.approvalId, 'resource order and duplicates do not matter');

    const variants = [
      { ...base, action: 'external_directory' },
      { ...base, resources: ['src/b.ts'] },
      { ...base, command: 'wget https://example.com' },
      { ...base, sessionId: 's2' },
    ];
    const distinct = variants.map((input) => s.supervisor.evaluatePermission(input));
    for (const decision of distinct) {
      assert.equal(decision.effect, 'ask');
      assert.ok(decision.approvalId);
    }
    assert.equal(new Set([first, ...distinct].map((d) => d.approvalId)).size, 5);

    const approvals = s.supervisor.approvals(s.project.id)
      .filter((a) => a.kind === 'risky_call');
    assert.equal(approvals.length, 5);
    assert.equal(new Set(approvals.map((a) => a.summary)).size, 5);
    for (const approval of approvals) {
      assert.equal(approval.status, 'pending');
      assert.ok(approval.fingerprint);
      for (const detail of ['sessionId=', 'action=', 'resources=', 'command=']) {
        assert.ok(approval.summary.includes(detail), approval.summary);
      }
    }
    assert.deepEqual(approvals[0]!.payload, {
      action: 'shell', resources: ['src/a.ts'],
      command: 'curl https://example.com', sessionId: 's1',
    });
    assert.match(approvals[3]!.summary, /command=wget https:\/\/example\.com/);
    assert.match(approvals[4]!.summary, /sessionId=s2/);
    assert.equal(s.notices.length, 5, 'each distinct reviewed action notifies the operator once');
  } finally {
    cleanup(s);
  }
});

test('adoption fails dead sessions once and keeps live ones running', () => {
  const s = setup();
  try {
    const file = join(s.paths.cacheRoot, s.project.id, 'sessions.jsonl');
    mkdirSync(join(s.paths.cacheRoot, s.project.id), { recursive: true });
    const liveId = newId();
    const deadId = newId();
    writeFileSync(file, [
      JSON.stringify({
        id: liveId, projectId: s.project.id, worktreeId: s.worktreeIds[1],
        personaId: s.devs[0], vendor: 'opencode', vendorSessionId: 'v-live',
        pid: process.pid, startedAt: 'now', endedAt: null, status: 'running', logFile: '/tmp/live',
      }),
      JSON.stringify({
        id: deadId, projectId: s.project.id, worktreeId: s.worktreeIds[2],
        personaId: s.devs[1], vendor: 'opencode', vendorSessionId: 'v-dead',
        pid: 99999999, startedAt: 'now', endedAt: null, status: 'running', logFile: '/tmp/dead',
      }),
    ].join('\n') + '\n');
    s.supervisor.adopt();
    const sessions = s.supervisor.sessions(s.project.id);
    assert.equal(sessions.find((x) => x.id === liveId)?.status, 'running');
    assert.equal(sessions.find((x) => x.id === deadId)?.status, 'failed');
    assert.ok(sessions.find((x) => x.id === deadId)?.endedAt);
  } finally {
    cleanup(s);
  }
});

test('an explicit worktree cannot leave the task lease; an unbound task may choose one', async () => {
  const s = setup(5);
  try {
    const away = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0', worktree_id: s.worktreeIds[2],
    });
    assert.equal(away.ok, false);
    if (!away.ok) assert.equal(away.code, 'INVALID_INPUT');
    assert.equal(s.adapter.sessions.length, 0);

    createTask(s.project.storeDir, {
      id: 'T-free', projectId: s.project.id, title: 'Unbound', scope: ['free/**'],
      assignee: 'dev0', status: 'in_progress', worktreeId: null, branch: null,
      createdAt: new Date().toISOString(),
    });
    const chosen = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-free', worktree_id: s.worktreeIds[0],
    });
    assert.equal(chosen.ok, true, chosen.ok ? '' : chosen.message);
    assert.equal(readTasks(s.project.storeDir).find((t) => t.id === 'T-free')?.worktreeId,
      s.worktreeIds[0]);
  } finally {
    cleanup(s);
  }
});

test('the default notifier installs an async error listener before unref', () => {
  const child = spawnNotifier('test');
  assert.equal(child.listenerCount('error'), 1);
  assert.doesNotThrow(() => child.emit('error', new Error('missing notify-send')));
});

test('a claim that throws while auditing rolls back binding and persona state', async () => {
  const s = setup();
  try {
    const auditFile = join(s.project.storeDir, 'events', 'audit.jsonl');
    rmSync(auditFile, { force: true });
    mkdirSync(auditFile, { recursive: true });
    const before = readPersona(s.project.storeDir, s.devs[0]!);
    const result = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(result.ok, false);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!)?.id, undefined);
    assert.deepEqual(readPersona(s.project.storeDir, s.devs[0]!), before);
    assert.equal(s.supervisor.liveCount(s.project.id), 0);
  } finally {
    cleanup(s);
  }
});

test('a launch failure restores a pre-existing binding and releases the reservation', async () => {
  const s = setup(5);
  try {
    s.registry.bindings.bind(s.devs[0]!, s.worktreeIds[2]!);
    const before = readPersona(s.project.storeDir, s.devs[0]!);
    s.adapter.ensureServe = async () => { throw new Error('serve down'); };
    const failed = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(failed.ok, false);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!)?.id, undefined);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[2]!)?.id, s.devs[0]);
    assert.deepEqual(readPersona(s.project.storeDir, s.devs[0]!), before);
    assert.equal(s.supervisor.liveCount(s.project.id), 0);

    s.adapter.ensureServe = async () => ({
      pid: process.pid, port: 41000, password: 'pw', startedAt: 'now',
    });
    const retried = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(retried.ok, true, retried.ok ? '' : retried.message);
  } finally {
    cleanup(s);
  }
});

test('concurrent requests count persona and cap reservations before the first await', async () => {
  const s = setup(5);
  try {
    const release = gateServe(s.adapter);
    const first = s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    const duplicate = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(duplicate.ok, false);
    if (!duplicate.ok) assert.equal(duplicate.code, 'DIRECTORY_BUSY');
    release();
    assert.equal((await first).ok, true);

    const s2 = setup(5);
    try {
      const release2 = gateServe(s2.adapter);
      const launches = [0, 1, 2].map((i) => s2.supervisor.requestSession(s2.caller, {
        persona_id: s2.devs[i]!, task_id: `T-${i}`,
      }));
      const blocked = await s2.supervisor.requestSession(s2.caller, {
        persona_id: s2.devs[3]!, task_id: 'T-3',
      });
      assert.equal(blocked.ok, false);
      if (!blocked.ok) assert.equal(blocked.code, 'CAP_REACHED');
      release2();
      for (const launch of launches) assert.equal((await launch).ok, true);
    } finally {
      cleanup(s2);
    }
  } finally {
    cleanup(s);
  }
});

test('concurrent launches are counted once after their registry rows exist', async () => {
  const s = setup(5);
  try {
    const release = gateCreateSession(s.adapter);
    const launches = [0, 1].map((i) => s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[i]!, task_id: `T-${i}`,
    }));
    await waitFor(() => s.registry.sessions.list(s.project.id).length === 2);
    assert.equal(s.supervisor.liveCount(s.project.id), 2, 'each launch counts once');

    const third = s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[2]!, task_id: 'T-2',
    });
    release();
    const thirdResult = await third;
    assert.equal(thirdResult.ok, true, thirdResult.ok ? '' : thirdResult.message);
    for (const launch of launches) assert.equal((await launch).ok, true);
    assert.equal(s.supervisor.liveCount(s.project.id), 3);
  } finally {
    cleanup(s);
  }
});

test('a removal cancels a launch before it records a session or sends a prompt', async () => {
  const s = setup();
  try {
    const release = gateServe(s.adapter);
    const launch = s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    await waitFor(() => s.supervisor.liveCount(s.project.id) === 1);
    s.supervisor.cancelLaunches(s.project.id);
    release();

    const result = await launch;
    assert.equal(result.ok, false);
    assert.deepEqual(s.adapter.prompts, []);
    assert.deepEqual(s.registry.sessions.list(s.project.id), []);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!), undefined);
    assert.equal(s.supervisor.liveCount(s.project.id), 0);
  } finally {
    cleanup(s);
  }
});

test('a failed settlement during a canceled launch does not poison the worktree', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const release = gateCreateSession(s.adapter);
    const launch = s.supervisor.startForUser(s.project.id, s.devs[0]!, 'first');
    await waitFor(() => s.registry.sessions.list(s.project.id).length === 1);
    s.supervisor.cancelLaunches(s.project.id, s.worktreeIds[1]!);
    const tasksFile = join(s.project.storeDir, 'events', 'tasks.jsonl');
    renameSync(tasksFile, `${tasksFile}.saved`);
    mkdirSync(tasksFile);
    release();
    await assert.rejects(launch);

    rmSync(tasksFile, { recursive: true });
    renameSync(`${tasksFile}.saved`, tasksFile);
    const leftover = readTasks(s.project.storeDir).find((task) =>
      task.title === 'Chat with dev0' && task.status !== 'done');
    if (leftover) {
      updateTask(s.project.storeDir, leftover.id, { status: 'done' });
      releaseShared(s.project.storeDir, leftover.id);
    }

    const retry = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'second');
    assert.equal(retry.ok, true, retry.ok ? '' : `${retry.code}: ${retry.message}`);
  } finally {
    cleanup(s);
  }
});

test('a removal cancels a launch that already has a registry row', async () => {
  const s = setup();
  try {
    const release = gateCreateSession(s.adapter);
    const launch = s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    await waitFor(() => s.registry.sessions.list(s.project.id).length === 1);
    s.supervisor.cancelLaunches(s.project.id, s.worktreeIds[1]!);
    release();

    const result = await launch;
    assert.equal(result.ok, false);
    assert.deepEqual(s.adapter.prompts, []);
    assert.deepEqual(s.adapter.interrupted, ['vendor-1']);
    const row = s.registry.sessions.list(s.project.id)[0]!;
    assert.ok(row.endedAt);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!), undefined);
    assert.equal(s.supervisor.liveCount(s.project.id), 0);
  } finally {
    cleanup(s);
  }
});

test('an approved cap spawn reserves capacity before its first await', async () => {
  const s = setup(6);
  try {
    for (let i = 0; i < 3; i++) {
      const spawned = await s.supervisor.requestSession(s.caller, {
        persona_id: s.devs[i]!, task_id: `T-${i}`,
      });
      assert.equal(spawned.ok, true, spawned.ok ? '' : spawned.message);
    }
    const blocked = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[3]!, task_id: 'T-3',
    });
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.code, 'CAP_REACHED');

    const release = gateServe(s.adapter);
    const approved = s.supervisor.approve(blocked.approvalId!, 'approved');
    const extra = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[4]!, task_id: 'T-4',
    });
    assert.equal(extra.ok, false);
    if (!extra.ok) assert.equal(extra.code, 'CAP_REACHED');
    release();
    const result = await approved;
    assert.equal(result.spawn?.ok, true);
    assert.equal(s.supervisor.liveCount(s.project.id), 4);
  } finally {
    cleanup(s);
  }
});

test('a sendPrompt rejection interrupts the vendor session and ends both records failed', async () => {
  const s = setup();
  try {
    s.adapter.failPrompt = true;
    const result = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(result.ok, false);
    assert.deepEqual(s.adapter.interrupted, ['vendor-1']);
    const registrySession = s.registry.sessions.list(s.project.id)[0]!;
    assert.ok(registrySession.endedAt);
    assert.equal(s.supervisor.sessions(s.project.id)[0]?.status, 'failed');
    assert.equal(s.supervisor.liveCount(s.project.id), 0);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!)?.id, undefined);
  } finally {
    cleanup(s);
  }
});

test('an unconfirmed vendor cleanup keeps the session visible and its persona held', async () => {
  const s = setup();
  try {
    s.adapter.failPrompt = true;
    s.adapter.failInterrupt = true;
    const result = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(result.ok, false);
    const registrySession = s.registry.sessions.list(s.project.id)[0]!;
    assert.equal(registrySession.endedAt, null);
    const running = s.supervisor.sessions(s.project.id);
    assert.equal(running[0]?.status, 'running');
    assert.equal(s.supervisor.liveCount(s.project.id), 1, 'the registry row alone counts the launch');
    const held = s.supervisor.locks(s.project.id)
      .find((lock) => lock.worktreeId === s.worktreeIds[1]!);
    assert.equal(held?.sessionId, registrySession.id, 'the lock waits for a confirmed interrupt');
    assert.equal(held?.holder, s.devs[0]);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!)?.id, s.devs[0]);

    s.adapter.failInterrupt = false;
    assert.equal(await s.supervisor.stopSession(running[0]!.id), true);
    assert.equal(s.supervisor.sessions(s.project.id)[0]?.status, 'stopped');
    assert.equal(s.supervisor.liveCount(s.project.id), 0);
    assert.equal(s.supervisor.locks(s.project.id)
      .find((lock) => lock.worktreeId === s.worktreeIds[1]!)?.holder, null);
  } finally {
    cleanup(s);
  }
});

test('a stop during a failed cleanup interrupt releases the persona reservation', async () => {
  const s = setup();
  try {
    s.adapter.failPrompt = true;
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    let interrupts = 0;
    s.adapter.interruptSession = async () => {
      interrupts += 1;
      if (interrupts === 1) {
        await cleanupGate;
        throw new Error('cleanup interrupt failed');
      }
    };

    const launch = s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    await waitFor(() => interrupts === 1);
    const sessionId = s.supervisor.sessions(s.project.id).find(
      (session) => session.status === 'running',
    )!.id;
    assert.equal(await s.supervisor.stopSession(sessionId), true);
    assert.equal(s.supervisor.sessions(s.project.id)[0]?.status, 'stopped');

    releaseCleanup();
    const failed = await launch;
    assert.equal(failed.ok, false);
    if (failed.ok) return;
    assert.equal(failed.code, 'STORE_OFFLINE');
    assert.equal(s.supervisor.liveCount(s.project.id), 0);

    s.adapter.failPrompt = false;
    const retry = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(retry.ok, true, retry.ok ? '' : `${retry.code}: ${retry.message}`);
    assert.equal(s.supervisor.liveCount(s.project.id), 1);
  } finally {
    cleanup(s);
  }
});

test('stopSession never reports success when the vendor interrupt fails', async () => {
  const s = setup();
  try {
    const spawned = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(spawned.ok, true);
    if (!spawned.ok) return;
    s.adapter.failInterrupt = true;
    assert.equal(await s.supervisor.stopSession(spawned.session.id), false);
    assert.equal(s.supervisor.sessions(s.project.id)[0]?.status, 'running');
    s.adapter.failInterrupt = false;
    assert.equal(await s.supervisor.stopSession(spawned.session.id), true);
    assert.equal(s.supervisor.sessions(s.project.id)[0]?.status, 'stopped');
  } finally {
    cleanup(s);
  }
});

test('a stop during sendPrompt does not bind the vendor or report a running spawn', async () => {
  const s = setup();
  try {
    const release = gatePrompt(s.adapter);
    const launch = s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    await waitFor(() => s.registry.sessions.list(s.project.id).length === 1);
    const id = s.registry.sessions.list(s.project.id)[0]!.id;
    assert.equal(await s.supervisor.stopSession(id), true);
    release();

    const result = await launch;
    assert.equal(result.ok, true, result.ok ? '' : result.message);
    if (!result.ok) return;
    assert.equal(result.session.id, id);
    assert.equal(result.session.status, 'stopped');
    assert.equal(s.registry.personas.get(s.devs[0]!)?.lastVendorSessionId, null);
    assert.equal(s.supervisor.liveCount(s.project.id), 0);
  } finally {
    cleanup(s);
  }
});

test('reading summaries reconciles rows whose registry session has already ended', () => {
  const s = setup();
  try {
    const file = join(s.paths.cacheRoot, s.project.id, 'sessions.jsonl');
    mkdirSync(join(s.paths.cacheRoot, s.project.id), { recursive: true });
    const staleId = s.registry.sessions.append({
      projectId: s.project.id, worktreeId: s.worktreeIds[1]!, personaId: s.devs[0]!,
      vendor: 'opencode', startedAt: 'now', createdBinding: false,
    });
    const liveId = s.registry.sessions.append({
      projectId: s.project.id, worktreeId: s.worktreeIds[2]!, personaId: s.devs[1]!,
      vendor: 'opencode', startedAt: 'now', createdBinding: false,
    });
    s.registry.sessions.end(staleId, new Date().toISOString());
    writeFileSync(file, [staleId, liveId].map((id) => JSON.stringify({
      id, projectId: s.project.id, worktreeId: s.worktreeIds[1], personaId: s.devs[0],
      vendor: 'opencode', vendorSessionId: `v-${id}`, pid: process.pid,
      startedAt: 'now', endedAt: null, status: 'running', logFile: '/tmp/log',
    })).join('\n') + '\n');
    const sessions = s.supervisor.sessions(s.project.id);
    assert.equal(sessions.find((x) => x.id === staleId)?.status, 'failed');
    assert.ok(sessions.find((x) => x.id === staleId)?.endedAt);
    assert.equal(sessions.find((x) => x.id === liveId)?.status, 'running');
  } finally {
    cleanup(s);
  }
});

/** Chat uses the persona's home worktree, without the senior dev's seeded task. */
function prepareChatPersona(s: ReturnType<typeof setup>, index = 0): void {
  const personaId = s.devs[index]!;
  writePersona(s.project.storeDir, personaId, {
    ...readPersona(s.project.storeDir, personaId), home_worktree_id: s.worktreeIds[index + 1]!,
  });
  updateTask(s.project.storeDir, `T-${index}`, { status: 'done' });
}

/** A Chat task whose whole-tree lease is live until its session settles. */
function chatTaskWithLease(s: ReturnType<typeof setup>): string {
  const taskId = newId();
  createTask(s.project.storeDir, {
    id: taskId, projectId: s.project.id, title: 'Chat with dev0', scope: ['**/*'],
    assignee: 'dev0', status: 'in_progress', worktreeId: s.worktreeIds[1]!,
    branch: null, createdAt: new Date().toISOString(),
  });
  claimShared(s.project.storeDir, taskId, ['package.json']);
  return taskId;
}

function writeChatSummary(
  s: ReturnType<typeof setup>, id: string, taskId: string, pid: number,
): void {
  const dir = join(s.paths.cacheRoot, s.project.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'sessions.jsonl'), JSON.stringify({
    id, projectId: s.project.id, worktreeId: s.worktreeIds[1], personaId: s.devs[0],
    vendor: 'opencode', vendorSessionId: 'v-chat', pid, startedAt: 'now',
    endedAt: null, status: 'running', logFile: '/tmp/chat', chatTaskId: taskId,
  }) + '\n');
}

/** A Chat task plus another persona's pending work in its home worktree. */
function chatTaskWithPendingWork(s: ReturnType<typeof setup>): { caller: Identity; taskId: string } {
  prepareChatPersona(s);
  const taskId = newId();
  createTask(s.project.storeDir, {
    id: taskId, projectId: s.project.id, title: 'Chat with dev0', scope: ['**/*'],
    assignee: 'dev0', status: 'in_progress', worktreeId: s.worktreeIds[1]!,
    branch: null, createdAt: new Date().toISOString(),
  });
  createTask(s.project.storeDir, {
    id: newId(), projectId: s.project.id, title: 'Other persona work', scope: ['src/**'],
    assignee: 'senior-dev', status: 'in_progress', worktreeId: s.worktreeIds[1]!,
    branch: null, createdAt: new Date().toISOString(),
  });
  claimShared(s.project.storeDir, taskId, ['package.json']);
  return {
    taskId,
    caller: {
      projectId: s.project.id, worktreeId: s.worktreeIds[1]!, markerDir: s.root,
      storeDir: s.project.storeDir, personaId: undefined, role: 'user',
    },
  };
}

test('a hard-stopped session is not reused by the next Chat launch', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const first = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'first');
    assert.equal(first.ok, true, first.ok ? '' : `${first.code}: ${first.message}`);
    if (!first.ok) return;
    assert.equal(await s.supervisor.hardStopSession(first.session.id), true);

    const second = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'second');
    assert.equal(second.ok, true, second.ok ? '' : `${second.code}: ${second.message}`);
    if (!second.ok) return;
    assert.notEqual(second.vendorSessionId, first.vendorSessionId);
    assert.match(s.adapter.prompts.at(-1)!.text, /## User message\nsecond/);
  } finally {
    cleanup(s);
  }
});

test('a user Chat start reuses the supervisor with the todo tool and message in the first prompt', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    writeTodo(s.project.storeDir, s.devs[0]!, 'Doing: the gate.\nDone: tests.\nNext: Chat.', 'dev0');
    const result = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'Please finish the gate.');
    assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`);
    if (!result.ok) return;
    assert.equal(result.session.personaId, s.devs[0]);
    assert.equal(result.session.worktreeId, s.worktreeIds[1]);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!)?.id, s.devs[0]);

    const prompt = s.adapter.prompts[0]!.text;
    assert.match(s.adapter.prompts[0]!.id ?? '', /^msg_/, 'OpenCode prompt ids start with msg_');
    assert.ok(prompt.startsWith('You are Dev 0.\n\n# Shared rules\n'));
    assert.match(prompt, /## Persona todo\nCall `todo` to read your note\./);
    assert.match(prompt, /## User message\nPlease finish the gate\./);
    assert.match(prompt, /## Task \S+: Chat with dev0/);
    assert.match(prompt, /## Scope \(your lease\)\n- \*\*\/\*/);
    assert.match(prompt, /[Cc]all `check_in` first/);
    assert.match(prompt, /Check `inbox` at task start and end\./);
    assert.equal(readTodo(s.project.storeDir, s.devs[0]!), 'Doing: the gate.\nDone: tests.\nNext: Chat.');

    const task = readTasks(s.project.storeDir).find((row) => row.title === 'Chat with dev0');
    assert.ok(task);
    assert.deepEqual(task!.scope, ['**/*']);
    assert.equal(task!.worktreeId, s.worktreeIds[1]);
    assert.deepEqual(uncoveredFiles([task!], ['package.json', 'src/nested/file.ts', 'docs/readme.md']), []);
  } finally {
    cleanup(s);
  }
});

test('Chat reads the real vendor transcript for the persona latest session', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : `${started.code}: ${started.message}`);
    const messages: OpencodeMessage[] = [
      { id: 'msg_1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      { id: 'msg_2', role: 'assistant', parts: [{ type: 'text', text: 'real reply' }] },
    ];
    s.adapter.messages = messages;

    assert.deepEqual(
      await s.supervisor.readChatMessages(s.project.id, s.devs[0]!),
      messages,
    );
  } finally {
    cleanup(s);
  }
});

test('Chat reports thinking only while the vendor session is busy', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : `${started.code}: ${started.message}`);
    if (!started.ok) return;

    s.adapter.status = 'busy';
    assert.deepEqual(await s.supervisor.readChatStatus(s.project.id, s.devs[0]!), {
      sessionId: started.session.id, thinking: true,
    });
    s.adapter.status = 'idle';
    assert.deepEqual(await s.supervisor.readChatStatus(s.project.id, s.devs[0]!), {
      sessionId: started.session.id, thinking: false,
    });
  } finally {
    cleanup(s);
  }
});

test('a restarted Chat stops a busy session only after confirmation and keeps its worktree', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const first = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(first.ok, true, first.ok ? '' : `${first.code}: ${first.message}`);
    if (!first.ok) return;
    const worktreeId = first.session.worktreeId;
    const oldVendor = first.session.vendorSessionId;
    s.adapter.status = 'busy';

    const refused = await s.supervisor.restartForUser(
      s.project.id, s.devs[0]!, 'continue', worktreeId, false,
    );
    assert.equal(refused.ok, false);
    assert.equal(refused.ok ? '' : refused.code, 'NEEDS_CONFIRMATION');
    assert.deepEqual(s.adapter.interrupted, []);

    const restarted = await s.supervisor.restartForUser(
      s.project.id, s.devs[0]!, 'continue as dev0', worktreeId, true,
    );
    assert.equal(restarted.ok, true, restarted.ok ? '' : `${restarted.code}: ${restarted.message}`);
    assert.deepEqual(s.adapter.interrupted, [oldVendor]);
    assert.equal(restarted.ok ? restarted.session.worktreeId : '', worktreeId);
    assert.match(s.adapter.prompts[1]!.text, /## User message\ncontinue as dev0/);
  } finally {
    cleanup(s);
  }
});

test('a stopped Chat releases the worktree binding its session created', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : `${started.code}: ${started.message}`);
    if (!started.ok) return;
    const worktreeId = started.session.worktreeId;
    assert.equal(s.registry.bindings.forWorktree(worktreeId)?.id, s.devs[0]);

    const stopped = await s.supervisor.stopSession(started.session.id);
    assert.equal(stopped, true);
    assert.equal(s.registry.bindings.forWorktree(worktreeId), undefined);
  } finally {
    cleanup(s);
  }
});

test('a stopped session keeps a binding it did not create', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const personaId = s.devs[0]!;
    const worktreeId = s.worktreeIds[1]!;
    s.registry.bindings.bind(personaId, worktreeId);
    const started = await s.supervisor.startForUser(s.project.id, personaId, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : `${started.code}: ${started.message}`);
    if (!started.ok) return;

    const stopped = await s.supervisor.stopSession(started.session.id);
    assert.equal(stopped, true);
    assert.equal(s.registry.bindings.forWorktree(worktreeId)?.id, personaId);
  } finally {
    cleanup(s);
  }
});

test('a stopped session does not release a binding authorized only by an older session', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const personaId = s.devs[0]!;
    const worktreeId = s.worktreeIds[1]!;
    const first = await s.supervisor.startForUser(s.project.id, personaId, 'hello');
    assert.equal(first.ok, true, first.ok ? '' : `${first.code}: ${first.message}`);
    if (!first.ok) return;
    assert.equal(await s.supervisor.stopSession(first.session.id), true);
    assert.equal(s.registry.bindings.forWorktree(worktreeId), undefined);

    s.registry.bindings.bind(personaId, worktreeId);
    const second = await s.supervisor.startForUser(s.project.id, personaId, 'again');
    assert.equal(second.ok, true, second.ok ? '' : `${second.code}: ${second.message}`);
    if (!second.ok) return;
    assert.equal(await s.supervisor.stopSession(second.session.id), true);
    assert.equal(s.registry.bindings.forWorktree(worktreeId)?.id, personaId);
  } finally {
    cleanup(s);
  }
});

test('an overlapping stop is rejected while the first stop is still waiting', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : `${started.code}: ${started.message}`);
    if (!started.ok) return;
    const worktreeId = started.session.worktreeId;

    let releaseInterrupt!: () => void;
    s.adapter.interruptSession = async () => {
      await new Promise<void>((resolve) => { releaseInterrupt = resolve; });
    };
    const first = s.supervisor.stopSession(started.session.id);
    const second = await s.supervisor.stopSession(started.session.id);
    assert.equal(second, false);
    assert.equal(s.registry.bindings.forWorktree(worktreeId)?.id, s.devs[0]);

    releaseInterrupt();
    assert.equal(await first, true);
    assert.equal(s.registry.bindings.forWorktree(worktreeId), undefined);
  } finally {
    cleanup(s);
  }
});

test('each Chat first prompt gets its own msg_ id', async () => {
  async function startInFreshProject(): Promise<string | undefined> {
    const s = setup(2);
    try {
      prepareChatPersona(s);
      const result = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
      assert.equal(result.ok, true, result.ok ? '' : result.message);
      return s.adapter.prompts[0]!.id;
    } finally {
      cleanup(s);
    }
  }

  const ids = [await startInFreshProject(), await startInFreshProject()];
  for (const id of ids) assert.match(id ?? '', /^msg_/);
  assert.equal(new Set(ids).size, 2, 'a fresh first prompt never reuses a vendor message id');
});

test('a user Chat start refuses an occupied worktree and a live persona with typed errors', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    s.registry.bindings.bind(s.caller.personaId!, s.worktreeIds[1]!);
    const blocked = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.code, 'DIRECTORY_BUSY');
    assert.equal(s.adapter.sessions.length, 0, 'no second session was launched');

    // Once the directory is free, a Chat session starts normally.
    s.registry.bindings.release(s.caller.personaId!);
    const first = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(first.ok, true, first.ok ? '' : first.message);
    const live = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'again');
    assert.equal(live.ok, false);
    if (live.ok) return;
    assert.equal(live.code, 'LEASE_OVERLAP', 'the active worktree-wide lease blocks a second start');
    assert.equal(s.adapter.sessions.length, 1);
  } finally {
    cleanup(s);
  }
});

test('a Chat start ignores unfinished work in another worktree', async () => {
  const s = setup(3);
  try {
    prepareChatPersona(s);
    const result = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`);
    if (!result.ok) return;
    assert.equal(result.session.worktreeId, s.worktreeIds[1]);
  } finally {
    cleanup(s);
  }
});

test('a Chat start still refuses pending work in its home worktree', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    createTask(s.project.storeDir, {
      id: newId(), projectId: s.project.id, title: 'Other persona work', scope: ['src/**'],
      assignee: 'senior-dev', status: 'in_progress', worktreeId: s.worktreeIds[1]!,
      branch: null, createdAt: new Date().toISOString(),
    });
    const blocked = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.code, 'LEASE_OVERLAP');
    assert.equal(s.adapter.sessions.length, 0);
  } finally {
    cleanup(s);
  }
});

test('a Chat start still serialises a shared file claimed in another worktree', async () => {
  const s = setup(3);
  try {
    prepareChatPersona(s);
    claimShared(s.project.storeDir, 'T-1', ['package.json']);
    const blocked = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.code, 'LEASE_OVERLAP');
    assert.equal(s.adapter.sessions.length, 0);

    releaseShared(s.project.storeDir, 'T-1');
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : `${started.code}: ${started.message}`);
  } finally {
    cleanup(s);
  }
});

test('a live Chat claims shared files so another worktree cannot start a Chat', async () => {
  const s = setup(3);
  try {
    prepareChatPersona(s, 0);
    prepareChatPersona(s, 1);
    const first = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(first.ok, true, first.ok ? '' : `${first.code}: ${first.message}`);
    if (!first.ok) return;
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), first.session.chatTaskId);

    const second = await s.supervisor.startForUser(s.project.id, s.devs[1]!, 'hello');
    assert.equal(second.ok, false);
    if (second.ok) return;
    assert.equal(second.code, 'LEASE_OVERLAP');
    assert.match(second.message, /package\.json/);
    assert.equal(s.adapter.sessions.length, 1, 'the second Chat never launched');
  } finally {
    cleanup(s);
  }
});

test('rejecting an over-cap Chat releases the lease it created', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'),
      notifier: (message) => { s.notices.push(message); },
      timers: s.timers, spawnCap: 0,
    });
    const capped = await supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(capped.ok, false);
    if (capped.ok) return;
    const chatTask = readTasks(s.project.storeDir).find((task) => task.title === 'Chat with dev0');
    assert.ok(chatTask);
    await supervisor.approve(capped.approvalId!, 'rejected');
    assert.equal(readTasks(s.project.storeDir).find((task) => task.id === chatTask!.id)?.status, 'done');
    const leaseJournal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(leaseJournal, new RegExp(`"type":"shared_release","taskId":"${chatTask!.id}"`));
    assert.equal(s.adapter.sessions.length, 0);
  } finally {
    cleanup(s);
  }
});

test('a pending spawn approval for another task cannot own a new Chat', async () => {
  const s = setup(3);
  try {
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'), notifier: () => {}, timers: s.timers, spawnCap: 0,
    });
    const input = { persona_id: s.devs[1]!, task_id: 'T-1' };
    const other = await supervisor.requestSession(s.caller, input);
    assert.ok(!other.ok && other.approvalId);
    assert.deepEqual(await supervisor.requestSession(s.caller, input), other);
    prepareChatPersona(s);
    updateTask(s.project.storeDir, 'T-1', { status: 'done' });

    const chat = await supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.ok(!chat.ok && chat.approvalId);
    assert.notEqual(chat.approvalId, other.approvalId);
    const { approval } = await supervisor.approve(chat.approvalId, 'rejected');
    const task = readTasks(s.project.storeDir).find((row) => row.title === 'Chat with dev0');
    assert.ok(task);
    assert.equal(approval.payload?.task_id, task.id);
    assert.equal(task.status, 'done');
    assert.equal(supervisor.approvals().find((row) => row.id === other.approvalId)?.status, 'pending');
  } finally {
    cleanup(s);
  }
});

test('a user Chat start over the cap stays a typed approval and resumes for the user', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'),
      notifier: (message) => { s.notices.push(message); },
      timers: s.timers, spawnCap: 0,
    });
    const capped = await supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(capped.ok, false);
    if (capped.ok) return;
    assert.equal(capped.code, 'CAP_REACHED');
    assert.equal(capped.pending, true, 'a user Chat is pending delivery, not an error');
    assert.ok(capped.approvalId);
    assert.match(capped.message, /awaiting approval/i);
    assert.equal(s.adapter.sessions.length, 0);

    const approved = await supervisor.approve(capped.approvalId!, 'approved', 'user');
    assert.ok(approved.spawn, 'approval resumes the spawn');
    assert.equal(approved.spawn.ok, true, approved.spawn.ok ? '' : approved.spawn.message);
    assert.equal(s.adapter.prompts[0]?.text.includes('## User message\nhello'), true);
  } finally {
    cleanup(s);
  }
});

test('rejecting a user-authorized pending_work approval releases the Chat lease', async () => {
  const s = setup(2);
  try {
    const { caller, taskId } = chatTaskWithPendingWork(s);
    const blocked = await s.supervisor.requestSession(caller, {
      persona_id: s.devs[0]!, task_id: taskId, worktree_id: s.worktreeIds[1]!,
      user_message: 'hello',
    }, { userAuthorized: true });
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.code, 'NEEDS_CONFIRMATION');
    assert.ok(blocked.approvalId);
    assert.equal(readTasks(s.project.storeDir).find((task) => task.id === taskId)?.status, 'in_progress');
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), taskId);

    const resolved = await s.supervisor.approve(blocked.approvalId!, 'rejected', 'user');
    assert.equal(resolved.approval.status, 'rejected');
    assert.equal(resolved.spawn, undefined);
    assert.equal(readTasks(s.project.storeDir).find((task) => task.id === taskId)?.status, 'done');
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
    const leaseJournal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(leaseJournal, new RegExp(`"type":"shared_release","taskId":"${taskId}"`));
    assert.equal(s.adapter.sessions.length, 0);
  } finally {
    cleanup(s);
  }
});

test('resolving a user-authorized active_worktree conflict releases the Chat lease', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const taskId = newId();
    createTask(s.project.storeDir, {
      id: taskId, projectId: s.project.id, title: 'Chat with dev0', scope: ['**/*'],
      assignee: 'dev0', status: 'in_progress', worktreeId: s.worktreeIds[1]!,
      branch: null, createdAt: new Date().toISOString(),
    });
    claimShared(s.project.storeDir, taskId, ['package.json']);
    s.registry.bindings.bind(s.caller.personaId!, s.worktreeIds[1]!);
    const caller: Identity = {
      ...s.caller, worktreeId: s.worktreeIds[1]!, markerDir: s.root,
    };

    const blocked = await s.supervisor.requestSession(caller, {
      persona_id: s.devs[0]!, task_id: taskId, worktree_id: s.worktreeIds[1]!,
      user_message: 'hello',
    }, { userAuthorized: true });
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.code, 'NEEDS_CONFIRMATION');
    const approval = s.supervisor.approvals().find((row) => row.id === blocked.approvalId);
    assert.equal(approval?.kind, 'active_worktree');
    assert.equal(readTasks(s.project.storeDir).find((task) => task.id === taskId)?.status, 'in_progress');
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), taskId);

    const resolved = await s.supervisor.approve(blocked.approvalId!, 'approved', 'user');
    assert.equal(resolved.approval.status, 'approved');
    assert.equal(resolved.spawn, undefined, 'approval does not override the worktree conflict');
    assert.equal(readTasks(s.project.storeDir).find((task) => task.id === taskId)?.status, 'done');
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
    const leaseJournal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(leaseJournal, new RegExp(`"type":"shared_release","taskId":"${taskId}"`));
    assert.equal(s.adapter.sessions.length, 0);
  } finally {
    cleanup(s);
  }
});

test('approving a user-authorized pending_work approval releases the Chat lease', async () => {
  const s = setup(2);
  try {
    const { caller, taskId } = chatTaskWithPendingWork(s);
    const blocked = await s.supervisor.requestSession(caller, {
      persona_id: s.devs[0]!, task_id: taskId, worktree_id: s.worktreeIds[1]!,
      user_message: 'hello',
    }, { userAuthorized: true });
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.code, 'NEEDS_CONFIRMATION');
    assert.ok(blocked.approvalId);
    assert.equal(readTasks(s.project.storeDir).find((task) => task.id === taskId)?.status, 'in_progress');
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), taskId);

    const resolved = await s.supervisor.approve(blocked.approvalId!, 'approved', 'user');
    assert.equal(resolved.approval.status, 'approved');
    assert.equal(resolved.spawn, undefined);
    assert.equal(readTasks(s.project.storeDir).find((task) => task.id === taskId)?.status, 'done');
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
    const leaseJournal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(leaseJournal, new RegExp(`"type":"shared_release","taskId":"${taskId}"`));
    assert.equal(s.adapter.sessions.length, 0);
  } finally {
    cleanup(s);
  }
});

test('a persona created without a home gets one on its first Chat', async () => {
  const s = setup(2);
  try {
    updateTask(s.project.storeDir, 'T-0', { status: 'done' });
    const researcher = createPersona(
      s.registry, s.project.storeDir, s.project.id, 'researcher', 'Researcher',
    );
    assert.equal(readPersona(s.project.storeDir, researcher).home_worktree_id, null);

    const started = await s.supervisor.startForUser(s.project.id, researcher, 'look into it');
    assert.equal(started.ok, true, started.ok ? '' : `${started.code}: ${started.message}`);
    if (!started.ok) return;
    assert.equal(readPersona(s.project.storeDir, researcher).home_worktree_id,
      started.session.worktreeId);
    assert.equal(s.registry.bindings.forWorktree(started.session.worktreeId)?.id, researcher);
  } finally {
    cleanup(s);
  }
});

test('stopping a Chat session settles its task and lease', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    const task = readTasks(s.project.storeDir).find((row) => row.title === 'Chat with dev0');
    assert.ok(task);
    assert.equal(task!.status, 'in_progress');

    assert.equal(await s.supervisor.stopSession(started.session.id), true);
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === task!.id)?.status, 'done');
    const leaseJournal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(leaseJournal, new RegExp(`"type":"shared_release","taskId":"${task!.id}"`));
  } finally {
    cleanup(s);
  }
});

test('a failed shared release is retried after the Chat task is already done', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.ok(started.ok && started.session.chatTaskId);
    const taskId = started.session.chatTaskId;
    const file = join(s.project.storeDir, 'events', 'leases.jsonl');
    const [sharedFile] = claimShared(s.project.storeDir, taskId, ['package.json']);
    assert.ok(sharedFile);
    renameSync(file, file + '.saved');
    mkdirSync(file);

    await assert.rejects(s.supervisor.stopSession(started.session.id), { code: 'EISDIR' });
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status, 'done');
    const retry = (index: number) => (s.timers.handles[index] as { callback: () => void }).callback();
    retry(0); // The store is still unavailable.
    rmSync(file, { recursive: true });
    renameSync(file + '.saved', file);
    assert.equal(sharedOwners(s.project.storeDir).get(sharedFile), taskId);

    retry(1);
    assert.equal(sharedOwners(s.project.storeDir).has(sharedFile), false);
    assert.equal(s.timers.handles.length, 2);
  } finally {
    cleanup(s);
  }
});

test('a follow-up Chat reacquires the lock, binding and lease before prompting', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    assert.equal(await s.supervisor.sessionIdle(
      s.project.id, s.worktreeIds[1]!, started.vendorSessionId,
    ), true);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!), undefined);
    const promptsBefore = s.adapter.prompts.length;

    assert.equal(await s.supervisor.sendMessage(started.session.id, 'follow up'), true);

    assert.equal(s.adapter.prompts.length, promptsBefore + 1);
    assert.equal(s.adapter.prompts.at(-1)?.text, 'follow up');
    const lock = s.supervisor.locks(s.project.id)
      .find((candidate) => candidate.worktreeId === s.worktreeIds[1]!);
    assert.equal(lock?.holder, s.devs[0]);
    assert.equal(lock?.sessionId, started.session.id);
    assert.ok(lock?.taskId);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!)?.id, s.devs[0]);
    assert.equal(readTasks(s.project.storeDir).find((task) => task.id === lock?.taskId)?.status,
      'in_progress');
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), lock?.taskId);
  } finally {
    cleanup(s);
  }
});

test('an uncertain follow-up delivery keeps its lock, binding and lease', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    await s.supervisor.sessionIdle(s.project.id, s.worktreeIds[1]!, started.vendorSessionId);

    s.adapter.sendPrompt = async () => { throw new Error('response lost'); };
    assert.equal(await s.supervisor.sendMessage(started.session.id, 'follow up'), true);

    const lock = s.supervisor.locks(s.project.id)
      .find((candidate) => candidate.worktreeId === s.worktreeIds[1]!);
    assert.equal(lock?.holder, s.devs[0]);
    assert.equal(lock?.sessionId, started.session.id);
    assert.ok(lock?.taskId);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!)?.id, s.devs[0]);
    assert.equal(readTasks(s.project.storeDir).find((task) => task.id === lock?.taskId)?.status,
      'in_progress');
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), lock?.taskId);
  } finally {
    cleanup(s);
  }
});

test('concurrent follow-ups for one session deliver only one prompt', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    await s.supervisor.sessionIdle(s.project.id, s.worktreeIds[1]!, started.vendorSessionId);
    const promptsBefore = s.adapter.prompts.length;

    const sendPrompt = s.adapter.sendPrompt.bind(s.adapter);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    s.adapter.sendPrompt = async (...args) => {
      entered();
      await gate;
      await sendPrompt(...args);
      s.adapter.status = 'busy';
    };

    const first = s.supervisor.sendMessage(started.session.id, 'one');
    await reached;
    const second = s.supervisor.sendMessage(started.session.id, 'two');
    release();
    assert.equal(await first, true);
    assert.equal(await second, false);
    assert.equal(s.adapter.prompts.length, promptsBefore + 1);
    assert.equal(s.adapter.prompts.at(-1)?.text, 'one');
  } finally {
    cleanup(s);
  }
});

test('a follow-up Chat refuses a session that is not confirmed idle without prompting', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    await s.supervisor.sessionIdle(s.project.id, s.worktreeIds[1]!, started.vendorSessionId);
    const promptsBefore = s.adapter.prompts.length;

    for (const status of ['busy', 'retry', 'unknown'] as const) {
      s.adapter.status = status;
      assert.equal(await s.supervisor.sendMessage(started.session.id, 'follow up'), false, status);
      assert.equal(s.adapter.prompts.length, promptsBefore, status);
      assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!), undefined, status);
    }
  } finally {
    cleanup(s);
  }
});

test('a stop waits for a prompt already in flight and refuses a later follow-up', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    await s.supervisor.sessionIdle(s.project.id, s.worktreeIds[1]!, started.vendorSessionId);

    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let delivering = false;
    s.adapter.sendPrompt = async () => { delivering = true; await pending; };
    const send = s.supervisor.sendMessage(started.session.id, 'follow up');
    await waitFor(() => delivering);

    const stop = s.supervisor.stopSession(started.session.id);
    assert.equal(await s.supervisor.sendMessage(started.session.id, 'late follow up'), false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(s.adapter.interrupted, [], 'the stop waits for the delivery');

    release();
    assert.equal(await send, true);
    assert.equal(await stop, true);
    assert.deepEqual(s.adapter.interrupted, [started.vendorSessionId]);
    assert.equal(s.supervisor.sessions(s.project.id)[0]?.status, 'stopped');
  } finally {
    cleanup(s);
  }
});

test('a stopped session never releases a binding claimed after its own was released', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!)?.id, s.devs[0]);

    assert.equal(await s.supervisor.sessionIdle(
      s.project.id, s.worktreeIds[1]!, started.vendorSessionId,
    ), true);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!), undefined);

    s.registry.bindings.bind(s.devs[0]!, s.worktreeIds[1]!);
    assert.equal(await s.supervisor.stopSession(started.session.id), true);
    assert.equal(s.registry.bindings.forWorktree(s.worktreeIds[1]!)?.id, s.devs[0],
      'the later binding belongs to another lifetime');
  } finally {
    cleanup(s);
  }
});

test('a wake blocked by a shared lease in another worktree retries until it clears', async () => {
  const s = setup(3);
  try {
    rehomePersona(s.registry, s.project.storeDir, s.devs[0]!, s.worktreeIds[0]!);
    const blockerTask = newId();
    createTask(s.project.storeDir, {
      id: blockerTask, projectId: s.project.id, title: 'Blocker', scope: ['src/**'],
      assignee: 'senior-dev', status: 'in_progress', worktreeId: s.worktreeIds[1]!,
      branch: null, createdAt: new Date().toISOString(),
    });
    claimShared(s.project.storeDir, blockerTask, ['package.json']);

    const personas = s.registry.personas.list(s.project.id).map((persona) => ({
      id: persona.id,
      name: persona.name,
      role: persona.role,
      homeWorktreeId: readPersona(s.project.storeDir, persona.id).home_worktree_id,
    }));
    const sender = personas.find((persona) => persona.id === s.caller.personaId);
    assert.ok(sender);
    const mail = await sendMail(s.project.storeDir, {
      id: newId(), from: sender.name, to: ['Dev 0'], subject: 'Blocked wake',
      kind: 'task', action: 'review the gate', body: 'Please review the change.',
    }, { personas, sender });
    buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);
    assert.equal(s.supervisor.pendingWakes(s.project.id).length, 1);

    await s.supervisor.notifyMail(s.project.id, mail.id);
    assert.equal(s.supervisor.queue(s.project.id).length, 1, 'the wake stays queued');
    assert.equal(s.adapter.prompts.length, 0);

    releaseShared(s.project.storeDir, blockerTask);
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
    assert.equal(s.timers.handles.length, 1, 'one queue retry is pending');
    const retry = s.timers.handles.at(-1) as { callback: () => void };
    retry.callback();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(s.supervisor.queue(s.project.id).length, 0);
    assert.equal(s.adapter.prompts.length, 1);
    assert.match(s.adapter.prompts[0]!.text, /new mail in Artinarey/i);
  } finally {
    cleanup(s);
  }
});

test('a failed wake handoff restores the binding it displaced', async () => {
  const s = setup(3);
  try {
    const worktreeId = s.worktreeIds[0]!;
    rehomePersona(s.registry, s.project.storeDir, s.devs[0]!, worktreeId);
    s.registry.bindings.bind(s.devs[1]!, worktreeId);

    const personas = s.registry.personas.list(s.project.id).map((persona) => ({
      id: persona.id,
      name: persona.name,
      role: persona.role,
      homeWorktreeId: readPersona(s.project.storeDir, persona.id).home_worktree_id,
    }));
    const sender = personas.find((persona) => persona.id === s.caller.personaId);
    assert.ok(sender);
    const mail = await sendMail(s.project.storeDir, {
      id: newId(), from: sender.name, to: ['Dev 0'], subject: 'Wake handoff',
      kind: 'task', action: 'review the gate', body: 'Please review the change.',
    }, { personas, sender });
    buildIndex(join(s.paths.cacheRoot, s.project.id, 'index.sqlite'), s.project.storeDir);

    s.adapter.ensureServe = async () => { throw new Error('serve down'); };
    await s.supervisor.notifyMail(s.project.id, mail.id);

    assert.equal(s.supervisor.queue(s.project.id).length, 1, 'the wake stays queued');
    assert.equal(s.registry.bindings.forWorktree(worktreeId)?.id, s.devs[1]!,
      'the displaced binding comes back');
    assert.equal(s.supervisor.sessions(s.project.id).filter((row) => row.status === 'running').length, 0);
  } finally {
    cleanup(s);
  }
});

test('a confirmed stop frees the held persona even when the task journal is unavailable', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    s.adapter.failPrompt = true;
    s.adapter.failInterrupt = true;
    const failed = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(failed.ok, false);
    const running = s.supervisor.sessions(s.project.id).find((row) => row.status === 'running');
    assert.ok(running);
    const file = join(s.project.storeDir, 'events', 'tasks.jsonl');
    renameSync(file, file + '.saved');
    mkdirSync(file);

    s.adapter.failInterrupt = false;
    await assert.rejects(s.supervisor.stopSession(running.id), { code: 'EISDIR' });
    assert.equal(s.supervisor.sessions(s.project.id)[0]?.status, 'stopped');
    rmSync(file, { recursive: true });
    renameSync(file + '.saved', file);
    (s.timers.handles[0] as { callback: () => void }).callback();

    s.adapter.failPrompt = false;
    const retry = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'again');
    assert.ok(retry.ok, retry.message);
  } finally {
    cleanup(s);
  }
});

test('an unconfirmed first-prompt cleanup keeps the Chat lease until a confirmed stop', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    s.adapter.failPrompt = true;
    s.adapter.failInterrupt = true;
    const failed = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(failed.ok, false);
    const task = readTasks(s.project.storeDir).find((row) => row.title === 'Chat with dev0');
    assert.ok(task);
    assert.equal(task!.status, 'in_progress');
    const leaseJournal = join(s.project.storeDir, 'events', 'leases.jsonl');
    assert.equal(readFileSync(leaseJournal, 'utf8').includes('"type":"shared_release"'), false,
      'no release while the vendor may still run');

    s.adapter.failInterrupt = false;
    const running = s.supervisor.sessions(s.project.id).find((row) => row.status === 'running');
    assert.ok(running);
    assert.equal(await s.supervisor.stopSession(running!.id), true);
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === task!.id)?.status, 'done');
    assert.match(readFileSync(leaseJournal, 'utf8'),
      new RegExp(`"type":"shared_release","taskId":"${task!.id}"`));
  } finally {
    cleanup(s);
  }
});

test('a failed Chat lease claim rolls back the task and launches nothing', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'),
      notifier: (message) => { s.notices.push(message); },
      timers: s.timers,
      claimShared: () => { throw new Error('claim rejected'); },
    });
    const blocked = await supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.code, 'LEASE_OVERLAP');
    const task = readTasks(s.project.storeDir).find((row) => row.title === 'Chat with dev0');
    assert.ok(task);
    assert.equal(task!.status, 'done');
    assert.equal(s.adapter.sessions.length, 0);
  } finally {
    cleanup(s);
  }
});

test('a rejected Chat launch settles its task and keeps the original error', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const tasksFile = join(s.project.storeDir, 'events', 'tasks.jsonl');
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'),
      notifier: (message) => { s.notices.push(message); },
      timers: s.timers,
      claimShared: (storeDir, taskId) => {
        renameSync(tasksFile, `${tasksFile}.saved`);
        mkdirSync(tasksFile);
        return claimShared(storeDir, taskId, ['package.json']);
      },
    });

    await assert.rejects(
      supervisor.startForUser(s.project.id, s.devs[0]!, 'hello'),
      { code: 'EISDIR' },
    );
    assert.equal(s.adapter.sessions.length, 0, 'no vendor session was requested');

    rmSync(tasksFile, { recursive: true, force: true });
    renameSync(`${tasksFile}.saved`, tasksFile);
    const task = readTasks(s.project.storeDir).find((row) => row.title === 'Chat with dev0');
    assert.ok(task);
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), task!.id);
    assert.equal(s.timers.handles.length, 1, 'settlement is queued for retry');

    const retry = s.timers.handles[0] as { callback: () => void };
    retry.callback();
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === task!.id)?.status, 'done');
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
  } finally {
    cleanup(s);
  }
});

test('a rejected Chat approval settles its lease when the audit write fails', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'),
      notifier: (message) => { s.notices.push(message); },
      timers: s.timers, spawnCap: 0,
      claimShared: (storeDir, taskId) => claimShared(storeDir, taskId, ['package.json']),
    });
    const capped = await supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(capped.ok, false);
    if (capped.ok) return;
    assert.ok(capped.approvalId);
    const taskId = readTasks(s.project.storeDir)
      .find((row) => row.title === 'Chat with dev0')?.id;
    assert.ok(taskId);

    const auditFile = join(s.project.storeDir, 'events', 'audit.jsonl');
    rmSync(auditFile, { force: true });
    mkdirSync(auditFile, { recursive: true });
    await assert.rejects(
      supervisor.approve(capped.approvalId!, 'rejected', 'user'),
      { code: 'EISDIR' },
    );
    const approval = supervisor.approvals().find((row) => row.id === capped.approvalId);
    assert.equal(approval?.status, 'rejected', 'the decision was committed');
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status, 'done');
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
    const leaseJournal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(leaseJournal, new RegExp(`"type":"shared_release","taskId":"${taskId}"`));
  } finally {
    cleanup(s);
  }
});

test('an approval that fails before commit stays retryable', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'),
      notifier: (message) => { s.notices.push(message); },
      timers: s.timers, spawnCap: 0,
      claimShared: (storeDir, taskId) => claimShared(storeDir, taskId, ['package.json']),
    });
    const capped = await supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(capped.ok, false);
    if (capped.ok) return;
    assert.ok(capped.approvalId);
    const taskId = readTasks(s.project.storeDir)
      .find((row) => row.title === 'Chat with dev0')?.id;
    assert.ok(taskId);

    const approvalsFile = join(s.project.storeDir, 'events', 'approvals.jsonl');
    const saved = `${approvalsFile}.saved`;
    renameSync(approvalsFile, saved);
    mkdirSync(approvalsFile);
    await assert.rejects(
      supervisor.approve(capped.approvalId!, 'rejected', 'user'),
      { code: 'EISDIR' },
    );
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status, 'in_progress');

    rmSync(approvalsFile, { recursive: true, force: true });
    renameSync(saved, approvalsFile);
    const resolved = await supervisor.approve(capped.approvalId!, 'rejected', 'user');
    assert.equal(resolved.approval.status, 'rejected');
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status, 'done');
  } finally {
    cleanup(s);
  }
});

test('a failed approval resume settles the Chat lease when the approving worktree is gone', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'),
      notifier: (message) => { s.notices.push(message); },
      timers: s.timers, spawnCap: 0,
    });
    const capped = await supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(capped.ok, false);
    if (capped.ok) return;
    assert.ok(capped.approvalId);
    const task = readTasks(s.project.storeDir).find((row) => row.title === 'Chat with dev0');
    assert.ok(task);
    s.registry.worktrees.delete(s.worktreeIds[1]!);

    const resumed = await supervisor.approve(capped.approvalId!, 'approved', 'user');
    assert.ok(resumed.spawn);
    assert.equal(resumed.spawn!.ok, false);
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === task!.id)?.status, 'done');
    const leaseJournal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(leaseJournal, new RegExp(`"type":"shared_release","taskId":"${task!.id}"`));
  } finally {
    cleanup(s);
  }
});

test('a failed resumed Chat launch settles its lease without a replacement approval', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'),
      notifier: (message) => { s.notices.push(message); },
      timers: s.timers, spawnCap: 0,
    });
    const capped = await supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(capped.ok, false);
    if (capped.ok) return;
    assert.ok(capped.approvalId);
    const task = readTasks(s.project.storeDir).find((row) => row.title === 'Chat with dev0');
    assert.ok(task);
    s.registry.personas.delete(s.devs[0]!);

    const resumed = await supervisor.approve(capped.approvalId!, 'approved', 'user');
    assert.ok(resumed.spawn);
    assert.equal(resumed.spawn!.ok, false);
    if (resumed.spawn!.ok) return;
    assert.equal(resumed.spawn!.code, 'NOT_FOUND');
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === task!.id)?.status, 'done');
    assert.equal(resumed.spawn!.approvalId, undefined, 'no replacement approval owns the task');
  } finally {
    cleanup(s);
  }
});

test('terminal Chat retries read project state once per reconciliation pass', () => {
  const s = setup(2);
  try {
    let reads = 0;
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'), notifier: () => {}, timers: s.timers,
      readChatState: (storeDir, summaryFile) => {
        reads++;
        return readChatSettlementState(storeDir, summaryFile);
      },
    });
    const dir = join(s.paths.cacheRoot, s.project.id);
    mkdirSync(dir, { recursive: true });
    const rows = Array.from({ length: 20 }, (_, index) => JSON.stringify({
      id: `terminal-${index}`, projectId: s.project.id, worktreeId: s.worktreeIds[1],
      personaId: s.devs[0], vendor: 'opencode', vendorSessionId: `v-${index}`,
      pid: process.pid, startedAt: 'now', endedAt: 'now', status: 'failed',
      logFile: '/tmp/log', chatTaskId: `missing-${index}`,
    }));
    writeFileSync(join(dir, 'sessions.jsonl'), `${rows.join('\n')}\n`);

    supervisor.sessions(s.project.id);
    assert.equal(reads, 1, 'reconciliation reads each journal once, not once per terminal row');
  } finally {
    cleanup(s);
  }
});

test('duplicate terminal rows settle a Chat lease once', () => {
  const s = setup();
  try {
    const taskId = chatTaskWithLease(s);
    const dir = join(s.paths.cacheRoot, s.project.id);
    mkdirSync(dir, { recursive: true });
    const rows = ['first', 'second'].map((name) => JSON.stringify({
      id: name, projectId: s.project.id, worktreeId: s.worktreeIds[1],
      personaId: s.devs[0], vendor: 'opencode', vendorSessionId: `v-${name}`,
      pid: process.pid, startedAt: 'now', endedAt: 'now', status: 'failed',
      logFile: '/tmp/log', chatTaskId: taskId,
    }));
    writeFileSync(join(dir, 'sessions.jsonl'), `${rows.join('\n')}\n`);

    s.supervisor.sessions(s.project.id);
    const tasks = readFileSync(join(s.project.storeDir, 'events', 'tasks.jsonl'), 'utf8')
      .split('\n').filter((line) => line.includes(`"taskId":"${taskId}"`)
        && line.includes('"status":"done"'));
    assert.equal(tasks.length, 1);
    const releases = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8')
      .split('\n').filter((line) => line.includes('"type":"shared_release"')
        && line.includes(taskId));
    assert.equal(releases.length, 1);
  } finally {
    cleanup(s);
  }
});

test('startup settles a resolved Chat approval with no session summary', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'),
      notifier: (message) => { s.notices.push(message); },
      timers: s.timers, spawnCap: 0,
      claimShared: (storeDir, taskId) => claimShared(storeDir, taskId, ['package.json']),
    });
    const capped = await supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(capped.ok, false);
    if (capped.ok) return;
    assert.ok(capped.approvalId);
    resolveApproval(s.project.storeDir, capped.approvalId!, 'rejected', 'user');
    const taskId = readTasks(s.project.storeDir)
      .find((row) => row.title === 'Chat with dev0')?.id;
    assert.ok(taskId);
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), taskId);

    const restarted = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'), timers: fakeTimers(),
    });
    restarted.adopt();
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status, 'done');
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
  } finally {
    cleanup(s);
  }
});

test('startup ignores resolved approvals without a user-authorized Chat task', async () => {
  const s = setup(2);
  try {
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'), notifier: () => {}, timers: s.timers, spawnCap: 0,
    });
    const capped = await supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(capped.ok, false);
    if (capped.ok) return;
    assert.ok(capped.approvalId);
    resolveApproval(s.project.storeDir, capped.approvalId!, 'rejected', 'user');

    const restarted = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'), timers: fakeTimers(),
    });
    restarted.adopt();
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === 'T-0')?.status,
      'in_progress');
  } finally {
    cleanup(s);
  }
});

test('startup approval recovery keeps a running Chat task open', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const supervisor = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'),
      notifier: (message) => { s.notices.push(message); },
      timers: s.timers, spawnCap: 0,
      claimShared: (storeDir, taskId) => claimShared(storeDir, taskId, ['package.json']),
    });
    const capped = await supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(capped.ok, false);
    if (capped.ok) return;
    assert.ok(capped.approvalId);
    resolveApproval(s.project.storeDir, capped.approvalId!, 'approved', 'user');
    const taskId = readTasks(s.project.storeDir)
      .find((row) => row.title === 'Chat with dev0')?.id;
    assert.ok(taskId);
    writeChatSummary(s, newId(), taskId, process.pid);

    const restarted = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'), timers: fakeTimers(),
    });
    restarted.adopt();
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status,
      'in_progress');
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), taskId);
  } finally {
    cleanup(s);
  }
});

test('adoption isolates an unreadable Chat journal and continues to other projects', () => {
  const s = setup();
  try {
    const firstTaskId = chatTaskWithLease(s);
    mkdirSync(join(s.paths.cacheRoot, s.project.id), { recursive: true });
    writeFileSync(join(s.paths.cacheRoot, s.project.id, 'sessions.jsonl'), JSON.stringify({
      id: newId(), projectId: s.project.id, worktreeId: s.worktreeIds[1],
      personaId: s.devs[0], vendor: 'opencode', vendorSessionId: 'v-first',
      pid: 99999999, startedAt: 'now', endedAt: 'now', status: 'failed',
      logFile: '/tmp/log', chatTaskId: firstTaskId,
    }) + '\n');
    const tasksFile = join(s.project.storeDir, 'events', 'tasks.jsonl');
    renameSync(tasksFile, `${tasksFile}.saved`);
    mkdirSync(tasksFile);

    const other = s.registry.projects.create({
      name: 'Other', repoCommonDir: '/r/.git', storeDir: join(s.root, 'other-store'),
    });
    mkdirSync(other.storeDir, { recursive: true });
    const otherTaskId = newId();
    createTask(other.storeDir, {
      id: otherTaskId, projectId: other.id, title: 'Chat with dev0', scope: ['**/*'],
      assignee: 'dev0', status: 'in_progress', worktreeId: newId(), branch: null,
      createdAt: new Date().toISOString(),
    });
    claimShared(other.storeDir, otherTaskId, ['package.json']);
    mkdirSync(join(s.paths.cacheRoot, other.id), { recursive: true });
    writeFileSync(join(s.paths.cacheRoot, other.id, 'sessions.jsonl'), JSON.stringify({
      id: newId(), projectId: other.id, worktreeId: newId(), personaId: s.devs[0],
      vendor: 'opencode', vendorSessionId: 'v-other', pid: 99999999,
      startedAt: 'now', endedAt: 'now', status: 'failed', logFile: '/tmp/log',
      chatTaskId: otherTaskId,
    }) + '\n');

    assert.doesNotThrow(() => s.supervisor.adopt());
    assert.equal(readTasks(other.storeDir).find((row) => row.id === otherTaskId)?.status, 'done');
    assert.equal(sharedOwners(other.storeDir).has('package.json'), false);
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), firstTaskId);
    assert.equal(s.timers.handles.length, 1, 'the failed project is queued for retry');

    rmSync(tasksFile, { recursive: true });
    renameSync(`${tasksFile}.saved`, tasksFile);
    const retry = s.timers.handles[0] as { callback: () => void };
    retry.callback();
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === firstTaskId)?.status,
      'done');
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
  } finally {
    cleanup(s);
  }
});

test('adoption settles the Chat task for a dead session', () => {
  const s = setup();
  try {
    const taskId = chatTaskWithLease(s);
    writeChatSummary(s, newId(), taskId, 99999999);
    s.supervisor.adopt();
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status, 'done');
    const journal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(journal, new RegExp(`"type":"shared_release","taskId":"${taskId}"`));
  } finally {
    cleanup(s);
  }
});

test('a failed Chat settlement is retried after restart from its terminal summary', () => {
  const s = setup();
  try {
    const taskId = chatTaskWithLease(s);
    writeChatSummary(s, newId(), taskId, 99999999);
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), taskId);
    const tasksFile = join(s.project.storeDir, 'events', 'tasks.jsonl');
    renameSync(tasksFile, `${tasksFile}.saved`);
    mkdirSync(tasksFile);
    assert.doesNotThrow(() => s.supervisor.adopt(), 'startup isolates the unreadable journal');
    rmSync(tasksFile, { recursive: true });
    renameSync(`${tasksFile}.saved`, tasksFile);

    const restarted = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'), timers: fakeTimers(),
    });
    restarted.adopt();
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status, 'done');
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
    const journal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(journal, new RegExp(`"type":"shared_release","taskId":"${taskId}"`));
  } finally {
    cleanup(s);
  }
});

test('summary reconciliation settles the Chat task for an ended session', () => {
  const s = setup();
  try {
    const taskId = chatTaskWithLease(s);
    const id = s.registry.sessions.append({
      projectId: s.project.id, worktreeId: s.worktreeIds[1]!, personaId: s.devs[0]!,
      vendor: 'opencode', startedAt: 'now', createdBinding: false,
    });
    s.registry.sessions.end(id, new Date().toISOString());
    writeChatSummary(s, id, taskId, process.pid);
    const sessions = s.supervisor.sessions(s.project.id);
    assert.equal(sessions.find((row) => row.id === id)?.status, 'failed');
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status, 'done');
    const journal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(journal, new RegExp(`"type":"shared_release","taskId":"${taskId}"`));
  } finally {
    cleanup(s);
  }
});

test('a failed reconciliation retries the Chat task after restart', () => {
  const s = setup();
  try {
    const taskId = chatTaskWithLease(s);
    const id = s.registry.sessions.append({
      projectId: s.project.id, worktreeId: s.worktreeIds[1]!, personaId: s.devs[0]!,
      vendor: 'opencode', startedAt: 'now', createdBinding: false,
    });
    s.registry.sessions.end(id, new Date().toISOString());
    writeChatSummary(s, id, taskId, process.pid);
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), taskId);
    const tasksFile = join(s.project.storeDir, 'events', 'tasks.jsonl');
    renameSync(tasksFile, `${tasksFile}.saved`);
    mkdirSync(tasksFile);
    const failed = s.supervisor.sessions(s.project.id);
    assert.equal(failed.find((row) => row.id === id)?.status, 'failed');
    assert.equal(sharedOwners(s.project.storeDir).get('package.json'), taskId);
    assert.equal(s.timers.handles.length, 1, 'the failed settlement is queued for retry');
    rmSync(tasksFile, { recursive: true });
    renameSync(`${tasksFile}.saved`, tasksFile);
    const retry = s.timers.handles[0] as { callback: () => void };
    retry.callback();
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status, 'done');

    const restarted = new SessionSupervisor({
      registry: s.registry, paths: s.paths, adapter: s.adapter,
      rolesDir: join(s.root, 'roles'), timers: fakeTimers(),
    });
    assert.equal(restarted.sessions(s.project.id).find((row) => row.id === id)?.status, 'failed');
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status, 'done');
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
    const journal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(journal, new RegExp(`"type":"shared_release","taskId":"${taskId}"`));
  } finally {
    cleanup(s);
  }
});

test('a settlement retry for an unregistered project keeps its marker and does not reject', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const started = await s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    assert.equal(started.ok, true, started.ok ? '' : started.message);
    if (!started.ok) return;
    const worktreeId = s.worktreeIds[1]!;
    const taskId = s.supervisor.locks(s.project.id)
      .find((lock) => lock.worktreeId === worktreeId)?.taskId;
    assert.ok(taskId);

    const tasksFile = join(s.project.storeDir, 'events', 'tasks.jsonl');
    renameSync(tasksFile, `${tasksFile}.saved`);
    mkdirSync(tasksFile);
    assert.equal(await s.supervisor.sessionIdle(
      s.project.id, worktreeId, started.vendorSessionId,
    ), true);
    rmSync(tasksFile, { recursive: true, force: true });
    renameSync(`${tasksFile}.saved`, tasksFile);
    const pending = s.supervisor.locks(s.project.id)
      .find((lock) => lock.worktreeId === worktreeId)?.pendingSettlement;
    assert.ok(pending, 'the failed settlement is marked for retry');

    const getProject = s.registry.projects.get.bind(s.registry.projects);
    s.registry.projects.get = (id) => id === s.project.id ? undefined : getProject(id);
    const retry = s.timers.handles.at(-1) as { callback: () => void };
    retry.callback();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === taskId)?.status,
      'in_progress', 'the task stays active when its store cannot be resolved');
    assert.ok(s.supervisor.locks(s.project.id)
      .find((lock) => lock.worktreeId === worktreeId)?.pendingSettlement,
    'the marker is kept for a project that is no longer registered');
  } finally {
    cleanup(s);
  }
});

test('an unrelated failed Chat settlement does not interrupt a delivered spawn', async () => {
  const s = setup(2);
  try {
    const staleTaskId = chatTaskWithLease(s);
    const staleId = s.registry.sessions.append({
      projectId: s.project.id, worktreeId: s.worktreeIds[1]!, personaId: s.devs[0]!,
      vendor: 'opencode', startedAt: 'now', createdBinding: false,
    });
    s.registry.sessions.end(staleId, new Date().toISOString());
    writeChatSummary(s, staleId, staleTaskId, process.pid);
    const approvalsFile = join(s.project.storeDir, 'events', 'approvals.jsonl');
    mkdirSync(approvalsFile, { recursive: true });

    const result = await s.supervisor.requestSession(s.caller, {
      persona_id: s.devs[0]!, task_id: 'T-0',
    });
    assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`);
    if (!result.ok) return;
    assert.equal(result.session.status, 'running');
    assert.deepEqual(s.adapter.interrupted, [], 'the delivered vendor was not interrupted');
    assert.equal(s.supervisor.sessions(s.project.id).find((row) => row.id === staleId)?.status,
      'failed');
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === staleTaskId)?.status,
      'in_progress', 'the failed settlement is still pending');
    assert.equal(s.timers.handles.length, 1, 'the failed settlement is queued for retry');

    rmSync(approvalsFile, { recursive: true, force: true });
    const retry = s.timers.handles[0] as { callback: () => void };
    retry.callback();
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === staleTaskId)?.status, 'done');
    assert.equal(sharedOwners(s.project.storeDir).has('package.json'), false);
  } finally {
    cleanup(s);
  }
});

test('a Chat session already stopped after its first prompt settles the task', async () => {
  const s = setup(2);
  try {
    prepareChatPersona(s);
    const release = gatePrompt(s.adapter);
    const launch = s.supervisor.startForUser(s.project.id, s.devs[0]!, 'hello');
    await waitFor(() => s.registry.sessions.list(s.project.id).length === 1);
    const id = s.registry.sessions.list(s.project.id)[0]!.id;
    s.registry.sessions.end(id, new Date().toISOString());
    release();

    const result = await launch;
    assert.equal(result.ok, true, result.ok ? '' : result.message);
    if (!result.ok) return;
    assert.notEqual(result.session.status, 'running');
    const task = readTasks(s.project.storeDir).find((row) => row.title === 'Chat with dev0');
    assert.ok(task);
    assert.equal(readTasks(s.project.storeDir).find((row) => row.id === task!.id)?.status, 'done');
    const journal = readFileSync(join(s.project.storeDir, 'events', 'leases.jsonl'), 'utf8');
    assert.match(journal, new RegExp(`"type":"shared_release","taskId":"${task!.id}"`));
  } finally {
    cleanup(s);
  }
});
