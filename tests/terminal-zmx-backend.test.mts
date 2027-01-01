// tests/terminal-zmx-backend.test.mts
// zmx 终端后端（lib/terminal/zmx-backend.mts）逐项能力，全部对着真 zmx：
//   私有 socket 目录（helpers/isolated-zmx.mts，/tmp 下的短路径），会话里跑的是真程序（真 shell、fixtures/raw-input.mts），
//   结束时逐个 `zmx kill` 本目录里的会话。机器上没装 zmx 时整份明确跳过。
// 接口说明与两种后端的对照见 docs/terminal-backends.md。
import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';
import { matchesWhipError } from './helpers/legacy.mts';
import type { ListedSession } from '../lib/terminal/types.mts';
import { encodeNameLabel, decodeNameLabel, NAME_LABEL } from '../lib/terminal/session-name.mts';
import * as zmx from '../lib/terminal/zmx-backend.mts';
import { ZmxClient } from '../lib/terminal/zmx-client.mts';
import { onLine } from '../lib/terminal/zmx-line.mts';
import * as zx from '../lib/terminal/zmx-exec.mts';
import * as terminal from '../lib/terminal/index.mts';

const skip = zmxSkipReason();
let iso: IsolatedZmx;
const RAW = path.join(import.meta.dirname, 'fixtures', 'raw-input.mts');
const work = skip ? '' : fs.mkdtempSync(path.join(os.tmpdir(), 'hare-zmxb-'));

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
async function until<T>(pred: () => T | Promise<T>, what: string, ms: number = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`超时：${what}`);
    await sleep(50);
  }
}
/** raw-input 收到的全部字节。 */
const received = (log: string): string => (fs.existsSync(log)
  ? Buffer.concat(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => Buffer.from(l, 'base64'))).toString()
  : '');

const named = async (name: string): Promise<zmx.ZmxEntry | undefined> => zmx.findByName(name, await zmx.list());
async function paneOf(name: string): Promise<zmx.ZmxPane | undefined> {
  const entry = zmx.findByName(name, await zmx.list());
  return entry && (await zmx.panesWithCwd(entry))[0];
}

beforeEach(() => {
  if (skip) return;
  iso = createIsolatedZmx('hzb-')!;
  iso.useInProcess();
});

afterEach(() => {
  if (!skip) iso.kill();
});

after(() => {
  if (skip) return;
  fs.rmSync(work, { recursive: true, force: true });
});

test('会话名标签编码：任意名字 ↔ zmx 标签允许的字符集，来回不丢', () => {
  for (const name of ['plain-name', '重构 登录页', 'a_b', 'my.proj:v2', 'tab\there', '😀x', '_41_']) {
    const encoded = encodeNameLabel(name);
    assert.match(encoded, /^[A-Za-z0-9._-]+$/, `${name} 编码后要落在 zmx 标签字符集里`);
    assert.equal(decodeNameLabel(encoded), name);
  }
  assert.equal(encodeNameLabel('abc-123'), 'abc-123', '字母数字与连字符原样');
  assert.equal(decodeNameLabel('_zz_'), null, '不是我们写的值不认');
  assert.equal(decodeNameLabel('name_110000_'), null);
  assert.equal(decodeNameLabel('_10ffff_'), String.fromCodePoint(0x10ffff));
  assert.equal(decodeNameLabel(undefined), null);
});

test('list 行解析：字段顺序固定，名字里可以有空格 / 等号 / 制表符，探测失败的行跳过', { skip }, () => {
  const line = '→ name=my proj\tpid=4242\tclients=1\tcreated=1764400000\tcwd=file://workbox/home/alice\tcmd=bash -l -c \'x; y\'\thare.name=_4e2d__6587_\thare.tool=claude';
  assert.deepEqual(zmx.parseListLine(line), {
    real: 'my proj', name: '中文', pid: 4242, clients: 1, createdMs: 1764400000000, cmd: "bash -l -c 'x; y'", tool: 'claude',
  });
  assert.equal(zmx.parseListLine('  name=a=b\tc\tpid=7\tclients=0\tcreated=5')?.real, 'a=b\tc');
  assert.equal(zmx.parseListLine('  name=dead\terr=Timeout\tstatus=unreachable'), null);
  assert.equal(zmx.parseListLine('no sessions found'), null);
});

