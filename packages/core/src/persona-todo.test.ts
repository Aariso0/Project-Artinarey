import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { newId } from './ids.ts';
import { personaTodoFile, readTodo, writeTodo } from './persona-todo.ts';

function temp(): string {
  const root = join(tmpdir(), `artinarey-todo-${newId()}`);
  mkdirSync(root, { recursive: true });
  return root;
}

test('a todo note is written atomically, read back and audited with its source role', () => {
  const root = temp();
  try {
    const file = personaTodoFile(root, 'persona-1');
    assert.equal(readTodo(root, 'persona-1'), '');
    writeTodo(root, 'persona-1', 'Doing: the gate.\nDone: tests.\nNext: Chat.', 'developer');
    assert.equal(readTodo(root, 'persona-1'), 'Doing: the gate.\nDone: tests.\nNext: Chat.');
    assert.equal(statSync(file).mode & 0o777, 0o644);
    assert.ok(readFileSync(file, 'utf8').endsWith('\n'));
    assert.equal(readdirSync(join(root, 'personas', 'persona-1')).some((name) => name.includes('.tmp-')), false);

    const audit = readFileSync(join(root, 'events', 'audit.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(audit[0], {
      type: 'todo_updated', persona_id: 'persona-1', from: 'developer',
      bytes: Buffer.byteLength('Doing: the gate.\nDone: tests.\nNext: Chat.'),
      created_at: audit[0]!.created_at,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a todo note refuses empty, oversized and secret-shaped bodies without writing', () => {
  const root = temp();
  try {
    for (const body of ['', '   \n', 'x'.repeat(8 * 1024 + 1), 'API_KEY=abc123',
      '-----BEGIN RSA PRIVATE KEY-----']) {
      assert.throws(() => writeTodo(root, 'persona-1', body, 'developer'), /todo|update_todo|secret/i);
    }
    assert.equal(existsSync(personaTodoFile(root, 'persona-1')), false);
    assert.equal(existsSync(join(root, 'events', 'audit.jsonl')), false);
    writeTodo(root, 'persona-1', 'x'.repeat(8 * 1024), 'developer');
    assert.equal(readTodo(root, 'persona-1').length, 8 * 1024);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a todo write that fails after replacing the note restores the previous note', () => {
  const root = temp();
  try {
    writeTodo(root, 'persona-1', 'Doing: the earlier note.', 'developer');
    let calls = 0;
    const failAfterWrite = (path: string, content: string, mode = 0o644) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, { mode });
      if (++calls === 1) {
        throw Object.assign(new Error('directory sync failed'), { code: 'EACCES' });
      }
    };

    assert.throws(
      () => writeTodo(root, 'persona-1', 'Doing: a replacement.', 'developer', failAfterWrite),
      /directory sync failed/,
    );
    assert.equal(readTodo(root, 'persona-1'), 'Doing: the earlier note.');
    assert.equal(calls, 2, 'the previous note is written back');
    const audit = readFileSync(join(root, 'events', 'audit.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(audit.length, 1, 'the failed write leaves no audit event');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a first todo write that fails after replacing the note leaves no note', () => {
  const root = temp();
  try {
    let calls = 0;
    const failAfterWrite = (path: string, content: string, mode = 0o644) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, { mode });
      if (++calls === 1) {
        throw Object.assign(new Error('directory sync failed'), { code: 'EACCES' });
      }
    };

    assert.throws(
      () => writeTodo(root, 'persona-1', 'Doing: the first note.', 'developer', failAfterWrite),
      /directory sync failed/,
    );
    assert.equal(existsSync(personaTodoFile(root, 'persona-1')), false);
    assert.equal(existsSync(join(root, 'events', 'audit.jsonl')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failed audit append restores the previous note and leaves no first note', () => {
  const root = temp();
  try {
    writeTodo(root, 'persona-1', 'Doing: the earlier note.', 'developer');
    rmSync(join(root, 'events'), { recursive: true, force: true });
    writeFileSync(join(root, 'events'), 'blocked');

    assert.throws(() => writeTodo(root, 'persona-1', 'Doing: a replacement.', 'developer'));
    assert.equal(readTodo(root, 'persona-1'), 'Doing: the earlier note.');

    const fresh = temp();
    try {
      writeFileSync(join(fresh, 'events'), 'blocked');
      assert.throws(() => writeTodo(fresh, 'persona-2', 'Doing: the first note.', 'developer'));
      assert.equal(existsSync(personaTodoFile(fresh, 'persona-2')), false);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
