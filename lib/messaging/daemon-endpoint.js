// lib/messaging/daemon-endpoint.js
// daemon 里的本机 socket 服务（设计 4.3 / 5.1 节）：入口发来的请求 → 翻成 agent_* 经已有的机器连接转给 relay，
// relay 回 agent_result 时按 requestId 交还给 socket 上等着的那个请求。
//
// - relay 只认机器连接上的 machineId（台账决定），这里只报「调用方在本机的哪个会话」。
// - 参数在这里解析、收口（ref 解析、限长、默认值），权限 / 限流 / hop 全由 relay 判，这里不重复判。
// - relay 没回 relay_hello（旧版 relay 不认 agent_*，会只打一行日志、什么都不回）时立即回 unsupported，不等超时。
// - socket 断开 = 调用方不等了：给 relay 发 agent_cancel，清掉 relay 上的挂起。
const fs = require('node:fs');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const P = require('./protocol');
const { ensureSocketDir } = require('./socket-path');
const os = require('node:os');
const path = require('node:path');
const { SHOW_CAPABILITY, SESSION_DOCS_CAPABILITY, resolveShowTarget } = require('../show-target.mts');
const { DaemonError } = require('../daemon-errors.mts');
const { loadConfig } = require('../config');

const REQUEST_TIMEOUT_MS = 10_000;       // relay 兜底超时（migrate 另加它自己的等待时长）
const CAPTURE_TIMEOUT_MS = 15_000;       // read_output 要经过目标机再回来

const str = (v) => typeof v === 'string' && v.length > 0;

/** 入口参数 → 发给 relay 的消息体（不含 requestId / 调用方字段）。参数不合法抛 bad_request。 */
const BUILDERS = {
  async show(p) {
    if (!str(p.target) || !str(p.cwd) || (p.title !== undefined && !str(p.title))) {
      throw new P.MessagingError('bad_request', 'Expected a target, working directory and optional title');
    }
    return { type: 'agent_show', item: await resolveShowTarget(p, loadConfig().fileAccess) };
  },
  // 会话文档（docs/project-docs.md 第 12 节）：挂上前按 show 同样的规则核实；取下按挂上时记的目标比对，
  // 文件已经删掉时用它的绝对路径。
  async docs(p) {
    if (!['list', 'attach', 'detach'].includes(p.action)) throw new P.MessagingError('bad_request', 'Expected action list, attach or detach');
    if (p.action === 'list') return { type: 'agent_docs', action: 'list' };
    if (!str(p.target) || !str(p.cwd) || (p.title !== undefined && !str(p.title))) {
      throw new P.MessagingError('bad_request', 'Expected a target, working directory and optional title');
    }
    if (p.action === 'attach') return { type: 'agent_docs', action: 'attach', item: await resolveShowTarget(p, loadConfig().fileAccess) };
    const target = await resolveShowTarget(p, loadConfig().fileAccess).then(item => item.target, error => {
      if (error instanceof DaemonError && error.code === 'file_not_found') return p.target.startsWith('~/') ? path.join(os.homedir(), p.target.slice(2)) : path.resolve(p.cwd, p.target);
      throw error;
    });
    return { type: 'agent_docs', action: 'detach', target };
  },
  annotation: p => {
    if (!['list', 'read', 'reply', 'resolve'].includes(p.action) || !str(p.machine) || !str(p.path)) throw new P.MessagingError('bad_request', 'Expected action, machine and path');
    return { type: 'agent_annotation', action: p.action, documentMachine: p.machine, path: p.path, threadId: p.thread, text: p.text, operationId: p.operationId };
  },
  project: () => ({ type: 'agent_project' }),
  whoami: () => ({ type: 'agent_whoami' }),
  list_sessions: (p) => ({
    type: 'agent_list_sessions',
    filter: {
      machine: str(p.machine) ? p.machine : undefined,
      agent: P.AGENTS.includes(p.agent) ? p.agent : undefined,
      phase: P.PHASES.includes(p.phase) ? p.phase : undefined,
      query: str(p.query) ? p.query : undefined,
      limit: P.clampInt(p.limit, P.LIMITS.list, 'limit'),
    },
  }),
  send: (p) => {
    const to = Array.isArray(p.to) ? p.to : [p.to];
    if (!to.length || to.length > P.MAX_TARGETS) throw new P.MessagingError('bad_request', `目标数量须为 1–${P.MAX_TARGETS} 个`);
    return {
      type: 'agent_send',
      to: to.map(P.parseRef),
      text: P.checkText(p.text),
      expectReply: p.expectReply !== false,
    };
  },
  reply: (p) => {
    if (!str(p.id)) throw new P.MessagingError('bad_request', '缺少要回复的消息 id');
    return { type: 'agent_send', replyTo: p.id, text: P.checkText(p.text), expectReply: false };
  },
  read_output: (p) => ({
    type: 'agent_read_output',
    target: P.parseRef(p.target),
    lines: Math.max(1, P.clampInt(p.lines, P.LIMITS.lines, 'lines')),
    pane: P.PANES.includes(p.pane) ? p.pane : 'agent',
  }),
  // 新开一个会话并交代要做的事：开在哪、能不能开由 relay 判（packages/server/worker-spawns.mts）
  spawn: (p) => {
    if (!P.workerSessionName(p.name)) throw new P.MessagingError('bad_request', '请给新会话起一个说明用途的名字（name），例如「登录页修复」');
    if (p.agent !== undefined && !P.SPAWN_AGENTS.includes(p.agent)) throw new P.MessagingError('bad_request', `agent 只能是 ${P.SPAWN_AGENTS.join(' / ')}`);
    return {
      type: 'agent_spawn', name: p.name, text: P.checkText(p.text), agent: p.agent,
      machine: str(p.machine) ? p.machine : undefined, cwd: str(p.cwd) ? p.cwd : undefined,
    };
  },
  // agent 对话迁移（docs/machine-load-and-migration.md 第 5 节）：判权、租约、编排全在 relay（packages/server/migrations.js）
  migrate: (p) => {
    if (!P.MIGRATE_ACTIONS.includes(p.action)) throw new P.MessagingError('bad_request', `action 只能是 ${P.MIGRATE_ACTIONS.join(' / ')}`);
    const body = { type: 'agent_migrate', action: p.action };
    if (p.action === 'plan') {
      if (!str(p.session)) throw new P.MessagingError('bad_request', '缺少要迁移的会话（机器/会话，或本机的会话名）');
      body.session = p.session.includes('/') ? P.parseRef(p.session) : { sessionId: p.session };
      if (str(p.to)) body.to = p.to;   // 不给：relay 用推荐第一的机器
    } else if (p.action !== 'list') {
      if (!str(p.id)) throw new P.MessagingError('bad_request', '缺少迁移 id（mg-…）');
      body.id = p.id;
    }
    if (p.action === 'plan' || p.action === 'wait') body.timeoutMs = P.clampInt(p.timeout, P.LIMITS.waitMcp, 'timeout') * 1000;
    if (p.action === 'wait' && str(p.state)) body.state = p.state;
    return body;
  },
};

