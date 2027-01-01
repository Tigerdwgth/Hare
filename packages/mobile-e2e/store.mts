// packages/mobile-e2e/store.mts
// 商店截图用的服务端：真 relay、两台真开发机（各一个 daemon）、几个真 zmx 会话和一个项目。会话里是照着念的小脚本，
// 项目、代码、数字都是编的，不出现任何真实的人名、机器名和别家产品的名字。截图由 packages/ios/UITests/StorePictures.swift 拍。
//
//   node packages/mobile-e2e/store.mts --state <文件> --language <en | zh-CN> [--host 127.0.0.1] [--home <目录>]
//
//   --home   示例项目放在哪个目录下：它会原样显示在会话列表里（CI 用 /Users/alice）
//   其余参数、状态文件和结束的办法同 serve.mts。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { CLI, createDaemonRig, until } from '../../tests/helpers/daemon-rig.mts';
import { FixtureCleanup } from '../../tests/helpers/fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason } from '../../tests/helpers/isolated-zmx.mts';
import type { IsolatedZmx } from '../../tests/helpers/isolated-zmx.mts';
import { sessionOwners } from '../../tests/helpers/legacy.mts';
import { stopChild } from '../../tests/helpers/stop-child.mts';
import { SAMPLES } from './store-samples.mts';
import type { Sample, SampleSession } from './store-samples.mts';

/** 会话里的 agent 触发哪个 hook，relay 就认为它在哪个状态。 */
const HOOKS: Record<string, { hook: Record<string, string>; phase: string }> = {
  working: { hook: { hook_event_name: 'UserPromptSubmit', prompt: 'sample' }, phase: 'working' },
  question: { hook: { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' }, phase: 'question' },
  done: { hook: { hook_event_name: 'Stop' }, phase: 'done' },
};
/** 不是界面认得的任何一家，会话旁边就没有厂商的图标和名字。 */
const AGENT = 'sample';
const ACCOUNT = { username: 'admin', password: 'admin-pass' };   // real-relay.js 的管理员，只在这个临时 relay 里有效
const PLAYER = path.join(import.meta.dirname, 'store-player.mjs');

const { values } = parseArgs({ options: {
  host: { type: 'string', default: '127.0.0.1' }, state: { type: 'string' }, language: { type: 'string', default: 'en' }, home: { type: 'string' },
} });
if (!values.state) throw new Error('缺少 --state <文件>');
const sample = SAMPLES[values.language];
if (!sample) throw new Error(`--language 只有 ${Object.keys(SAMPLES).join('、')}`);

/** 示例项目写到 home 下，返回删掉它的函数。已经有同名目录就不动手。 */
function writeProjects(home: string, { projects }: Sample): () => void {
  const made: string[] = [];
  for (const [name, files] of Object.entries(projects)) {
    const dir = path.join(home, name);
    fs.mkdirSync(dir);
    made.push(dir);
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
  }
  return () => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); };
}

