// tests/tmux-isolation.test.js
// 测试套件绝不能碰用户正在用的 tmux server（LESSONS_LEARNED 2026-11-25 / 11-19 / 11-04）。三道防线各测一遍：
//   1. 静态：测试文件里不许直接 spawn tmux（一律经 tests/helpers/isolated-tmux.js），lib 里只有 tmux-exec.js 能 spawn；
//   2. 运行时哨兵：lib/tmux-exec.js 在测试进程里（HARE_TMUX_GUARD / NODE_TEST_CONTEXT）没拿到私有 socket 就抛错；
//   3. hooks/status.js（会被复制出去单独跑，不能 require lib）同一规则：测试进程里没给 socket 就不调 tmux。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createIsolatedTmux, assertPrivateSocket } = require('./helpers/isolated-tmux');
const { tmuxArgv, TmuxSocketGuardError, ENV_SOCKET, ENV_CONF, ENV_GUARD } = require('../lib/tmux-exec');

const ROOT = path.resolve(__dirname, '..');

function listJs(dir, { recursive = false } = {}) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (recursive && ent.name !== 'node_modules' && ent.name !== 'fixtures') out.push(...listJs(p, { recursive }));
    } else if (/\.(?:(?:c|m)?js|m?ts)$/.test(ent.name)) out.push(p);   // 新代码是 .mts，同一条规矩
  }
  return out;
}

// 直接起 tmux 进程的写法（字符串字面量 'tmux' / "tmux" / `tmux ...` 作为可执行文件）
const RAW_TMUX_SPAWN = /\b(?:spawnSync|spawn|execSync|execFileSync|execFile|exec)\(\s*(?:'tmux'|"tmux"|`tmux\b)/;

test('测试文件不直接 spawn tmux：一律经 helpers/isolated-tmux.js（显式 -S 私有 socket）', () => {
  const files = [
    ...listJs(path.join(ROOT, 'tests')),
    ...listJs(path.join(ROOT, 'tests', 'helpers')).filter((f) => !f.endsWith('isolated-tmux.js')),
    ...listJs(path.join(ROOT, 'packages', 'server', 'tests')),
  ];
  const offenders = [];
  for (const f of files) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (RAW_TMUX_SPAWN.test(line)) offenders.push(`${path.relative(ROOT, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], `这些测试绕过了私有 socket：\n${offenders.join('\n')}`);
});

