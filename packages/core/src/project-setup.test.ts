import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createPersona, findMarker, writeMarker } from './identity.ts';
import { ArtinareyError } from './errors.ts';
import { newId } from './ids.ts';
import {
  cloneProjectInto, deleteProject, registerProjectAt, unregisterProject,
} from './project-setup.ts';
import { openRegistry } from './registry.ts';

function workspace(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = join(tmpdir(), `artinarey-setup-${newId()}`);
  for (const sub of ['config', 'data', 'cache', 'runtime']) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  return {
    dir,
    env: {
      HOME: dir,
      XDG_CONFIG_HOME: join(dir, 'config'),
      XDG_DATA_HOME: join(dir, 'data'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      XDG_RUNTIME_DIR: join(dir, 'runtime'),
      PATH: process.env.PATH ?? '',
    },
  };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

function repository(parent: string, name: string): string {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'config', 'user.email', 'test@example.com');
  git(path, 'config', 'user.name', 'Test');
  writeFileSync(join(path, 'README.md'), 'hello\n');
  git(path, 'add', 'README.md');
  git(path, 'commit', '-q', '-m', 'initial');
  return path;
}

function registeredProject(t: TestContext, name: string) {
  const { dir, env } = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = repository(dir, name);
  const setup = registerProjectAt(repo, env);
  const registry = openRegistry(join(dir, 'config', 'artinarey', 'registry.sqlite'));
  t.after(() => registry.close());
  const project = registry.projects.get(setup.projectId)!;
  const worktreePath = join(dir, `${name}-worktree`);
  git(repo, 'worktree', 'add', '-q', '-b', 'artinarey/dev', worktreePath);
  const worktreeId = newId();
  registry.worktrees.upsert({
    id: worktreeId, projectId: setup.projectId, path: worktreePath, branch: 'artinarey/dev',
  });
  writeMarker(worktreePath, setup.projectId, worktreeId);
  const personaId = createPersona(registry, project.storeDir, setup.projectId, 'dev', 'Dev');
  registry.bindings.bind(personaId, worktreeId);
  registry.sessions.append({
    projectId: setup.projectId, worktreeId, personaId,
    vendor: 'opencode', startedAt: '2026-12-01T10:00:00Z',
  });
  return { dir, repo, setup, registry, storeDir: project.storeDir, worktreePath, worktreeId, personaId };
}

test('registerProjectAt registers an existing repo and its main worktree once', (t) => {
  const { dir, env } = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = repository(dir, 'existing');

  const first = registerProjectAt(repo, env);
  const second = registerProjectAt(repo, env);
  assert.equal(first.projectId, second.projectId);
  assert.equal(first.worktreeId, second.worktreeId);
  assert.equal(first.path, repo);
  assert.ok(first.hooksNote);

  const marker = findMarker(repo);
  assert.equal(marker?.marker.project_id, first.projectId);
  const registry = openRegistry(join(dir, 'config', 'artinarey', 'registry.sqlite'));
  try {
    assert.equal(registry.projects.list().length, 1);
    const worktrees = registry.worktrees.list(first.projectId);
    assert.equal(worktrees.length, 1);
    assert.equal(worktrees[0]?.path, repo);
    assert.equal(worktrees[0]?.branch, 'main');
  } finally {
    registry.close();
  }
});

test('registerProjectAt completes when the configured hook cannot be read', (t) => {
  const { dir, env } = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = repository(dir, 'unreadable-hook');
  git(repo, 'config', 'core.hooksPath', 'shared-hooks');
  mkdirSync(join(repo, 'shared-hooks', 'pre-commit'), { recursive: true });

  const result = registerProjectAt(repo, env);
  assert.equal(result.path, repo);
  assert.match(result.hooksNote, /cannot read/);
  assert.match(result.hooksNote, /add this line to it/);
});

test('cloneProjectInto clones a URL into a new folder and registers it', async (t) => {
  const { dir, env } = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = repository(dir, 'source');
  const target = join(dir, 'new-folder', 'copy');

  const result = await cloneProjectInto(source, target, env, dir);
  assert.equal(result.path, target);
  assert.ok(existsSync(join(target, '.git')));
  assert.equal(existsSync(join(target, 'README.md')), true);
  assert.ok(findMarker(target));
  git(target, 'worktree', 'list');
});

test('cloneProjectInto refuses a non-empty target and hides URL credentials', async (t) => {
  const { dir, env } = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'occupied');
  mkdirSync(target);
  writeFileSync(join(target, 'keep.txt'), 'mine\n');
  await assert.rejects(
    cloneProjectInto('https://example.com/repo.git', target, env, dir),
    /target folder is not empty/,
  );

  await assert.rejects(
    cloneProjectInto(
      'https://user:supersecret@127.0.0.1:1/missing.git', join(dir, 'bad'), env, dir,
    ),
    (error: Error) => {
      assert.ok(!error.message.includes('supersecret'), 'credential leaked into the error');
      return true;
    },
  );
});

