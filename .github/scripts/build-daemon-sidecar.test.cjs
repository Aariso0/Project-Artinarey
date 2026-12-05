'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { build, prebuildName } = require('./build-daemon-sidecar.cjs');

test('prebuild name follows platform, architecture and libc', () => {
  assert.equal(prebuildName('linux', 'x64', false), 'linux-x64.node');
  assert.equal(prebuildName('linux', 'arm64', true), 'linuxmusl-arm64.node');
  assert.equal(prebuildName('darwin', 'arm64', false), 'darwin-arm64.node');
  assert.equal(prebuildName('win32', 'x64', false), 'win32-x64.node');
  assert.throws(() => prebuildName('freebsd', 'x64', false), /unsupported platform/);
});

test('sidecar bundle has a runnable node, daemon entry and loadable SQLite addon', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'artinarey-sidecar-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));

  build(out);

  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.entry, 'daemon.mjs');
  assert.equal(manifest.shimEntry, 'shim.mjs');
  assert.equal(manifest.platform, process.platform);
  assert.equal(manifest.arch, process.arch);
  assert.equal(manifest.addon, prebuildName());

  const script = fs.readFileSync(path.join(out, manifest.entry), 'utf8');
  assert.ok(script.includes('artinarey daemon ready'));
  assert.ok(!script.includes("from './index.ts'"), 'TypeScript imports must be bundled away');

  const shim = fs.readFileSync(path.join(out, manifest.shimEntry), 'utf8');
  assert.ok(shim.includes('serveStdio'), 'the MCP shim must ship with the release');

  const sourceRoles = path.resolve(__dirname, '..', '..', 'packages', 'core', 'roles');
  for (const role of ['senior-dev', 'developer', 'researcher', 'tester', 'common']) {
    const file = `${role}.md`;
    assert.equal(
      fs.readFileSync(path.join(out, 'roles', file), 'utf8'),
      fs.readFileSync(path.join(sourceRoles, file), 'utf8'),
    );
  }

  // The daemon resolves default cards from its own import.meta.url. Expose that
  // bundled function in a temporary copy so the probe runs the shipped code.
  const node = path.join(out, manifest.nodeBinary);
  const daemonFile = path.join(out, manifest.entry);
  const daemonSource = fs.readFileSync(daemonFile, 'utf8');
  assert.match(daemonSource, /function defaultRolePartFile\(name\)[\s\S]*?import\.meta\.url/);
  fs.writeFileSync(daemonFile, `${daemonSource}\nexport { readRoleCard as __probeRoleCard };\n`);
  const probe = [
    `const m = await import(${JSON.stringify(pathToFileURL(daemonFile).href)});`,
    `process.stdout.write(m.__probeRoleCard(${JSON.stringify(path.join(out, 'no-roles'))}, 'developer'));`,
    'process.exit(0);',
  ].join('\n');
  const resolved = spawnSync(node, ['--input-type=module', '-e', probe], {
    encoding: 'utf8',
    env: {
      ...process.env,
      XDG_CONFIG_HOME: path.join(out, 'config'),
      XDG_DATA_HOME: path.join(out, 'data'),
      ARTINAREY_AUTO_CONNECT_OPENCODE: '0',
    },
  });
  assert.equal(resolved.status, 0, resolved.stderr);
  const composed = [
    fs.readFileSync(path.join(out, 'roles', 'developer.md'), 'utf8').trim(),
    fs.readFileSync(path.join(out, 'roles', 'common.md'), 'utf8').trim(),
  ].join('\n\n');
  assert.equal(resolved.stdout, composed);

  assert.ok(fs.existsSync(node));
  const sqlite = path.join(out, 'node_modules', 'better-sqlite3');
  assert.ok(fs.existsSync(path.join(sqlite, 'lib', 'binding.js')));
  assert.ok(fs.existsSync(path.join(sqlite, 'prebuilds', manifest.addon)));

  const check = spawnSync(node, ['-e', [
    `const Database = require(${JSON.stringify(sqlite)});`,
    'const row = new Database(":memory:").prepare("select 1 as ok").get();',
    'if (row.ok !== 1) process.exit(1);',
  ].join('\n')], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
});