test('哨兵：测试进程里没给 HARE_ZMX_DIR 就没有 zmx 后端，硬调直接抛错（不会落到默认目录）', { skip }, async () => {
  const saved = process.env.HARE_ZMX_DIR;
  delete process.env.HARE_ZMX_DIR;
  try {
    assert.equal(zx.socketDirOrNull(), null);
    await assert.rejects(zx.execZmx(['list']), { code: 'ZMX_DEFAULT_DIR_GUARD' });
    assert.equal(terminal.zmxActive(), false);
  } finally {
    process.env.HARE_ZMX_DIR = saved;
  }
});

test('zmx 子进程的环境：显式 ZMX_DIR，去掉 ZMX_SESSION / ZMX_SESSION_PREFIX；attach 客户端再去掉 TMUX 并关脱离键', { skip }, () => {
  const base = { PATH: '/usr/bin', ZMX_SESSION: 'outer', ZMX_SESSION_PREFIX: 'p-', TMUX: '/tmp/x,1,0', TMUX_PANE: '%3' };
  const env = zx.zmxEnv(base);
  assert.equal(env.ZMX_DIR, iso.dir);
  assert.equal('ZMX_SESSION' in env, false);
  assert.equal('ZMX_SESSION_PREFIX' in env, false);
  assert.equal(env.TMUX_PANE, '%3', '普通命令不动 TMUX');
  const attach = zx.attachEnv(base);
  assert.equal('TMUX' in attach || 'TMUX_PANE' in attach, false);
  assert.equal(attach.ZMX_NO_DETACH_KEY, '1');
});

test('socket 目录太深：明确报错让用户配短路径，不自动换地方', { skip }, () => {
  const saved = process.env.HARE_ZMX_DIR;
  process.env.HARE_ZMX_DIR = path.join(os.tmpdir(), 'd'.repeat(90));
  try {
    assert.throws(() => zx.ensureSocketDir(), /太深.*terminal\.zmx\.socketDir/s);
    assert.equal(fs.existsSync(process.env.HARE_ZMX_DIR), false, '没有顺手把目录建出来');
  } finally {
    process.env.HARE_ZMX_DIR = saved;
  }
});

test('新建：命令 / 目录 / 环境变量都到位，会话里有 ZMX_SESSION；列表给出名字、pid、cwd、当前命令、工具', { skip }, async () => {
  const out = path.join(work, 'env.txt');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(work, 'proj-')));
  const plan = zmx.planNew('cc-newbie', { tool: 'claude' });
  const concurrent = zmx.planNew('cc-newbie', { tool: 'claude' });
  assert.equal(plan.real, 'cc-newbie');
  assert.notDeepEqual(plan.labels, concurrent.labels, 'independent create requests have independent readiness identities');
  assert.ok(plan.labels.includes('hare.tool=claude'));
  // 与网页终端新建会话同一条路：node-pty 起 attach 客户端，命令是参数数组（zmx 直接 exec，不过 shell）
  let output = '';
  const { client, gone } = await zmx.startSession(plan.real, {
    env: { ...process.env, HARE_PROBE: '带空格 的值', ZMX_SESSION: 'outer', TMUX: '/tmp/none,1,0', TMUX_PANE: '%9' },
    size: { cols: 100, rows: 30 }, cwd, onData: (data) => { output += data; },
    create: { labels: plan.labels, argv: ['/bin/sh', '-c', `printf '%s|%s|%s|%s' "$HARE_PROBE" "$ZMX_SESSION" "$PWD" "\${TMUX_PANE:-none}" > ${JSON.stringify(out)}; echo session-ready; exec sleep 600`] },
  });
  try {
    const labels = await onLine(plan.real, line => line.labels());
    assert.ok(plan.labels.every(label => labels.has(label)), '返回时这次创建的标签已经打上');
    assert.equal(concurrent.labels.every(label => labels.has(label)), false);
    // The session can write its file before zmx accepts the terminal client.
    await until(() => output.includes('session-ready'), 'attach 客户端收到会话输出');
    assert.equal(fs.readFileSync(out, 'utf8'), `带空格 的值|cc-newbie|${cwd}|none`);

    const entry = zmx.findByReal('cc-newbie', await zmx.list()) as zmx.ZmxEntry;
    assert.equal(entry.name, 'cc-newbie');
    assert.equal(entry.tool, 'claude');
    assert.equal(entry.clients, 1);
    assert.ok(entry.pid > 1);
    const listed = (await zmx.listSessions()).find((s) => s.tmuxName === 'cc-newbie') as ListedSession;
    assert.deepEqual({ ...listed, activityMs: 0, createdMs: 0 }, {
      tmuxName: 'cc-newbie', sessionIdPrefix: 'newbie', zmxName: 'cc-newbie', pid: entry.pid, cwd, startCommand: 'claude', activityMs: 0, createdMs: 0, backend: 'zmx',
    });
    assert.ok(Math.abs(listed.createdMs - Date.now()) < 60000, '创建时间是刚才');
    const pane = await paneOf('cc-newbie') as zmx.ZmxPane;
    assert.deepEqual(pane, {
      session: 'cc-newbie', id: 'zmx:cc-newbie', index: '0.0', command: 'sleep', cwd, inMode: false, dead: false, pid: entry.pid, foreground: entry.pid, active: true,
    });
    assert.deepEqual((await zmx.resolvePanes([entry])).get('cc-newbie'), { id: 'zmx:cc-newbie', command: 'sleep', session: 'cc-newbie' });
    assert.equal((await zmx.paneInfo('zmx:cc-newbie'))?.paneIndex, '0.0');
    assert.equal(await zmx.paneInfo('zmx:nope'), null);
  } finally {
    client.kill();
  }
  await gone;
  // 客户端断开，会话照常活着（这就是「会话托管」）
  await until(async () => (await named('cc-newbie'))?.clients === 0, '客户端断开');
  assert.deepEqual(await zmx.killSession('cc-newbie'), { ok: true });
  assert.equal(await named('cc-newbie'), undefined, '会话结束');
  assert.equal((await zmx.killSession('cc-newbie')).ok, false);
});

