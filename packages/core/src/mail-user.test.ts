import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newId } from './ids.ts';
import {
  deleteMail, editMail, findMailFile, readMail, resolvePendingMail, setMailRead,
} from './mail-user.ts';
import { pendingRecipients, sendMail, type MailContext } from './mail.ts';

const sender = { id: 'p-dev', name: 'developer A', role: 'developer', homeWorktreeId: 'wt-1' };
const recipient = { id: 'p-test', name: 'tester A', role: 'tester', homeWorktreeId: 'wt-1' };

function context(): MailContext {
  return { personas: [sender, recipient], sender };
}

function store(): string {
  const dir = join(tmpdir(), `artinarey-mail-user-${newId()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function seed(storeDir: string, id = newId()): Promise<string> {
  const record = await sendMail(storeDir, {
    id, from: 'developer A', to: ['tester A'], subject: 'Review the gate', kind: 'task',
    action: 'review the gate', body: 'The first body.',
  }, context());
  return record.id;
}

test('the user edits a mail in place and the audit names the change', async () => {
  const storeDir = store();
  const id = await seed(storeDir);
  const updated = editMail(storeDir, id, { subject: 'Review the gate again', body: 'The second body.' });
  assert.equal(updated.subject, 'Review the gate again');
  assert.equal(updated.body, 'The second body.');
  assert.equal(readMail(storeDir, id).body, 'The second body.');
  const audit = readFileSync(join(storeDir, 'events', 'audit.jsonl'), 'utf8');
  assert.match(audit, /"type":"mail_edited"/);
  assert.match(audit, new RegExp(id));
});

test('an empty subject or body is refused', async () => {
  const storeDir = store();
  const id = await seed(storeDir);
  assert.throws(() => editMail(storeDir, id, { subject: '  ' }),
    (err: unknown) => err instanceof Error && /subject/.test(err.message));
  assert.throws(() => editMail(storeDir, id, { body: '' }),
    (err: unknown) => err instanceof Error && /body/.test(err.message));
});

test('the user deletes a mail and the audit keeps the id', async () => {
  const storeDir = store();
  const id = await seed(storeDir);
  deleteMail(storeDir, id);
  assert.equal(findMailFile(storeDir, id), undefined);
  assert.equal(existsSync(join(storeDir, 'events', 'audit.jsonl')), true);
  const audit = readFileSync(join(storeDir, 'events', 'audit.jsonl'), 'utf8');
  assert.match(audit, /"type":"mail_deleted"/);
  assert.match(audit, new RegExp(id));
});

test('read state moves in both directions', async () => {
  const storeDir = store();
  const id = await seed(storeDir);
  setMailRead(storeDir, recipient.id, id, true);
  setMailRead(storeDir, recipient.id, id, false);
  const audit = readFileSync(join(storeDir, 'events', 'audit.jsonl'), 'utf8');
  assert.match(audit, /"type":"mail_read"/);
  assert.match(audit, /"type":"mail_unread"/);
});

test('creating a persona resolves a pending address to its id', async () => {
  const storeDir = store();
  const record = await sendMail(storeDir, {
    from: 'developer A', to: ['ghost', 'tester A'], subject: 'Review the gate',
    kind: 'task', action: 'review', body: 'The first body.',
  }, context());
  assert.deepEqual(pendingRecipients(record.to, record.to_ids), ['ghost']);

  const resolved = resolvePendingMail(storeDir, { id: 'p-new', name: 'ghost', role: 'tester' });
  assert.deepEqual(resolved, [record.id]);
  const updated = readMail(storeDir, record.id);
  assert.deepEqual(updated.to, ['ghost', 'tester A']);
  assert.deepEqual(updated.to_ids, ['p-new', recipient.id]);
  assert.deepEqual(pendingRecipients(updated.to, updated.to_ids), []);
  assert.deepEqual(resolvePendingMail(storeDir, { id: 'p-new', name: 'ghost', role: 'tester' }), []);
});

test('an unknown mail is a typed error', () => {
  const storeDir = store();
  assert.throws(() => deleteMail(storeDir, 'missing'),
    (err: unknown) => err instanceof Error && /unknown mail/.test(err.message));
  assert.throws(() => setMailRead(storeDir, recipient.id, 'missing', true),
    (err: unknown) => err instanceof Error && /unknown mail/.test(err.message));
});