async function start(cleanup: FixtureCleanup): Promise<object> {
  const machines = Object.fromEntries((['workbox', 'laptop-a'] as const).map((id) => {
    const zmx = createIsolatedZmx('hst-');
    if (!zmx) throw new Error(String(zmxSkipReason()));
    cleanup.defer(() => zmx.kill());
    return [id, zmx];
  })) as Record<SampleSession['machine'], IsolatedZmx>;
  const owned = (id: string) => sample!.sessions.filter((s) => s.machine === id).map((s) => s.name);

  const rig = await createDaemonRig({
    machine: 'workbox', prefix: 'hare-store-', zmx: machines.workbox, host: values.host, owned: owned('workbox'),
    extraEnv: { TMUX: undefined, TMUX_PANE: undefined, TMUX_TMPDIR: machines.workbox.dir },
  });
  cleanup.defer(() => rig.close());
  const home = values.home ?? path.join(rig.data, 'alice');
  fs.mkdirSync(home, { recursive: true });
  cleanup.defer(writeProjects(home, sample!));

  for (const s of sample!.sessions) {
    const screen = path.join(rig.data, `${s.name}.json`);
    fs.writeFileSync(screen, JSON.stringify(s));
    machines[s.machine].start(s.name, s.lines ? [process.execPath, PLAYER, screen] : ['/bin/sh'], {
      cwd: path.join(home, s.project), cols: 46, rows: 40, env: { PS1: '$ ', ENV: undefined },
    });
  }
  rig.writeConfig();
  await rig.startDaemon();

  // 第二台开发机：照真的走一遍签发和换令牌，再起它自己的 daemon
  const login = await rig.relay.request('POST', '/api/login', { body: ACCOUNT });
  const { body: { code } } = await rig.relay.request('POST', '/api/machines/invite', { token: login.body.token, body: {} });
  const { body: joined } = await rig.relay.request('POST', '/api/machines/join', { body: { code, machineId: 'laptop-a' } });
  for (const name of owned('laptop-a')) sessionOwners().setOwner('laptop-a', name, ACCOUNT.username);
  const second = path.join(rig.data, 'laptop-a');
  for (const dir of ['home', 'hare', 'ipc']) fs.mkdirSync(path.join(second, dir), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(second, 'hare', 'config.json'), JSON.stringify({
    machineId: 'laptop-a', centralServer: { enabled: true, url: rig.relay.wsUrl, machineToken: joined.machineToken },
  }), { mode: 0o600 });
  const secondEnv = rig.env({
    HOME: path.join(second, 'home'), HARE_HOME: path.join(second, 'hare'), CLAUDE_HOOKS_FEISHU_IPC_DIR: path.join(second, 'ipc'),
    HARE_ZMX_DIR: machines['laptop-a'].dir, TMUX_TMPDIR: machines['laptop-a'].dir,
  });
  const log = fs.openSync(path.join(second, 'daemon.log'), 'a');
  const daemon = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env: secondEnv, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  cleanup.defer(() => stopChild(daemon));

  const online = (id: string) => rig.relay.relay.machines.get(id)?.sessions ?? [];
  for (const s of sample!.sessions) await until(() => online(s.machine).some((it) => it.sessionId === s.name), `${s.machine} 上报会话 ${s.name}`, 60_000);
  for (const s of sample!.sessions) if (s.state) {
    const { hook, phase } = HOOKS[s.state]!;
    rig.hookFrom({
      ZMX_SESSION: s.name, ZMX_DIR: machines[s.machine].dir,
      ...(s.machine === 'laptop-a' ? { HOME: secondEnv.HOME, HARE_HOME: secondEnv.HARE_HOME, CLAUDE_HOOKS_FEISHU_IPC_DIR: secondEnv.CLAUDE_HOOKS_FEISHU_IPC_DIR, HARE_ZMX_DIR: secondEnv.HARE_ZMX_DIR } : {}),
    }, { ...hook, session_id: `conversation-${s.name}`, hare_agent: AGENT });
    await until(() => rig.relay.relay._notifier.byMachine.get(s.machine)?.get(s.name)?.phase === phase, `${s.name} 进入 ${s.state}`, 20_000);
  }

  const folders = await import('../../packages/server/session-folders.mts');
  folders.init(rig.data);
  const folder = folders.createFolder(ACCOUNT.username, sample!.folder)!;
  for (const s of sample!.sessions) if (s.inFolder) folders.assignSession(ACCOUNT.username, s.machine, s.name, folder.id);
  const [main, ...others] = sample!.documents.map((file) => ({ machineId: 'workbox', path: path.join(home, file), name: path.basename(file) }));
  (await import('../../packages/server/project-pages.mts')).editPage(folder.id, { action: 'main', document: main! });
  for (const document of others) folders.updatePanel(ACCOUNT.username, folder.id, { collection: 'documents', action: 'add', kind: 'local', ...document });
  for (const text of sample!.todos) folders.updatePanel(ACCOUNT.username, folder.id, { collection: 'todos', action: 'add', text });
  return { origin: `http://${values.host}:${rig.relay.port}`, ...ACCOUNT, language: values.language, folder: sample!.folder, documents: sample!.documents.map((file) => path.basename(file)) };
}

const cleanup = new FixtureCleanup();
const stopped = Promise.race([once(process, 'SIGTERM'), once(process, 'SIGINT')]);
const output = path.resolve(values.state);
let failed = false;
try {
  const state = await start(cleanup);
  // 先写临时名再改名：等着这个文件出现的脚本不会读到半截
  fs.writeFileSync(`${output}.tmp`, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(`${output}.tmp`, output);
  cleanup.defer(() => fs.rmSync(output));
  console.log(`[store] ready: ${(state as { origin: string }).origin}/m`);
  await stopped;
} catch (error) {
  console.error(error);
  failed = true;
} finally {
  await cleanup.close();
}
process.exit(failed ? 1 : 0);
