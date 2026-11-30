// tests/rename-compat.test.js
// 改名（VibeAnything → Hare，docs/rename-to-hare.md）之后为「改名前启动的会话」保留的那一条兼容：
// 这些会话的环境里只有旧名字的变量，它们触发的 hook / 命令行跑的却是新代码。
// 用真脚本、真 tmux（私有 socket）验：只给旧名字时照样落到同一个目录、同一个 tmux server；两个都给时新名字说了算。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createIsolatedTmux } = require('./helpers/isolated-tmux');
const { sessionEnv, LEGACY_SESSION_ENV } = require('../lib/legacy-names');
const { tmuxArgv, TmuxSocketGuardError } = require('../lib/tmux-exec');

const HOOKS_DIR = path.resolve(__dirname, '..', 'hooks');
const LIB_DIR = path.resolve(__dirname, '..', 'lib');
const NEW_NAMES = Object.keys(LEGACY_SESSION_ENV);

const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
function tmpDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

/** 改名前启动的会话的环境：继承来的新名字先去掉，要哪些变量由 extra 给。IPC 目录不显式指定，让它跟着配置根目录走。 */
function oldSessionEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of NEW_NAMES) delete env[name];
  delete env.CLAUDE_HOOKS_FEISHU_IPC_DIR;
  return { ...env, ...extra };
}

async function waitForEvt(dir) {
  for (let i = 0; i < 100; i += 1) {
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^evt-.*\.json$/.test(f)) : [];
    if (files.length > 0) return JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`没有等到 evt 文件: ${dir}`);
}

test('对照表只收注入进会话的三个变量；sessionEnv 新名字优先、旧名字其次、都没有是空串', () => {
  assert.deepEqual(LEGACY_SESSION_ENV, {
    HARE_HOME: 'VIBEANYTHING_HOME',
    HARE_MACHINE_ID: 'VIBEANYTHING_MACHINE_ID',
    HARE_TMUX_SOCKET: 'VIBE_TMUX_SOCKET',
  });
  assert.equal(sessionEnv('HARE_HOME', { VIBEANYTHING_HOME: '/old' }), '/old');
  assert.equal(sessionEnv('HARE_HOME', { VIBEANYTHING_HOME: '/old', HARE_HOME: '/new' }), '/new');
  assert.equal(sessionEnv('HARE_HOME', {}), '');
  // 不在表里的变量不认旧名字
  assert.equal(sessionEnv('HARE_TMUX_GUARD', { VIBE_TMUX_GUARD: '1' }), '');
});

test('配置根目录与机器名：子进程里只有旧名字时照样生效，新旧都有时用新的', () => {
  const probe = `const c = require(${JSON.stringify(path.join(LIB_DIR, 'config.js'))});`
    + 'process.stdout.write(JSON.stringify({ base: c.getBaseDir(), machine: c.getMachineId() }));';
  const run = (extra) => JSON.parse(spawnSync(process.execPath, ['-e', probe], { env: oldSessionEnv(extra), encoding: 'utf8' }).stdout);

  const oldHome = tmpDir('hare-compat-old-');
  const newHome = tmpDir('hare-compat-new-');
  assert.deepEqual(run({ VIBEANYTHING_HOME: oldHome, VIBEANYTHING_MACHINE_ID: 'old-box' }), { base: oldHome, machine: 'old-box' });
  assert.deepEqual(
    run({ VIBEANYTHING_HOME: oldHome, VIBEANYTHING_MACHINE_ID: 'old-box', HARE_HOME: newHome, HARE_MACHINE_ID: 'new-box' }),
    { base: newHome, machine: 'new-box' },
  );
});

test('tmux socket：只有旧名字时照样 -S；配置文件与哨兵不认旧名字', () => {
  assert.deepEqual(tmuxArgv(['ls'], { VIBE_TMUX_SOCKET: '/x/old.sock' }), ['-S', '/x/old.sock', 'ls']);
  assert.deepEqual(tmuxArgv(['ls'], { VIBE_TMUX_SOCKET: '/x/old.sock', HARE_TMUX_SOCKET: '/x/new.sock' }), ['-S', '/x/new.sock', 'ls']);
  // 旧名字的配置文件变量不进会话，直接改名没留旧名：不会多出 -f
  assert.deepEqual(tmuxArgv(['ls'], { VIBE_TMUX_SOCKET: '/x/old.sock', VIBE_TMUX_CONF: '/dev/null' }), ['-S', '/x/old.sock', 'ls']);
  // 没给 socket 时哨兵照常拦（本测试进程里哨兵是开着的）
  assert.throws(() => tmuxArgv(['ls'], { VIBE_TMUX_GUARD: '1' }), TmuxSocketGuardError);
});

