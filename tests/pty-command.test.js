const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');
const { PtyManager, dashboardTmuxName } = require('../lib/pty-manager');

const iso = createIsolatedZmx('hare-ptycmd-');
const skip = iso ? false : 'zmx unavailable';
let home;
const savedEnv = {};

before(() => {
  if (!iso) return;
  iso.useInProcess();
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-ptycmd-home-')));
  for (const k of ['HOME', 'SHELL']) savedEnv[k] = process.env[k];
  process.env.HOME = home;
  process.env.SHELL = '/bin/sh';
});

after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (iso) iso.kill();
  if (home) fs.rmSync(home, { recursive: true, force: true });
});

test('create with custom command', { skip }, async () => {
  const mgr = new PtyManager();
  const id = `cmd-${process.pid}`;
  let created = false;
  let resolveExit;
  const exited = new Promise(resolve => { resolveExit = resolve; });
  try {
    assert.doesNotThrow(() => mgr.create(id, {
      command: ['echo', 'hi'], cwd: home,
      cols: 80, rows: 24, onData: () => {}, onExit: () => resolveExit(),
    }));
    created = true;
    assert.ok(iso.names().includes(dashboardTmuxName(id)));
  } finally {
    mgr.destroyAll();
    // kill() sends a signal; the attach client must exit before removing its socket directory.
    if (created) await exited;
    iso.zmx(['kill', dashboardTmuxName(id)]);
  }
});

test('default launch rejects a missing directory before starting the agent', { skip }, () => {
  const mgr = new PtyManager();
  const id = `dflt-${process.pid}`;
  try {
    assert.throws(() => mgr.create(id, { cols: 80, rows: 24, cwd: path.join(home, 'no-such-dir'), onData: () => {}, onExit: () => {} }),
      error => error.code === 'launch_directory_missing');
    assert.ok(!iso.names().includes(dashboardTmuxName(id)));
  } finally {
    mgr.destroyAll();
    iso.zmx(['kill', dashboardTmuxName(id)]);
  }
});
