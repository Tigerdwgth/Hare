// tests/session-folders-e2e.test.mts
// 项目文件夹的整条链路：真浏览器 WS → 真 relay（tests/helpers/real-relay.js）→ 真 daemon（进程内的 WsClient）
// → 私有 tmux server 里的真会话 + 开发机上真的旧 session-folders.json。不扮演任何一端。
//
// 验的是「搬家」这件事本身：开发机上已有的文件夹与归属自动进到 relay 的跨机器文件夹里、只进一次；
// 此后的文件夹操作全在 relay 上完成，开发机上的旧文件一个字节都不动（回退用）；
// 会话真改了 tmux 名之后还在原来的文件夹里。daemon 用的是没改过的线上代码 —— 它不认任何新消息，也不需要认。
// 本文件改了 HOME / HARE_HOME，所以单独成文件（node --test 每个文件一个进程）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from '../packages/server/session-folders.mts';
import type { FolderView } from '../packages/server/session-folders.mts';
import { named, lastTreeIn, filingIn } from '../packages/server/tests/helpers/folder-wire.mts';
import type { Filing } from '../packages/server/tests/helpers/folder-wire.mts';
// 这两个助手自己不读 HOME / DB_PATH（real-relay 是在 startRealRelay() 里设好 DB_PATH 之后才 require 服务端模块的），可以静态 import
import isolatedTmux from './helpers/isolated-tmux.js';
import realRelay from './helpers/real-relay.js';

const { createIsolatedTmux } = isolatedTmux;
const { startRealRelay } = realRelay;

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-folders-e2e-')));
process.env.HOME = path.join(TMP, 'home');
process.env.HARE_HOME = path.join(TMP, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(TMP, 'ipc');
for (const d of [process.env.HOME, process.env.HARE_HOME, process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR]) fs.mkdirSync(d, { recursive: true });
// daemon 连上 relay 就会扫 tmux 会话：给它一个私有 tmux server，绝不碰用户正在用的那个
const iso = createIsolatedTmux('hare-fe2e-');
if (iso) iso.useInProcess();

// lib/ws-client.js 在加载的那一刻就按 os.homedir() 算好要扫描的目录，服务端模块一加载就读 DB_PATH。
// 静态 import 会先于上面那些 process.env 赋值执行，所以这几个模块在 before() 里动态加载；这里只取类型，不触发加载。
type WsClientClass = typeof import('../lib/ws-client.js').WsClient;
type PtyManagerClass = typeof import('../lib/pty-manager.js').PtyManager;
let WsClient: WsClientClass;
let PtyManager: PtyManagerClass;

const MACHINE = 'workbox';
const skip = !iso ? '本机没有 tmux' : false;
const LEGACY_FILE = path.join(process.env.HARE_HOME, 'session-folders.json');
// 开发机上搬家之前的数据：两级文件夹，api 在子文件夹里，notes 在父文件夹里，loose 没分组
const LEGACY = {
  folders: [
    { id: 'old-arm', name: '机械臂', parentId: null },
    { id: 'old-api', name: '接口', parentId: 'old-arm' },
    { id: 'old-empty', name: '空着的旧文件夹', parentId: null },
  ],
  assignments: { api: 'old-api', notes: 'old-arm', 'long-gone': 'old-arm' },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 轮询到 pred 给出真值为止，返回那个值。 */
async function until<T>(pred: () => T, what: string, ms = 8000): Promise<Exclude<T, false | 0 | '' | null | undefined>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = pred();
    if (v) return v as Exclude<T, false | 0 | '' | null | undefined>;
    await sleep(10);
  }
  throw new Error(`超时：${what}`);
}

type RelayEnv = Awaited<ReturnType<typeof startRealRelay>>;
let relayEnv: RelayEnv;
let client: InstanceType<WsClientClass>;
let pty: InstanceType<PtyManagerClass>;
let browser: Awaited<ReturnType<RelayEnv['openAdminBrowser']>>;

const lastTree = () => lastTreeIn(browser.msgs);
/** 浏览器最近收到的树里叫这个名字的文件夹：等它出现时用 folderNamed（没有就是 undefined），已经该在了用 folder（没有就失败）。 */
const folderNamed = (name: string): FolderView | undefined => lastTree()?.find((f) => f.name === name);
const folder = (name: string): FolderView => named(lastTree() ?? [], name);
/** 浏览器最近一次收到的会话列表里，每个会话在哪个文件夹：{ sessionId: folderId }。 */
const filing = () => filingIn(browser.msgs, MACHINE);
const filedAs = (expected: Filing, what: string) => until(
  () => JSON.stringify(filing()) === JSON.stringify(expected),
  `${what}（现在是 ${JSON.stringify(filing())}）`,
);
const send = (msg: object) => browser.send(JSON.stringify(msg));
/** 在私有 tmux server 上执行一条 tmux 命令（显式 -S，见 helpers/isolated-tmux.js）。 */
function tmux(args: string[]) {
  assert.ok(iso, '本机没有 tmux');
  return iso.tmux(args);
}

function startDaemon() {
  pty = new PtyManager();
  client = new WsClient({ url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE, ptyManager: pty });
  client.connect();
  return until(() => relayEnv.relay.machines.get(MACHINE)?.sessionsKnown, 'daemon 连上 relay 并报了会话');
}

