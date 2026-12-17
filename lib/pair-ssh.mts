// OpenSSH 负责主机验证和用户认证。Hare 只在两端的回环地址和 Tailcat 之间搬运 SSH 字节。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import paths from './paths.js';
import atomic from './atomic-file.js';
import { forward } from './tailcat.mts';

const file = (name: string) => path.join(paths.getBaseDir(), 'pair', name);
export function rememberHostSsh(address?: string) {
  if (address) atomic.writeFileAtomic(file('ssh-host'), address);
  else fs.rmSync(file('ssh-host'), { force: true });
}

export function hostSsh() {
  if (!fs.existsSync(file('ssh-host'))) throw new Error('入口机未开启 SSH 或本机尚未通过 --ssh 共享');
  return fs.readFileSync(file('ssh-host'), 'utf8');
}

// ProxyCommand 的 stdout 是 SSH 的协议流，提示信息只能发到 stderr。
export async function sshProxy(address: string) {
  const tunnel = forward(address, 0, () => {});
  let socket: net.Socket | undefined;
  try {
    socket = net.connect(Number(await tunnel.ready), '127.0.0.1');
    const closed = once(socket, 'close');
    process.stdin.pipe(socket).pipe(process.stdout, { end: false });
    await closed;
  } finally {
    if (socket) {
      process.stdin.unpipe(socket);
      process.stdin.pause();
      socket.destroy();
    }
    tunnel.stop();
    await tunnel.done;
  }
}
