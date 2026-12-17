// 只有入口机本机 CLI 能派发请求。共享端主动连进来，每条连接只处理一个在途请求。
import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';

export const sharePath = '/_hare/pair/share';
export const pingInterval = 15000;
export const maxPayload = 64 * 1024;
export type Offer = { type: 'task'; prompt: string } |
  { type: 'files'; code: string; files: { name: string; size: number }[] };
export type PeerInfo = { id: string; name: string; tasks: boolean; ssh?: string; sshToken?: string };
export type Command = { type: 'list' } | { type: 'request'; id: string; offer: Offer };
type Peer = { info: PeerInfo; socket: WebSocket; caller?: WebSocket };

function reply(socket: WebSocket, value: object) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value), () => socket.close());
}

export function pairHub() {
  const server = new WebSocketServer({ noServer: true, maxPayload });
  let hostSsh: string | undefined;
  let allowedPeer: string | undefined;
  const peers = new Map<string, Peer>();
  const token = randomBytes(24).toString('base64url');

  function control(caller: WebSocket, command: Command) {
    if (command.type === 'list') return reply(caller, { peers: Array.from(peers.values(), p => p.info) });
    const peer = peers.get(command.id);
    if (!peer) return reply(caller, { error: '共享 ID 已离线，请用 hare pair peers 查看' });
    if (peer.caller) return reply(caller, { error: '对方正在处理另一个请求' });
    if (command.offer.type === 'task' && !peer.info.tasks) return reply(caller, { error: '对方只开启了收件' });
    peer.caller = caller;
    caller.on('close', () => {
      if (peer.caller === caller) peer.socket.send('{"type":"cancel"}');
    });
    peer.socket.send(JSON.stringify(command.offer));
  }

  function register(socket: WebSocket, hello: PeerInfo) {
    if (typeof hello.name !== 'string' || !/^[\w.-]{1,64}$/.test(hello.name)) return socket.close();
    const id = randomBytes(5).toString('hex');
    const ssh = typeof hello.ssh === 'string' ? hello.ssh : undefined;
    const sshToken = ssh && typeof hello.sshToken === 'string' ? hello.sshToken : undefined;
    const peer: Peer = { info: { id, name: hello.name, tasks: hello.tasks === true, ssh, sshToken }, socket };
    peers.set(id, peer);
    // 笔记本休眠或 Tailcat 进程消失时，另一端的 TCP 不一定会收到 FIN。
    let alive = true;
    socket.on('pong', () => { alive = true; });
    const timer = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, pingInterval);
    function remove() {
      clearInterval(timer);
      peers.delete(id);
      if (peer.caller) reply(peer.caller, { error: '共享端已断开，未收到完成确认' });
      peer.caller = undefined;
    }
    socket.on('close', remove);
    socket.on('message', data => {
      const result = data.toString();
      if (result === 'bye') {
        remove();
        return socket.close();
      }
      if (!peer.caller) return socket.close();
      reply(peer.caller, result === 'ok' ? { ok: true } :
        { error: result === 'declined' ? '对方已拒绝' : '对方处理失败，请查看共享端终端' });
      peer.caller = undefined;
    });
    socket.send(JSON.stringify({ id, hostSsh: sshToken && sshToken === allowedPeer ? hostSsh : undefined }));
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (req.url !== sharePath) return false;
    if (req.headers.origin || (req.headers.authorization && req.headers.authorization !== 'Bearer ' + token)) {
      socket.destroy();
      return true;
    }
    server.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      ws.once('message', data => {
        try {
          const message = JSON.parse(data.toString());
          if (req.headers.authorization) control(ws, message);
          else register(ws, message);
        } catch { ws.close(); }
      });
    });
    return true;
  }
  function setHostSsh(address?: string, token?: string) {
    allowedPeer = token;
    hostSsh = address;
    for (const { socket, info } of peers.values()) {
      if (info.ssh) socket.send(JSON.stringify({ type: 'ssh-host', hostSsh: info.sshToken === allowedPeer ? hostSsh : undefined }));
    }
  }
  function activeSshPeer(token?: string) {
    if (token) for (const { info } of peers.values()) if (info.sshToken === token) return token;
    return undefined;
  }
  return { token, upgrade, setHostSsh, activeSshPeer, close() { for (const ws of server.clients) ws.terminate(); server.close(); } };
}