test('放不下的名字（中文 / 带斜杠 / 太长）：zmx 名换成短哈希，会话名记在 hare.name 标签里', { skip }, async () => {
  const long = `cc-${'长'.repeat(40)}`;
  const plan = zmx.planNew(long, { tool: 'codex' });
  assert.match(plan.real, /^cc-[0-9a-f]{12}$/);
  assert.equal(decodeNameLabel((plan.labels[0] as string).slice(NAME_LABEL.length + 1)), long);
  assert.equal(zmx.planNew('a/b').real.startsWith('cc-'), true);
  assert.equal(zmx.planNew('cc-短名').real, 'cc-短名', '放得下的中文名直接用');
  assert.equal(zmx.planNew('cc-x', { tool: '带 空格' }).labels.some(label => label.startsWith('hare.tool=')), false, '不合标签字符集的工具名不记');

  iso.start(plan.real, ['sleep', '600'], { labels: plan.labels });
  const entry = await named(long);
  assert.equal(entry?.real, plan.real);
  assert.equal(entry?.tool, 'codex');
  assert.equal((await zmx.listSessions()).find((s) => s.tmuxName === long)?.sessionIdPrefix, '长'.repeat(40));
  assert.deepEqual(await zmx.killSession(plan.real), { ok: true });
});

test('attaching to a session that exits between lookup and attach leaves no replacement shell', { skip }, async () => {
  iso.start('notes', ['/bin/cat']);
  const existing = (await named('notes'))!;
  assert.equal(iso.zmx(['kill', 'notes']).status, 0);
  await until(() => !iso.names().length, 'the session ends');
  let closed = false;
  const client = new ZmxClient(existing.real, { cols: 80, rows: 24 }, { onReplay() {}, onData() {}, onSwitch() {}, onClose: () => { closed = true; } });
  await until(() => closed, 'the connection closes when its target has gone');
  assert.equal(client.closed, true);
  assert.deepEqual(iso.names(), []);
});