before(async () => {
  if (skip) return;
  ({ WsClient } = (await import('../lib/ws-client.js')).default);
  ({ PtyManager } = (await import('../lib/pty-manager.js')).default);
  for (const name of ['api', 'notes', 'loose']) {
    const r = tmux(['new-session', '-d', '-s', name, '-c', TMP]);
    assert.equal(r.status, 0, `起 tmux 会话 ${name} 失败：${r.stderr}`);
  }
  fs.writeFileSync(LEGACY_FILE, JSON.stringify(LEGACY, null, 2));

  relayEnv = await startRealRelay({ dataDir: TMP, machineId: MACHINE });
  store.init(TMP);
  // 这三个会话是 admin 的（线上是打开会话时登记的归属）；旧文件夹的主人由 relay 按里面会话的归属反推
  const owners = (await import('../packages/server/session-owners.js')).default;
  for (const name of ['api', 'notes', 'loose']) owners.setOwner(MACHINE, name, 'admin');
  await startDaemon();
  browser = await relayEnv.openAdminBrowser();
});

after(async () => {
  if (iso) {
    browser?.close();
    client?.disconnect();
    pty?.destroyAll();
    await relayEnv?.close();
    iso.kill();   // 只收 -S 指定的这个私有 server
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('开发机上的旧文件夹自动导进 relay 的项目文件夹：树形、会话归属都在；旧文件原样不动', { skip }, async () => {
  await until(() => folderNamed('接口'), '浏览器收到导入后的树');
  const arm = folder('机械臂');
  const api = folder('接口');
  assert.equal(api.parentId, arm.id, '子文件夹还在父文件夹下面');
  assert.equal(arm.parentId, null);
  assert.notEqual(arm.id, 'old-arm', '用的是 relay 生成的新 id');
  // 空文件夹里没有会话可以反推主人，但它不挂在别人的树下 → 留在开发机上，不进任何人的树
  assert.equal(folderNamed('空着的旧文件夹'), undefined);
  await filedAs({ api: api.id, loose: null, notes: arm.id }, '会话落在导入后的文件夹里');
  assert.equal(browser.msgs.some((m) => m.type === 'folders'), false, '开发机的旧树不再下发给浏览器');
  assert.deepEqual(JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf8')), LEGACY, '开发机上的旧数据保留');
  // 落在 users.db 同目录
  const onDisk: { folders: { owner: string; name: string }[] } = JSON.parse(fs.readFileSync(path.join(TMP, store.FILE_NAME), 'utf8'));
  assert.deepEqual(onDisk.folders.map((f) => [f.owner, f.name]), [['admin', '机械臂'], ['admin', '接口']]);
});

test('之后的文件夹操作全在 relay 上：新建、归类、拿出来，开发机上的旧文件一个字节都不变', { skip }, async () => {
  const before = fs.readFileSync(LEGACY_FILE);
  const arm = folder('机械臂');
  const api = folder('接口');
  send({ type: 'create_folder', name: '官网', parentId: null });
  const site = await until(() => folderNamed('官网'), '新文件夹推回来');
  send({ type: 'move_session', machineId: MACHINE, sessionId: 'loose', folderId: site.id });
  await filedAs({ api: api.id, loose: site.id, notes: arm.id }, 'loose 进了新文件夹');
  send({ type: 'move_session', machineId: MACHINE, sessionId: 'notes', folderId: null });
  await filedAs({ api: api.id, loose: site.id, notes: null }, 'notes 从文件夹里拿出来了');

  // daemon 再全量扫一轮（浏览器连上时都会触发），旧文件里 notes 仍然写着在「机械臂」里 —— 不能被它塞回去
  send({ type: 'scan_history', machineId: '_all' });
  client._handleMessage(JSON.stringify({ type: 'scan_active' }));
  await sleep(300);
  assert.deepEqual(filing(), { api: api.id, loose: site.id, notes: null });
  assert.ok(fs.readFileSync(LEGACY_FILE).equals(before), '旧文件没有被改');
  assert.equal(lastTree()?.filter((f) => f.name === '机械臂').length, 1, '重扫没有把旧文件夹再导一遍');
});

test('会话真改了 tmux 名（sessionId 跟着变）：还在原来的文件夹里', { skip }, async () => {
  const api = folder('接口');
  send({ type: 'rename_session', machineId: MACHINE, sessionId: 'api', newName: 'api-v2' });
  await until(() => browser.msgs.find((m) => m.type === 'session_renamed' && m.newSessionId === 'api-v2'), '改名成功的回推');
  await until(() => filing()?.['api-v2'] === api.id, `api-v2 仍在「接口」里（现在是 ${JSON.stringify(filing())}）`);
  assert.equal(Object.keys(filing() ?? {}).includes('api'), false);
  assert.equal(tmux(['has-session', '-t', '=api-v2']).status, 0, 'tmux 里真的改了名');
});

test('daemon 断线重连、relay 重新载入数据：文件夹不多不少，归属原样', { skip }, async () => {
  const treeBefore = JSON.stringify(lastTree());
  const filingBefore = filing();
  client.disconnect();
  pty.destroyAll();
  await until(() => !relayEnv.relay.machines.has(MACHINE), 'daemon 下线');
  // relay 这边只留磁盘上的数据（等同进程重启后重新 init）
  store._resetForTest();
  store.init(TMP);
  await startDaemon();
  // 重连后 daemon 会把同一份旧文件夹再报一遍
  await until(() => relayEnv.relay.machines.get(MACHINE)?.legacyFoldersClaimed, '重连后的 folders 已处理');
  send({ type: 'scan_history', machineId: '_all' });
  client._handleMessage(JSON.stringify({ type: 'scan_active' }));
  await sleep(300);
  assert.equal(JSON.stringify(store.listFolders('admin')), treeBefore);
  assert.deepEqual(filing(), filingBefore);
});
