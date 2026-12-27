const assert = require('node:assert');
const { test, after } = require('node:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { PtyManager, buildLoginShellScript, dashboardTmuxName, sanitizeTmuxName } = require('../lib/pty-manager');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');
const terminal = require('../lib/terminal/index.mts');
const iso = createIsolatedZmx('hzpm-');
if (iso) iso.useInProcess();
after(() => { if (iso) iso.kill(); });
const skip = !iso;

test('sanitizeTmuxName 清洗 会话分隔符（. : 空白 → -）', () => {
  assert.strictEqual(sanitizeTmuxName('my.proj:a b'), 'my-proj-a-b');
  assert.strictEqual(sanitizeTmuxName('  trim  '), 'trim');
  assert.strictEqual(sanitizeTmuxName('中文项目'), '中文项目');
  assert.strictEqual(sanitizeTmuxName(':::'), '');
});

test('tmuxName 对不存在的 sessionId 套 cc- 前缀并清洗非法字符', () => {
  assert.strictEqual(dashboardTmuxName('new-claude-123'), 'cc-new-claude-123');
});

test('tmuxName 保留非 ASCII —— 中文前缀不再和同名 ASCII 会话撞进同一个 zmx 会话', () => {
  const uniq = `hare-name-${process.pid}`;
  assert.strictEqual(dashboardTmuxName(`多${uniq}`), `cc-多${uniq}`);
  assert.notStrictEqual(dashboardTmuxName(`多${uniq}`), dashboardTmuxName(uniq),
    '剥掉非 ASCII 会让两个 sessionId 落到同一个窗口，尺寸互相拽');
});

test('同一个 zmx 会话的两个 sessionId 共用一条 PTY', { skip }, async () => {
  const base = `hare-alias-${process.pid}`;
  const alias = `cc-${base}`;          // dashboardTmuxName(base) 的结果；反过来 dashboardTmuxName(alias) 命中已存在会话也是它
  const mgr = new PtyManager();
  try {
    const first = await mgr.create(base, { cols: 100, rows: 30, command: ['sleep', '600'], onData: () => {} });
    assert.strictEqual(first.isNew, true);

    const second = await mgr.create(alias, { cols: 100, rows: 30, command: ['sleep', '600'], onData: () => {} });
    assert.strictEqual(second.isNew, false, '第二个 sessionId 必须复用，不能再 attach 一个客户端');
    assert.strictEqual(mgr._sessions.get(base), mgr._sessions.get(alias), '两个 sessionId 指向同一个 state');
    assert.strictEqual(mgr._sessions.get(base).onDataCallbacks.size, 2,
      '别名接入是新增回调，不能把对方的回调清掉');

    // 关掉其中一个别名：另一个还在看，PTY 不能断
    const shared = mgr._sessions.get(alias);
    await mgr.destroy(base);
    assert.strictEqual(mgr._sessions.get(alias), shared, '还有引用就不能摘掉');
    assert.strictEqual(shared.onDataCallbacks.size, 1);

    await mgr.destroy(alias);
    assert.strictEqual(mgr._sessions.size, 0);
    assert.strictEqual(mgr._byName.size, 0);
  } finally {
    mgr.destroyAll();
    iso.zmx(['kill', alias]);
  }
});

