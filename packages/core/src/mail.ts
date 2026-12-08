import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ArtinareyError } from './errors.ts';
import { isUlid, newId } from './ids.ts';
import { containsSecretMaterial } from './secrets.ts';
import { appendJournal, atomicWrite, withProjectLock } from './store.ts';

export type MailKind =
  | 'task'
  | 'question'
  | 'status'
  | 'decision'
  | 'blocker'
  | 'receipt'
  | 'note';

const MAIL_KINDS: readonly MailKind[] = [
  'task', 'question', 'status', 'decision', 'blocker', 'receipt', 'note',
];

export type MailInput = {
  id?: string;
  thread?: string;
  in_reply_to?: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  kind: MailKind;
  action: string;
  eta?: string;
  worktree?: string;
  body: string;
};

export type MailRecord = Required<MailInput> & {
  from_id: string;
  to_ids: string[];
  cc_ids: string[];
  to_roles: string[];
  cc_roles: string[];
  created_at: string;
};

export type MailPersona = {
  id: string;
  name: string;
  role: string;
  homeWorktreeId: string | null;
};

export type MailContext = {
  personas: MailPersona[];
  sender: MailPersona;
  now?: Date;
};

type Addressed = MailPersona & { known: boolean };

export type ValidatedMail = Omit<MailRecord, 'created_at'>;

export type ValidationResult =
  | { ok: true; value: ValidatedMail }
  | { ok: false; reason: string };

const BODY_LIMIT = 8 * 1024;
const SENIOR_DEV = 'senior-dev';
const USER = 'user';
const WILDCARDS = new Set(['*', 'all', '@all', 'everyone', '@everyone']);

export const PENDING_RECIPIENT_ID = '-';

export function pendingRecipients(names: string[], ids: string[]): string[] {
  if (names.length !== ids.length) return [];
  return names.filter((_, index) => ids[index] === PENDING_RECIPIENT_ID);
}

export function deliveredRecipients(names: string[], ids: string[]): string[] {
  if (names.length !== ids.length) return [...names];
  return names.filter((_, index) => ids[index] !== PENDING_RECIPIENT_ID);
}

function reject(reason: string): ValidationResult {
  return { ok: false, reason };
}

function resolveRecipient(raw: string, ctx: MailContext): Addressed {
  const trimmed = raw.trim();
  if (trimmed === USER) {
    return { id: USER, name: USER, role: USER, homeWorktreeId: null, known: true };
  }
  const byId = ctx.personas.find((persona) => persona.id === trimmed);
  const byName = ctx.personas.find(
    (persona) => persona.name.toLowerCase() === trimmed.toLowerCase(),
  );
  const byRole = ctx.personas.find((persona) => persona.role === trimmed);
  const match = byId ?? byName ?? byRole;
  if (match) return { ...match, known: true };
  return { id: '', name: trimmed, role: '', homeWorktreeId: null, known: false };
}

function mayMail(sender: MailPersona, recipient: Addressed): boolean {
  if (sender.role === SENIOR_DEV) return true;
  if (recipient.id === USER || recipient.role === USER) return true;
  if (recipient.role === SENIOR_DEV) return true;
  return recipient.homeWorktreeId !== null
    && sender.homeWorktreeId !== null
    && recipient.homeWorktreeId === sender.homeWorktreeId;
}

export function validateMail(input: MailInput, ctx: MailContext): ValidationResult {
  for (const field of ['from', 'subject', 'action', 'body'] as const) {
    if (!input[field] || input[field]!.trim() === '') return reject(`${field} is required`);
  }
  if (!input.kind || !MAIL_KINDS.includes(input.kind)) return reject('kind is required and must be a known mail kind');
  if (!Array.isArray(input.to) || input.to.length === 0) return reject('to requires at least one recipient (no broadcast)');
  if (input.to.some((r) => WILDCARDS.has(r.toLowerCase()))) return reject('wildcard recipients are not allowed');
  if ((input.cc ?? []).some((r) => WILDCARDS.has(r.toLowerCase()))) {
    return reject('wildcard recipients are not allowed');
  }

  if (input.id !== undefined && !isUlid(input.id)) return reject('id must be a ULID');
  if (Buffer.byteLength(input.body, 'utf8') > BODY_LIMIT) return reject('body exceeds the 8 KB limit');

  const searchable = `${input.subject}\n${input.action}\n${input.body}`;
  if (containsSecretMaterial(searchable)) {
    return reject('body appears to contain a secret; remove it and link to a secure location');
  }

  const sender = ctx.sender;
  if (ctx.personas.some((persona) => persona.id === sender.id && persona.role !== sender.role)) {
    return reject('sender role does not match the registered persona');
  }

  const to = input.to.map((recipient) => resolveRecipient(recipient, ctx));
  const cc = (input.cc ?? []).map((recipient) => resolveRecipient(recipient, ctx));
  for (const recipient of [...to, ...cc]) {
    if (recipient.known && !mayMail(sender, recipient)) {
      return reject(`role ${sender.role} may not mail ${recipient.name} across worktrees`);
    }
  }

  const id = input.id ?? newId();
  return {
    ok: true,
    value: {
      id,
      thread: input.thread ?? id,
      in_reply_to: input.in_reply_to ?? '',
      from: sender.name,
      from_id: sender.id,
      to: to.map((recipient) => recipient.name),
      to_ids: to.map((recipient) => recipient.known ? recipient.id : PENDING_RECIPIENT_ID),
      to_roles: to.map((recipient) => recipient.role),
      cc: cc.map((recipient) => recipient.name),
      cc_ids: cc.map((recipient) => recipient.known ? recipient.id : PENDING_RECIPIENT_ID),
      cc_roles: cc.map((recipient) => recipient.role),
      subject: input.subject,
      kind: input.kind,
      action: input.action,
      eta: input.eta ?? '',
      worktree: input.worktree ?? '',
      body: input.body,
    },
  };
}

