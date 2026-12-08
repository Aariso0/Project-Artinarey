import type { IndexedMail } from '@artinarey/core';
import { addressedTo, readIds, sentBy, type PersonaRef } from './mail-state.ts';

/** Only mail that asks for work wakes a recipient. */
export const WAKE_KINDS = ['task', 'question', 'blocker'] as const;

export const WAKE_PROMPT = 'You have new mail in Artinarey, check with MCP.';

export type WakePersona = PersonaRef & { id: string; name: string; role: string };

export type WakeCandidate = {
  personaId: string;
  worktreeId: string | null;
  mailId: string;
  createdAt: string;
};

export type QueueEntry = {
  id: string;
  projectId: string;
  worktreeId: string;
  personaId: string;
  mailId: string;
  createdAt: string;
};

export type WorktreeLock = {
  worktreeId: string;
  holder: string | null;
  sessionId: string | null;
  taskId: string | null;
  /** `locked` while a session tree runs, `queued` while someone waits for it. */
  state: 'free' | 'locked' | 'queued' | 'master';
  /** When the lock was taken; the poll leaves a fresh lock alone for a moment. */
  takenAt: number;
  /** Background shells and subagents the plugin reported as still running. */
  background: string[];
  /** Task settlement that failed and must be retried before the queue moves. */
  pendingSettlement?: { projectId: string; taskId: string; personaId: string | null; sessionId: string | null };
};

export type PendingWake = {
  personaId: string;
  name: string;
  role: string;
  worktreeId: string | null;
  mailId: string;
  createdAt: string;
};

export function isWakeKind(kind: string): boolean {
  return (WAKE_KINDS as readonly string[]).includes(kind);
}

/** A wake waits for a session younger than one day; older ones start fresh. */
export const WAKE_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function wakeCandidates(
  mails: IndexedMail[],
  personas: WakePersona[],
  seen: (persona: WakePersona) => Set<string>,
): WakeCandidate[] {
  const candidates: WakeCandidate[] = [];
  for (const persona of personas) {
    const read = seen(persona);
    for (const mail of mails) {
      if (!isWakeKind(mail.kind)) continue;
      if (!addressedTo(mail, persona) || sentBy(mail, persona)) continue;
      if (read.has(mail.id)) continue;
      candidates.push({
        personaId: persona.id,
        worktreeId: mail.worktree || null,
        mailId: mail.id,
        createdAt: mail.createdAt,
      });
    }
  }
  return candidates.sort((a, b) => a.createdAt.localeCompare(b.createdAt)
    || a.mailId.localeCompare(b.mailId));
}

export function readMailIds(storeDir: string, persona: WakePersona): Set<string> {
  return readIds(storeDir, persona);
}

/** One entry per persona and worktree, ordered by mail arrival. */
export class WakeQueue {
  private entries: QueueEntry[] = [];
  private nextId = 1;

  enqueue(entry: Omit<QueueEntry, 'id'> & { id?: string }): QueueEntry {
    const existing = this.entries.find((row) => row.projectId === entry.projectId
      && row.worktreeId === entry.worktreeId && row.personaId === entry.personaId);
    if (existing) {
      existing.mailId = entry.mailId;
      existing.createdAt = entry.createdAt;
      return existing;
    }
    const created: QueueEntry = {
      id: entry.id ?? `wake-${this.nextId++}-${entry.personaId}`,
      projectId: entry.projectId,
      worktreeId: entry.worktreeId,
      personaId: entry.personaId,
      mailId: entry.mailId,
      createdAt: entry.createdAt,
    };
    this.entries.push(created);
    return created;
  }

  forWorktree(worktreeId: string): QueueEntry[] {
    return this.entries.filter((entry) => entry.worktreeId === worktreeId);
  }

  forProject(projectId: string): QueueEntry[] {
    return this.entries.filter((entry) => entry.projectId === projectId);
  }

  remove(id: string): boolean {
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => entry.id !== id);
    return this.entries.length !== before;
  }

  /** Move an entry inside its project; the other projects keep their order. */
  moveWithin(scope: string, id: string, toIndex: number): boolean {
    const scoped = this.entries.filter((entry) => entry.projectId === scope);
    const index = scoped.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    const [entry] = scoped.splice(index, 1);
    if (!entry) return false;
    const target = Math.max(0, Math.min(scoped.length, toIndex));
    scoped.splice(target, 0, entry);
    let cursor = 0;
    this.entries = this.entries.map((row) => (row.projectId === scope ? scoped[cursor++]! : row));
    return true;
  }

  removeWithin(scope: string, id: string): boolean {
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => !(entry.projectId === scope && entry.id === id));
    return this.entries.length !== before;
  }

  move(id: string, toIndex: number): boolean {
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    const [entry] = this.entries.splice(index, 1);
    if (!entry) return false;
    const target = Math.max(0, Math.min(this.entries.length, toIndex));
    this.entries.splice(target, 0, entry);
    return true;
  }

  all(): QueueEntry[] {
    return [...this.entries];
  }
}