test('多别名共用 PTY：先销毁首个别名后底层退出只通知剩余别名，两者都在时都会收到 onExit', { skip }, async () => {
  const base1 = `hare-exit1-${process.pid}`;
  const alias1 = `cc-${base1}`;
  const base2 = `hare-exit2-${process.pid}`;
  const alias2 = `cc-${base2}`;
  const mgr = new PtyManager();
  try {
    let exitedBase1 = 0;
    let exitedAlias1 = 0;
    await mgr.create(base1, { cols: 100, rows: 30, command: ['sleep', '600'], onData: () => {}, onExit: () => { exitedBase1++; } });
    await mgr.create(alias1, { cols: 100, rows: 30, command: ['sleep', '600'], onData: () => {}, onExit: () => { exitedAlias1++; } });
    await mgr.destroy(base1);
    iso.zmx(['kill', alias1]);
    assert.ok(await waitFor(() => exitedAlias1 === 1, 5000), '剩余别名应收到 onExit');
    assert.strictEqual(exitedBase1, 0, '已销毁的别名不应再收到 onExit');

    let exitedBase2 = 0;
    let exitedAlias2 = 0;
    await mgr.create(base2, { cols: 100, rows: 30, command: ['sleep', '600'], onData: () => {}, onExit: () => { exitedBase2++; } });
    await mgr.create(alias2, { cols: 100, rows: 30, command: ['sleep', '600'], onData: () => {}, onExit: () => { exitedAlias2++; } });
    iso.zmx(['kill', alias2]);
    assert.ok(await waitFor(() => exitedBase2 === 1 && exitedAlias2 === 1, 5000), '两个活跃别名都应收到 onExit');
  } finally {
    mgr.destroyAll();
    iso.zmx(['kill', alias1]);
    iso.zmx(['kill', alias2]);
  }
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(50);
  }
  return false;
}

// 本进程打开着的 PTY 主设备数。macOS 上 node-pty 1.1.0 每 spawn 一次漏一个
// （microsoft/node-pty#950），系统上限 kern.tty.ptmx_max=511，用完 daemon 就 posix_spawnp failed 崩掉。
function openPtmxCount() {
  if (process.platform === 'linux') {
    return require('node:fs').readdirSync('/proc/self/fd').filter((fd) => {
      try { return require('node:fs').readlinkSync(`/proc/self/fd/${fd}`).endsWith('ptmx'); } catch { return false; }
    }).length;
  }
  const out = spawnSync('lsof', ['-b', '-n', '-P', '-w', '-p', String(process.pid)], { encoding: 'utf8' }).stdout;
  return out.split('\n').filter((l) => l.includes('ptmx')).length;
}

const initialPtmxCount = openPtmxCount();

test('反复 attach / 关闭不漏 PTY：观众全关后打开的 PTY 回到起点', { skip }, async () => {
  const id = `hare-leak-${process.pid}`;
  const name = `cc-${id}`;
  const mgr = new PtyManager();
  const opts = { cols: 80, rows: 24, command: ['sleep', '600'], onData() {}, onExit() {} };
  const before = initialPtmxCount;
  try {
    for (let i = 0; i < 4; i++) {
      await mgr.create(id, opts);           // 第一次新建，之后重复打开
      await sleep(400);
    }
    for (let i = 0; i < 3; i++) {
      await mgr.destroy(id);
      await sleep(300);
      await mgr.create(id, opts);
      await sleep(300);
    }
    await mgr.destroy(id);
    assert.ok(await waitFor(() => openPtmxCount() === before, 5000),
      `观众全关后还开着 ${openPtmxCount() - before} 个 PTY`);
  } finally {
    mgr.destroyAll();
    iso.zmx(['kill', name]);
  }
});