/**
 * @param {{
 *   socketPath: string,
 *   send: (msg: object) => boolean,         经机器连接发给 relay（连接断着返回 false）
 *   connected: () => boolean,
 *   localInfo: (caller: {sessionId, pane}) => ({ agent?: string, turnMessageIds?: string[] }),
 * }} deps
 */
function createMessagingEndpoint(deps) {
  const pending = new Map();     // requestId → { sock, id, method, timer, done }
  let relayCaps = null;          // relay_hello 带来的能力；null = 这条连接上还没收到
  let server = null;

  function reply(sock, id, payload) {
    if (!sock.destroyed) sock.write(`${JSON.stringify({ id, ...payload })}\n`);
  }

  function fail(sock, id, err) {
    const e = err instanceof P.MessagingError ? err : err instanceof DaemonError
      ? new P.MessagingError(err.code, err.message, undefined, { params: err.params })
      : new P.MessagingError('internal', err.message);
    reply(sock, id, { error: e.toJSON() });
  }

  /** 发一条 agent_* 给 relay，等它的 agent_result。 */
  function forward(sock, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = timeoutMs === null ? null : setTimeout(() => {
        pending.delete(requestId);
        deps.send({ type: 'agent_cancel', requestId });
        reject(new P.MessagingError('timeout', 'relay 没有按时回应'));
      }, timeoutMs);
      timer?.unref();
      pending.set(requestId, { sock, timer, resolve, reject });
      if (!deps.send({ ...body, requestId })) {
        clearTimeout(timer);
        pending.delete(requestId);
        reject(new P.MessagingError('relay_unavailable', '与 relay 的连接断开了'));
      }
    });
  }

  function timeoutFor(body) {
    // The relay owns the document-check deadline and responds before committing a failed check.
    if (body.type === 'agent_annotation') return null;
    if (body.type === 'agent_migrate' && body.timeoutMs) return body.timeoutMs + REQUEST_TIMEOUT_MS;
    if (body.type === 'agent_read_output') return CAPTURE_TIMEOUT_MS;
    // The relay answers once the chosen machine has created the session.
    if (body.type === 'agent_spawn') return CAPTURE_TIMEOUT_MS;
    return REQUEST_TIMEOUT_MS;
  }

  async function handle(sock, req) {
    if (P.isRemoved(req.method)) throw new P.MessagingError('unsupported', 'Hare 已经去掉这个功能', '会话重新开过之后，工具列表里就不会再有它');
    if (!P.METHODS.includes(req.method)) throw new P.MessagingError('bad_request', `未知方法: ${req.method}`);
    const params = req.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new P.MessagingError('bad_request', 'params 必须是对象');
    const caller = params.caller || {};
    if (!str(caller.tmuxSession)) throw new P.MessagingError('not_in_session', '调用方不在任何 zmx 会话里');
    if (!deps.connected()) {
      throw new P.MessagingError('relay_unavailable', '本机 daemon 当前没有连上 relay', '稍后重试，或查看 ~/.hare/daemon.log');
    }
    if (!relayCaps?.includes(P.CAPABILITY)) {
      throw new P.MessagingError('unsupported', 'relay 版本不支持会话间消息', '先升级 Dashboard（relay），再重启本机 daemon');
    }
    if (req.method === 'annotation' && !relayCaps.includes('local-docs/1')) {
      throw new P.MessagingError('unsupported', '请升级 relay 以支持可取消和可重试的批注请求');
    }
    if (req.method === 'show' && !relayCaps.includes(SHOW_CAPABILITY)) {
      throw new P.MessagingError('unsupported', '请升级 relay 以支持会话展示');
    }
    if (req.method === 'docs' && !relayCaps.includes(SESSION_DOCS_CAPABILITY)) {
      throw new P.MessagingError('unsupported', '请升级 relay 以支持会话文档');
    }
    if (req.method === 'project' && !relayCaps.includes(P.PROJECT_CAPABILITY)) {
      throw new P.MessagingError('unsupported', 'relay 版本不支持查项目', '先升级 Dashboard（relay）');
    }
    if (req.method === 'spawn' && !relayCaps.includes(P.SPAWN_CAPABILITY)) {
      throw new P.MessagingError('unsupported', 'relay 版本不支持会话新开会话', '先升级 Dashboard（relay）');
    }
    const body = await BUILDERS[req.method](params);
    if (req.method === 'migrate' && !relayCaps.includes(P.MIGRATE_CAPABILITY)) {
      throw new P.MessagingError('unsupported', 'relay 版本不支持对话迁移', '先升级 Dashboard（relay），再重启本机 daemon');
    }
    const fromSessionId = P.tmuxNameToSessionId(caller.tmuxSession);
    const info = deps.localInfo({ sessionId: fromSessionId, pane: caller.pane });
    const result = await forward(sock, {
      ...body, fromSessionId, fromPane: str(caller.pane) ? caller.pane : undefined,
      turnMessageIds: info.turnMessageIds?.length ? info.turnMessageIds : undefined,
    }, timeoutFor(body));
    if (req.method === 'whoami') return { ...result, agent: info.agent || 'unknown', pane: caller.pane || null };
    return result;
  }

  function onConnection(sock) {
    sock.setEncoding('utf8');
    let buffered = '';
    sock.on('data', (chunk) => {
      buffered += chunk;
      let nl;
      while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        let req;
        try {
          req = P.parseRequestEnvelope(JSON.parse(line));
        } catch (err) {
          fail(sock, null, err instanceof SyntaxError ? new P.MessagingError('bad_request', '请求不是合法 JSON') : err);
          continue;
        }
        const { id } = req;
        handle(sock, req).then((result) => reply(sock, id, { result }), (err) => fail(sock, id, err));
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      // 调用方不等了：relay 上的挂起（read_output / migrate）一并取消
      for (const [requestId, p] of pending) {
        if (p.sock !== sock) continue;
        clearTimeout(p.timer);
        pending.delete(requestId);
        deps.send({ type: 'agent_cancel', requestId });
        p.reject(new P.MessagingError('cancelled', '请求已取消'));
      }
    });
  }

  return {
    listen() {
      ensureSocketDir(deps.socketPath);
      // daemon 是单实例（pid 文件把关），残留的 socket 文件是上次异常退出留下的
      try { if (fs.lstatSync(deps.socketPath).isSocket()) fs.unlinkSync(deps.socketPath); } catch { /* 不存在 */ }
      server = net.createServer(onConnection);
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(deps.socketPath, () => {
          fs.chmodSync(deps.socketPath, 0o600);
          server.off('error', reject);
          server.on('error', (e) => console.error('[messaging] socket 服务出错:', e.message));
          resolve();
        });
      });
    },

    close() {
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
      if (!server) return Promise.resolve();
      return new Promise((resolve) => server.close(() => {
        try { fs.unlinkSync(deps.socketPath); } catch { /* 已经没了 */ }
        resolve();
      }));
    },

    onRelayHello(msg) {
      relayCaps = Array.isArray(msg.capabilities) ? msg.capabilities.filter(str) : [];
    },

    onAgentResult(msg) {
      const p = pending.get(msg.requestId);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.requestId);
      if (msg.error) p.reject(P.MessagingError.fromWire(msg.error));
      else p.resolve(msg.result || {});
    },

    /** 机器连接断了：relay 能力要等下一条 relay_hello 重新确认，等着的请求全部失败。 */
    onDisconnected() {
      relayCaps = null;
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new P.MessagingError('relay_unavailable', '与 relay 的连接断开了'));
      }
      pending.clear();
    },

    _pending: pending,
  };
}

module.exports = { createMessagingEndpoint, BUILDERS, REQUEST_TIMEOUT_MS };