// 网页靠它认出重放放完了（frontend/src/terminal-place.ts）：放完之前留着原来的画面，放完才回到往回看的地方
test('重放总以光标的样式结尾，前面没有别的：有历史、没有历史、程序换过样式、全屏程序都是', { skip }, async () => {
  const STYLE = /\x1b\[\d* q/g;
  for (const [name, script, style] of [
    ['long', 'seq 1 200; printf ready', '\x1b[0 q'],
    ['short', 'printf ready', '\x1b[0 q'],
    ['styled', `printf '\\033[6 q'; seq 1 200; printf ready`, '\x1b[6 q'],
    ['full', `seq 1 200; printf '\\033[?1049h\\033[2J\\033[Hready'`, '\x1b[0 q'],
  ] as const) {
    iso.start(name, ['/bin/sh', '-c', `${script}; exec cat`]);
    await until(() => iso.zmx(['history', name]).stdout.includes('ready'), `${name} 打印完`);
    let text = '';
    const client = new ZmxClient((await named(name))!.real, { cols: 80, rows: 24 }, { onReplay() { text = ''; }, onData(data) { text += data; }, onSwitch() {}, onClose() {} });
    await until(() => text.endsWith(style), `${name} 的重放以光标的样式结尾`);
    assert.deepEqual([name, text.match(STYLE), text.includes('ready')], [name, [style], true]);
    client.close();
  }
});

test('createShellSession：不经网页终端建一个登录 shell 会话（迁移目标机），同名拒绝', { skip }, async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(work, 'shell-')));
  assert.deepEqual(await zmx.createShellSession('mig-target', { cwd, env: { ...process.env, SHELL: '/bin/sh' } }), { ok: true });
  const pane = await paneOf('mig-target') as zmx.ZmxPane;
  assert.equal(pane.cwd, cwd);
  // 登录 shell 先跑 /etc/profile，里面的命令会短暂占住前台
  await until(async () => (await paneOf('mig-target'))?.command === 'sh', '登录 shell 就绪');
  await until(async () => (await named('mig-target'))?.clients === 0, '建会话的客户端断开');
  assert.deepEqual(await zmx.createShellSession('mig-target', { cwd }), { ok: false, error: '已存在同名会话: mig-target' });

  // sendLine：往空闲 shell 送一行命令并回车；cursorLine：光标所在行（提示符画出来了没有）
  const marker = path.join(cwd, 'ran.txt');
  await zmx.sendLine(pane.id, `PS1='ready> '; echo done > ${JSON.stringify(marker)}`);
  await until(() => fs.existsSync(marker), 'shell 执行了送进去的命令');
  await until(async () => await zmx.cursorLine(pane.id) === 'ready>', '光标行就是提示符');
  // sendEnter：只送回车，提示符重画一行
  const prompts = async (): Promise<number> => ((await zmx.capturePane(pane.id, 50))?.text || '').split('\n').filter((l) => l.startsWith('ready>')).length;
  const before = await prompts();
  await zmx.sendEnter(pane.id);
  await until(async () => await prompts() === before + 1, '回车后多一行提示符');
  assert.deepEqual(await zmx.killSession('mig-target'), { ok: true });
});

