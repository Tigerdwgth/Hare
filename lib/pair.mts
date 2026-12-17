import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import daemon from './daemon.js';
import atomic from './atomic-file.js';
import config from './config.js';
import join from './join.js';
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

const help = `hare pair key        在任一端离线生成配对 Key
hare pair host       已接入的机器开启一次配对，回车生成 Key 或输入同一 Key
hare pair connect    新电脑输入 Key，打开本地 Dashboard（--port 7383）
hare pair open       用保存的地址重连，无需再次配对（--port 7383）
hare pair join       把本机注册为开发机，输入 Hare 邀请码（可加 --machine-id 名称）
hare pair off        关闭旧机入口，所有经此入口配对的客户端失效`;

export async function runPair(args: string[]): Promise<number> {
  if (args.includes('--help')) { console.log(help); return 0; }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    port: { type: 'string' }, 'machine-id': { type: 'string' },
    'no-service': { type: 'boolean' }, 'no-hooks': { type: 'boolean' }, 'no-messaging': { type: 'boolean' },
  } });
  const action = positionals[0];
  if (action === 'key') { console.log(newKey()); return 0; }
  if (action === 'off') {
    disableHost();
    console.log('已关闭这台机器的 Tailcat 入口。');
    return 0;
  }
  if (!['host', 'join', 'connect', 'open'].includes(action)) {
    console.log(help);
    return action ? 2 : 0;
  }
  const port = Number(values.port ?? 7383);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口应为 1 到 65535');
  ensureBinary();
  if (action === 'host') { await host(); return 0; }
  const saved = fs.existsSync(savedAddress()) ? fs.readFileSync(savedAddress(), 'utf8') : '';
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
