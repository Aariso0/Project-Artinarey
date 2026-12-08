import test from 'node:test';
import assert from 'node:assert/strict';
import { PENDING_RECIPIENT_ID, type IndexedMail } from '@artinarey/core';
import { addressedTo, sentBy } from './mail-state.ts';

const a = { id: 'p-a', name: 'developer', role: 'dev' };
const b = { id: 'p-b', name: 'Dev B', role: 'developer' };

function mail(overrides: Partial<IndexedMail>): IndexedMail {
  return {
    id: 'm1',
    thread: 'm1',
    from: 'developer A',
    fromId: 'p-sender',
    to: [],
    toIds: [],
    toRoles: [],
    cc: [],
    ccIds: [],
    ccRoles: [],
    subject: 's',
    kind: 'task',
    worktree: 'wt-1',
    createdAt: '2026-12-03T10:00:00Z',
    file: '/store/mail/m1.md',
    ...overrides,
  };
}

test('addressedTo uses ids for modern mail and does not match by role/name collision', () => {
  const record = mail({ to: [a.name], toIds: [a.id] });
  assert.equal(addressedTo(record, a), true);
  assert.equal(addressedTo(record, b), false);
});

test('a mixed message delivers to its known id without matching the pending slot by name', () => {
  const record = mail({ to: [a.name, 'ghost'], toIds: [a.id, PENDING_RECIPIENT_ID] });
  assert.equal(addressedTo(record, a), true);
  assert.equal(addressedTo(record, b), false, 'a role collision must not claim an id slot');
  assert.equal(addressedTo(record, { id: 'p-ghost', name: 'ghost', role: 'tester' }), false,
    'a pending slot waits for a confirmed persona');
  assert.equal(addressedTo({ ...record, toIds: [a.id, 'p-ghost'] },
    { id: 'p-ghost', name: 'ghost', role: 'tester' }), true);
});

test('sentBy uses fromId for modern mail', () => {
  const record = mail({ from: a.name, fromId: a.id, to: [b.name], toIds: [b.id] });
  assert.equal(sentBy(record, a), true);
  assert.equal(sentBy(record, b), false);
});
