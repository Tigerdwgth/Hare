import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import daemon from './daemon.js';
import atomic from './atomic-file.js';
import config from './config.js';
import join from './join.js';
import { dispatch, share } from './pair-share.mts';
import { promptHidden } from './prompt.mts';
import { runSetup } from './setup.mts';
import { disableHost, enableHost, ensureBinary, forward, savedAddress, startTailcat } from './tailcat.mts';

const newKey = () => 'hare_' + randomBytes(16).toString('base64url');

export function normalizeKey(value: string): string {
  const key = value.trim();
  if (/^hare_[A-Za-z0-9_-]{22}$/.test(key)) return key;
  if (/^vai_[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{20}$/i.test(key)) return 'vai_' + key.slice(4).toUpperCase();
  throw new Error('请输入 hare pair key 生成的完整 Key，或 Hare 开发机邀请码');
}

async function receive(key: string) {
  console.log('正在通过 Tailcat 寻找旧机 …');
  const exchange = startTailcat('receive', { code: key });
  const address = await exchange.ready;
  await exchange.done;
  atomic.writeFileAtomic(savedAddress(), address);
  return address;
}

async function host() {
  if (!daemon.isRunning()) throw new Error('请先在已接入 Hare 的旧机启动 daemon');
  const typed = await promptHidden('配对 Key（回车自动生成，也可粘贴开发机邀请码）: ');
  const key = typed ? normalizeKey(typed) : newKey();
  const address = await enableHost(daemon.readPidFile()!.pid);
  const exchange = startTailcat('offer', { code: key, address });
  await exchange.ready;
  if (!typed) console.log('配对 Key（请私下传给新机）: ' + key);
  console.log('请在新机执行 hare pair connect 并输入同一个 Key。如需用邀请码直接注册，执行 hare pair join。等待 5 分钟，Ctrl+C 取消。');
  await exchange.done;
  console.log('已交付入口地址。旧机 daemon 会保持入口在线。');
}

async function transfer(action: 'send' | 'recv', args: string[], to?: string): Promise<void> {
  if (action === 'send' && !args.length) throw new Error('用法: hare pair send <文件> [更多文件 …]');
  if (action === 'recv' && args.length > 1) throw new Error('用法: hare pair recv [保存目录]');
  const code = action === 'send' ? 'harefile_' + randomBytes(16).toString('base64url') : await promptHidden('文件接收码: ');
  if (!/^harefile_[A-Za-z0-9_-]{22}$/.test(code)) throw new Error('请粘贴发送方 hare pair send 显示的文件接收码');
  ensureBinary();
  const job = startTailcat(action, action === 'send' ? { code, files: args } : { code, dir: path.resolve(args[0] ?? '.') });
  await job.ready;
  if (to) {
    const cancel = new AbortController();
    try {
      const files = args.map(file => ({ name: path.basename(file), size: fs.statSync(file).size }));
      console.log('正在等待对方确认收件 …');
      await Promise.all([job.done, dispatch({ type: 'request', id: to, offer: { type: 'files', files, code } }, cancel.signal)]);
      console.log('对方已确认保存全部文件。');
    } finally {
      cancel.abort();
      job.stop();
    }
    return;
  }
  if (action === 'send') {
    console.log('文件接收码: ' + code);
    console.log('请在对方电脑运行 hare pair recv [保存目录] 并粘贴此码。五分钟内有效，仅供一次接收。');
  } else {
    console.log('正在通过 Tailcat 连接发送方 …');
  }
  await job.done;
  console.log(action === 'send' ? '对方已确认保存全部文件。' : '接收完成。');
}

const help = `hare pair share <名称> [--dir 目录] [--codex 启动器]  前台共享，逐次确认，默认仅收文件
hare pair peers                       入口机列出正在共享的电脑
hare pair task <共享ID> "任务内容"     请求对方在当前目录启动 Codex
hare pair send --to <共享ID> <文件> …  直接请求对方收件
hare pair send <文件> [更多文件 …]  发送文件，生成一次性接收码
hare pair recv [保存目录]            输入接收码，默认保存到当前目录
hare pair key        在任一端离线生成配对 Key
hare pair host       已接入的机器开启一次配对，回车生成 Key 或输入同一 Key
hare pair connect    新电脑输入 Key，打开本地 Dashboard（--port 7383）
hare pair open       用保存的地址重连，无需再次配对（--port 7383）
hare pair join       把本机注册为开发机，输入 Hare 邀请码（可加 --machine-id 名称）
hare pair off        关闭旧机入口，所有经此入口配对的客户端失效`;

export async function runPair(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    to: { type: 'string' }, dir: { type: 'string' }, codex: { type: 'string' },
    help: { type: 'boolean' }, port: { type: 'string' }, 'machine-id': { type: 'string' },
    'no-service': { type: 'boolean' }, 'no-hooks': { type: 'boolean' }, 'no-messaging': { type: 'boolean' },
  } });
  if (values.help) { console.log(help); return 0; }
  const action = positionals[0];
  if (values.to !== undefined && (action !== 'send' || !values.to)) throw new Error('用法: hare pair send --to <共享ID> <文件>');
  if (action !== 'share' && (values.codex !== undefined || values.dir !== undefined)) throw new Error('--dir 和 --codex 仅用于 hare pair share');
  if (action === 'peers') {
    const peers = await dispatch({ type: 'list' });
    if (!peers.length) console.log('暂无共享，请在配对端运行 hare pair share <名称>');
    for (const p of peers) console.log(p.id, p.name, p.tasks ? '收件 + Codex' : '仅收件');
    return 0;
  }
  if (action === 'task') {
    const [, id, prompt] = positionals;
    if (positionals.length !== 3 || !prompt.trim()) throw new Error('用法: hare pair task <共享ID> "任务内容"');
    console.log('正在等待对方确认并执行 …');
    await dispatch({ type: 'request', id, offer: { type: 'task', prompt } });
    console.log('对方的 Codex 已成功退出。');
    return 0;
  }
  if (action === 'send' || action === 'recv') {
    await transfer(action, positionals.slice(1), values.to);
    return 0;
  }
  if (action === 'key') { console.log(newKey()); return 0; }
  if (action === 'off') {
    disableHost();
    console.log('已关闭这台机器的 Tailcat 入口。');
    return 0;
  }
  if (!['host', 'join', 'connect', 'open', 'share'].includes(action)) {
    console.log(help);
    return action ? 2 : 0;
  }
  const port = Number(values.port ?? 7383);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口应为 1 到 65535');
  ensureBinary();
  if (action === 'host') { await host(); return 0; }
  const saved = fs.existsSync(savedAddress()) ? fs.readFileSync(savedAddress(), 'utf8') : '';
  if (action === 'share') {
    if (positionals.length !== 2) throw new Error('用法: hare pair share <名称> [--dir 目录] [--codex 启动器]');
    await share(saved || config.readRawConfig().centralServer?.tailcatAddress || '', positionals[1], path.resolve(values.dir ?? '.'), values.codex);
    return 0;
  }
  if (action === 'join') {
    if (daemon.isRunning() || config.readRawConfig().centralServer?.machineToken) {
      throw new Error('本机已有开发机配置。仅访问 Dashboard 请用 hare pair connect。');
    }
    const code = normalizeKey(await promptHidden('Hare 开发机邀请码: '));
    if (!code.startsWith('vai_')) throw new Error('注册需要开发机邀请码。仅访问请用 hare pair connect。');
    const address = saved || await receive(code);
    const tunnel = forward(address, 0);
    try {
      const server = 'http://127.0.0.1:' + await tunnel.ready;
      await join.join({ server, code, machineId: values['machine-id'], tailcatAddress: address });
    } finally {
      tunnel.stop();
      await tunnel.done;
    }
    const result = await runSetup({ service: !values['no-service'], hooks: !values['no-hooks'], messaging: !values['no-messaging'] });
    return result.ok ? 0 : 1;
  }
  const address = action === 'open' ? saved : await receive(normalizeKey(await promptHidden('配对 Key: ')));
  if (!address) throw new Error('尚未配对，先用 hare pair connect');
  const tunnel = forward(address, port);
  console.log('请打开 http://127.0.0.1:' + await tunnel.ready + '/ 用原账号登录。Ctrl+C 断开，hare pair open 重连。');
  await tunnel.done;
  return 0;
}
