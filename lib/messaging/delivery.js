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
// 新开的会话第一件要做的事不走这里的排队：它随启动命令交给 agent（first）。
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
 *   renaming?: () => boolean,             有会话正在改名：zmx 里可能已经是新名字，队列还在旧名字下
 *   now?: () => number, setTimer?: Function, clearTimer?: Function,
 * }} deps
 */
function createDelivery(deps) {
  const now = deps.now || Date.now;
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  const queues = new Map();        // sessionId → [{ messageId, text, from, fromUser, replyTo, auto, replyToText, threadId, expectReply, lastReason }]
  const delivered = new Map();     // messageId → { sessionId, at }（本进程粘贴过的，至多一次的依据）
  const awaitingRunning = new Map(); // sessionId → 粘贴时刻
  const turns = new Map();         // sessionId → 本轮在处理的消息 id[]（自动回复与 hop 计算用）
  const humanTimers = new Map();   // sessionId → 人工输入静默窗口结束后的重试定时器
  const paneCheckedAt = new Map(); // sessionId → 上次确认窗格里还是 agent 的时刻（只给有队列的会话记）
  const due = new Set();           // 要看一眼的 sessionId
  const writing = new Set();       // 正在写进窗格的消息
  let looking = null;              // 正在看的那一轮；同时只有一轮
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
    timer = setTimer(() => { timer = null; evaluate(...queues.keys()); schedule(); }, RETRY_MS);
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

  /** 门控判定；不该投时给出原因（deferred）或终态（undeliverable）。pane 是会话的窗格，ps 里已经没有它时不给。 */
  function gate(sessionId, real, pane) {
    const busy = busyReason(sessionId);
    if (busy) return { defer: busy };
    const hook = deps.hookOf(sessionId);
    if (isShellCommand(pane.command)) return { undeliverable: 'not_agent' };
    paneCheckedAt.set(sessionId, now());
    const phase = hook?.phase || 'unknown';
    if (BUSY_REASON[phase]) return { defer: BUSY_REASON[phase] };
    if (phase !== 'idle') return { defer: hook ? 'target_unknown' : 'no_hook' };
    const since = awaitingRunning.get(sessionId);
    if (since !== undefined && now() - since < AWAIT_RUNNING_MS) return { defer: 'target_busy' };
    if (now() - (deps.humanInputAt(sessionId, real) || 0) < HUMAN_QUIET_MS) return { defer: 'human_typing' };
    if (!deps.connected()) return { defer: 'relay_unavailable' };
    return { agent: hook.agent || null };
  }

  /** 看一眼这些会话的队列能不能投。正在看的时候又要看，排到下一轮。 */
  function evaluate(...sessionIds) {
    for (const id of sessionIds) if (queues.has(id)) due.add(id);
    if (due.size) looking ??= look();
  }

  async function look() {
    await null;   // 让 evaluate 先记下 looking
    while (due.size) {
      const ids = [...due];
      due.clear();
      try {
        await lookOnce(ids);
        lookupError = '';
      } catch (e) {
        // 机器忙时 zmx list / ps 会超时：这说明不了会话还在不在，消息留在队列里等下一次重试
        if (e.message !== lookupError) console.error(`[messaging] 查不到会话的状态，消息留在队列里稍后再投: ${e.message}`);
        lookupError = e.message;
      }
    }
    looking = null;
  }

  async function lookOnce(ids) {
    const unsure = ids.filter((id) => {
      const busy = busyReason(id);
      if (busy) defer(id, busy);
      return !busy;
    });
    if (!unsure.length) return;
    const shared = await lookUp(unsure);
    let stale = false;
    for (const id of unsure) {
      if (!ready(id, shared)) continue;
      // 同一轮里前面的粘贴可能花了几秒，共用的清单已经旧了：真要粘贴之前现查一次
      const found = stale ? await lookUp([id]) : shared;
      if (!ready(id, found)) continue;
      stale = true;
      await deliver(id, found);
    }
  }

  /** 这几个会话此刻在不在、前台在跑什么：一次 zmx list、一次 ps。 */
  async function lookUp(sessionIds) {
    const entries = await terminal.sessionEntries();
    const targets = new Map(sessionIds.map(id => [id, terminal.locate(id, entries).entry]));
    const panes = await terminal.zmx.resolvePanes([...targets.values()].filter(Boolean));
    return { targets, panes };
  }

  /** 门控通过时给出 { real, agent }；不该投时发完回执返回 null。只看内存和刚查到的 found，不等任何东西。 */
  function ready(sessionId, { targets, panes }) {
    const queue = queues.get(sessionId);
    if (!queue?.length) return null;
    const target = targets.get(sessionId);
    if (!target) {
      // 改名改到一半：改完队列就到了新名字下，那时会再看（rename）；没改成就等重试
      if (!deps.renaming?.()) dropAll(sessionId, 'msg_undeliverable', 'session_gone');
      return null;
    }
    for (let i = queue.length - 1; i >= 0; i--) {
      const m = queue[i];
      if (m.workerLaunchId === undefined || m.workerLaunchId === target.workerLaunchId) continue;
      queue.splice(i, 1);
      ack('msg_undeliverable', m.messageId, sessionId, { reason: 'session_gone' });
    }
    if (!queue.length) { clearQueue(sessionId); return null; }
    const verdict = gate(sessionId, target.real, panes.get(target.real));
    if (verdict.undeliverable) { dropAll(sessionId, 'msg_undeliverable', verdict.undeliverable); return null; }
    if (verdict.defer) { defer(sessionId, verdict.defer); return null; }
    return verdict;
  }

  /**
   * 粘贴前要先问窗格收不收括号粘贴，等的时候 agent 可能忙起来了、有人开始打字、会话改了名：compose 在写入的前一刻
   * 重新过一遍门控，通过了才把队列取走。从那时起就算投过了，写不进去再退回来。
   */
  async function deliver(sessionId, found) {
    let batch = [];
    const compose = () => {
      const verdict = ready(sessionId, found);
      if (!verdict) return null;
      batch = queues.get(sessionId);
      clearQueue(sessionId);
      const at = now();
      awaitingRunning.set(sessionId, at);
      for (const m of batch) {
        writing.add(m);
        delivered.set(m.messageId, { sessionId, at, via: 'zmx' });
        ack('msg_delivering', m.messageId, sessionId);
      }
      return formatDelivery(batch.map(m => ({ ...m, id: m.messageId })), { autoReply: supportsAutoReply(verdict.agent) });
    };
    try {
      await terminal.paste(terminal.zmx.paneIdOf(found.targets.get(sessionId).real), compose);
      for (const m of batch) {
        const { sessionId: current, at, via } = delivered.get(m.messageId);
        ack('msg_delivered', m.messageId, current, { via, at });
      }
    } catch (e) {
      returnToQueue(sessionId, batch, e.message);
    } finally {
      for (const m of batch) writing.delete(m);
    }
  }

  /** 没粘进去：回到队列，relay 把状态拨回 queued。还没取走就失败的（会话不应答）也报这个原因。 */
  function returnToQueue(sessionId, batch, detail) {
    const current = delivered.get(batch[0]?.messageId)?.sessionId ?? sessionId;
    if (batch.length) awaitingRunning.delete(current);
    for (const m of batch) delivered.delete(m.messageId);
    const queue = [...batch.filter(m => writing.has(m)), ...(queues.get(current) || [])];
    if (!queue.length) return;
    queues.set(current, queue);
    for (const m of queue) {
      m.lastReason = 'paste_failed';
      ack('msg_deferred', m.messageId, current, { reason: 'paste_failed', detail });
    }
    schedule();
  }

  return {
    /** relay 下发的 msg_deliver。 */
    enqueue({ messageId, sessionId, text, from, threadId, expectReply, fromUser, replyTo, auto, replyToText, workerLaunchId }) {
      pruneDelivered();
      if ([...writing].some(m => m.messageId === messageId)) return;   // 写完就有回执
      const done = delivered.get(messageId);
      if (done) return ack('msg_delivered', messageId, done.sessionId, { via: done.via, at: done.at });
      const queue = queues.get(sessionId) || [];
      if (queue.some(m => m.messageId === messageId)) return;
      queue.push({
        messageId, text, from, fromUser, replyTo, auto: !!auto, replyToText,
        threadId: threadId || messageId, expectReply: expectReply !== false, lastReason: null, workerLaunchId,
      });
      queues.set(sessionId, queue);
      paneCheckedAt.delete(sessionId);   // 新来的这条要马上有个准信：窗格已经退回 shell 就直接报 not_agent
      evaluate(sessionId);
      schedule();
    },

    /** 新开的会话要做的事：随启动命令交给它的 agent，不排队也不粘贴。返回第一轮的正文，并记下投过了（自动回复靠它认）。 */
    first(sessionId, agent, { messageId, threadId, from, text }) {
      pruneDelivered();
      delivered.set(messageId, { sessionId, at: now(), via: 'launch' });
      return formatDelivery([{ id: messageId, threadId, from, text, expectReply: true }], { autoReply: supportsAutoReply(agent) });
    },

    /** relay 不要这条了（已过期、收件方已经回复、会话被停止）。 */
    cancel(messageId) {
      for (const m of writing) if (m.messageId === messageId) writing.delete(m);   // 写不进去也不用再投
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
      evaluate(newId);   // 正在看的那一轮认的是旧名字
    },

    /** 有会话新建或退出了：排着队的不等 PANE_CHECK_MS，马上再确认一次，会话没了发送方就能知道。 */
    onSessionsChanged() {
      paneCheckedAt.clear();
      evaluate(...queues.keys());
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