function yamlScalar(value: string): string {
  if (value === '') return '""';
  if (/:\s|\s#|[\n\r,]|^[\s#&*!|>'"%@`{}\[\],?-]|\s$|^(true|false|null|~)$/i.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

/** Markdown with YAML frontmatter, shaped exactly as plan.md §5. */
export function serializeMail(record: MailRecord): string {
  const lines: string[] = ['---', `id: ${yamlScalar(record.id)}`, `thread: ${yamlScalar(record.thread)}`];
  if (record.in_reply_to) lines.push(`in_reply_to: ${yamlScalar(record.in_reply_to)}`);
  lines.push(
    `from: ${yamlScalar(record.from)}`,
    `from_id: ${yamlScalar(record.from_id)}`,
    `to: [${record.to.map(yamlScalar).join(', ')}]`,
    `to_ids: [${record.to_ids.map(yamlScalar).join(', ')}]`,
    `to_roles: [${record.to_roles.map(yamlScalar).join(', ')}]`,
    `cc: [${record.cc.map(yamlScalar).join(', ')}]`,
    `cc_ids: [${record.cc_ids.map(yamlScalar).join(', ')}]`,
    `cc_roles: [${record.cc_roles.map(yamlScalar).join(', ')}]`,
    `subject: ${yamlScalar(record.subject)}`,
    `kind: ${yamlScalar(record.kind)}`,
    `action: ${yamlScalar(record.action)}`,
  );
  if (record.eta) lines.push(`eta: ${yamlScalar(record.eta)}`);
  if (record.worktree) lines.push(`worktree: ${yamlScalar(record.worktree)}`);
  lines.push(`created_at: ${yamlScalar(record.created_at)}`, '---', record.body, '');
  return lines.join('\n');
}

/** An explicit id is committed across every month directory, not just the current one. */
function mailIdExists(storeDir: string, id: string): boolean {
  const root = join(storeDir, 'mail');
  if (!existsSync(root)) return false;
  return readdirSync(root, { recursive: true })
    .some((entry) => basename(String(entry)) === `${id}.md`);
}

export type SendMailOptions = {
  /** Stable lock key when the store path can switch while a send is queued. */
  lockKey?: string;
  /** Resolved inside the lock so a store move cannot happen between lookup and write. */
  resolveStoreDir?: () => string;
};

/** Sole-writer entry point: validate, then atomically write mail and audit line. */
export async function sendMail(
  storeDir: string,
  input: MailInput,
  ctx: MailContext,
  options: SendMailOptions = {},
): Promise<MailRecord> {
  return withProjectLock(options.lockKey ?? storeDir, async () => {
    const target = options.resolveStoreDir?.() ?? storeDir;
    const result = validateMail(input, ctx);
    if (!result.ok) throw new ArtinareyError('MAIL_REJECTED', result.reason);

    const createdAt = (ctx.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const record: MailRecord = { ...result.value, created_at: createdAt };
    const file = join(
      target,
      'mail',
      createdAt.slice(0, 4),
      createdAt.slice(5, 7),
      `${record.id}.md`,
    );

    if (mailIdExists(target, record.id)) {
      throw new ArtinareyError('MAIL_REJECTED', `mail id already exists: ${record.id}`);
    }
    try {
      atomicWrite(file, serializeMail(record), 0o444);
    } catch (err) {
      // A failure after the rename means the mail is already committed.
      if (existsSync(file)) {
        throw new ArtinareyError(
          'MAIL_PARTIAL',
          `mail ${record.id} is committed but the write did not complete; do not resend`,
          record.id,
        );
      }
      throw err;
    }
    try {
      appendJournal(join(target, 'events', 'audit.jsonl'), {
        type: 'mail_sent',
        id: record.id,
        thread: record.thread,
        from: record.from,
        to: record.to,
        created_at: record.created_at,
      });
    } catch {
      // The mail file is already committed: a retry would duplicate the message.
      throw new ArtinareyError(
        'MAIL_PARTIAL',
        `mail ${record.id} is committed but the audit append failed; do not resend`,
        record.id,
      );
    }
    return record;
  });
}
