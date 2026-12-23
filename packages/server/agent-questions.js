// packages/server/agent-questions.js
// agent 向人提带选项的问题（docs/session-messaging.md 3.7 节）：agent 调 hare_ask / `msg ask` 提问，
// Dashboard、手机版把它显示成按钮，菜单栏灯变「等你回答」；人点一个选项（或写一句话）后，回答作为一条
// 人发来的消息（from = null、fromUser = 回答的人、带 questionId）走现成的收件箱 → 门控粘贴，送回提问的会话。
// 提问时可以挂着等一会儿（timeoutMs），这期间答了就直接拿到，不再粘。
//
// 与消息一样只存内存（relay 重启后未答的问题丢失，agent 那边 ask 的等待拿到 timeout，之后也不会有回答粘回去）。
// 由 AgentMessaging 持有：会话停止 / 改名 / 迁移的生命周期跟着消息模块走，relay 不用多接几处。
const { randomBytes } = require('node:crypto');
const { AgentError } = require('./agent-identity');

const MAX_QUESTION = 2000;
const MAX_OPTIONS = 6;
const MAX_OPTION = 100;
const MAX_ANSWER = 2000;
const OPEN_PER_SESSION = 3;
const MAX_AGE_MS = 24 * 3600_000;
const MAX_WAIT_MS = 3600_000;

const str = (v) => typeof v === 'string' && v.length > 0;
const same = (a, b) => !!a && !!b && a.machineId === b.machineId && a.sessionId === b.sessionId;

/** 发给浏览器的问题（principal 用来判可见性之外不需要，不带）。 */
function wireQuestion(q) {
  return {
    id: q.id, from: { ...q.from }, question: q.question, options: [...q.options], status: q.status,
    createdAt: q.createdAt, answer: q.answer, answeredBy: q.answeredBy, answeredAt: q.answeredAt,
  };
}

/** 发给 agent 的结果。 */
function agentView(q) {
  return {
    id: q.id, status: q.status, question: q.question, options: [...q.options],
    ...(q.status === 'answered' ? { answer: q.answer, answeredBy: q.answeredBy, choice: q.choice } : {}),
  };
}

function checkOptions(options) {
  if (options == null) return [];
  if (!Array.isArray(options)) throw new AgentError('bad_request', 'options 必须是字符串列表');
  const out = options.map(o => (typeof o === 'string' ? o.trim() : o));
  if (out.length === 1 || out.length > MAX_OPTIONS) throw new AgentError('bad_request', `选项要么不给，要么 2–${MAX_OPTIONS} 个`);
  if (!out.every(o => str(o) && o.length <= MAX_OPTION)) throw new AgentError('bad_request', `每个选项须是 1–${MAX_OPTION} 字的字符串`);
  if (new Set(out).size !== out.length) throw new AgentError('bad_request', '选项不能重复');
  return out;
}

class AgentQuestions {
  /** @param agents AgentMessaging（投递、回执、广播都借它的） */
  constructor(agents, { now = Date.now } = {}) {
    this.agents = agents;
    this.relay = agents.relay;
    this.now = now;
    this.questions = new Map();     // id → question
    this._waits = new Map();        // requestId → { questionId, machineId, timer }
  }

  // ── agent 提问 ──────────────────────────────────────────────

  /** agent_ask：身份已认定（调用方就是提问的会话）。timeoutMs > 0 时挂着等回答，返回 undefined 之后自己回。 */
  ask(caller, msg, machineId) {
    if (typeof msg.question !== 'string' || !msg.question.trim()) throw new AgentError('bad_request', '问题不能为空');
    if (msg.question.length > MAX_QUESTION) throw new AgentError('bad_request', `问题超过 ${MAX_QUESTION} 字`);
    const options = checkOptions(msg.options);
    const from = { machineId: caller.machineId, sessionId: caller.sessionId };
    const open = [...this.questions.values()].filter(q => q.status === 'open' && same(q.from, from)).length;
    if (open >= OPEN_PER_SESSION) {
      throw new AgentError('rate_limited', `这个会话已经有 ${OPEN_PER_SESSION} 个问题没人回答`, '等人回答完再问，或把几个问题合成一个');
    }
    this.agents._takeRate(caller, 1);
    const q = {
      id: `q_${randomBytes(6).toString('base64url')}`, from, principal: caller.principal,
      question: msg.question.trim(), options, status: 'open', createdAt: this.now(),
      answer: null, answeredBy: null, answeredAt: null, choice: null,
    };
    this.questions.set(q.id, q);
    this._changed(q);
    this.relay._notifier.onQuestionOpened(q);   // 手机 / 飞书通知（session-notifier.js）
    this.agents._ensureSweep();
    const timeoutMs = Number.isFinite(msg.timeoutMs) && msg.timeoutMs > 0 ? Math.min(msg.timeoutMs, MAX_WAIT_MS) : 0;
    if (!timeoutMs) return { question: agentView(q) };
    const timer = setTimeout(() => {
      this._waits.delete(msg.requestId);
      this.agents._reply(machineId, msg.requestId, { result: { status: 'timeout', question: agentView(q) } });
    }, timeoutMs);
    timer.unref?.();
    this._waits.set(msg.requestId, { questionId: q.id, machineId, timer });
    return undefined;
  }

