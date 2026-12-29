// lib/migration/index.js
// 把 agent 对话迁移（docs/machine-load-and-migration.md 第 5 节）挂到 daemon 的机器连接（WsClient）上。
//
// relay 是编排者：它按步骤给源机 / 目标机发 migrate_step{migrationId, step, args}，这里执行完回
// migrate_result{migrationId, step, ok, result | error}。文件块走 migrate_pull / migrate_chunk（目标机拉、源机供）。
// 判权、租约、状态机都在 relay（packages/server/migrations.js）；这里只做本机的事，并把每一步记进本机 journal，
// 回滚只按 journal 删本次新建的东西。
//
//   源机步骤：prepare（只读规划）、freeze（结束 agent）、pack（打包 + 清单）、finish（标记台账 / 归档 / 关会话）、relaunch（回滚：原窗格拉起）
//   目标机步骤：probe（只读探测）、receive（拉文件并校验）、apply（代码 + 对话文件落地）、start（起会话 + 验证）、rollback
const os = require('node:os');
const source = require('./prepare');
const target = require('./apply');
const { probe } = require('./probe');
const { createReceiver } = require('./transfer');
const journal = require('./journal');
const { loadConfig } = require('../config');

const { MIGRATE_CAPABILITY: CAPABILITY } = require('../messaging/protocol');
const RELAY_TYPES = new Set(['migrate_step', 'migrate_pull', 'migrate_chunk']);
const PURGE_EVERY_MS = 24 * 3600_000;

/**
 * @param {import('../ws-client').WsClient} wsClient
 * @param {{ ledger?: object, killSession?: (sessionId: string) => Promise<unknown>, loadConfig?: Function, defaultWorkDir?: string }} opts
 */
function attachMigration(wsClient, opts = {}) {
  const send = (msg) => wsClient._sendIfOpen(msg);
  const readConfig = opts.loadConfig || loadConfig;
  const receiver = createReceiver({ send });
  const hookWaiters = new Set();
  const running = new Map();   // `${migrationId}:${step}` → Promise（同一步重复下发时不并发执行两次）

  function workspaceRoots() {
    const cfg = readConfig().migration || {};
    const roots = Array.isArray(cfg.workspaceRoots) && cfg.workspaceRoots.length ? cfg.workspaceRoots : [opts.defaultWorkDir || wsClient._defaultWorkDir || os.homedir()];
    return roots.filter(r => typeof r === 'string' && r);
  }

  /** 等一条满足 pred 的 hook 事件（目标机验证用）。 */
  function waitHook(pred, ms) {
    let settled = false;
    let entry;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        settled = true;
        hookWaiters.delete(entry);
        reject(new Error(`${Math.round(ms / 1000)} 秒内没等到新会话里同一对话答完迁移说明（UserPromptSubmit → Stop）`));
      }, ms);
      timer.unref?.();
      entry = { pred, resolve: (evt) => { settled = true; clearTimeout(timer); hookWaiters.delete(entry); resolve(evt); }, timer };
      hookWaiters.add(entry);
    });
    return {
      promise,
      settled: () => settled,
      cancel: () => { if (!settled) { settled = true; clearTimeout(entry.timer); hookWaiters.delete(entry); } },
    };
  }

  const ctx = {
    ledger: opts.ledger || wsClient._bindings,
    killSession: opts.killSession || ((sessionId) => wsClient._pty.stopSession(sessionId)),
    waitHook,
    /** 目标机启动之后告诉 relay「进入验证」（界面上的步骤）。 */
    notify: (migrationId, payload) => send({ type: 'migrate_progress', migrationId, ...payload }),
  };

  const STEPS = {
    // 源机
    prepare: (a) => source.prepare(a, ctx),
    freeze: (a) => source.freeze(a),
    pack: (a) => source.pack(a),
    finish: (a) => source.finish(a, ctx),
    relaunch: (a) => source.relaunch(a, { templates: readConfig().agentRestore?.commands || {} }),
    // 目标机
    probe: (a) => probe(a, { workspaceRoots: workspaceRoots() }),
    receive: (a) => receiver.receive(a.migrationId, a.manifest, {
      onProgress: (bytes, totalBytes) => send({ type: 'migrate_progress', migrationId: a.migrationId, bytes, totalBytes }),
    }),
    apply: (a) => target.apply(a, workspaceRoots()),
    start: (a) => target.start(a, ctx),
    rollback: (a) => { receiver.abort(a.migrationId, '迁移已回滚'); return target.rollback(a); },
  };

  async function runStep(msg) {
    const step = msg.step;
    const args = { ...(msg.args && typeof msg.args === 'object' ? msg.args : {}), migrationId: msg.migrationId };
    const key = `${msg.migrationId}:${step}`;
    try {
      journal.checkId(msg.migrationId);
      if (!Object.hasOwn(STEPS, step)) throw new Error(`未知的迁移步骤：${step}`);
      let p = running.get(key);
      if (!p) {
        p = STEPS[step](args);
        running.set(key, p);
      }
      const result = await p;
      send({ type: 'migrate_result', migrationId: msg.migrationId, step, ok: true, result: result ?? {} });
    } catch (e) {
      console.error(`[migration] ${msg.migrationId} ${step} 失败:`, e.message);
      send({ type: 'migrate_result', migrationId: msg.migrationId, step, ok: false, error: { message: e.message } });
    } finally {
      running.delete(key);
    }
  }

  function serveChunk(msg) {
    let reply;
    try {
      reply = source.readChunk(msg.migrationId, msg.fileId, msg.offset);
    } catch (e) {
      reply = { error: e.message };
    }
    send({ type: 'migrate_chunk', migrationId: msg.migrationId, fileId: msg.fileId, offset: msg.offset, ...reply });
  }

  try { journal.purgeOld(); } catch (e) { console.error('[migration] 清理过期归档失败:', e.message); }
  const purgeTimer = setInterval(() => { try { journal.purgeOld(); } catch { /* 下次再试 */ } }, PURGE_EVERY_MS);
  purgeTimer.unref?.();

  const hub = {
    CAPABILITY,
    RELAY_TYPES,
    handleRelayMessage(msg) {
      if (msg.type === 'migrate_step') runStep(msg);
      else if (msg.type === 'migrate_pull') serveChunk(msg);
      else if (msg.type === 'migrate_chunk') receiver.onChunk(msg);
    },
    onHookEvent(evt) {
      for (const w of [...hookWaiters]) {
        let hit = false;
        try { hit = w.pred(evt); } catch { hit = false; }
        if (hit) w.resolve(evt);
      }
    },
    onDisconnected() {
      receiver.abortAll('与 relay 的连接断开了');
    },
    close() {
      clearInterval(purgeTimer);
      receiver.abortAll('daemon 退出');
    },
  };
  wsClient.attachMigration(hub);
  return hub;
}

module.exports = { attachMigration, CAPABILITY, RELAY_TYPES };