test('status.js 在改名前启动的会话里：按旧名字找到 tmux server、配置根目录和机器名，evt 落在该目录的 ipc 下', async () => {
  const iso = createIsolatedTmux('hare-compat-t-');
  const home = tmpDir('hare-compat-home-');
  try {
    const tmux = (...args) => iso.tmux(args).stdout.trim();
    tmux('new-session', '-d', '-s', 'oldtimer', 'sleep 60');
    const env = oldSessionEnv({
      TMUX: `${tmux('display-message', '-p', '#{socket_path}')},0,0`,
      TMUX_PANE: tmux('display-message', '-p', '#{pane_id}'),
      VIBE_TMUX_SOCKET: iso.sock,
      VIBEANYTHING_HOME: home,
      VIBEANYTHING_MACHINE_ID: 'old-box',
    });
    const child = spawn(process.execPath, [path.join(HOOKS_DIR, 'status.js')], { env, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', session_id: 'abc', cwd: '/w' }));
    await new Promise((resolve) => child.on('close', resolve));

    const evt = await waitForEvt(path.join(home, 'ipc'));
    assert.equal(evt.tmuxSession, 'oldtimer');
    assert.equal(evt.machineId, 'old-box');
    assert.equal(evt.hookState, 'done');
  } finally {
    iso.kill();
  }
});

test('notify.js 在改名前启动的会话里：evt 落在旧名字指的配置根目录下，机器名取旧名字的变量', () => {
  const home = tmpDir('hare-compat-notify-');
  const res = spawnSync(process.execPath, [path.join(HOOKS_DIR, 'notify.js')], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'abcdef1234567890', cwd: '/work/demo' }),
    encoding: 'utf8',
    env: oldSessionEnv({ VIBEANYTHING_HOME: home, VIBEANYTHING_MACHINE_ID: 'old-box' }),
  });
  assert.equal(res.status, 0, res.stderr);
  const files = fs.readdirSync(path.join(home, 'ipc')).filter((f) => /^evt-\d+-abcdef12\.json$/.test(f));
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'ipc', files[0]), 'utf8')).machineId, 'old-box');
});

test('format-python.sh 在改名前启动的会话里：从旧名字指的目录读到配置的格式化工具并执行；新旧都有时读新的', () => {
  const oldHome = tmpDir('hare-compat-fmt-old-');
  const newHome = tmpDir('hare-compat-fmt-new-');
  const bin = tmpDir('hare-compat-fmt-bin-');
  const work = tmpDir('hare-compat-fmt-work-');
  // 两个真的可执行「格式化工具」：各自往被格式化的文件末尾追加一行标记，看最后跑的是哪一个
  for (const name of ['fmt-old', 'fmt-new']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "# by ${name}" >> "$1"\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(oldHome, 'config.json'), JSON.stringify({ pythonFormatter: 'fmt-old' }));
  fs.writeFileSync(path.join(newHome, 'config.json'), JSON.stringify({ pythonFormatter: 'fmt-new' }));

  const format = (file, extra) => spawnSync('/bin/bash', [path.join(HOOKS_DIR, 'format-python.sh')], {
    input: JSON.stringify({ tool_input: { file_path: file } }),
    encoding: 'utf8',
    env: oldSessionEnv({ PATH: `${bin}:${process.env.PATH}`, HOME: work, ...extra }),
  });

  const a = path.join(work, 'a.py');
  fs.writeFileSync(a, 'x = 1\n');
  assert.equal(format(a, { VIBEANYTHING_HOME: oldHome }).status, 0);
  assert.equal(fs.readFileSync(a, 'utf8'), 'x = 1\n# by fmt-old\n');

  const b = path.join(work, 'b.py');
  fs.writeFileSync(b, 'y = 2\n');
  assert.equal(format(b, { VIBEANYTHING_HOME: oldHome, HARE_HOME: newHome }).status, 0);
  assert.equal(fs.readFileSync(b, 'utf8'), 'y = 2\n# by fmt-new\n');
});
