// packages/server/session-notifier.js
// 会话要你动手时给主人发通知（手机 Web Push / 飞书，docs/notifications.md）。
//
// 什么时候发：会话**新进入**下面三种状态之一（与菜单栏状态灯闪烁的判据同源，session-phase.js）——
//   permission  等你确认（权限框、AskUserQuestion 之类的提问框）
//   done        做完了（在跑 → 停下，或 Stop hook）
//   ask         agent 用 hare_ask / msg ask 提了个问题（agent-questions.js）
// 第一次见到的会话只记下状态、不发（relay 重启 / 机器重连后不会把所有停着的会话都推一遍）；
// 同一会话同一种通知 COOLDOWN_MS 内只发一次（权限框连着弹几个时不刷屏）。
//
// 发给谁：会话的主人（归属台账），无主会话发给这台机器的默认主人；都没有就不发。共享给别人的会话不发给被共享的人。
// 状态只在内存里：relay 重启后重新从会话列表与 hook 建立。

const { phaseFromRunning, phaseFromHook, applyDaemonPhase } = require('./session-phase');

const COOLDOWN_MS = 30_000;
const NOTIFY_PHASES = new Set(['permission', 'done']);

class SessionNotifier {
  /**
   * @param ownerOf (machineId, sessionId) => username | null
   * @param notify  (username, event) => void；event = { kind, machineId, sessionId, cwd }
   */
  constructor({ ownerOf, notify, now = Date.now, cooldownMs = COOLDOWN_MS }) {
    this.ownerOf = ownerOf;
    this.notify = notify;
    this.now = now;
    this.cooldownMs = cooldownMs;
    this.byMachine = new Map();   // machineId → Map<sessionId, { phase, running, cwd }>
    this.lastSent = new Map();    // `${machineId}\0${sessionId}\0${kind}` → 时刻
  }

  /** 开发机的 active_sessions（每 2.5 秒一轮）：phaseFromRunning + daemon 带的权威 phase。 */
  onActiveSessions(machineId, sessions) {
    const prev = this.byMachine.get(machineId) || new Map();
    const next = new Map();
    for (const s of sessions || []) {
      const sid = s?.sessionId;
      if (typeof sid !== 'string' || !sid) continue;
      const p = prev.get(sid);
      const running = !!s.isRunning;
      const phase = applyDaemonPhase(phaseFromRunning(p?.phase, p?.running, running), s.phase, running);
      next.set(sid, { phase, running, cwd: s.cwd || '' });
      if (p) this._transition(machineId, sid, p.phase, phase);
    }
    this.byMachine.set(machineId, next);
    this._prune();
  }

  /** hook_event：先 phaseFromHook，再按 hookState 乐观改在跑（与菜单栏 SessionTracker.applyHook 同序）。 */
  onHookEvent(machineId, hook) {
    const list = this.byMachine.get(machineId);
    if (!list) return;
    const sid = this._resolve(list, hook);
    if (!sid) return;
    const cur = list.get(sid);
    let phase = phaseFromHook(cur.phase, hook);
    if (hook.hookState) {
      const running = hook.hookState === 'running';
      if (cur.running !== running) {
        phase = phaseFromRunning(phase, cur.running, running);
        cur.running = running;
      }
    }
    const before = cur.phase;
    cur.phase = phase;
    this._transition(machineId, sid, before, phase);
  }

  /** agent 提了个问题（agent-questions.js ask）。 */
  onQuestionOpened(q) {
    this._send(q.from.machineId, q.from.sessionId, 'ask');
  }

  onMachineClosed(machineId) {
    this.byMachine.delete(machineId);
    this._prune();
  }

  // ── 内部 ────────────────────────────────────────────────────

  /** hook 指的是哪个已知会话：sessionId、tmux 名、tmux 名去掉 cc- 依次试（与菜单栏同）。 */
  _resolve(list, hook) {
    const candidates = [hook.sessionId, hook.tmuxSession];
    if (typeof hook.tmuxSession === 'string' && hook.tmuxSession.startsWith('cc-')) candidates.push(hook.tmuxSession.slice(3));
    return candidates.find(c => typeof c === 'string' && c && list.has(c)) || null;
  }

  _transition(machineId, sessionId, before, after) {
    if (after !== before && NOTIFY_PHASES.has(after)) this._send(machineId, sessionId, after);
  }

  _send(machineId, sessionId, kind) {
    const owner = this.ownerOf(machineId, sessionId);
    if (!owner) return;
    const k = `${machineId}\0${sessionId}\0${kind}`;
    const t = this.now();
    if (t - (this.lastSent.get(k) ?? -Infinity) < this.cooldownMs) return;
    this.lastSent.set(k, t);
    const cwd = this.byMachine.get(machineId)?.get(sessionId)?.cwd || '';
    this.notify(owner, { kind, machineId, sessionId, cwd });
  }

  /** 冷却记录只留还在冷却期的，避免会话来来去去后无限增长。 */
  _prune() {
    const t = this.now();
    for (const [k, at] of this.lastSent) if (t - at >= this.cooldownMs) this.lastSent.delete(k);
  }
}

module.exports = { SessionNotifier, COOLDOWN_MS };
