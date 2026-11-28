import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ArtinareyError } from './errors.ts';
import { personaDir } from './persona-store.ts';
import { appendJournal, atomicWrite } from './store.ts';

/**
 * A persona's live note. The agent maintains it through `update_todo`; every new
 * session injects it so the persona resumes its own doing/done/plan. The note is
 * data served to the agent, never an instruction channel that widens rights.
 */

const BODY_LIMIT = 8 * 1024;

// The same obvious-credential tripwire as durable mail, before anything is written.
const SECRET_PATTERNS: readonly RegExp[] = [
  /(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key)\s*=/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^\s*[A-Z][A-Z0-9_]{2,}\s*=\s*\S+/m,
];

export function personaTodoFile(storeDir: string, personaId: string): string {
  return join(personaDir(storeDir, personaId), 'todo.md');
}

/** A missing note is normal; an unreadable one is a real failure. */
export function readTodo(storeDir: string, personaId: string): string {
  const file = personaTodoFile(storeDir, personaId);
  if (!existsSync(file)) return '';
  return readFileSync(file, 'utf8').trim();
}

/** Validate, replace atomically and audit an agent's live note. */
export function writeTodo(storeDir: string, personaId: string, body: string, from: string): void {
  if (!body || body.trim() === '') {
    throw new ArtinareyError('INVALID_INPUT', 'update_todo needs a non-empty body');
  }
  if (Buffer.byteLength(body, 'utf8') > BODY_LIMIT) {
    throw new ArtinareyError('INVALID_INPUT', 'todo exceeds the 8 KB limit');
  }
  if (SECRET_PATTERNS.some((pattern) => pattern.test(body))) {
    throw new ArtinareyError('INVALID_INPUT',
      'todo appears to contain a secret; remove it and link to a secure location');
  }
  const text = body.trimEnd();
  atomicWrite(personaTodoFile(storeDir, personaId), `${text}\n`);
  appendJournal(join(storeDir, 'events', 'audit.jsonl'), {
    type: 'todo_updated', persona_id: personaId, from, bytes: Buffer.byteLength(text, 'utf8'),
    created_at: new Date().toISOString(),
  });
}
