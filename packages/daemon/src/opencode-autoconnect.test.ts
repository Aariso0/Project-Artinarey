import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { autoConnectOpencode, reconnectOpencode, releaseBundle } from './opencode-autoconnect.ts';

type Harness = { env: NodeJS.ProcessEnv; bundle: string; config: string; marker: string };

function harness(t: TestContext): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'artinarey-autoconnect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  const bundle = join(dir, 'bundle');
  const xdg = join(dir, 'config');
  mkdirSync(bin);
  mkdirSync(bundle);
  const fake = join(bin, 'opencode');
  writeFileSync(fake, '#!/bin/sh\n');
  chmodSync(fake, 0o755);
  writeFileSync(join(bundle, 'shim.mjs'), '');
  return {
    env: { HOME: dir, XDG_CONFIG_HOME: xdg, PATH: bin },
    bundle,
    config: join(xdg, 'opencode', 'opencode.json'),
    marker: join(xdg, 'artinarey', 'opencode-autoconnect.json'),
  };
}

test('first launch connects, later launches skip, version bump rewrites', (t) => {
  const { env, bundle, config, marker } = harness(t);

  const first = autoConnectOpencode(env, bundle, '0.1.2', '/bundled/node');
  assert.equal(first.status, 'connected');
  assert.equal(first.file, config);
  const written = JSON.parse(readFileSync(config, 'utf8')) as {
    mcp: { servers: Record<string, { command: string[] }> };
  };
  assert.deepEqual(written.mcp.servers.artinarey.command,
    ['/bundled/node', join(bundle, 'shim.mjs')]);
  assert.equal(JSON.parse(readFileSync(marker, 'utf8')).version, '0.1.2');

  assert.deepEqual(autoConnectOpencode(env, bundle, '0.1.2', '/bundled/node'), {
    status: 'skipped', reason: 'already_current', file: config,
  });

  const upgraded = autoConnectOpencode(env, bundle, '0.2.0', '/bundled/node');
  assert.equal(upgraded.status, 'connected');
  assert.equal(JSON.parse(readFileSync(marker, 'utf8')).version, '0.2.0');
});

test('a config lost after a successful launch is merged again', (t) => {
  const { env, bundle, config, marker } = harness(t);
  assert.equal(autoConnectOpencode(env, bundle, '0.1.2', '/bundled/node').status, 'connected');

  // The marker still claims this version is current, but the target does not.
  writeFileSync(config, '{"theme":"kept"}\n');
  const retry = autoConnectOpencode(env, bundle, '0.1.2', '/bundled/node');
  assert.equal(retry.status, 'connected');
  assert.equal(retry.reason, undefined);
  const restored = JSON.parse(readFileSync(config, 'utf8')) as {
    theme: string; mcp: { servers: Record<string, unknown> }; permissions: unknown[];
  };
  assert.equal(restored.theme, 'kept');
  assert.ok(restored.mcp.servers.artinarey);
  assert.ok(restored.permissions.length > 0);
  assert.equal(JSON.parse(readFileSync(marker, 'utf8')).version, '0.1.2');
});

test('a manual reconnect re-merges the current bundle even with a current marker', (t) => {
  const { env, bundle, config } = harness(t);
  writeFileSync(join(bundle, 'manifest.json'), `${JSON.stringify({ appVersion: '0.1.2' })}\n`);
  assert.equal(autoConnectOpencode(env, bundle, '0.1.2', '/bundled/node').status, 'connected');

  const found = releaseBundle(pathToFileURL(join(bundle, 'daemon.mjs')).href);
  assert.deepEqual(found, { dir: bundle, version: '0.1.2' });
  const manual = reconnectOpencode(env, found!, '/other/node');
  assert.deepEqual(manual, { status: 'connected', file: config });
  const merged = JSON.parse(readFileSync(config, 'utf8')) as {
    mcp: { servers: { artinarey: { command: string[] } } };
  };
  assert.deepEqual(merged.mcp.servers.artinarey.command,
    ['/other/node', join(bundle, 'shim.mjs')]);
});

test('no OpenCode means no write', (t) => {
  const { env, bundle, config } = harness(t);
  env.PATH = '';
  rmSync(join(env.HOME as string, 'bin', 'opencode'));

  assert.deepEqual(autoConnectOpencode(env, bundle, '0.1.2'), {
    status: 'skipped', reason: 'opencode_absent',
  });
  assert.equal(existsSync(config), false);
});

test('missing shim and malformed config are skipped without throwing', (t) => {
  const { env, bundle, config, marker } = harness(t);
  rmSync(join(bundle, 'shim.mjs'));
  assert.deepEqual(autoConnectOpencode(env, bundle, '0.1.2'), {
    status: 'skipped', reason: 'shim_missing',
  });

  writeFileSync(join(bundle, 'shim.mjs'), '');
  mkdirSync(join(env.XDG_CONFIG_HOME as string, 'opencode'), { recursive: true });
  writeFileSync(config, '{not json');
  assert.deepEqual(autoConnectOpencode(env, bundle, '0.1.2'), {
    status: 'skipped', reason: 'invalid_config', file: config,
  });
  assert.equal(readFileSync(config, 'utf8'), '{not json');
  assert.equal(existsSync(marker), false);
});

test('invalid config reports its path and never rewrites a successful marker', (t) => {
  const { env, bundle, config, marker } = harness(t);
  assert.equal(autoConnectOpencode(env, bundle, '0.1.2', '/bundled/node').status, 'connected');
  const savedMarker = readFileSync(marker, 'utf8');

  writeFileSync(config, '{not json\n');
  const result = autoConnectOpencode(env, bundle, '0.1.2', '/bundled/node');
  assert.deepEqual(result, { status: 'skipped', reason: 'invalid_config', file: config });
  assert.equal(readFileSync(config, 'utf8'), '{not json\n');
  assert.equal(readFileSync(marker, 'utf8'), savedMarker);
});
