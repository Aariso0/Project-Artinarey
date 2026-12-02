import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ArtinareyError } from './errors.ts';
import { serializeMail, type MailKind, type MailRecord } from './mail.ts';
import { parseMailFrontmatter } from './index-builder.ts';
import { appendJournal, atomicWrite } from './store.ts';

/**
 * The user may correct mail that the agents wrote. Mail is immutable for
 * agents, but the user owns the store: every change is audited and the mail
 * files stay the source of truth for the index.
 */

export type MailUserEdit = {
  subject?: string;
  body?: string;
  action?: string;
  kind?: MailKind;
};

function mailRoot(storeDir: string): string {
  return join(storeDir, 'mail');
}

export function findMailFile(storeDir: string, id: string): string | undefined {
  const root = mailRoot(storeDir);
  if (!existsSync(root)) return undefined;
  const target = `${id}.md`;
  return readdirSync(root, { recursive: true })
    .map((entry) => join(root, String(entry)))
    .find((file) => basename(file) === target);
}

function listOf(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value;
  return typeof value === 'string' && value ? [value] : [];
}

function textOf(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join(', ');
  return typeof value === 'string' ? value : '';
}

/** Read one mail file into the record shape the writer uses. */
export function readMailRecord(file: string): MailRecord | undefined {
  const text = readFileSync(file, 'utf8');
  const frontmatter = parseMailFrontmatter(text);
  if (!frontmatter) return undefined;
  const marker = text.indexOf('\n---', 1);
  const body = marker === -1 ? '' : text.slice(text.indexOf('\n', marker + 1) + 1).replace(/\n$/, '');
  return {
    id: textOf(frontmatter.id),
    thread: textOf(frontmatter.thread),
    in_reply_to: textOf(frontmatter.in_reply_to),
    from: textOf(frontmatter.from),
    from_id: textOf(frontmatter.from_id) || textOf(frontmatter.from),
    to: listOf(frontmatter.to),
    to_ids: listOf(frontmatter.to_ids),
    to_roles: listOf(frontmatter.to_roles),
    cc: listOf(frontmatter.cc),
    cc_ids: listOf(frontmatter.cc_ids),
    cc_roles: listOf(frontmatter.cc_roles),
    subject: textOf(frontmatter.subject),
    kind: (textOf(frontmatter.kind) || 'note') as MailKind,
    action: textOf(frontmatter.action),
    eta: textOf(frontmatter.eta),
    worktree: textOf(frontmatter.worktree),
    body,
    created_at: textOf(frontmatter.created_at),
  };
}

export function readMail(storeDir: string, id: string): MailRecord {
  const file = findMailFile(storeDir, id);
  if (!file) throw new ArtinareyError('NOT_FOUND', `unknown mail: ${id}`);
  const record = readMailRecord(file);
  if (!record) throw new ArtinareyError('INVALID_INPUT', `mail ${id} has no frontmatter`);
  return record;
}

/** Rewrite one mail in place; the id and the addressing never change. */
export function editMail(
  storeDir: string, id: string, changes: MailUserEdit, by = 'user',
): MailRecord {
  const file = findMailFile(storeDir, id);
  if (!file) throw new ArtinareyError('NOT_FOUND', `unknown mail: ${id}`);
  const record = readMailRecord(file);
  if (!record) throw new ArtinareyError('INVALID_INPUT', `mail ${id} has no frontmatter`);
  const subject = changes.subject ?? record.subject;
  const body = changes.body ?? record.body;
  const action = changes.action ?? record.action;
  const kind = changes.kind ?? (record.kind as MailKind);
  if (!subject.trim()) throw new ArtinareyError('INVALID_INPUT', 'subject cannot be empty');
  if (!body.trim()) throw new ArtinareyError('INVALID_INPUT', 'body cannot be empty');
  const updated: MailRecord = { ...record, subject, body, action, kind };
  atomicWrite(file, serializeMail(updated), 0o444);
  appendJournal(join(storeDir, 'events', 'audit.jsonl'), {
    type: 'mail_edited',
    id: record.id,
    by,
    subject: updated.subject,
    created_at: new Date().toISOString(),
  });
  return updated;
}

/** Remove one mail; the audit line keeps the id and the author. */
export function deleteMail(storeDir: string, id: string, by = 'user'): void {
  const file = findMailFile(storeDir, id);
  if (!file) throw new ArtinareyError('NOT_FOUND', `unknown mail: ${id}`);
  rmSync(file, { force: true });
  appendJournal(join(storeDir, 'events', 'audit.jsonl'), {
    type: 'mail_deleted',
    id,
    by,
    created_at: new Date().toISOString(),
  });
}

/** Read state belongs to a persona; the user may set it in both directions. */
export function setMailRead(
  storeDir: string, personaId: string, id: string, read: boolean, by = 'user',
): void {
  const file = findMailFile(storeDir, id);
  if (!file) throw new ArtinareyError('NOT_FOUND', `unknown mail: ${id}`);
  appendJournal(join(storeDir, 'events', 'audit.jsonl'), {
    type: read ? 'mail_read' : 'mail_unread',
    id,
    persona: personaId,
    by,
    created_at: new Date().toISOString(),
  });
}
