// lib/messaging/delivery.js
// 目标机上的投递器（设计 3.3 / 3.4 节）：relay 下发 msg_deliver → 排队 → 门控通过时往 agent 所在窗格做括号粘贴；
// 以及自动回复：一轮里处理了投递消息时，这一轮 Stop 的 last_assistant_message 脱敏后回给发送方。
//
// 门控（全部满足才投，否则保持排队，状态变化 / 定时重试时再看）：
//   1. 会话还在；窗格当前命令不是 shell（是 shell 就永不粘贴，直接 undeliverable(not_agent)）
//   2. hook 报的 phase === 'idle'。running / waiting（等权限确认）/ unknown（没 hook、或被静默熄灭）一律不投
//   3. 最近 10 秒没人从 dashboard 往这个会话打字（避免和人的草稿拼成一条）
//   4. 同一会话一次只投一批；投完要等它进入 running 才投下一批。积压多条时合并成一次投递
//
// 投递是「至多一次」：粘贴前先回 msg_delivering（relay 据此不再重发），粘贴成功回 msg_delivered；
// 本进程里粘贴过的 id 记下来，relay 重连后重发同一条时只补回执、不再粘贴。
const terminal = require('../terminal/index.mts');
const { formatDelivery, tmuxNameToSessionId, supportsAutoReply } = require('./protocol');
const { redact } = require('./redact');

const proc = require('../terminal/proc.mts');
const HUMAN_QUIET_MS = 10_000;
const AWAIT_RUNNING_MS = 120_000;   // 粘贴后这么久还没进 running（没提交上 / hook 丢了），不再挡后面的消息
const RETRY_MS = 2_000;
const PANE_CHECK_MS = 30_000;       // 目标在忙 / 在等人时，隔这么久才查一次窗格里跑的还是不是 agent
const DELIVERED_TTL_MS = 24 * 3600_000;
const AUTO_REPLY_MAX = 8000;

const isShellCommand = proc.isShellName;
const BUSY_REASON = { running: 'target_running', waiting: 'target_waiting' };

/**
 * @param {{
 *   send: (msg: object) => void,          发给 relay
 *   connected: () => boolean,             relay 连接是否可用（断着时不粘贴：回执送不出去，relay 会重发）
 *   hookOf: (sessionId: string) => ({ phase, pane, agent }|null),   agent 决定投递正文里怎么写回复说明
 *   humanInputAt: (sessionId: string, real?: string) => number,
 *   now?: () => number, setTimer?: Function, clearTimer?: Function,
 * }} deps
 */