test('cloneProjectInto leaves the event loop free while Git clones', async (t) => {
  const { dir, env } = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = repository(dir, 'slow-source');
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nif [ "$1" = "clone" ]; then sleep 1; fi\nexec "${realGit}" "$@"\n`, {
    mode: 0o755,
  });
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 50);
  try {
    const result = await cloneProjectInto(source, join(dir, 'slow-copy'), env, dir);
    assert.ok(existsSync(join(result.path, '.git')));
  } finally {
    clearTimeout(timer);
    process.env.PATH = originalPath;
  }
  assert.equal(ticked, true, 'a clone must not block unrelated event-loop work');
});

test('unregisterProject keeps folders and store but clears Artinarey rows', (t) => {
  const s = registeredProject(t, 'unregister-me');
  const storeDir = s.storeDir;

  unregisterProject(s.registry, s.setup.projectId);

  assert.equal(existsSync(s.repo), true);
  assert.equal(existsSync(s.worktreePath), true);
  assert.equal(existsSync(storeDir), true);
  assert.deepEqual(s.registry.projects.list(), []);
  assert.deepEqual(s.registry.worktrees.list(s.setup.projectId), []);
  assert.deepEqual(s.registry.personas.list(s.setup.projectId), []);
  assert.deepEqual(s.registry.sessions.list(s.setup.projectId), []);
});

test('deleteProject removes the repository, its worktrees and the store', (t) => {
  const s = registeredProject(t, 'delete-me');
  const storeDir = s.storeDir;

  deleteProject(s.registry, s.setup.projectId);

  assert.equal(existsSync(s.repo), false);
  assert.equal(existsSync(s.worktreePath), false);
  assert.equal(existsSync(storeDir), false);
  assert.deepEqual(s.registry.projects.list(), []);
  assert.deepEqual(s.registry.worktrees.list(s.setup.projectId), []);
  assert.deepEqual(s.registry.personas.list(s.setup.projectId), []);
  assert.deepEqual(s.registry.sessions.list(s.setup.projectId), []);
});

test('deleteProject refuses a worktree that belongs to another project', (t) => {
  const s = registeredProject(t, 'foreign-delete');
  writeMarker(s.worktreePath, newId(), s.worktreeId);

  assert.throws(
    () => deleteProject(s.registry, s.setup.projectId),
    (err: unknown) => err instanceof ArtinareyError && err.code === 'INVALID_INPUT',
  );
  assert.equal(existsSync(s.repo), true);
  assert.equal(existsSync(s.worktreePath), true);
  assert.equal(existsSync(s.storeDir), true);
  assert.equal(s.registry.projects.get(s.setup.projectId)?.id, s.setup.projectId);
});

test('deleteProject refuses an existing worktree without a marker', (t) => {
  const s = registeredProject(t, 'unmarked-delete');
  rmSync(join(s.worktreePath, '.artinarey.json'));

  assert.throws(
    () => deleteProject(s.registry, s.setup.projectId),
    (err: unknown) => err instanceof ArtinareyError && err.code === 'INVALID_INPUT',
  );
  assert.equal(existsSync(s.repo), true);
  assert.equal(existsSync(s.worktreePath), true);
});

test('deleteProject finishes after the repository was already removed', (t) => {
  const s = registeredProject(t, 'partial-delete');
  rmSync(s.repo, { recursive: true, force: true });

  deleteProject(s.registry, s.setup.projectId);

  assert.equal(existsSync(s.worktreePath), false);
  assert.equal(existsSync(s.storeDir), false);
  assert.deepEqual(s.registry.projects.list(), []);
  assert.deepEqual(s.registry.worktrees.list(s.setup.projectId), []);
});
