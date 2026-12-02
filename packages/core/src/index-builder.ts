import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';

export type IndexedMail = {
  id: string;
  thread: string;
  from: string;
  fromId: string;
  to: string[];
  toIds: string[];
  toRoles: string[];
  cc: string[];
  ccIds: string[];
  ccRoles: string[];
  subject: string;
  kind: string;
  worktree: string;
  createdAt: string;
  file: string;
};

export type IndexReport = { indexed: number; skipped: number };

export type QueryOptions = {
  recipient?: string;
  thread?: string;
  limit?: number;
};

type Frontmatter = Record<string, string | string[]>;

function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value;
    }
  }
  return value;
}

function splitList(raw: string): string[] {
  const items: string[] = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  for (const char of raw) {
    if (escaped) {
      current += char;
      escaped = false;
    } else if (quoted && char === '\\') {
      current += char;
      escaped = true;
    } else if (char === '"') {
      current += char;
      quoted = !quoted;
    } else if (char === ',' && !quoted) {
      items.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  items.push(current.trim());
  return items.map(unquote).filter(Boolean);
}

/** The mail frontmatter shape; the user-edit path reads the same fields. */
export function parseMailFrontmatter(text: string): Frontmatter | undefined {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') return undefined;
  const end = lines.indexOf('---', 1);
  if (end === -1) return undefined;

  const out: Frontmatter = {};
  for (const line of lines.slice(1, end)) {
    const match = /^([a-z_][a-z0-9_]*):\s*(.*)$/.exec(line);
    if (!match) return undefined;
    const [, key, raw] = match;
    out[key!] = raw!.startsWith('[') && raw!.endsWith(']')
      ? splitList(raw!.slice(1, -1))
      : unquote(raw!);
  }
  return out;
}

function mailFiles(storeDir: string): string[] {
  const root = join(storeDir, 'mail');
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true })
    .filter((entry) => String(entry).endsWith('.md'))
    .map((entry) => join(root, String(entry)));
}