function createDelivery(deps) {
  const now = deps.now || Date.now;
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  const queues = new Map();        // sessionId → [{ messageId, text, from, fromUser, taskId, taskKind, replyTo, auto, replyToText, threadId, expectReply, lastReason }]
  const delivered = new Map();     // messageId → { sessionId, at }（本进程粘贴过的，至多一次的依据）
  const awaitingRunning = new Map(); // sessionId → 粘贴时刻
  const turns = new Map();         // sessionId → 本轮在处理的消息 id[]（自动回复与 hop 计算用）
  const humanTimers = new Map();   // sessionId → 人工输入静默窗口结束后的重试定时器
  const paneCheckedAt = new Map(); // sessionId → 上次确认窗格里还是 agent 的时刻（只给有队列的会话记）
  let timer = null;
  let lookupError = '';            // 上一次查会话失败的原因（同样的失败只记一次日志）

  const ack = (type, messageId, sessionId, extra = {}) => deps.send({ type, messageId, sessionId, ...extra });

  function clearHumanTimer(sessionId) {
    const t = humanTimers.get(sessionId);
    if (t === undefined) return;
    clearTimer(t);
    humanTimers.delete(sessionId);
  }

  function clearAllHumanTimers() {
    for (const t of humanTimers.values()) clearTimer(t);
    humanTimers.clear();
  }

  function scheduleHumanQuiet(sessionId, delayMs = HUMAN_QUIET_MS + 50) {
    clearHumanTimer(sessionId);
    const t = setTimer(() => {
      humanTimers.delete(sessionId);
      evaluate(sessionId);
    }, delayMs);
    t.unref?.();
    humanTimers.set(sessionId, t);
  }

  function schedule() {
    if (timer || !queues.size) return;
    timer = setTimer(() => { timer = null; evaluateAll(); schedule(); }, RETRY_MS);
    timer.unref?.();
  }

  function pruneDelivered() {
    const t = now();
    for (const [id, d] of delivered) if (t - d.at > DELIVERED_TTL_MS) delivered.delete(id);
  }

  /** 这个会话没有要投的了。 */
  function clearQueue(sessionId) {
    queues.delete(sessionId);
    paneCheckedAt.delete(sessionId);
    clearHumanTimer(sessionId);
  }

  function dropAll(sessionId, type, reason) {
    for (const m of queues.get(sessionId) || []) ack(type, m.messageId, sessionId, { reason });
    clearQueue(sessionId);
  }

  function defer(sessionId, reason) {
    for (const m of queues.get(sessionId) || []) {
      if (m.lastReason === reason) continue;   // 原因没变不重复回执
      m.lastReason = reason;
      ack('msg_deferred', m.messageId, sessionId, { reason });
    }
  }

  /**
   * 目标在忙或在等人、不久前刚确认过窗格里还是 agent：光凭内存里的 phase 就知道现在不能投。
   * 仍要隔一阵确认一次：agent 在等权限时退出了，phase 会一直停在 waiting，消息得有个 not_agent 的结果。
   */
  function busyReason(sessionId) {
    const checkedAt = paneCheckedAt.get(sessionId);
    if (checkedAt === undefined || now() - checkedAt >= PANE_CHECK_MS) return undefined;
    return BUSY_REASON[deps.hookOf(sessionId)?.phase];
  }

  /** 门控判定；不该投时给出原因（deferred）或终态（undeliverable）。 */
  function gate(sessionId, target, entries) {
    const busy = busyReason(sessionId);
    if (busy) return { defer: busy };
    const hook = deps.hookOf(sessionId);
    const pane = terminal.resolvePane(target, entries);
    if (!pane) return { undeliverable: 'session_gone' };
    if (isShellCommand(pane.command)) return { undeliverable: 'not_agent' };
    paneCheckedAt.set(sessionId, now());
    const phase = hook?.phase || 'unknown';
    if (BUSY_REASON[phase]) return { defer: BUSY_REASON[phase] };
    if (phase !== 'idle') return { defer: hook ? 'target_unknown' : 'no_hook' };
    const since = awaitingRunning.get(sessionId);
    if (since !== undefined && now() - since < AWAIT_RUNNING_MS) return { defer: 'target_busy' };
    if (now() - (deps.humanInputAt(sessionId, target.real) || 0) < HUMAN_QUIET_MS) return { defer: 'human_typing' };
    if (!deps.connected()) return { defer: 'relay_unavailable' };
    return { pane, agent: hook.agent || null, via: target.backend };
  }

  /**
   * 看一眼这个会话的队列能不能投。round 是这一轮定时重试共用的会话清单，不给就现查一次。
   * 机器忙时 `zmx list` 会超时抛错：这说明不了会话还在不在，消息留在队列里等下一次重试；抛到定时器外面会带走整个 daemon。
   */
  function evaluate(sessionId, round) {
    let ready;
    try {
      ready = readyPane(sessionId, round);
      // 同一轮里前面的粘贴可能花了几秒，共用的清单已经旧了：真要粘贴之前现查一次
      if (ready && round) ready = readyPane(sessionId);
    } catch (e) {
      lookupFailed(e);
      return;
    }
    if (ready) deliver(sessionId, ready);
  }

  function lookupFailed(e) {
    if (e.message !== lookupError) console.error(`[messaging] 查不到会话的状态，消息留在队列里稍后再投: ${e.message}`);
    lookupError = e.message;
  }

  /** 门控通过时给出要粘贴的窗格；不该投时发完回执返回 null。 */
  function readyPane(sessionId, round) {
    const queue = queues.get(sessionId);
    if (!queue?.length) return null;
    const busy = round ? undefined : busyReason(sessionId);
    if (busy) { defer(sessionId, busy); return null; }
    const entries = round ?? terminal.sessionEntries();
    const target = terminal.locateExisting(sessionId, entries);
    lookupError = '';
    if (!target.exists) { dropAll(sessionId, 'msg_undeliverable', 'session_gone'); return null; }
    for (let i = queue.length - 1; i >= 0; i--) {
      const m = queue[i];
      if (m.workerLaunchId === undefined || m.workerLaunchId === target.workerLaunchId) continue;
      queue.splice(i, 1);
      ack('msg_undeliverable', m.messageId, sessionId, { reason: 'session_gone' });
    }
    if (!queue.length) { clearQueue(sessionId); return null; }
    const verdict = gate(sessionId, target, entries);
    if (verdict.undeliverable) { dropAll(sessionId, 'msg_undeliverable', verdict.undeliverable); return null; }
    if (verdict.defer) { defer(sessionId, verdict.defer); return null; }
    return verdict;
  }

  function deliver(sessionId, verdict) {
    const batch = queues.get(sessionId).splice(0);
    clearQueue(sessionId);
    for (const m of batch) ack('msg_delivering', m.messageId, sessionId);
    const text = formatDelivery(batch.map(m => ({ ...m, id: m.messageId })), { autoReply: supportsAutoReply(verdict.agent) });
    const failure = terminal.paste(verdict.pane.id, text, `hare-${batch[0].messageId}`);
    if (failure) {
      // 没粘进去：回到队列，relay 把状态拨回 queued
      queues.set(sessionId, batch.map(m => ({ ...m, lastReason: 'paste_failed' })));
      for (const m of batch) ack('msg_deferred', m.messageId, sessionId, { reason: 'paste_failed', detail: failure });
      return;
    }
    const at = now();
    awaitingRunning.set(sessionId, at);
    for (const m of batch) {
      delivered.set(m.messageId, { sessionId, at, via: verdict.via });
      ack('msg_delivered', m.messageId, sessionId, { via: verdict.via, at });
    }
  }

  function evaluateAll() {
    if (!queues.size) return;
    let round;
    try {
      round = terminal.sessionEntries();
    } catch (e) {
      lookupFailed(e);
      return;
    }
    for (const sessionId of [...queues.keys()]) evaluate(sessionId, round);
  }

  return {
    /** relay 下发的 msg_deliver。 */
    enqueue({ messageId, sessionId, text, from, threadId, expectReply, taskId, taskKind, fromUser, replyTo, auto, replyToText, questionId, workerLaunchId }) {
      pruneDelivered();
      const done = delivered.get(messageId);
      if (done) return ack('msg_delivered', messageId, done.sessionId, { via: done.via, at: done.at });
      const queue = queues.get(sessionId) || [];
      if (queue.some(m => m.messageId === messageId)) return;
      // 任务派活（taskId / taskKind；人发起的 from 为 null、带 fromUser）与回信（replyTo）原样带到 formatDelivery
      queue.push({
        messageId, text, from, fromUser, taskId, taskKind, replyTo, auto: !!auto, replyToText, questionId,
        threadId: threadId || messageId, expectReply: expectReply !== false, lastReason: null, workerLaunchId,
      });
      queues.set(sessionId, queue);
      paneCheckedAt.delete(sessionId);   // 新来的这条要马上有个准信：窗格已经退回 shell 就直接报 not_agent
      evaluate(sessionId);
      schedule();
    },

    /** relay 不要这条了（已过期、收件方从 inbox 读走了、会话被停止）。 */
    cancel(messageId) {
      for (const [sessionId, queue] of queues) {
        const i = queue.findIndex(m => m.messageId === messageId);
        if (i < 0) continue;
        queue.splice(i, 1);
        if (!queue.length) clearQueue(sessionId);
      }
    },

    /**
     * hook 事件（daemon 已经先用它更新过 phase）。evt 来自 hooks/status.js：
     * { hookEvent, tmuxSession, inboundMessageIds?, lastAssistantMessage? }
     */
    onHookEvent(evt) {
      if (!evt?.tmuxSession) return;
      const sessionId = tmuxNameToSessionId(evt.tmuxSession);
      if (evt.hookState === 'running') awaitingRunning.delete(sessionId);
      if (evt.hookEvent === 'UserPromptSubmit') {
        // 只认确实粘给了这个会话的 id：prompt 里抄来的别人的标记不算
        const ids = (evt.inboundMessageIds || []).filter(id => delivered.get(id)?.sessionId === sessionId);
        if (ids.length) turns.set(sessionId, ids);
        else turns.delete(sessionId);
      } else if (evt.hookEvent === 'Stop' && turns.has(sessionId)) {
        const ids = turns.get(sessionId);
        turns.delete(sessionId);
        if (typeof evt.lastAssistantMessage === 'string' && evt.lastAssistantMessage.trim()) {
          const { text } = redact(evt.lastAssistantMessage.slice(0, AUTO_REPLY_MAX));
          for (const messageId of ids) ack('msg_auto_reply', messageId, sessionId, { text });
        }
      } else if (evt.hookEvent === 'SessionEnd' || evt.hookEvent === 'Interrupt') {
        turns.delete(sessionId);   // 这一轮没有答完：之后别的轮次的 Stop 不能算作对那几条消息的回答
      }
      evaluate(sessionId);
    },

    /** 这个会话当前这一轮在处理哪些投递消息（agent 在这一轮里再发消息时，relay 据此算 hop）。 */
    turnMessageIds(sessionId) {
      return turns.get(sessionId) || [];
    },

    rename(oldId, newId) {
      for (const map of [queues, turns, awaitingRunning, paneCheckedAt]) {
        if (map.has(oldId)) {
          map.set(newId, map.get(oldId));
          map.delete(oldId);
        }
      }
      if (humanTimers.has(oldId)) {
        clearHumanTimer(oldId);
        if (queues.has(newId)) {
          const last = deps.humanInputAt(newId) || 0;
          const delayMs = last ? Math.max(0, HUMAN_QUIET_MS + 50 - (now() - last)) : HUMAN_QUIET_MS + 50;
          scheduleHumanQuiet(newId, delayMs);
        }
      }
      for (const receipt of delivered.values()) {
        if (receipt.sessionId === oldId) receipt.sessionId = newId;
      }
    },

    /** 有人刚从 dashboard 往这个会话打字：10 秒窗口过后要再看一次。 */
    onHumanInput(sessionId) {
      if (!queues.has(sessionId)) return;
      scheduleHumanQuiet(sessionId);
    },

    /** 与 relay 断开：队列清空（relay 重连后会把仍在排队的重新下发），已粘贴的记录保留。 */
    onDisconnected() {
      clearAllHumanTimers();
      queues.clear();
      paneCheckedAt.clear();
    },

    stop() {
      if (timer) clearTimer(timer);
      timer = null;
      clearAllHumanTimers();
      queues.clear();
      paneCheckedAt.clear();
    },

    _queues: queues,
  };
}

module.exports = { createDelivery, isShellCommand, HUMAN_QUIET_MS, AWAIT_RUNNING_MS };
