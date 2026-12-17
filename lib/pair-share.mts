import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { WebSocket } from 'ws';
import { rememberHostSsh } from './pair-ssh.mts';
import { desktopApprove, type ShareSettings } from './pair-desktop.mts';
import { forward, hostStatus, sshEndpoint, startTailcat } from './tailcat.mts';
import { maxPayload, pingInterval, sharePath, type Command, type Offer, type PeerInfo } from './pair-hub.mts';

export async function dispatch(command: Command, signal?: AbortSignal): Promise<PeerInfo[]> {
  const state = fs.existsSync(hostStatus()) && JSON.parse(fs.readFileSync(hostStatus(), 'utf8'));
  if (!state?.token || !state.port) throw new Error('请在配对入口机更新并重启 daemon，确认 hare pair host 已开启');
  const payload = JSON.stringify(command);
  if (Buffer.byteLength(payload) > maxPayload) throw new Error('任务或文件清单过长，请分批发送');
  const ws = new WebSocket('ws://127.0.0.1:' + state.port + sharePath,
    { headers: { Authorization: 'Bearer ' + state.token }, handshakeTimeout: 5000 });
  const stop = () => ws.terminate();
  try {
    return await new Promise<PeerInfo[]>((resolve, reject) => {
      ws.on('error', reject);
      ws.once('close', () => reject(new Error('入口已断开，未收到确认')));
      ws.once('open', () => ws.send(payload));
      ws.once('message', data => {
        try {
          const result = JSON.parse(data.toString());
          if (result.error) reject(new Error(result.error));
          else resolve(result.peers ?? []);
        } catch (err) { reject(err); }
      });
      signal?.addEventListener('abort', stop);
    });
  } finally {
    signal?.removeEventListener('abort', stop);
    ws.close();
  }
}

async function approve(signal: AbortSignal, quit: () => void) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', quit);
  // Ctrl+D 也视为退出，不能留下一个永远等待回答的请求。
  rl.on('close', quit);
  try {
    const answer = await rl.question('允许这一次请求？[y/N] ', { signal });
    return /^y(es)?$/i.test(answer.trim()) && !signal.aborted;
  } finally {
    rl.off('close', quit);
    rl.close();
  }
}

async function handle(offer: Offer, options: ShareSettings, desktop: boolean, signal: AbortSignal, quit: () => void) {
  const { dir, launcher, cwd } = options;
  const confirm = (message: string) => {
    if (desktop && options.trusted) return !signal.aborted;
    if (desktop) return desktopApprove(message, signal);
    console.log('\n' + message);
    return approve(signal, quit);
  };
  if (offer.type === 'task' && launcher && typeof offer.prompt === 'string' && offer.prompt.trim()) {
    const text = `请求在 ${cwd} 运行 ${launcher} exec -，使用本机该启动器的权限。任务内容如下\n${JSON.stringify(offer.prompt)}`;
    if (!await confirm(text)) return 'declined';
    const child = spawn(launcher, ['exec', '-'], { cwd, stdio: desktop ? ['pipe', 'ignore', 'ignore'] : ['pipe', 'inherit', 'inherit'], signal });
    child.stdin.on('error', () => {});
    child.stdin.end(offer.prompt);
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (code !== 0) throw new Error('Codex 退出码 ' + code);
  } else if (offer.type === 'files' && /^harefile_[\w-]{22}$/.test(offer.code) && offer.files.length) {
    const files = offer.files.map(file => JSON.stringify(file.name) + ' (' + file.size + ' 字节)');
    if (!await confirm(['请求保存到 ' + dir, ...files].join('\n'))) return 'declined';
    const job = startTailcat('recv', { code: offer.code, dir, expected: offer.files });
    signal.addEventListener('abort', job.stop, { once: true });
    await job.ready;
    await job.done;
  } else {
    return 'declined';
  }
  return 'ok';
}

export function validateShare({ address, name, launcher }: ShareSettings) {
  if (!address) throw new Error('请先用 hare pair connect 完成配对');
  if (!/^[\w.-]{1,64}$/.test(name)) throw new Error('共享名称请使用 1 到 64 位英文、数字、点、横线或下划线');
  if (launcher !== undefined && !launcher.trim()) throw new Error('--codex 请指定本机 Codex 启动器');
}

export async function share(options: ShareSettings, desktop = false) {
  validateShare(options);
  const { address, name, dir, launcher, cwd } = options;
  if (!desktop && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error('请在交互终端运行 share，逐次确认请求');
  const ssh = options.sshToken ? await sshEndpoint() : undefined;
  const tunnel = forward(address, 0);
  try {
    const ws = new WebSocket('ws://127.0.0.1:' + await tunnel.ready + sharePath, { maxPayload, handshakeTimeout: 20000 });
    let active: AbortController | undefined;
    let registered = false;
    let quitting = false;
    const timeout = setTimeout(() => ws.terminate(), 3 * pingInterval);
    ws.on('ping', () => timeout.refresh());
    const quit = () => {
      if (quitting) return;
      quitting = true;
      active?.abort();
      // 收到注销后由入口主动关连接。拆掉隧道时不能依赖底层 TCP FIN。
      if (registered && ws.readyState === WebSocket.OPEN) ws.send('bye');
      else ws.close();
      setTimeout(() => ws.terminate(), 2000).unref();
    };
    process.on('SIGINT', quit);
    process.on('SIGTERM', quit);
    try {
      await new Promise<void>((resolve, reject) => {
        ssh?.done.then(() => ws.terminate(), reject);
        ws.on('error', reject);
        ws.once('close', () => {
          if (quitting) resolve();
          else reject(new Error(registered ? '共享已断开' : '无法开启共享，请确认旧机已更新并重启 daemon'));
        });
        ws.once('open', () => ws.send(JSON.stringify({ name, tasks: !!launcher, ssh: ssh?.address, sshToken: options.sshToken })));
        ws.on('message', data => {
          if (quitting) return;
          let message;
          try { message = JSON.parse(data.toString()); } catch { return ws.terminate(); }
          if (!registered) {
            if (!/^[a-f0-9]{10}$/.test(message?.id)) return ws.terminate();
            registered = true;
            if (ssh) rememberHostSsh(message.hostSsh);
            console.log('共享 ID %s  名称 %s  收件目录 %s', message.id, name, dir);
            if (desktop) return;
            if (launcher) console.log('允许请求 %s 任务，工作目录 %s。仅回传成功或失败。', launcher, cwd);
            console.log('每次请求均需手动确认。Ctrl+C 结束共享。');
            return;
          }
          if (ssh && message?.type === 'ssh-host') { rememberHostSsh(message.hostSsh); return; }
          if (message?.type === 'cancel') { active?.abort(); return; }
          if (active) return ws.terminate();
          const controller = active = new AbortController();
          handle(message, options, desktop, controller.signal, quit).catch(err => {
            console.error(controller.signal.aborted ? '请求已取消' : err.message);
            return 'failed';
          }).then(result => {
            active = undefined;
            if (!quitting && ws.readyState === WebSocket.OPEN) ws.send(result);
          });
        });
      });
    } finally {
      clearTimeout(timeout);
      process.off('SIGINT', quit);
      process.off('SIGTERM', quit);
      active?.abort();
      ws.terminate();
    }
  } finally {
    if (ssh) { ssh.stop(); rememberHostSsh(); }
    tunnel.stop();
    await tunnel.done;
  }
}
