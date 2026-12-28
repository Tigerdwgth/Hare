// tests/project-docs-roundtrip.test.js
// 项目文档面板的整条链路：真浏览器 WS → 真 relay（tests/helpers/real-relay.js）→ 真 daemon（进程内的 WsClient）
// → 真实临时 git 仓库里的文件 → 回执原路返回。不扮演任何一端。
// 本文件改了 HOME / HARE_HOME，所以单独成文件（node --test 每个文件一个进程）。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-pdocs-rt-')));
process.env.HOME = path.join(TMP, 'home');
process.env.HARE_HOME = path.join(TMP, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(TMP, 'ipc');
for (const d of [process.env.HOME, process.env.HARE_HOME, process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR]) fs.mkdirSync(d, { recursive: true });
// daemon 枚举本测试的私有 zmx 目录。
const iso = createIsolatedZmx('hare-pdr-');
if (iso) iso.useInProcess();

const { startRealRelay } = require('./helpers/real-relay');
const { WsClient } = require('../lib/ws-client');
const { PtyManager } = require('../lib/pty-manager');

const MACHINE = 'docs-a';
const REPO = path.join(TMP, 'repo');
const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;
const skip = !iso ? '本机没有 zmx' : !hasGit ? '本机没有 git' : false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = pred();
    if (v) return v;
    await sleep(10);
  }
  throw new Error(`超时：${what}`);
}