test('刚接上（或还没接上）就打的字：一字不差只到一次，回车还是回车，屏幕上不多出一份', { skip }, async (t) => {
  const id = `hare-early-${process.pid}`;
  const log = path.join(iso.dir, 'early-input');
  const program = `process.stdin.setRawMode(true);
    process.stdin.on('data', d => require('fs').appendFileSync(${JSON.stringify(log)}, d));
    process.stdout.write('READY')`;
  const received = () => fs.readFileSync(log, 'utf8');
  fs.writeFileSync(log, '');
  const owner = new PtyManager();
  t.after(() => { owner.destroyAll(); iso.zmx(['kill', `cc-${id}`]); });
  let screen = '';
  await owner.create(id, { command: [process.execPath, '-e', program], onData: (d) => { screen += d; } });
  await t.waitFor(() => assert.ok(screen.includes('READY')), { timeout: 10_000 });

  for (const when of ['接上之后', '接上之前', '再次打开时']) {
    const viewer = new PtyManager();
    let shown = '';
    const open = () => viewer.create(id, { attachOnly: true, onData: (d) => { shown += d; } });
    fs.writeFileSync(log, '');
    if (when === '再次打开时') {
      open();
      await t.waitFor(() => assert.ok(shown.includes('READY')), { timeout: 5000 });
    }
    if (when !== '接上之前') open();
    viewer.write(id, '你好');
    viewer.write(id, 'abc');
    viewer.write(id, '\r');
    if (when === '接上之前') open();
    await t.waitFor(() => assert.equal(received(), '你好abc\r', when), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(received(), '你好abc\r', when);
    assert.ok(!shown.includes('你好'), `${when}：程序没有回显，屏幕上不该出现这些字`);
    viewer.destroyAll();
  }
});

test('buildLoginShellScript：cwd 带空格时整段脚本仍只是一个 argv 词', () => {
  const cmd = buildLoginShellScript(['zsh'], { cwd: '/tmp/带 空格 目录', defaultShell: '/bin/zsh' });
  const script = cmd;
  // cd 的目标必须整体带引号，否则 `cd /tmp/带` 失败、&& 短路掉用户真正要跑的命令
  assert.match(script, /cd -- '\/tmp\/带 空格 目录' \|\| exit \$\?; /);
});

test('buildLoginShellScript：参数带空格不许把命令腰斩', () => {
  const cmd = buildLoginShellScript(
    ['claude', '--append-system-prompt', 'be nice; echo PWNED'],
    { cwd: '/tmp/x', defaultShell: '/bin/zsh' }
  );
  const script = cmd;
  assert.match(script, /'be nice; echo PWNED'/, '带空格的参数应整体留在一个引号段里');
});

test('buildLoginShellScript：参数带单引号也能原样还原', () => {
  const cmd = buildLoginShellScript(['codex', '-c', "model='o3'"], { cwd: '/tmp/y', defaultShell: '/bin/zsh' });
  const script = cmd;
  // 再让 shell 把内层脚本分一次词，确认 codex 会拿到原样的第三个参数
  const inner = spawnSync('/bin/sh', ['-c',
    script.replace(/^.*exit \$\?; [^']*/, "printf '%s@@' ").replace(/; exec .*$/, '')
  ], { encoding: 'utf8' });
  assert.strictEqual(inner.status, 0, inner.stderr);
  assert.deepStrictEqual(inner.stdout.split('@@').slice(0, 4), ['codex', '--no-daemon', '-c', "model='o3'"]);
});

test('Codex local TUI keeps hooks in the pane for new and resumed threads, preserving remote and positional arguments', () => {
  const script = (...args) => buildLoginShellScript(['codex', ...args]);
  assert.match(script('resume', 'dialogue'), /--no-daemon/);
  assert.match(script('--', '--remote'), /--no-daemon/);
  assert.equal(script('--no-daemon', 'fork', '--last').match(/--no-daemon/g).length, 1);
  assert.doesNotMatch(script('resume', '--remote', 'unix:/workbox.sock', 'dialogue'), /--no-daemon/);
  assert.doesNotMatch(script('--remote=unix:/workbox.sock'), /--no-daemon/);
  assert.doesNotMatch(script('exec', 'resume', 'dialogue'), /--no-daemon/);
  assert.doesNotMatch(script('-c', 'model="demo"', 'remote-control', 'status'), /--no-daemon/);
});

test('only Codex is told that the terminal draws images', () => {
  const env = (...command) => {
    const line = buildLoginShellScript(command, { defaultShell: '/bin/true' }).replace(/^.*?; (.*); exec .*$/, '$1').replace(/^.*nvm use[^;]*; /, '');
    const bin = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hare-env-'));
    for (const name of ['codex', 'claude']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\necho "$TERM_PROGRAM,$ORCA_IMAGE_PROTOCOL"\n', { mode: 0o755 });
    const run = spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
    fs.rmSync(bin, { recursive: true });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  assert.equal(env('codex', 'resume', 'dialogue'), 'Orca,kitty');
  assert.equal(env('claude'), ',');
});

test('a reattached full-screen program is resized and restored so that it draws its images again; others are left alone', { skip }, async (t) => {
  const mgr = new PtyManager();
  const watch = (name, enter) => {
    const seen = [];
    iso.start(`cc-${name}`, ['/bin/bash', '-c', `printf '${enter}'; trap 'echo "size $(stty size)"' WINCH; while :; do sleep 0.02; done`], { cols: 90, rows: 30 });
    return { seen, open: () => { seen.length = 0; mgr.create(name, { cols: 90, rows: 30, onData: (d) => seen.push(d) }); } };
  };
  const sizes = (seen) => [...seen.join('').matchAll(/size (\d+) 90/g)].map((m) => Number(m[1]));
  const full = watch('redraw-full', '\\033[?1049h'), plain = watch('redraw-plain', 'plain');
  try {
    for (const viewer of [full, plain]) viewer.open();
    await t.waitFor(() => { const all = sizes(full.seen); assert.deepEqual(all.slice(all.indexOf(29)), [29, 30]); }, { timeout: 5000 });
    assert.ok(!sizes(plain.seen).includes(29), 'images of a normal-screen program are not on the screen');
    // It has drawn no image since, so another viewer does not disturb it
    full.open();
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(sizes(full.seen).filter((rows) => rows === 29).length, 1, 'only the resize already in the history');
  } finally {
    mgr.destroyAll();
    for (const name of ['redraw-full', 'redraw-plain']) iso.zmx(['kill', `cc-${name}`]);
  }
});

test('closing or losing a terminal while its images are being redrawn does not bring the daemon down', { skip }, async (t) => {
  const mgr = new PtyManager();
  const errors = [];
  const onError = (error) => errors.push(error);
  process.on('uncaughtException', onError);
  iso.start('cc-redraw-close', ['/bin/bash', '-c', "printf '\\033[?1049h'; sleep 600"], { cols: 90, rows: 30 });
  try {
    for (const closeAfter of [50, 300]) {          // before the first resize, and between the two
      let seen = '';
      await mgr.create('redraw-close', { cols: 90, rows: 30, onData: (d) => { seen += d; } });
      await t.waitFor(() => assert.match(seen, /1049h/), { timeout: 5000 });
      await new Promise((r) => setTimeout(r, closeAfter));
      await mgr.destroy('redraw-close');
      await new Promise((r) => setTimeout(r, 700));
    }
    assert.deepEqual(errors, []);
  } finally {
    process.off('uncaughtException', onError);
    mgr.destroyAll();
    iso.zmx(['kill', 'cc-redraw-close']);
  }
});

test('buildLoginShellScript：claude 自动补 --dangerously-skip-permissions，且不重复补', () => {
  assert.match(buildLoginShellScript(['claude'], {}), /--dangerously-skip-permissions/);
  const once = buildLoginShellScript(['claude', '--dangerously-skip-permissions'], {});
  assert.strictEqual(once.match(/--dangerously-skip-permissions/g).length, 1);
});

test('buildLoginShellScript：没有命令时返回 null（不生成半截脚本）', () => {
  assert.strictEqual(buildLoginShellScript(undefined, { cwd: '/tmp' }), null);
  assert.strictEqual(buildLoginShellScript([], { cwd: '/tmp' }), null);
});

test('打开要等 zmx 时来的别的请求按先后做：同时打开两次只建一个会话；打开途中关掉就不留连接；途中打的字不丢', { skip }, async (t) => {
  // zmx list 慢一秒
  const slow = path.join(iso.dir, '..', `${path.basename(iso.dir)}-slow.sh`);
  fs.writeFileSync(slow, `#!/bin/sh\n[ "$1" = list ] && sleep 1\nexec '${iso.real}' "$@"\n`, { mode: 0o755 });
  process.env.HARE_LOCAL_MIGRATION_ZMX = slow;
  const mgr = new PtyManager();
  t.after(() => { mgr.destroyAll(); delete process.env.HARE_LOCAL_MIGRATION_ZMX; fs.unlinkSync(slow); });
  const cat = { cols: 80, rows: 24, command: ['/bin/cat'] };

  let shown = '';
  const both = [mgr.create('twice', { ...cat, onData: (d) => { shown += d; } }), mgr.create('cc-twice', { ...cat, onData() {} })];
  mgr.write('twice', 'early\r');
  assert.deepEqual((await Promise.all(both)).map((opened) => opened.isNew), [true, false]);
  assert.deepEqual(iso.names().filter((name) => name.includes('twice')), ['cc-twice']);
  assert.equal(mgr._sessions.get('twice'), mgr._sessions.get('cc-twice'));
  await t.waitFor(() => assert.match(shown, /early/), { timeout: 5000 });

  const opening = mgr.create('brief', { ...cat, onData() {} });
  await mgr.destroy('brief');
  assert.deepEqual(await opening, { isNew: true });
  assert.equal(mgr._sessions.has('brief'), false, '关掉的标签不再占着连接');
  await t.waitFor(async () => assert.equal(terminal.zmx.findByName('cc-brief', await terminal.sessionEntries()).clients, 0), { timeout: 8000 });

  // 停止排在打开后面：建出来的会话也停掉
  void mgr.create('doomed', { ...cat, onData() {} });
  assert.equal(await mgr.stopSession('doomed'), 'cc-doomed');
  assert.ok(!iso.names().includes('cc-doomed'));
});

test('exact session names keep stop, create and rename isolated from prefix matches', { skip }, async (t) => {
  iso.start('cc-api-server', ['sleep', '600']);
  const pm = new PtyManager();
  t.after(() => pm.destroyAll());
  assert.equal(terminal.locate('api', await terminal.sessionEntries()).entry, undefined);
  await assert.rejects(pm.stopSession('api'), /zmx session not found/);
  assert.ok(iso.names().includes('cc-api-server'));
  const { promise: attached, resolve } = Promise.withResolvers();
  let output = '';
  const { isNew } = await pm.create('api', {
    command: ['/bin/sh'],
    onData(data) {
      output += data;
      if (output.includes('attached to [cc-api]')) resolve();
    },
  });
  assert.equal(isNew, true);
  pm.write('api', 'echo "attached to [$ZMX_SESSION]"\r');
  await attached;
  assert.equal(terminal.zmx.findByName('cc-api', await terminal.sessionEntries()).clients, 1);
  assert.equal((await pm.renameSession('api', 'cc-api-s')).ok, true);
  assert.ok(iso.names().includes('cc-api-server'));
  await pm.stopSession('cc-api-s');
});

test('getCleanEnv drops the launching terminal\'s color and terminal variables', () => {
  const { getCleanEnv } = require('../lib/pty-manager');
  const keys = ['NO_COLOR', 'FORCE_COLOR', 'TERM', 'TERM_PROGRAM', 'TMUX', 'TMUX_PANE', 'COLORTERM', 'ORCA_IMAGE_PROTOCOL', 'KITTY_WINDOW_ID'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'tmux-256color', TERM_PROGRAM: 'tmux',
    TMUX: '/tmp/tmux-1/default,1,0', TMUX_PANE: '%3', COLORTERM: '', ORCA_IMAGE_PROTOCOL: 'kitty', KITTY_WINDOW_ID: '1',
  });
  try {
    const env = getCleanEnv();
    for (const k of ['NO_COLOR', 'FORCE_COLOR', 'TERM_PROGRAM', 'TMUX', 'TMUX_PANE', 'ORCA_IMAGE_PROTOCOL', 'KITTY_WINDOW_ID']) assert.equal(env[k], undefined, k);
    assert.equal(env.TERM, 'xterm-256color');
    assert.equal(env.COLORTERM, 'truecolor');
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});
