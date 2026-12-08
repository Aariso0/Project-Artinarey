import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IndexedMail } from '@artinarey/core';

export type PersonaRef = { id?: string; role?: string; name?: string };

export function auditFile(storeDir: string): string {
  return join(storeDir, 'events', 'audit.jsonl');
}

export function auditEvents(storeDir: string): Array<{ event: Record<string, unknown>; line: number }> {
  const file = auditFile(storeDir);
  if (!existsSync(file)) return [];
  const events: Array<{ event: Record<string, unknown>; line: number }> = [];
  readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    try {
      events.push({ event: JSON.parse(line) as Record<string, unknown>, line: index });
    } catch {
      // ignore a torn line; the writer recovers it at startup
    }
  });
  return events;
}

export function personaKeys(persona: PersonaRef): string[] {
  return [persona.id, persona.role, persona.name]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
}

/** Read state is keyed by persona id; older journals used the role. */
export function readIds(storeDir: string, persona: PersonaRef): Set<string> {
  const keys = new Set(personaKeys(persona));
  const ids = new Set<string>();
  for (const { event } of auditEvents(storeDir)) {
    if (typeof event.persona !== 'string' || !keys.has(event.persona)) continue;
    if (typeof event.id !== 'string') continue;
    if (event.type === 'mail_read') ids.add(event.id);
    else if (event.type === 'mail_unread') ids.delete(event.id);
  }
  return ids;
}

export function isRead(storeDir: string, persona: PersonaRef, mailId: string): boolean {
  return readIds(storeDir, persona).has(mailId);
}

export function addressedTo(
  mail: Pick<IndexedMail, 'to' | 'toIds' | 'cc' | 'ccIds'>,
  persona: PersonaRef,
): boolean {
  const toIds = mail.toIds ?? [];
  const ccIds = mail.ccIds ?? [];
  if (toIds.length === mail.to.length && ccIds.length === mail.cc.length) {
    if (!persona.id) return false;
    return toIds.includes(persona.id) || ccIds.includes(persona.id);
  }
  const ids = [...toIds, ...ccIds].filter(Boolean);
  if (ids.length > 0) return persona.id ? ids.includes(persona.id) : false;
  const keys = new Set(personaKeys(persona));
  return [...mail.to, ...mail.cc].some((value) => keys.has(value));
}

export function sentBy(mail: IndexedMail, persona: PersonaRef): boolean {
  if (mail.fromId) return persona.id ? mail.fromId === persona.id : false;
  const keys = new Set(personaKeys(persona));
  return keys.has(mail.from);
}

export function countUnread(
  mails: IndexedMail[], seen: Set<string>, persona: PersonaRef,
): number {
  return mails.filter((mail) => addressedTo(mail, persona)
    && !sentBy(mail, persona) && !seen.has(mail.id)).length;
}
