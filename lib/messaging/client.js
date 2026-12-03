// lib/messaging/client.js
// 本机 socket 客户端：命令行与 MCP 两个入口共用。只做「解析调用方窗格 → 发一行 JSON → 等一行 JSON」，
// 鉴权、限流、投递全在 daemon 和 relay，这里没有任何判定逻辑。
//
// 协议：一行一个 JSON。请求 `{ id, method, params }`，回应 `{ id, result }` 或 `{ id, error:{code,message,hint?} }`。
// wait 是长请求；调用方取消（MCP 的 AbortSignal、命令行 Ctrl+C）就断开 socket，daemon 据此取消 relay 上的挂起。
const net = require('node:net');
const { MessagingError } = require('./protocol');
const { getMessagingSocketPath } = require('./socket-path');
const { resolveCaller } = require('./identity');

/** 除 wait 外的请求最多等这么久（daemon 自己对 relay 还有 10 秒兜底，这里再多留一点）。 */
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * @param {string} method
 * @param {object} params
 * @param {{ socketPath?: string, signal?: AbortSignal, timeoutMs?: number, caller?: object, env?: object,
 *           onWorkspaceReview?: (event: {real: string, cwd: string}) => void }} opts
 */
async function request(method, params = {}, opts = {}) {
  const socketPath = opts.socketPath || getMessagingSocketPath();
  const localMigration = method === 'migrate_to_zmx';
  const caller = localMigration ? null : opts.caller || resolveCaller({ env: opts.env || process.env });
  // An annotation is acknowledged by the relay after the document check. Its deadline
  // and cancellation govern the write, including while the CLI waits for that result.
  const timeoutMs = opts.timeoutMs ?? (method === 'annotation' || localMigration ? null : DEFAULT_TIMEOUT_MS);

  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buffered = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      sock.destroy();
      fn(value);
    };
    const onAbort = () => finish(reject, new MessagingError('cancelled', '请求已取消'));
    const timer = timeoutMs === null ? null : setTimeout(() => finish(reject, new MessagingError('timeout', `本机 daemon ${timeoutMs}ms 内没有回应`)), timeoutMs);
    if (opts.signal) {
      if (opts.signal.aborted) return onAbort();
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    sock.setEncoding('utf8');
    sock.on('connect', () => {
      const body = caller ? { ...params, caller: { pane: caller.pane, tmuxSession: caller.tmuxSession } } : params;
      if (method === 'show') body.cwd = process.cwd();
      sock.write(`${JSON.stringify({ id: 1, method, params: body })}\n`);
    });
    sock.on('data', (chunk) => {
      buffered += chunk;
      for (;;) {
        const nl = buffered.indexOf('\n');
        if (nl < 0) return;
        let reply;
        try { reply = JSON.parse(buffered.slice(0, nl)); } catch {
          return finish(reject, new MessagingError('bad_response', 'daemon 回了无法解析的内容'));
        }
        buffered = buffered.slice(nl + 1);
        if (localMigration && reply.workspaceReview && opts.onWorkspaceReview) {
          const { real, cwd } = reply.workspaceReview;
          if (typeof real !== 'string' || typeof cwd !== 'string') return finish(reject, new MessagingError('bad_response', '无效的工作目录信任提示'));
          opts.onWorkspaceReview({ real, cwd });
          continue;
        }
        if (reply.error) return finish(reject, MessagingError.fromWire(reply.error));
        return finish(resolve, reply.result);
      }
    });
    sock.on('error', (e) => {
      const down = e.code === 'ENOENT' || e.code === 'ECONNREFUSED';
      finish(reject, down
        ? new MessagingError('daemon_unavailable', '本机 daemon 没有在运行（或版本太旧，没有消息 socket）',
          '运行 `hare --daemon status` 检查，必要时 `hare --daemon start`')
        : new MessagingError('daemon_unavailable', `连接本机 daemon 失败: ${e.message}`));
    });
    sock.on('close', () => finish(reject, new MessagingError('daemon_unavailable', 'daemon 在回应之前断开了连接')));
  });
}

module.exports = { request, DEFAULT_TIMEOUT_MS };