function isScalar(value: string | string[] | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Rebuild the derived index from the mail files. The files always win. */
export function buildIndex(indexFile: string, storeDir: string): IndexReport {
  mkdirSync(dirname(indexFile), { recursive: true });
  const db = new Database(indexFile);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS mail (
      id TEXT PRIMARY KEY,
      thread TEXT NOT NULL,
      from_id TEXT NOT NULL,
      from_name TEXT NOT NULL DEFAULT '',
      to_json TEXT NOT NULL,
      to_ids_json TEXT NOT NULL DEFAULT '[]',
      to_roles_json TEXT NOT NULL DEFAULT '[]',
      cc_json TEXT NOT NULL DEFAULT '[]',
      cc_ids_json TEXT NOT NULL DEFAULT '[]',
      cc_roles_json TEXT NOT NULL DEFAULT '[]',
      subject TEXT NOT NULL,
      kind TEXT NOT NULL,
      worktree TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      file TEXT NOT NULL
    )`);
    const columns = db.pragma('table_info(mail)') as Array<{ name: string }>;
    const added: Array<[string, string]> = [
      ['from_name', "ALTER TABLE mail ADD COLUMN from_name TEXT NOT NULL DEFAULT ''"],
      ['to_ids_json', "ALTER TABLE mail ADD COLUMN to_ids_json TEXT NOT NULL DEFAULT '[]'"],
      ['to_roles_json', "ALTER TABLE mail ADD COLUMN to_roles_json TEXT NOT NULL DEFAULT '[]'"],
      ['cc_json', "ALTER TABLE mail ADD COLUMN cc_json TEXT NOT NULL DEFAULT '[]'"],
      ['cc_ids_json', "ALTER TABLE mail ADD COLUMN cc_ids_json TEXT NOT NULL DEFAULT '[]'"],
      ['cc_roles_json', "ALTER TABLE mail ADD COLUMN cc_roles_json TEXT NOT NULL DEFAULT '[]'"],
      ['worktree', "ALTER TABLE mail ADD COLUMN worktree TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [name, statement] of added) {
      if (!columns.some((column) => column.name === name)) db.exec(statement);
    }

    // The delete and every insert stand or fall together: a failed read must not
    // leave the index empty or half rebuilt.
    const rebuild = db.transaction((): IndexReport => {
      db.prepare('DELETE FROM mail').run();
      const insert = db.prepare(`INSERT INTO mail
        (id, thread, from_id, from_name, to_json, to_ids_json, to_roles_json,
         cc_json, cc_ids_json, cc_roles_json, subject, kind, worktree, created_at, file)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET subject = excluded.subject, file = excluded.file,
          from_id = excluded.from_id, from_name = excluded.from_name,
          to_json = excluded.to_json, to_ids_json = excluded.to_ids_json,
          to_roles_json = excluded.to_roles_json, cc_json = excluded.cc_json,
          cc_ids_json = excluded.cc_ids_json, cc_roles_json = excluded.cc_roles_json,
          worktree = excluded.worktree`);

      let indexed = 0;
      let skipped = 0;
      for (const file of mailFiles(storeDir)) {
        const frontmatter = parseMailFrontmatter(readFileSync(file, 'utf8'));
        const to = frontmatter?.to;
        if (!frontmatter || !isScalar(frontmatter.id) || !isScalar(frontmatter.thread) ||
            !isScalar(frontmatter.from) || !isScalar(frontmatter.subject) ||
            !isScalar(frontmatter.kind) || !isScalar(frontmatter.created_at) ||
            !Array.isArray(to)) {
          skipped++;
          continue;
        }
        const cc = Array.isArray(frontmatter.cc) ? frontmatter.cc : [];
        // Keep legacy labels separate; the non-null index column uses an empty ID.
        const fromId = isScalar(frontmatter.from_id) ? frontmatter.from_id : '';
        const toIds = Array.isArray(frontmatter.to_ids) ? frontmatter.to_ids : [];
        const toRoles = Array.isArray(frontmatter.to_roles) ? frontmatter.to_roles : [];
        const ccIds = Array.isArray(frontmatter.cc_ids) ? frontmatter.cc_ids : [];
        const ccRoles = Array.isArray(frontmatter.cc_roles) ? frontmatter.cc_roles : [];
        insert.run(frontmatter.id, frontmatter.thread, fromId, frontmatter.from,
          JSON.stringify(to), JSON.stringify(toIds), JSON.stringify(toRoles),
          JSON.stringify(cc), JSON.stringify(ccIds), JSON.stringify(ccRoles),
          frontmatter.subject, frontmatter.kind,
          isScalar(frontmatter.worktree) ? frontmatter.worktree : '',
          frontmatter.created_at, file);
        indexed++;
      }
      return { indexed, skipped };
    });
    return rebuild();
  } finally {
    db.close();
  }
}

type MailRow = {
  id: string; thread: string; from_id: string; from_name?: string | null;
  to_json: string; to_ids_json?: string | null; to_roles_json?: string | null;
  cc_json?: string | null; cc_ids_json?: string | null; cc_roles_json?: string | null;
  subject: string; kind: string; worktree?: string | null;
  created_at: string; file: string;
};

function listColumn(raw: string | null | undefined): string[] {
  return raw ? JSON.parse(raw) as string[] : [];
}

/** Read-only queries against the derived index. */
export function queryMail(indexFile: string, opts: QueryOptions = {}): IndexedMail[] {
  if (!existsSync(indexFile)) return [];
  const db = new Database(indexFile, { readonly: true });
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail'").get();
    if (!exists) return [];
    const rows = db.prepare('SELECT * FROM mail ORDER BY id').all() as MailRow[];
    let result: IndexedMail[] = rows.map((r) => ({
      id: r.id, thread: r.thread,
      from: r.from_name || r.from_id, fromId: r.from_id,
      to: listColumn(r.to_json), toIds: listColumn(r.to_ids_json),
      toRoles: listColumn(r.to_roles_json),
      cc: listColumn(r.cc_json), ccIds: listColumn(r.cc_ids_json),
      ccRoles: listColumn(r.cc_roles_json),
      subject: r.subject, kind: r.kind, worktree: r.worktree ?? '',
      createdAt: r.created_at, file: r.file,
    }));
    if (opts.recipient) {
      result = result.filter((m) => m.to.includes(opts.recipient!) || m.cc.includes(opts.recipient!)
        || m.toIds.includes(opts.recipient!) || m.ccIds.includes(opts.recipient!)
        || m.toRoles.includes(opts.recipient!) || m.ccRoles.includes(opts.recipient!));
    }
    if (opts.thread) result = result.filter((m) => m.thread === opts.thread);
    if (opts.limit !== undefined) result = result.slice(0, opts.limit);
    return result;
  } finally {
    db.close();
  }
}
