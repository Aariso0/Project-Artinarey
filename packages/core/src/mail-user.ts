import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ArtinareyError } from './errors.ts';
import {
  PENDING_RECIPIENT_ID, serializeMail, type MailKind, type MailRecord,
} from './mail.ts';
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

function listMailFiles(storeDir: string): string[] {
  const root = mailRoot(storeDir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true })
    .filter((entry) => String(entry).endsWith('.md'))
    .map((entry) => join(root, String(entry)));
}

function alignIds(names: string[], ids: string[], roles: string[]): string[] | undefined {
  if (names.length === ids.length) return ids;
  if (roles.length !== names.length) return undefined;
  const aligned: string[] = [];
  let cursor = 0;
  for (const role of roles) {
    aligned.push(role ? (ids[cursor++] ?? PENDING_RECIPIENT_ID) : PENDING_RECIPIENT_ID);
  }
  return cursor === ids.length ? aligned : undefined;
}

export function resolvePendingMail(
  storeDir: string,
  persona: { id: string; name: string; role: string },
): string[] {
  const resolved: string[] = [];
  const matches = (value: string): boolean => value.toLowerCase() === persona.name.toLowerCase()
    || value === persona.role;
  for (const file of listMailFiles(storeDir)) {
    const record = readMailRecord(file);
    if (!record) continue;
    const toIds = alignIds(record.to, record.to_ids, record.to_roles);
    const ccIds = alignIds(record.cc, record.cc_ids, record.cc_roles);
    if (!toIds || !ccIds) continue;
    const nextTo = toIds.map((id, index) => id === PENDING_RECIPIENT_ID && matches(record.to[index]!)
      ? persona.id : id);
    const nextCc = ccIds.map((id, index) => id === PENDING_RECIPIENT_ID && matches(record.cc[index]!)
      ? persona.id : id);
    if (nextTo.every((id, index) => id === toIds[index])
        && nextCc.every((id, index) => id === ccIds[index])) {
      continue;
    }
    atomicWrite(file, serializeMail({ ...record, to_ids: nextTo, cc_ids: nextCc }), 0o444);
    resolved.push(record.id);
  }
  return resolved;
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