test('createShellSession：建会话失败时捕获 PTY 真实报错输出，而不是退化成空输出兜底文案', { skip }, async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(work, 'shell-fail-')));
  const fakeBin = path.join(cwd, 'bin');
  fs.mkdirSync(fakeBin);
  // 替身 zmx：attach 时打印真实报错并退出，get 返回失败，list 走真 zmx
  fs.writeFileSync(
    path.join(fakeBin, 'zmx'),
    '#!/bin/sh\nif [ "$1" = "attach" ]; then\n  printf "simulated zmx attach failure\\n"\n  exit 1\nfi\nexit 1\n',
    { mode: 0o755 },
  );
  const env = { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` };
  const result = await zmx.createShellSession('fail-capture', { cwd, env });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'simulated zmx attach failure');
});

test('paste：程序开了括号粘贴就包标记 + 回车一次送达，多行正文一字不差；没开就原文 + 回车', { skip }, async () => {
  const logOn = path.join(work, 'on.log');
  const logOff = path.join(work, 'off.log');
  iso.start('paste-on', [process.execPath, RAW], { env: { RAW_INPUT_LOG: logOn, RAW_INPUT_BRACKETED: '1' } });
  iso.start('paste-off', [process.execPath, RAW], { env: { RAW_INPUT_LOG: logOff } });
  await until(() => iso.screen('paste-on').includes('raw-input ready') && iso.screen('paste-off').includes('raw-input ready'), '程序就绪');

  const body = '第一行 with "quotes" $HOME `x`\n第二行\t制表\n\n-d --not-an-option\n末行';
  await zmx.paste('zmx:paste-on', () => body);
  await until(() => received(logOn).endsWith('\x1b[201~\r'), '括号粘贴送达');
  assert.equal(received(logOn), `\x1b[200~${body.replace(/\n/g, '\r')}\x1b[201~\r`);

  await zmx.paste('zmx:paste-off', () => null);
  await zmx.paste('zmx:paste-off', () => '只有一行');
  await until(() => received(logOff).endsWith('\r'), '原文送达');
  assert.equal(received(logOff), '只有一行\r', '没有正文的那一次什么也没写');

  // 大块正文（一次 200KB）也完整到达
  const big = 'x'.repeat(200 * 1024);
  fs.writeFileSync(logOn, '');
  await zmx.paste('zmx:paste-on', () => big);
  await until(() => received(logOn).endsWith('\x1b[201~\r'), '大块粘贴送达', 15000);
  assert.equal(received(logOn).length, big.length + 13);

  await assert.rejects(zmx.paste('zmx:gone', () => assert.fail('没有会话就不该要正文')), /ENOENT/);
  await zmx.killSession('paste-on');
  await zmx.killSession('paste-off');
});

test('抓屏 / 提示 / 活跃度：capturePane 取最后 N 行，notify 只进显示不进程序，activity 按屏幕变化计时', { skip }, async () => {
  const log = path.join(work, 'quiet.log');
  iso.start('screen', ['/bin/sh', '-c', `i=1; while [ $i -le 60 ]; do echo "line-$i"; i=$((i+1)); done; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(RAW)}`],
    { env: { RAW_INPUT_LOG: log }, rows: 20 });
  await until(() => iso.screen('screen').includes('raw-input ready'), '程序就绪');

  const cap = await zmx.capturePane('zmx:screen', 5);
  assert.deepEqual(cap, { text: 'line-57\nline-58\nline-59\nline-60\nraw-input ready', truncated: true });
  const all = await zmx.capturePane('zmx:screen', 500);
  assert.equal(all?.truncated, false);
  assert.equal(all?.text.split('\n')[0], 'line-1', '回滚里的历史也取得到');
  assert.equal(await zmx.capturePane('zmx:gone', 5), null);

  // 活跃度：全量扫描第一次见到记创建时间；屏幕没变不动；变了记成这次看到的时刻。状态轮询与它共用一份记录
  await new zmx.SessionInventory().scan({ watchScreens: true });
  const sample = async (): Promise<number | undefined> => (await zmx.activity(await zmx.list(), ['screen'])).get('screen');
  const first = (await zmx.listSessions()).find((s) => s.tmuxName === 'screen')?.activityMs;
  assert.equal(first, (await named('screen'))?.createdMs);
  assert.equal(await sample(), first, '屏幕没变，时间不动');
  const t0 = Date.now();
  await zmx.notify({ id: 'zmx:screen' }, '这个对话正在迁移');
  await until(() => iso.screen('screen').includes('[hare] 这个对话正在迁移'), '提示出现在屏幕上');
  const changed = await sample();
  assert.ok(changed !== undefined && changed >= t0, '屏幕变了，活跃时间更新');
  assert.equal((await zmx.listSessions()).find((s) => s.tmuxName === 'screen')?.activityMs, changed);
  assert.equal(received(log), '', 'notify 的文字程序收不到');

  await zmx.killSession('screen');
  await zmx.activity(await zmx.list(), []);
  assert.equal(zmx._seen.has('screen'), false, '结束的会话不留记录');
});

test('改名：改的是 hare.name 标签，zmx 名与窗格 id 不变；改回原名即摘掉标签；alive 给 zmx 名', { skip }, async () => {
  iso.start('cc-origin', ['sleep', '600']);
  assert.deepEqual(await zmx.renameSession('cc-origin', '新 名字.v2'), { ok: true });
  const { entries, alive } = await zmx.listSnapshot();
  assert.deepEqual(entries.map(e => e.name), ['新 名字.v2']);
  assert.deepEqual([...alive], ['cc-origin']);
  const [entry] = entries;
  assert.equal(entry?.real, 'cc-origin');
  assert.deepEqual((await zmx.resolvePanes(entries)).get('cc-origin'), { id: 'zmx:cc-origin', command: 'sleep', session: '新 名字.v2' });
  assert.equal((await zmx.paneInfo('zmx:cc-origin'))?.session, '新 名字.v2');
  assert.equal(iso.zmx(['get', 'cc-origin', NAME_LABEL]).stdout.trim(), encodeNameLabel('新 名字.v2'));
  // 窗口编号（列表的 zmxName）是建好时的 zmx 名，改名不变
  assert.equal((await zmx.listSessions()).find((s) => s.tmuxName === '新 名字.v2')?.zmxName, 'cc-origin');

  assert.deepEqual(await zmx.renameSession('cc-origin', 'cc-origin'), { ok: true });
  assert.equal(iso.zmx(['get', 'cc-origin', NAME_LABEL]).status, 1, '改回 zmx 名：标签删掉');
  assert.equal((await zmx.renameSession('nobody', 'x')).ok, false);
  assert.deepEqual(await zmx.killSession('cc-origin'), { ok: true });
});

test('命令里带换行的会话：zmx list 把一条记录折成几行，改的名字和工具标签照样读得回来', { skip }, async () => {
  // 恢复会话时拼的启动命令就是这样：`codex …⏎exec "$SHELL" -l`，标签落在续行上
  iso.start('草稿', ['/bin/sh', '-c', 'sleep 600\nexec sleep 600'], { labels: ['hare.tool=codex'] });
  assert.match(iso.zmx(['list']).stdout, /\nexec sleep 600'?\t/, 'zmx list 确实把这条记录折成两行');
  assert.equal((await named('草稿'))?.tool, 'codex');

  assert.deepEqual(await zmx.renameSession('草稿', 'release'), { ok: true });
  const { entries, alive } = await zmx.listSnapshot();
  assert.deepEqual(entries.map(e => e.name), ['release'], '旧名不能还挂在列表上');
  assert.deepEqual([...alive], ['草稿']);
  const [entry] = entries;
  assert.equal(entry?.real, '草稿');
  assert.equal(entry?.cmd.includes('\nexec sleep 600'), true);
  assert.deepEqual(terminal.locate('release', entries), { name: 'release', entry });
  assert.deepEqual(await zmx.killSession('草稿'), { ok: true });
});

test('listSnapshot：和 list 结果一样；zmx 慢的时候不卡事件循环，同时来问的合用一次；失败抛错', { skip }, async () => {
  iso.start('cc-snap', ['sleep', '600']);
  iso.start('草稿二', ['/bin/sh', '-c', 'sleep 600\nexec sleep 600']);
  assert.deepEqual(await zmx.renameSession('草稿二', 'release'), { ok: true });
  const snap = await zmx.listSnapshot();
  assert.deepEqual(snap.entries, await zmx.list());
  assert.deepEqual([...snap.alive].sort(), ['cc-snap', '草稿二']);
  assert.deepEqual(snap.entries.map((e) => e.name).sort(), ['cc-snap', 'release']);

  // 真 zmx 前面垫一个 sleep 0.4：同步部分立刻返回，等它的这段时间里定时器照常跑
  const slow = path.join(work, 'slow-zmx.sh');
  const runs = path.join(work, 'slow-runs');
  fs.writeFileSync(slow, `#!/bin/sh\necho >> '${runs}'\nsleep 0.4\nexec '${iso.real}' "$@"\n`, { mode: 0o755 });
  process.env.HARE_LOCAL_MIGRATION_ZMX = slow;
  try {
    const t0 = Date.now();
    let settledAt = 0;
    const pending = zmx.listSnapshot().then((r) => { settledAt = Date.now(); return r; });
    assert.ok(Date.now() - t0 < 400, `调用本身 ${Date.now() - t0}ms 就返回，不等子进程`);
    let timerAt = 0;
    await new Promise<void>((resolve) => { setTimeout(() => { timerAt = Date.now(); resolve(); }, 50); });
    assert.equal(settledAt, 0, '定时器先于 list 回来');
    assert.ok(timerAt - t0 < 400, `50ms 的定时器 ${timerAt - t0}ms 后就跑了`);
    assert.deepEqual((await pending).entries.map((e) => e.name).sort(), ['cc-snap', 'release']);
    assert.ok(settledAt - t0 >= 400);
    // 跑着的那一次可能比后来的问题更旧：后来的几个合用再跑的一次
    fs.rmSync(runs);
    const asked = [zmx.list(), zmx.list(), zmx.list()];
    assert.deepEqual((await Promise.all(asked)).map(entries => entries.length), [2, 2, 2]);
    assert.equal(fs.readFileSync(runs, 'utf8'), '\n\n', '三次询问跑了两次 zmx list');
    // zmx 跑不起来：抛错，不当成「一个会话都没有」
    process.env.HARE_LOCAL_MIGRATION_ZMX = path.join(work, 'no-such-zmx');
    await assert.rejects(zmx.listSnapshot(), /Cannot list zmx sessions/);
  } finally {
    delete process.env.HARE_LOCAL_MIGRATION_ZMX;
  }
  assert.deepEqual(await zmx.killSession('cc-snap'), { ok: true });
  assert.deepEqual(await zmx.killSession('草稿二'), { ok: true });
});

