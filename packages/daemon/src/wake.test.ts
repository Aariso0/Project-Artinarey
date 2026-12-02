import test from 'node:test';
import assert from 'node:assert/strict';
import type { IndexedMail } from '@artinarey/core';
import { wakeCandidates, WakeQueue } from './wake.ts';

const devA = { id: 'p-dev-a', name: 'developer A', role: 'developer' };
const tester = { id: 'p-tester', name: 'tester A', role: 'tester' };

function mail(overrides: Partial<IndexedMail> & { id: string; kind: string }): IndexedMail {
  return {
    thread: overrides.id,
    from: 'developer A',
    fromId: devA.id,
    to: [],
    toIds: [],
    toRoles: [],
    cc: [],
    ccIds: [],
    ccRoles: [],
    subject: 'subject',
    worktree: 'wt-1',
    createdAt: '2026-12-03T10:00:00Z',
    file: `/store/mail/${overrides.id}.md`,
    ...overrides,
  };
}

test('only mail that asks for work wakes its recipient', () => {
  const mails = [
    mail({ id: 'm1', kind: 'task', to: [tester.name], toIds: [tester.id] }),
    mail({ id: 'm2', kind: 'question', to: [tester.name], toIds: [tester.id] }),
    mail({ id: 'm3', kind: 'blocker', to: [tester.name], toIds: [tester.id] }),
    mail({ id: 'm4', kind: 'status', to: [tester.name], toIds: [tester.id] }),
    mail({ id: 'm5', kind: 'decision', to: [tester.name], toIds: [tester.id] }),
    mail({ id: 'm6', kind: 'note', to: [tester.name], toIds: [tester.id] }),
    mail({ id: 'm7', kind: 'receipt', to: [tester.name], toIds: [tester.id] }),
  ];
  const candidates = wakeCandidates(mails, [tester], () => new Set());
  assert.deepEqual(candidates.map((candidate) => candidate.mailId), ['m1', 'm2', 'm3']);
  assert.equal(candidates[0]?.worktreeId, 'wt-1');
});

test('a cc recipient wakes and a read mail does not', () => {
  const mails = [
    mail({ id: 'm1', kind: 'task', cc: [tester.name], ccIds: [tester.id] }),
    mail({ id: 'm2', kind: 'task', to: [tester.name], toIds: [tester.id] }),
  ];
  const candidates = wakeCandidates(mails, [tester], (persona) =>
    (persona.id === tester.id ? new Set(['m2']) : new Set()));
  assert.deepEqual(candidates.map((candidate) => candidate.mailId), ['m1']);
});

test('a persona never wakes on its own mail', () => {
  const mails = [mail({
    id: 'm1', kind: 'task', from: tester.name, fromId: tester.id,
    to: [tester.name], toIds: [tester.id],
  })];
  assert.deepEqual(wakeCandidates(mails, [tester], () => new Set()), []);
});

test('the queue keeps one entry per persona and worktree, in mail order', () => {
  const queue = new WakeQueue();
  queue.enqueue({
    projectId: 'p1', worktreeId: 'wt-1', personaId: 'a', mailId: 'm1',
    createdAt: '2026-12-03T10:00:00Z',
  });
  queue.enqueue({
    projectId: 'p1', worktreeId: 'wt-1', personaId: 'b', mailId: 'm2',
    createdAt: '2026-12-03T10:01:00Z',
  });
  queue.enqueue({
    projectId: 'p1', worktreeId: 'wt-1', personaId: 'a', mailId: 'm3',
    createdAt: '2026-12-03T10:02:00Z',
  });
  const entries = queue.forWorktree('wt-1');
  assert.equal(entries.length, 2, 'a second mail updates the waiting entry');
  assert.deepEqual(entries.map((entry) => entry.personaId), ['a', 'b']);
  assert.equal(entries[0]?.mailId, 'm3', 'the newest mail wins for a waiting persona');
});

test('the user can move and cancel queue entries', () => {
  const queue = new WakeQueue();
  const first = queue.enqueue({
    projectId: 'p1', worktreeId: 'wt-1', personaId: 'a', mailId: 'm1',
    createdAt: '2026-12-03T10:00:00Z',
  });
  queue.enqueue({
    projectId: 'p1', worktreeId: 'wt-1', personaId: 'b', mailId: 'm2',
    createdAt: '2026-12-03T10:01:00Z',
  });
  assert.equal(queue.move(first.id, 1), true);
  assert.deepEqual(queue.forWorktree('wt-1').map((entry) => entry.personaId), ['b', 'a']);
  assert.equal(queue.remove(first.id), true);
  assert.equal(queue.forWorktree('wt-1').length, 1);
  assert.equal(queue.remove('missing'), false);
});

test('a move stays inside its project and keeps the other projects in order', () => {
  const queue = new WakeQueue();
  const first = queue.enqueue({
    projectId: 'p1', worktreeId: 'wt-1', personaId: 'a', mailId: 'm1',
    createdAt: '2026-12-03T10:00:00Z',
  });
  queue.enqueue({
    projectId: 'p1', worktreeId: 'wt-1', personaId: 'b', mailId: 'm2',
    createdAt: '2026-12-03T10:01:00Z',
  });
  queue.enqueue({
    projectId: 'p2', worktreeId: 'wt-2', personaId: 'c', mailId: 'm3',
    createdAt: '2026-12-03T10:02:00Z',
  });
  assert.equal(queue.moveWithin('p1', first.id, 1), true);
  assert.deepEqual(queue.forProject('p1').map((entry) => entry.personaId), ['b', 'a']);
  assert.deepEqual(queue.forProject('p2').map((entry) => entry.personaId), ['c']);
  assert.equal(queue.moveWithin('p2', first.id, 0), false);
  assert.equal(queue.removeWithin('p2', 'missing'), false);
  assert.equal(queue.removeWithin('p1', first.id), true);
  assert.deepEqual(queue.forProject('p1').map((entry) => entry.personaId), ['b']);
});


test('wake queue ids stay unique after removal', () => {
  const queue = new WakeQueue();
  const first = queue.enqueue({
    projectId: 'p1', worktreeId: 'wt-1', personaId: 'a', mailId: 'm1',
    createdAt: '2026-12-03T10:00:00Z',
  });
  queue.enqueue({
    projectId: 'p1', worktreeId: 'wt-2', personaId: 'a', mailId: 'm2',
    createdAt: '2026-12-03T10:01:00Z',
  });
  assert.equal(queue.remove(first.id), true);
  const third = queue.enqueue({
    projectId: 'p1', worktreeId: 'wt-3', personaId: 'a', mailId: 'm3',
    createdAt: '2026-12-03T10:02:00Z',
  });
  const ids = queue.forProject('p1').map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length, 'ids must be unique');
  assert.notEqual(third.id, first.id);
  assert.equal(queue.remove(third.id), true);
  assert.equal(queue.forWorktree('wt-2').length, 1, 'other wake is untouched');
});
