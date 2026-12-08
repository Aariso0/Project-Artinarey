import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  approvalFingerprint, appendSession, buildFirstPrompt, createApproval,
  endSession, fileMode, getAutoApprove, isProcessAlive, pendingApproval, readApprovals,
  readRoleCard, readServeState, readSessions, resolveApproval, riskyReasons, serveStateFile,
  setAutoApprove, writeServeState, type SessionSummary,
} from './session.ts';
import { newId } from './ids.ts';
import { openRegistry } from './registry.ts';

function temp(): string {
  const dir = join(tmpdir(), `artinarey-session-${newId()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('approvals are appended, resolved once, and every flip is audited', () => {
  const root = temp();
  try {
    const store = join(root, 'store');
    const first = createApproval(store, {
      id: 'a1', projectId: 'p', kind: 'spawn_cap', summary: 'cap reached',
    });
    assert.equal(first.status, 'pending');
    assert.equal(readApprovals(store).length, 1);

    const resolved = resolveApproval(store, 'a1', 'approved', 'user');
    assert.equal(resolved.status, 'approved');
    assert.equal(resolved.resolvedBy, 'user');
    assert.equal(readApprovals(store)[0]!.status, 'approved');
    assert.throws(() => resolveApproval(store, 'a1', 'rejected', 'user'), /already approved/);
    assert.throws(() => resolveApproval(store, 'missing', 'approved', 'user'), /unknown approval/);

    const audit = readFileSync(join(store, 'events', 'audit.jsonl'), 'utf8');
    assert.match(audit, /"type":"approval_resolved"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a torn approval line is skipped, not parsed into a phantom approval', () => {
  const root = temp();
  try {
    const store = join(root, 'store');
    mkdirSync(join(store, 'events'), { recursive: true });
    writeFileSync(join(store, 'events', 'approvals.jsonl'),
      `${JSON.stringify({ id: 'a1', projectId: 'p', status: 'pending' })}\n{"id":"bro`);
    assert.equal(readApprovals(store).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('approval fingerprints are canonical and fingerprint lookups ignore legacy records', () => {
  const root = temp();
  try {
    const store = join(root, 'store');
    const input = {
      projectId: 'p', worktreeId: 'wt', action: 'shell',
      resources: ['b.txt', 'a.txt', 'a.txt'], command: 'curl https://example.com',
      sessionId: 's1',
    };
    const fingerprint = approvalFingerprint(input);
    assert.equal(approvalFingerprint({ ...input, resources: ['a.txt', 'b.txt'] }), fingerprint);
    for (const changed of [
      { projectId: 'other' }, { worktreeId: 'other' }, { action: 'edit' },
      { resources: ['a.txt'] }, { command: 'wget https://example.com' }, { sessionId: 's2' },
    ]) {
      assert.notEqual(approvalFingerprint({ ...input, ...changed }), fingerprint);
    }

    createApproval(store, {
      id: 'legacy', projectId: 'p', kind: 'risky_call', worktreeId: 'wt', summary: 'old',
    });
    const match = { projectId: 'p', kind: 'risky_call' as const, worktreeId: 'wt' };
    assert.equal(pendingApproval(store, match)?.id, 'legacy');
    assert.equal(pendingApproval(store, { ...match, fingerprint }), undefined);

    const fresh = createApproval(store, {
      id: 'fresh', projectId: 'p', kind: 'risky_call', worktreeId: 'wt',
      summary: 'new', fingerprint,
    });
    assert.equal(fresh.fingerprint, fingerprint);
    assert.equal(pendingApproval(store, { ...match, fingerprint })?.id, 'fresh');
    assert.equal(pendingApproval(store, { ...match, fingerprint: 'other' }), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('auto-approve is off by default and is stored per worktree', () => {
  const root = temp();
  const registry = openRegistry(join(root, 'registry.sqlite'));
  try {
    assert.equal(getAutoApprove(registry, 'wt1'), false);
    setAutoApprove(registry, 'wt1', true);
    assert.equal(getAutoApprove(registry, 'wt1'), true);
    assert.equal(getAutoApprove(registry, 'wt2'), false);
    setAutoApprove(registry, 'wt1', false);
    assert.equal(getAutoApprove(registry, 'wt1'), false);
  } finally {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the serve state is a 0600 secret and survives a reread', () => {
  const root = temp();
  try {
    const file = serveStateFile(join(root, 'config'));
    assert.equal(readServeState(file), undefined);
    writeServeState(file, { pid: 42, port: 1234, password: 'secret', startedAt: 'now' });
    assert.deepEqual(readServeState(file), {
      pid: 42, port: 1234, password: 'secret', startedAt: 'now',
    });
    assert.equal(fileMode(file), 0o600);
    writeFileSync(file, '{bad');
    assert.equal(readServeState(file), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('session summaries append and end without losing older runs', () => {
  const root = temp();
  try {
    const file = join(root, 'sessions.jsonl');
    const base: SessionSummary = {
      id: 's1', projectId: 'p', worktreeId: 'wt', personaId: 'persona',
      vendor: 'opencode', vendorSessionId: 'vendor-1', pid: process.pid,
      startedAt: 'now', endedAt: null, status: 'running', logFile: '/tmp/log',
    };
    appendSession(file, base);
    appendSession(file, { ...base, id: 's2', vendorSessionId: 'vendor-2' });
    endSession(file, 's1', 'failed', 'later');
    const sessions = readSessions(file);
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0]!.status, 'failed');
    assert.equal(sessions[0]!.endedAt, 'later');
    assert.equal(sessions[1]!.status, 'running');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('liveness accepts the current process and rejects dead or bogus pids', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(99999999), false);
});

test('risky detection names network, global git and outside paths but not local work', () => {
  const wt = join(tmpdir(), 'project', 'worktree');
  assert.deepEqual(riskyReasons('npm test', wt), []);
  assert.deepEqual(riskyReasons('python -m pytest tests/', wt), []);
  assert.match(riskyReasons('curl https://example.com', wt)[0]!, /network/);
  assert.match(riskyReasons('git config --global user.name x', wt)[0]!, /global git/);
  assert.match(riskyReasons('cat /etc/passwd', wt)[0]!, /outside worktree/);
  assert.deepEqual(riskyReasons(`cat ${join(wt, 'src', 'a.ts')}`, wt), []);
});

const committedRoles = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'roles');

function sharedRules(): string {
  return readFileSync(join(committedRoles, 'common.md'), 'utf8').trim();
}

test('the shared rules forbid merging and allow a pushed, proposed branch', () => {
  const common = sharedRules();
  assert.match(common, /Never merge/);
  assert.match(common, /user merges by hand/);
  assert.match(common, /Push only a finished branch/);
  assert.match(common, /open a PR/);
});

test('committed role cards compose shared rules with each identity', () => {
  const roles: Record<string, RegExp[]> = {
    'senior-dev': [
      /senior dev/i, /assign_task/, /request_session/, /one task per persona/i,
      /never merge/i, /do not review/i,
    ],
    developer: [
      /developer/i, /request_scope/, /task_update/, /commit/i, /tester/i,
      /findings/i, /loop passed/i, /never merge/i, /ready_for_review/, /PR/,
    ],
    researcher: [
      /researcher/i, /do not write code/i, /license/i, /decision record/i,
      /recommendation/i, /write it manually/i,
    ],
    tester: [
      /tester/i, /never fix code/i, /severity/i, /expected/i, /actual/i,
      /re-test/i, /findings/i,
    ],
  };
  for (const [role, patterns] of Object.entries(roles)) {
    const card = readRoleCard(committedRoles, role);
    assert.ok(card.startsWith('# '), `${role} must start with a role heading`);
    for (const pattern of patterns) assert.match(card, pattern, `${role} must state ${pattern}`);
    assert.match(card, /## Responsibilities/);
    assert.match(card, /## Rules/);
    assert.match(card, /## Workflow/);
    assert.match(card, /## Output/);
    assert.match(card, /check_in/);
    assert.match(card, /docs\/index\.md/);
    assert.match(card, /Never write an inline comment/i);
    assert.match(card, /do not rewrite existing docs/i);
    assert.match(card, /mark_done/);
    assert.match(card, /request_scope/);
    assert.match(card, /user merges by hand/i);
    assert.match(card, /Mail only when the recipient must act/i);
  }
});

test('the shared rules appear once, after the role card', () => {
  const common = sharedRules();
  assert.ok(common.length > 0);
  for (const role of ['senior-dev', 'developer', 'researcher', 'tester']) {
    const card = readRoleCard(committedRoles, role);
    assert.ok(card.includes(common), `${role} must include common.md`);
    assert.ok(card.indexOf('# Shared rules') > card.indexOf('# '), `${role} must put shared rules after the role`);
  }
});

test('role cards fall back to committed defaults when no override exists', () => {
  const root = temp();
  try {
    const overrides = join(root, 'roles');
    mkdirSync(overrides, { recursive: true });
    for (const role of ['senior-dev', 'developer', 'researcher', 'tester']) {
      const expected = [
        readFileSync(join(committedRoles, `${role}.md`), 'utf8').trim(),
        sharedRules(),
      ].join('\n\n');
      assert.equal(readRoleCard(overrides, role), expected);
      assert.ok(expected.length > 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a role override replaces only the role part and keeps the shared rules', () => {
  const root = temp();
  try {
    const overrides = join(root, 'roles');
    mkdirSync(overrides, { recursive: true });
    const card = join(overrides, 'developer.md');
    writeFileSync(card, 'Local developer instructions.\n');
    assert.equal(
      readRoleCard(overrides, 'developer'),
      `Local developer instructions.\n\n${sharedRules()}`,
    );
    writeFileSync(card, '\n');
    assert.equal(readRoleCard(overrides, 'developer'), sharedRules());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a common override replaces only the shared part and keeps the role', () => {
  const root = temp();
  try {
    const overrides = join(root, 'roles');
    mkdirSync(overrides, { recursive: true });
    writeFileSync(join(overrides, 'common.md'), 'Local shared rules.\n');
    const role = readFileSync(join(committedRoles, 'developer.md'), 'utf8').trim();
    assert.equal(readRoleCard(overrides, 'developer'), `${role}\n\nLocal shared rules.`);
    writeFileSync(join(overrides, 'common.md'), '\n');
    assert.equal(readRoleCard(overrides, 'developer'), role);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unknown role keeps the fallback identity and still gets the shared rules', () => {
  const root = temp();
  try {
    const overrides = join(root, 'roles');
    mkdirSync(overrides, { recursive: true });
    assert.equal(
      readRoleCard(overrides, 'admiral'),
      `You are the admiral.\n\n${sharedRules()}`,
    );
    const prompt = buildFirstPrompt({
      role: 'admiral',
      roleCard: readRoleCard(overrides, 'admiral'),
      handoff: 'Finish the tests.',
      task: { id: 'T-1', title: 'M5', scope: ['src/**', 'docs'], body: 'Build the adapter.' },
    });
    assert.ok(prompt.startsWith('You are the admiral.\n\n'));
    assert.match(prompt, /Finish the tests\./);
    assert.match(prompt, /Task T-1: M5/);
    assert.match(prompt, /- src\/\*\*/);
    assert.match(prompt, /[Cc]all `check_in` first/);
    assert.match(prompt, /Check `inbox` at task start and end\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the first prompt tells the agent to read its todo and keeps the rules', () => {
  const prompt = buildFirstPrompt({
    role: 'developer',
    roleCard: 'You are the project developer.',
    handoff: 'Finish the gate.',
    message: 'Please continue with the gate.',
    task: { id: 'T-9', title: 'Gate', scope: ['src/**'], body: '' },
  });
  assert.ok(prompt.startsWith('You are the project developer.\n\n## Persona todo\n'));
  assert.match(prompt, /Call `todo` to read your note\./);
  assert.ok(prompt.indexOf('## Persona todo') < prompt.indexOf('## User message'));
  assert.ok(prompt.indexOf('## User message') < prompt.indexOf('## Handoff from the previous persona'));
  assert.match(prompt, /## Task T-9: Gate/);
  assert.match(prompt, /## Scope \(your lease\)\n- src\/\*\*/);
  assert.match(prompt, /[Cc]all `check_in` first/);
  assert.match(prompt, /Check `inbox` at task start and end\./);

  const fresh = buildFirstPrompt({
    role: 'developer', roleCard: 'You are the project developer.',
    handoff: '', task: { id: 'T-1', title: 'Start', scope: ['**/*'], body: '' },
  });
  assert.match(fresh, /## Persona todo\nCall `todo` to read your note\./);
});