test('list 记录切分：续行接回上一条，记录开头只认「→ 」或两个空格', () => {
  assert.deepEqual(zmx.listRecords('  name=a\tpid=1\n  name=b\tpid=2\tcmd=x\n\ny\tk=v\n→ name=c\tpid=3\tk=v\n'), [
    '  name=a\tpid=1', '  name=b\tpid=2\tcmd=x\n\ny\tk=v', '→ name=c\tpid=3\tk=v',
  ], '命令里的空行留在记录里，输出结尾的换行不算进最后一条');
  assert.equal(zmx.parseListLine('  name=b\tpid=2\tclients=0\tcreated=5\tcmd=x\ny\thare.name=release')?.name, 'release');
});

test('codex 续跑：错误行号按整份回滚算，重看多少遍都是同一个值，新错误才更大；continue + 回车送进会话', { skip }, async () => {
  const log = path.join(work, 'whip.log');
  const error = 'stream error: model at capacity, please retry';
  assert.equal(matchesWhipError(error), true, '样例文本确实是续跑要认的错误');
  iso.start('cc-whip', ['/bin/sh', '-c', `echo before; echo ${JSON.stringify(error)}; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(RAW)}`], { env: { RAW_INPUT_LOG: log } });
  await until(() => iso.screen('cc-whip').includes('raw-input ready'), '程序就绪');
  const first = await zmx.whipErrorLine('cc-whip', matchesWhipError);
  assert.ok(first !== null && first >= 1);
  assert.equal(await zmx.whipErrorLine('cc-whip', matchesWhipError), first, '没有新错误，行号不变');
  await zmx.notify({ id: 'zmx:cc-whip' }, error);
  await until(async () => (await zmx.whipErrorLine('cc-whip', matchesWhipError))! > first, '新错误的行号更大');
  await zmx.sendLine('zmx:cc-whip', 'continue');
  await until(() => received(log) === 'continue\r', 'continue 送达');
  assert.equal(await zmx.whipErrorLine('nobody', matchesWhipError), null);
  await zmx.killSession('cc-whip');
});

