import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  newId, openRegistry, readPersona, resolveXdgPaths, sendMail, writeMarker, type XdgPaths,
} from '@artinarey/core';
import { main } from './index.ts';

function capture(write: (s: string) => void) {
  const original = console.log;
  console.log = write;
  return () => { console.log = original; };
}

async function captureMain(
  argv: string[], env: NodeJS.ProcessEnv, cwd: string,
): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (s: unknown) => { out += `${String(s)}\n`; };
  console.error = (s: unknown) => { err += `${String(s)}\n`; };
  try {
    return { code: await main(argv, env, cwd), out, err };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

function tempEnv(): { env: NodeJS.ProcessEnv; paths: XdgPaths } {
  const root = join(tmpdir(), `artinarey-cli-${newId()}`);
  const configDir = join(root, 'config');
  const dataRoot = join(root, 'data');
  const cacheRoot = join(root, 'cache');
  const runtimeDir = join(root, 'runtime');
  for (const dir of [configDir, dataRoot, cacheRoot, runtimeDir]) mkdirSync(dir, { recursive: true });
  const env = {
    HOME: root,
    XDG_CONFIG_HOME: configDir,
    XDG_DATA_HOME: dataRoot,
    XDG_CACHE_HOME: cacheRoot,
    XDG_RUNTIME_DIR: runtimeDir,
    PATH: process.env.PATH ?? '',
  };
  return { env, paths: {
    configDir: join(configDir, 'artinarey'),
    registryFile: join(configDir, 'artinarey', 'registry.sqlite'),
    tokenFile: join(configDir, 'artinarey', 'token'),
    socketPath: join(runtimeDir, 'artinarey', 'daemon.sock'),
    dataRoot: join(dataRoot, 'artinarey'),
    cacheRoot: join(cacheRoot, 'artinarey'),
  } };
}

test('the artinarey bin runs the CLI directly', () => {
  const { env } = tempEnv();
  const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
    bin: { artinarey: string };
  };
  assert.equal(manifest.bin.artinarey, 'bin/artinarey');
  const result = spawnSync(join(packageDir, manifest.bin.artinarey), ['daemon', 'status'], {
    env, encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${result.error?.message ?? ''}${result.stderr}`);
  assert.match(result.stdout, /daemon not running/);
});

test('artinarey storage show and set validate the data root', async () => {
  const { env, paths } = tempEnv();
  let output = '';
  const restore = capture((s) => { output += `${s}\n`; });
  let code: number;
  try {
    code = await main(['storage', 'show'], env);
  } finally {
    restore();
  }
  assert.equal(code, 0);
  assert.equal(output.trim(), paths.dataRoot);

  output = '';
  const restoreSet = capture((s) => { output += `${s}\n`; });
  try {
    code = await main(['storage', 'set', join(paths.dataRoot, 'elsewhere')], env);
  } finally {
    restoreSet();
  }
  assert.equal(code, 0);
  assert.match(output.trim(), /elsewhere$/);

  const originalError = console.error;
  let error = '';
  console.error = (s: unknown) => { error += `${String(s)}\n`; };
  try {
    code = await main(['storage', 'set', 'relative/root'], env);
  } finally {
    console.error = originalError;
  }
  assert.equal(code, 1);
  assert.match(error, /must be an absolute path/);
});

test('init places new projects under the saved storage root', async () => {
  const { env, paths } = tempEnv();
  const customRoot = join(env.HOME!, 'large-volume');
  mkdirSync(customRoot, { recursive: true });
  const restore = capture(() => {});
  try {
    assert.equal(await main(['storage', 'set', customRoot], env), 0);
    const repo = join(env.HOME!, 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
    assert.equal(await main(['init'], env, repo), 0);
  } finally {
    restore();
  }

  const registry = openRegistry(paths.registryFile);
  try {
    const project = registry.projects.list()[0];
    assert.ok(project, 'init must register a project');
    assert.equal(dirname(project.storeDir), customRoot);
    assert.notEqual(dirname(project.storeDir), paths.dataRoot);
  } finally {
    registry.close();
  }
});

test('artinarey reindex builds a cache index from the registered store', async () => {
  const { env, paths } = tempEnv();
  const registry = openRegistry(paths.registryFile);
  const project = registry.projects.create({
    name: 'Cli Test',
    repoCommonDir: '/r/cli/.git',
    storeDir: join(paths.dataRoot, 'store'),
  });
  registry.close();

  mkdirSync(project.storeDir, { recursive: true });
  await sendMail(project.storeDir, {
    from: 'developer A', to: ['senior-dev'], subject: 'cli', kind: 'note', action: 'none', body: 'body',
  }, {
    personas: [
      { id: 'p-dev-a', name: 'developer A', role: 'developer', homeWorktreeId: 'wt-1' },
      { id: 'p-senior', name: 'Lead', role: 'senior-dev', homeWorktreeId: 'main' },
    ],
    sender: { id: 'p-dev-a', name: 'developer A', role: 'developer', homeWorktreeId: 'wt-1' },
  });

  let output = '';
  const restore = capture((s) => { output += `${s}\n`; });
  let code: number;
  try {
    code = await main(['reindex', project.id], env);
  } finally {
    restore();
  }

  assert.equal(code, 0);
  assert.match(output, /indexed 1 mail/);
  assert.equal(typeof readFileSync(join(paths.cacheRoot, project.id, 'index.sqlite')).length, 'number');
});

test('artinarey reindex reports unknown projects without throwing', async () => {
  const { env } = tempEnv();
  const original = console.error;
  let error = '';
  console.error = (s: unknown) => { error += `${String(s)}\n`; };
  let code: number;
  try {
    code = await main(['reindex', 'missing'], env);
  } finally {
    console.error = original;
  }
  assert.equal(code, 1);
  assert.match(error, /unknown project/);
});

test('daemon start, status, and stop work through the CLI', async () => {
  const { env } = tempEnv();
  let output = '';
  const restore = capture((s) => { output += `${s}\n`; });
  try {
    assert.equal(await main(['daemon', 'status'], env), 0);
    assert.match(output, /daemon not running/);

    output = '';
    assert.equal(await main(['daemon', 'start'], env), 0);
    assert.match(output, /daemon started/);

    output = '';
    assert.equal(await main(['daemon', 'status'], env), 0);
    assert.match(output, /running/);

    output = '';
    assert.equal(await main(['daemon', 'stop'], env), 0);
    assert.match(output, /daemon stopped/);

    output = '';
    assert.equal(await main(['daemon', 'status'], env), 0);
    assert.match(output, /daemon not running/);
  } finally {
    restore();
    const originalError = console.error;
    console.error = () => {};
    await main(['daemon', 'stop'], env).catch(() => 0);
    console.error = originalError;
  }
});

test('a second daemon start is rejected with ALREADY_RUNNING', async () => {
  const { env } = tempEnv();
  const restore = capture(() => {});
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal(await main(['daemon', 'start'], env), 0);
    assert.equal(await main(['daemon', 'start'], env), 1);
  } finally {
    await main(['daemon', 'stop'], env).catch(() => 0);
    restore();
    console.error = originalError;
  }
});

test('artinarey persona new creates personas in the marked project', async () => {
  const { env, paths } = tempEnv();
  const markerDir = join(env.HOME!, 'project');
  mkdirSync(markerDir, { recursive: true });
  const registry = openRegistry(paths.registryFile);
  const project = registry.projects.create({
    name: 'Personas', repoCommonDir: join(markerDir, '.git'),
    storeDir: join(paths.dataRoot, 'store'),
  });
  const worktreeId = newId();
  registry.worktrees.upsert({ id: worktreeId, projectId: project.id, path: markerDir, branch: null });
  writeMarker(markerDir, project.id, worktreeId);
  registry.close();

  const created = await captureMain(['persona', 'new', 'developer', 'Dev Two'], env, markerDir);
  assert.equal(created.code, 0, created.err);
  const id = created.out.match(/created (\S+)/)?.[1];
  assert.ok(id);
  assert.match(created.out, /created \S+ \(developer\)/);

  const lead = await captureMain(['persona', 'new', 'senior-dev', 'Lead'], env, markerDir);
  assert.equal(lead.code, 0, lead.err);
  assert.match(lead.out, /\(senior-dev\)/);

  const check = openRegistry(resolveXdgPaths(env).registryFile);
  const personas = check.personas.list(project.id);
  check.close();
  assert.equal(personas.length, 2);
  assert.deepEqual(personas.map((persona) => persona.role).sort(), ['developer', 'senior-dev']);
  assert.equal(personas.find((persona) => persona.role === 'developer')?.id, id);
  assert.equal(readPersona(project.storeDir, id!).name, 'Dev Two');
});

test('artinarey persona new rejects duplicate roles with a typed error', async () => {
  const { env, paths } = tempEnv();
  const markerDir = join(env.HOME!, 'project');
  mkdirSync(markerDir, { recursive: true });
  const registry = openRegistry(paths.registryFile);
  const project = registry.projects.create({
    name: 'Personas', repoCommonDir: join(markerDir, '.git'),
    storeDir: join(paths.dataRoot, 'store'),
  });
  const worktreeId = newId();
  registry.worktrees.upsert({ id: worktreeId, projectId: project.id, path: markerDir, branch: null });
  writeMarker(markerDir, project.id, worktreeId);
  registry.close();

  assert.equal((await captureMain(['persona', 'new', 'developer'], env, markerDir)).code, 0);
  assert.equal((await captureMain(['persona', 'new', 'senior-dev'], env, markerDir)).code, 0);

  const duplicate = await captureMain(['persona', 'new', 'developer'], env, markerDir);
  assert.equal(duplicate.code, 0, duplicate.err);
  const takenName = await captureMain(['persona', 'new', 'developer', 'developer A'], env, markerDir);
  assert.equal(takenName.code, 1);
  assert.match(takenName.err, /INVALID_INPUT/);

  const secondSenior = await captureMain(['persona', 'new', 'senior-dev'], env, markerDir);
  assert.equal(secondSenior.code, 1);
  assert.match(secondSenior.err, /INVALID_INPUT: one senior-dev persona is allowed/);

  const usage = await captureMain(['persona', 'new'], env, markerDir);
  assert.equal(usage.code, 2);
  assert.match(usage.err, /new <role> \[name\]/);

  const check = openRegistry(paths.registryFile);
  assert.equal(check.personas.list(project.id).length, 3);
  check.close();
});

test('artinarey persona new trims a padded role before the uniqueness checks', async () => {
  const { env, paths } = tempEnv();
  const markerDir = join(env.HOME!, 'project');
  mkdirSync(markerDir, { recursive: true });
  const registry = openRegistry(paths.registryFile);
  const project = registry.projects.create({
    name: 'Personas', repoCommonDir: join(markerDir, '.git'),
    storeDir: join(paths.dataRoot, 'store'),
  });
  const worktreeId = newId();
  registry.worktrees.upsert({ id: worktreeId, projectId: project.id, path: markerDir, branch: null });
  writeMarker(markerDir, project.id, worktreeId);
  registry.close();

  const lead = await captureMain(['persona', 'new', '  senior-dev  '], env, markerDir);
  assert.equal(lead.code, 0, lead.err);
  assert.match(lead.out, /created \S+ \(senior-dev\)/);
  const secondLead = await captureMain(['persona', 'new', ' senior-dev '], env, markerDir);
  assert.equal(secondLead.code, 1);
  assert.match(secondLead.err, /INVALID_INPUT: one senior-dev persona is allowed/);

  const dev = await captureMain(['persona', 'new', ' developer ', 'Dev'], env, markerDir);
  assert.equal(dev.code, 0, dev.err);
  assert.match(dev.out, /created \S+ \(developer\)/);
  const secondDev = await captureMain(['persona', 'new', ' developer ', 'Clone'], env, markerDir);
  assert.equal(secondDev.code, 0, secondDev.err);
  assert.match(secondDev.out, /created \S+ \(developer\)/);
  const duplicateName = await captureMain(['persona', 'new', ' developer ', 'Dev'], env, markerDir);
  assert.equal(duplicateName.code, 1);
  assert.match(duplicateName.err, /INVALID_INPUT/);

  const blank = await captureMain(['persona', 'new', '   '], env, markerDir);
  assert.equal(blank.code, 1);
  assert.match(blank.err, /INVALID_INPUT: persona creation needs a role/);

  const check = openRegistry(paths.registryFile);
  assert.deepEqual(check.personas.list(project.id).map((persona) => persona.role).sort(),
    ['developer', 'developer', 'senior-dev']);
  check.close();
});
