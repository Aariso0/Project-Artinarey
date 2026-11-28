import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ArtinareyError } from './errors.ts';
import { personaDir } from './persona-store.ts';
import { containsSecretMaterial } from './secrets.ts';
import { appendJournal, atomicWrite } from './store.ts';

/**
 * A persona's live note. The agent maintains it through `update_todo`; every new
 * session injects it so the persona resumes its own doing/done/plan. The note is
 * data served to the agent, never an instruction channel that widens rights.
 */

const BODY_LIMIT = 8 * 1024;

export function personaTodoFile(storeDir: string, personaId: string): string {
  return join(personaDir(storeDir, personaId), 'todo.md');
}

/** A missing note is normal; an unreadable one is a real failure. */
export function readTodo(storeDir: string, personaId: string): string {
  const file = personaTodoFile(storeDir, personaId);
  if (!existsSync(file)) return '';
  return readFileSync(file, 'utf8').trim();
}

type AtomicFileWrite = (path: string, content: string, mode?: number) => void;

/** Validate, replace atomically and audit an agent's live note. */
export function writeTodo(
  storeDir: string,
  personaId: string,
  body: string,
  from: string,
  writeNote: AtomicFileWrite = atomicWrite,
): void {
  if (!body || body.trim() === '') {
    throw new ArtinareyError('INVALID_INPUT', 'update_todo needs a non-empty body');
  }
  if (Buffer.byteLength(body, 'utf8') > BODY_LIMIT) {
    throw new ArtinareyError('INVALID_INPUT', 'todo exceeds the 8 KB limit');
  }
  if (containsSecretMaterial(body)) {
    throw new ArtinareyError('INVALID_INPUT',
      'todo appears to contain a secret; remove it and link to a secure location');
  }
  const text = body.trimEnd();
  const file = personaTodoFile(storeDir, personaId);
  const previous = existsSync(file) ? readFileSync(file, 'utf8') : null;
  try {
    writeNote(file, `${text}\n`);
    appendJournal(join(storeDir, 'events', 'audit.jsonl'), {
      type: 'todo_updated', persona_id: personaId, from, bytes: Buffer.byteLength(text, 'utf8'),
      created_at: new Date().toISOString(),
    });
  } catch (err) {
    // The note is only visible once it is auditable. A failed write (which may
    // already have replaced the destination) or audit restores the previous note.
    try {
      if (previous === null) rmSync(file, { force: true });
      else writeNote(file, previous);
    } catch {
      // The original error is the failure; never mask it with rollback noise.
    }
    throw err;
  }
}