test('zmx list 不和建会话重叠：建之前掐掉进行中的那一次（它会删掉还没 listen 的 socket），建完再列；问的人等到建完以后的清单', { skip }, async () => {
  const log = path.join(work, 'overlap.log');
  const lines = (): string[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const exists = (): boolean => fs.existsSync(path.join(iso.dir, 'cc-overlap'));
  // 记下每次 zmx list 的起止：睡醒了才真的去跑
  const slow = path.join(work, 'slow-list-zmx.sh');
  fs.writeFileSync(slow, `#!/bin/sh\nif [ "$1" = list ]; then echo start >> '${log}'; sleep 0.6; echo list >> '${log}'; fi\nexec '${iso.real}' "$@"\n`, { mode: 0o755 });
  process.env.HARE_LOCAL_MIGRATION_ZMX = slow;
  try {
    const running = zmx.list();
    await until(() => lines().length === 1, '第一次 zmx list 起来了');
    let whileCreating: string[] = [];
    const watch = setInterval(() => {
      const seen = lines();
      if (!exists()) whileCreating = seen;
    }, 2);
    const creating = zmx.startSession('cc-overlap', { cwd: work, create: { labels: ['hare.created=overlap'], argv: ['sleep', '600'] } });
    const during = zmx.list();
    const { client } = await creating;
    clearInterval(watch);
    assert.deepEqual(whileCreating, ['start'], '建的过程中没有起新的');
    client.kill();
    for (const asked of [running, during]) assert.ok((await asked).some((e) => e.name === 'cc-overlap'), '等到的是建完以后的清单');
    assert.deepEqual(lines(), ['start', 'start', 'list', 'start', 'list'], '第一次被掐掉了，没有真的跑到 zmx list');
  } finally {
    delete process.env.HARE_LOCAL_MIGRATION_ZMX;
  }
  assert.deepEqual(await zmx.killSession('cc-overlap'), { ok: true });
});