function git(...args) {
  const r = spawnSync('git', args, {
    cwd: REPO, encoding: 'utf8',
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
}

function write(rel, content) {
  const abs = path.join(REPO, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

let relayEnv, client, pty, browser, bystander;
let seq = 0;

/** 浏览器发一条带 requestId 的请求，等对应类型、同一个 requestId 的回执。 */
async function ask(ws, payload, replyType) {
  const requestId = `req-${++seq}`;
  ws.send(JSON.stringify({ machineId: MACHINE, requestId, ...payload }));
  return until(() => ws.msgs.find((m) => m.type === replyType && m.requestId === requestId), `${payload.type} 的回执`);
}

async function readFile(ws, filePath, extra = {}) {
  return ask(ws, { type: 'read_file', path: filePath, ...extra }, 'file_content');
}

before(async () => {
  if (skip) return;
  fs.mkdirSync(REPO, { recursive: true });
  git('init', '-q', '-b', 'main');
  write('README.md', '# 项目\n');
  write('CLAUDE.md', '# 规矩\n');
  write('docs/design.md', '# 设计\n\n![图](img/arch.png)\n');
  write('docs/img/arch.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]));
  write('docs/report.html', '<!doctype html><link rel="stylesheet" href="report.css"><h1>报告</h1>');
  write('docs/report.css', 'h1 { color: teal; }\n');
  write('src/main.js', '1\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  fs.appendFileSync(path.join(REPO, 'CLAUDE.md'), '\nagent 加了一条\n');
  write('docs/plan.md', '# 新计划\n');

  relayEnv = await startRealRelay({ dataDir: TMP, machineId: MACHINE });
  pty = new PtyManager();
  client = new WsClient({ url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE, ptyManager: pty });
  client.connect();
  await until(() => relayEnv.relay.machines.has(MACHINE), 'daemon 连上 relay');
  browser = await relayEnv.openAdminBrowser();
  bystander = await relayEnv.openAdminBrowser();
});

after(async () => {
  if (!skip) {
    browser?.close();
    bystander?.close();
    client?.disconnect();
    pty?.destroyAll();
    await relayEnv?.close();
    iso.kill();   // 只收 -S 指定的这个私有 server
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('list_project_docs：从仓库子目录问，拿到工作区顶层的文档清单与 git 状态；回执只给发起的浏览器', { skip }, async () => {
  const r = await ask(browser, { type: 'list_project_docs', cwd: path.join(REPO, 'src') }, 'project_docs');
  assert.equal(r.error, undefined);
  assert.equal(r.machineId, MACHINE);
  assert.equal(r.cwd, path.join(REPO, 'src'));
  assert.equal(r.root, REPO);
  assert.equal(r.git, true);
  assert.deepEqual(r.docs.map((d) => [d.path, d.kind, d.group, d.git]), [
    ['README.md', 'md', 'core', 'clean'],
    ['CLAUDE.md', 'md', 'core', 'modified'],
    ['docs/design.md', 'md', 'docs', 'clean'],
    ['docs/plan.md', 'md', 'docs', 'untracked'],
    ['docs/report.html', 'html', 'docs', 'clean'],
  ]);
  assert.deepEqual(r.capsHit, []);
  assert.deepEqual(r.limits, { maxDocs: 1000, maxEntries: 50000 });
  assert.equal(r.docs[0].size, fs.statSync(path.join(REPO, 'README.md')).size);
  await sleep(100);
  assert.equal(bystander.msgs.some((m) => m.type === 'project_docs'), false, '别的浏览器不该收到');
});

test('list_project_docs：同一个目录连着问两次（自动刷新），两条回执各回各的', { skip }, async () => {
  const [a, b] = await Promise.all([
    ask(browser, { type: 'list_project_docs', cwd: REPO }, 'project_docs'),
    ask(browser, { type: 'list_project_docs', cwd: REPO }, 'project_docs'),
  ]);
  assert.notEqual(a.requestId, b.requestId);
  assert.equal(a.docs.length, 5);
  assert.equal(b.docs.length, 5);
});

test('list_project_docs 带 knownHash：relay 原样转给开发机，清单没变只回 unchanged；新写了文档后回整份和新的 hash', { skip }, async () => {
  const { LIST_CACHE_MS } = require('../lib/project-docs-list.mts');
  const first = await ask(browser, { type: 'list_project_docs', cwd: REPO }, 'project_docs');
  assert.match(first.hash, /^[0-9a-f]{64}$/);
  const same = await ask(browser, { type: 'list_project_docs', cwd: path.join(REPO, 'src'), knownHash: first.hash }, 'project_docs');
  assert.equal(same.unchanged, true);
  assert.equal(same.hash, first.hash);
  assert.equal(same.docs, undefined, '没变不传清单');
  assert.equal(same.machineId, MACHINE);
  // 不带 knownHash 的请求照旧整份（飞书同步只为取项目根）
  assert.equal((await ask(browser, { type: 'list_project_docs', cwd: REPO }, 'project_docs')).docs.length, first.docs.length);

  const file = write('docs/knownhash.md', '# 新写的\n');
  try {
    await sleep(LIST_CACHE_MS + 100);   // 开发机按项目根把清单留 5 秒（几个观众合并扫描）
    const changed = await ask(browser, { type: 'list_project_docs', cwd: REPO, knownHash: first.hash }, 'project_docs');
    assert.equal(changed.unchanged, undefined);
    assert.notEqual(changed.hash, first.hash);
    assert.equal(changed.docs.find((d) => d.path === 'docs/knownhash.md')?.git, 'untracked');
  } finally {
    fs.rmSync(file);
  }
  await sleep(LIST_CACHE_MS + 100);   // 别的用例按原来的清单断言
});

test('list_project_docs：目录不存在 / 不是绝对路径 / 在黑名单里，回执带 error', { skip }, async () => {
  assert.match((await ask(browser, { type: 'list_project_docs', cwd: path.join(TMP, 'nope') }, 'project_docs')).error, /ENOENT/);
  assert.match((await ask(browser, { type: 'list_project_docs', cwd: 'relative' }, 'project_docs')).error, /绝对路径/);
  fs.mkdirSync(path.join(process.env.HOME, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(process.env.HOME, '.ssh', 'README.md'), 'k');
  const denied = await ask(browser, { type: 'list_project_docs', cwd: path.join(process.env.HOME, '.ssh') }, 'project_docs');
  assert.equal(denied.error, 'Access denied');
  assert.equal(denied.docs, undefined);
});

test('read_file：超过 100KB 的 markdown / html 照常打开，其它文件还是 100KB；超过各自上限有明确报错', { skip }, async () => {
  const bigMd = write('docs/big.md', `# 大文档\n\n${'一行正文，凑够长度。\n'.repeat(12000)}`);
  const size = fs.statSync(bigMd).size;
  assert.ok(size > 300 * 1024, `测试文档要明显超过旧的 100KB 上限（实际 ${size}）`);
  const md = await readFile(browser, bigMd);
  assert.equal(md.error, undefined);
  assert.equal(md.content, fs.readFileSync(bigMd, 'utf8'));
  assert.equal(md.size, size);
  assert.equal(md.mtime, Math.round(fs.statSync(bigMd).mtimeMs));

  const bigHtml = write('docs/big.html', `<h1>报告</h1>${'<p>数据行</p>\n'.repeat(80000)}`);
  assert.ok(fs.statSync(bigHtml).size > 1024 * 1024);
  const html = await readFile(browser, bigHtml);
  assert.equal(html.content.length, fs.readFileSync(bigHtml, 'utf8').length);

  const bigTxt = write('docs/big.txt', 'x'.repeat(150 * 1024));
  assert.equal((await readFile(browser, bigTxt)).error, 'File too large (150KB > 100KB)');

  const hugeMd = write('docs/huge.md', 'x'.repeat(2049 * 1024));
  const huge = await readFile(browser, hugeMd);
  assert.equal(huge.content, undefined, '超限不能悄悄截断着给');
  assert.equal(huge.error, 'File too large (2049KB > 2048KB)');
});

test('read_file：文件没了、没权限，回执带 code，浏览器才说得出人话', { skip }, async () => {
  assert.equal((await readFile(browser, path.join(REPO, 'nope.md'))).code, 'file_not_found');
  if (process.getuid() === 0) return;   // root 什么都读得到
  const secret = write('docs/locked.md', '# x\n');
  fs.chmodSync(secret, 0);
  try { assert.equal((await readFile(browser, secret)).code, 'access_denied'); } finally { fs.rmSync(secret); }
});

test('read_file 带 knownMtime：没变只回 unchanged，改过之后回新正文', { skip }, async () => {
  const file = write('docs/live.md', '# 第一版\n');
  const first = await readFile(browser, file);
  assert.equal(first.content, '# 第一版\n');

  const same = await readFile(browser, file, { knownMtime: first.mtime });
  assert.equal(same.unchanged, true);
  assert.equal(same.content, undefined);
  assert.equal(same.mtime, first.mtime);

  // 文件系统的修改时间可能只有毫秒精度：把时间显式往后拨，等价于 agent 过了一会儿改了文档
  fs.writeFileSync(file, '# 第二版\n');
  const later = new Date(first.mtime + 5000);
  fs.utimesSync(file, later, later);
  const changed = await readFile(browser, file, { knownMtime: first.mtime });
  assert.equal(changed.unchanged, undefined);
  assert.equal(changed.content, '# 第二版\n');
  assert.equal(changed.mtime, first.mtime + 5000);
});

test('read_project_asset：文档引用的图片、样式经同一条链路读回；根外的、类型不支持的被拒并说明原因', { skip }, async () => {
  const png = await ask(browser, { type: 'read_project_asset', cwd: path.join(REPO, 'docs'), path: path.join(REPO, 'docs/img/arch.png') }, 'project_asset');
  assert.equal(png.error, undefined);
  assert.equal(png.machineId, MACHINE);
  assert.equal(png.mime, 'image/png');
  assert.deepEqual([...Buffer.from(png.data, 'base64')], [0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
  assert.equal(png.path, path.join(REPO, 'docs/img/arch.png'));

  const css = await ask(browser, { type: 'read_project_asset', cwd: REPO, path: 'docs/report.css' }, 'project_asset');
  assert.equal(css.mime, 'text/css;charset=utf-8');
  assert.equal(Buffer.from(css.data, 'base64').toString('utf8'), 'h1 { color: teal; }\n');

  fs.writeFileSync(path.join(TMP, 'outside.png'), 'OUT');
  const outside = await ask(browser, { type: 'read_project_asset', cwd: REPO, path: path.join(TMP, 'outside.png') }, 'project_asset');
  assert.equal(outside.data, undefined);
  assert.equal(outside.error, '不在项目目录内');
  const dotdot = await ask(browser, { type: 'read_project_asset', cwd: REPO, path: '../outside.png' }, 'project_asset');
  assert.equal(dotdot.error, '不在项目目录内');
  const source = await ask(browser, { type: 'read_project_asset', cwd: REPO, path: 'CLAUDE.md' }, 'project_asset');
  assert.equal(source.error, '不支持的资源类型：.md');
  await sleep(100);
  assert.equal(bystander.msgs.some((m) => m.type === 'project_asset'), false, '别的浏览器不该收到');
});

test('两类请求与文件浏览器同一套准入：登记为开放通道，机器不在线时不转发也不登记等待', { skip }, async () => {
  const { BROWSER_POLICY } = require('../packages/server/relay.js');
  assert.deepEqual(BROWSER_POLICY.list_project_docs, BROWSER_POLICY.list_dir);
  assert.deepEqual(BROWSER_POLICY.read_project_asset, BROWSER_POLICY.read_file);
  const before = relayEnv.relay._pendingReplies.size;
  browser.send(JSON.stringify({ type: 'list_project_docs', machineId: 'ghost', cwd: REPO, requestId: 'ghost-1' }));
  await sleep(100);
  assert.equal(relayEnv.relay._pendingReplies.size, before);
  // 少了 machineId 的请求在鉴权这一步就被拒，到不了开发机
  browser.msgs.length = 0;
  browser.send(JSON.stringify({ type: 'list_project_docs', cwd: REPO, requestId: 'no-machine' }));
  await sleep(100);
  assert.equal(browser.msgs.some((m) => m.type === 'project_docs'), false);
});

test('a delayed read from a superseded daemon cannot settle the replacement connection’s request', { skip }, async () => {
  const first = relayEnv.relay.machines.get(MACHINE).ws;
  const replacementPty = new PtyManager();
  const replacement = new WsClient({
    url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE, ptyManager: replacementPty,
  });
  const file = write('connection.md', 'First connection');
  const request = (requestId) => browser.send(JSON.stringify({ type: 'read_file', machineId: MACHINE, path: file, requestId }));
  const readAtDaemon = (ws) => new Promise(resolve => {
    const onMessage = (raw) => {
      if (JSON.parse(raw).type === 'read_file') { ws.off('message', onMessage); resolve(); }
    };
    ws.on('message', onMessage);
  });
  first.pause();
  try {
    const firstRead = readAtDaemon(client._ws);
    request('old-read');
    await firstRead;
    replacement.connect();
    const second = await until(() => {
      const socket = relayEnv.relay.machines.get(MACHINE).ws;
      return socket !== first && socket;
    }, 'replacement daemon');
    second.pause();
    write('connection.md', 'Replacement connection');
    const secondRead = readAtDaemon(replacement._ws);
    request('current-read');
    await secondRead;
    const oldClosed = new Promise(resolve => first.once('close', resolve));
    first.resume();
    await oldClosed;
    second.resume();
    const reply = await until(() => browser.msgs.find(m => m.requestId === 'current-read'), 'current read result');
    assert.equal(reply.content, 'Replacement connection');
  } finally {
    first.resume();
    replacement.disconnect();
    replacementPty.destroyAll();
  }
});