test('lib / bin 只有 lib/tmux-exec.js 能起 tmux；node-pty attach 也要经 tmuxArgv', () => {
  const files = [...listJs(path.join(ROOT, 'lib'), { recursive: true }), ...listJs(path.join(ROOT, 'bin'))]
    .filter((f) => !f.endsWith(path.join('lib', 'tmux-exec.js')));
  const offenders = [];
  for (const f of files) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      const viaArgv = /'tmux',\s*tmuxArgv\(/.test(line);
      if (RAW_TMUX_SPAWN.test(line) && !viaArgv) offenders.push(`${path.relative(ROOT, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], `这些调用绕过了 lib/tmux-exec.js：\n${offenders.join('\n')}`);
});

test('tmuxArgv：测试进程里没给私有 socket 直接抛错；给了就一律 -S（+ -f）', () => {
  // 本进程既有 NODE_TEST_CONTEXT（node --test 子进程）又有 helper 设的 HARE_TMUX_GUARD
  assert.equal(process.env[ENV_GUARD], '1');
  const saved = { s: process.env[ENV_SOCKET], c: process.env[ENV_CONF] };
  delete process.env[ENV_SOCKET];
  delete process.env[ENV_CONF];
  try {
    assert.throws(() => tmuxArgv(['list-sessions']), TmuxSocketGuardError);
    // 子进程环境里带了 $TMUX（指向某个 server）也不算「指定了 socket」—— $TMUX 正是继承来的用户 server
    assert.throws(() => tmuxArgv(['list-sessions'], { TMUX: '/tmp/tmux-501/default,1,0' }), TmuxSocketGuardError);
    assert.deepEqual(tmuxArgv(['ls'], { [ENV_SOCKET]: '/x/s' }), ['-S', '/x/s', 'ls']);
    assert.deepEqual(tmuxArgv(['ls'], { [ENV_SOCKET]: '/x/s', [ENV_CONF]: '/dev/null' }), ['-S', '/x/s', '-f', '/dev/null', 'ls']);
  } finally {
    if (saved.s !== undefined) process.env[ENV_SOCKET] = saved.s;
    if (saved.c !== undefined) process.env[ENV_CONF] = saved.c;
  }
});

test('tmuxArgv：生产环境（无哨兵、无 socket）参数原样不变 —— 默认行为与改动前一致', () => {
  // 在去掉哨兵的子进程里求值（只算参数，不执行 tmux）
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env[ENV_GUARD];
  delete env[ENV_SOCKET];
  delete env[ENV_CONF];
  const r = spawnSync(process.execPath, ['-e',
    `process.stdout.write(JSON.stringify(require(${JSON.stringify(path.join(ROOT, 'lib', 'tmux-exec.js'))}).tmuxArgv(['list-sessions', '-F', '#S'])))`,
  ], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), ['list-sessions', '-F', '#S']);
});

test('真 PtyManager 在哨兵下没给 socket：调用 tmux 前就抛错，不会落到默认 server', () => {
  const env = { ...process.env, [ENV_GUARD]: '1' };
  delete env[ENV_SOCKET];
  delete env.TMUX;
  const r = spawnSync(process.execPath, ['-e', `
    const { tmuxHasSession } = require(${JSON.stringify(path.join(ROOT, 'lib', 'pty-manager.js'))});
    try { tmuxHasSession('anything'); process.stdout.write('ran'); }
    catch (e) { process.stdout.write(e.code); }
  `], { env, encoding: 'utf8' });
  assert.equal(r.stdout, 'TMUX_DEFAULT_SOCKET_GUARD');
});

test('私有 socket 不能落在默认 socket 目录下', () => {
  const uid = process.getuid();
  assert.throws(() => assertPrivateSocket(`/tmp/tmux-${uid}/default`), /拒绝/);
  assert.throws(() => assertPrivateSocket(`/private/tmp/tmux-${uid}/x`), /拒绝/);
  assert.doesNotThrow(() => assertPrivateSocket(path.join(os.tmpdir(), 'hare-x', 't.sock')));
});

const iso = createIsolatedTmux('hare-guard-');
after(() => { if (iso) iso.kill(); });

test('hooks/status.js：测试进程里没给 HARE_TMUX_SOCKET 就不调 tmux（哪怕 $TMUX 指着一个活的 server）', { skip: iso ? false : 'tmux 不可用' }, async () => {
  const ipc = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-guard-ipc-'));
  try {
    iso.tmux(['new-session', '-d', '-s', 'probe', 'sleep 60']);
    const pane = iso.paneOf('probe');
    const runStatus = (extra) => new Promise((resolve) => {
      const env = { ...process.env, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipc, TMUX: `${iso.sock},0,0`, TMUX_PANE: pane, [ENV_GUARD]: '1' };
      delete env[ENV_SOCKET];
      Object.assign(env, extra);
      const child = spawn(process.execPath, [path.join(ROOT, 'hooks', 'status.js')], { env, stdio: ['pipe', 'ignore', 'ignore'] });
      child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'g-1', cwd: '/w' }));
      child.once('exit', resolve);
    });
    const evts = () => fs.readdirSync(ipc).filter((f) => /^evt-.*\.json$/.test(f));
    const waitEvt = async (ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end && evts().length === 0) await new Promise((r) => setTimeout(r, 50));
      return evts().length;
    };

    await runStatus({});
    assert.equal(await waitEvt(800), 0, '没给 socket 时不该查到会话名、不该写 evt');

    await runStatus({ [ENV_SOCKET]: iso.sock });
    assert.equal(await waitEvt(3000), 1, '给了私有 socket 就照常工作');
    const evt = JSON.parse(fs.readFileSync(path.join(ipc, evts()[0]), 'utf8'));
    assert.equal(evt.tmuxSession, 'probe');
  } finally {
    fs.rmSync(ipc, { recursive: true, force: true });
  }
});