  /** agent_cancel 与发起机断线：清掉挂着的等待（问题本身还在，人照样能答，回答粘回去）。 */
  cancelWait(machineId, requestId) {
    const w = this._waits.get(requestId);
    if (!w || w.machineId !== machineId) return;
    clearTimeout(w.timer);
    this._waits.delete(requestId);
  }

  onMachineClosed(machineId) {
    for (const [requestId, w] of this._waits) if (w.machineId === machineId) this.cancelWait(machineId, requestId);
  }

  // ── 人回答 ──────────────────────────────────────────────────

  /**
   * answer_session_question：浏览器已按 machineId / sessionId 校验过能访问提问的会话（BROWSER_POLICY）。
   * choice = 选项下标，或 text = 自己写的一句话（两者给一个）。
   * @returns {string|null} 失败原因（null = 成功）
   */
  answer(browser, msg) {
    const q = str(msg.questionId) && this.questions.get(msg.questionId);
    if (!q || q.from.machineId !== msg.machineId || q.from.sessionId !== msg.sessionId) return 'not_found';
    if (q.status !== 'open') return 'already_answered';
    let answer;
    let choice = null;
    if (Number.isInteger(msg.choice)) {
      if (msg.choice < 0 || msg.choice >= q.options.length) return 'bad_choice';
      answer = q.options[msg.choice];
      choice = msg.choice;
    } else if (typeof msg.text === 'string' && msg.text.trim() && msg.text.length <= MAX_ANSWER) {
      answer = msg.text.trim();
    } else {
      return 'bad_answer';
    }
    Object.assign(q, { status: 'answered', answer, choice, answeredBy: browser.user.username, answeredAt: this.now() });
    const m = this.agents.createUserMessage({
      fromUser: q.answeredBy, to: q.from, principal: q.principal, questionId: q.id,
      text: `问题：${q.question}\n回答：${answer}`,
    });
    // 提问的 agent 还挂着等：直接把回答给它，不再粘
    let taken = false;
    for (const [requestId, w] of this._waits) {
      if (w.questionId !== q.id) continue;
      clearTimeout(w.timer);
      this._waits.delete(requestId);
      this.agents._reply(w.machineId, requestId, { result: { status: 'answered', question: agentView(q) } });
      taken = true;
    }
    if (taken) this.agents._takeReply(m, 'wait');
    else this.agents._dispatch(m);
    this._remove(q);
    this.agents._collect();
    return null;
  }

  // ── 生命周期（AgentMessaging 转过来） ──────────────────────────

  idsForSession(machineId, sessionId) {
    return [...this.questions.values()].filter(q => same(q.from, { machineId, sessionId })).map(q => q.id);
  }

  onSessionGone(machineId, sessionId, ids) {
    for (const id of ids) {
      const q = this.questions.get(id);
      if (q && same(q.from, { machineId, sessionId })) { q.status = 'canceled'; this._remove(q); }
    }
  }

  onSessionMoved(from, to) {
    for (const q of this.questions.values()) {
      if (!same(q.from, from)) continue;
      const before = { ...q.from };
      q.from = { machineId: to.machineId, sessionId: to.sessionId };
      this._sessionsChanged(before.machineId);
      this._changed(q);
    }
  }

  /** 24 小时没人答的：过期删除。 */
  sweep() {
    const t = this.now();
    for (const q of [...this.questions.values()]) {
      if (t - q.createdAt > MAX_AGE_MS) { q.status = 'expired'; this._remove(q); }
    }
  }

  size() {
    return this.questions.size;
  }

  stop() {
    for (const w of this._waits.values()) clearTimeout(w.timer);
    this._waits.clear();
  }

  // ── 浏览器 ──────────────────────────────────────────────────

  /** list_session_questions：候选（可见性在 PROJECTIONS.session_questions 里按身份施加）。 */
  listMessage() {
    return { type: 'session_questions', questions: [...this.questions.values()].map(wireQuestion) };
  }

  projectList(browser, msg) {
    return { ...msg, questions: msg.questions.filter(q => this.relay._canAccess(browser, q.from.machineId, q.from.sessionId)) };
  }

  /** 最近一次仍需要回答的提问。用于排序，同一轮投影也给旧客户端保留 askOpen。 */
  openSince(machineId, sessionId) {
    let latest = null;
    for (const q of this.questions.values()) {
      if (q.status === 'open' && q.from.machineId === machineId && q.from.sessionId === sessionId) latest = q.createdAt;
    }
    return latest;
  }

  hasOpen(machineId, sessionId) {
    return this.openSince(machineId, sessionId) !== null;
  }

  // ── 内部 ────────────────────────────────────────────────────

  _remove(q) {
    this.questions.delete(q.id);
    this._changed(q, true);
  }

  _changed(q, removed = false) {
    this.relay._broadcast({ type: 'session_question', question: wireQuestion(q), ...(removed ? { removed: true } : {}) });
    this._sessionsChanged(q.from.machineId);
    this.relay.notifyStreams.changed();
  }

  /** askOpen 变了：把这台机器缓存的会话列表重推给浏览器（灯跟着变），与置顶变化同一个做法。 */
  _sessionsChanged(machineId) {
    const m = this.relay.machines.get(machineId);
    if (m?.sessionsKnown) this.relay._broadcast({ type: 'active_sessions', machineId, sessions: m.sessions });
  }
}

module.exports = { AgentQuestions, wireQuestion, MAX_OPTIONS, MAX_OPTION, MAX_QUESTION, OPEN_PER_SESSION };
