// tests/pty-command.test.js
// 私有 tmux server 里验证 PtyManager.create 的启动命令（旧版在用户真实 server 上建 cc-s1 / cc-s2 且从不 kill，
// cc-s2 还跑起了真 claude —— LESSONS_LEARNED 2026-11-25）。
// 「默认跑 claude」只核对窗格的启动命令：工作目录给一个不存在的路径，`cd … &&` 失败后不会真的起 claude；
// HOME / SHELL 指到临时目录与 /bin/sh，登录 shell 不读用户的 rc 文件。
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { createIsolatedTmux } = require('./helpers/isolated-tmux');
const { PtyManager, tmuxName } = require('../lib/pty-manager');

const iso = createIsolatedTmux('hare-ptycmd-');
const skip = iso ? false : 'tmux 不可用';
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

test('create with custom command', { skip }, () => {
  const mgr = new PtyManager();
  const id = `cmd-${process.pid}`;
  try {
    assert.doesNotThrow(() => mgr.create(id, {
      command: ['echo', 'hi'], cwd: home,
      cols: 80, rows: 24, onData: () => {}, onExit: () => {},
    }));
    const start = iso.tmux(['display-message', '-p', '-t', `=${tmuxName(id)}:`, '#{pane_start_command}']).stdout;
    assert.match(start, /echo\W+hi/);
  } finally {
    mgr.destroyAll();
    iso.tmux(['kill-session', '-t', `=${tmuxName(id)}`]);
  }
});

test('create defaults to claude', { skip }, () => {
  const mgr = new PtyManager();
  const id = `dflt-${process.pid}`;
  try {
    const p = mgr.create(id, { cols: 80, rows: 24, cwd: path.join(home, 'no-such-dir'), onData: () => {}, onExit: () => {} });
    assert.ok(p);
    const start = iso.tmux(['display-message', '-p', '-t', `=${tmuxName(id)}:`, '#{pane_start_command}']).stdout;
    assert.match(start, /claude\W+--dangerously-skip-permissions/);
  } finally {
    mgr.destroyAll();
    iso.tmux(['kill-session', '-t', `=${tmuxName(id)}`]);
  }
});
