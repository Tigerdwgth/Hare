// packages/server/session-notifier.js
// 会话要你动手时给主人发通知（手机 Web Push / 飞书，docs/notifications.md）。
//
// 什么时候发：会话**新进入**下面三种状态之一（与菜单栏状态灯闪烁的判据同源，session-phase.js）——
//   permission  等你确认（权限框、计划批准）
//   done        做完了（在跑 → 停下，或 Stop hook）
//   ask         agent 用原生工具或 hare_ask / msg ask 提了个问题
// 第一次见到的会话只记下状态、不发（relay 重启 / 机器重连后不会把所有停着的会话都推一遍）；
// 同一会话同一种通知 COOLDOWN_MS 内只发一次（权限框连着弹几个时不刷屏）。
//
// 发给谁：会话的主人（归属台账），无主会话发给这台机器的默认主人；都没有就不发。共享给别人的会话不发给被共享的人。
// 状态与当前完成事件的读者同存于 users.db 旁的 session-status.json。

const { phaseFromRunning, phaseFromHook, applyDaemonPhase } = require('./session-phase');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../../lib/atomic-file');

const COOLDOWN_MS = 30_000;
const NOTIFY_PHASES = new Set(['permission', 'question', 'done']);

function nextState(prev, phase, running, cwd, createdAt, now, event) {
  const at = Number.isFinite(event?.timestamp) ? event.timestamp : null;
  const lastEventAt = at ?? prev?.lastEventAt ?? null;
  const stop = event?.hookEvent === 'Stop' || event?.hookEvent === 'StopFailure';
  const stopAt = phase === 'done' ? (stop ? at : prev?.stopAt ?? null) : null;
  // A second Stop can arrive after an entire turn ran while the relay was offline.
  const anotherStop = stopAt !== null && prev?.stopAt != null && stopAt > prev.stopAt;
  if (prev && phase === prev.phase && !anotherStop) {
    if (running === prev.running && cwd === prev.cwd && createdAt === prev.createdAt
      && lastEventAt === prev.lastEventAt && stopAt === prev.stopAt) return prev;
    return { ...prev, running, cwd, createdAt, lastEventAt, stopAt };
  }
  return { phase, running, cwd, createdAt, lastEventAt, stopAt, statusAt: at ?? now,
    completionId: phase === 'done' ? randomUUID() : null, readBy: [] };
}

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
    this.file = null;
    this.dirty = false;
    this.online = new Set();
  }

  init(dataDir) {
    this.file = path.join(dataDir, 'session-status.json');
    if (fs.existsSync(this.file)) {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (saved.version !== 1) throw new Error('Unknown session status file version');
      this.byMachine = new Map(saved.machines.map(([mid, entries]) => [mid, new Map(entries)]));
    }
  }

  _update(machineId, list) {
    if (list.size) this.byMachine.set(machineId, list);
    else this.byMachine.delete(machineId);
    this.dirty = true;
  }

  flush() {
    if (!this.file || !this.dirty) return;
    const entries = Array.from(this.byMachine, ([id, rows]) => [id, [...rows]]);
    writeFileAtomic(this.file, JSON.stringify({ version: 1, machines: entries }));
    this.dirty = false;
  }

  project(machineId, sessionId, username, questionAt) {
    const row = this.byMachine.get(machineId)?.get(sessionId);
    const question = questionAt !== null && row?.phase !== 'permission';
    return {
      statusPhase: question ? 'question' : row?.phase ?? 'idle',
      statusAt: question ? questionAt : row?.statusAt ?? 0,
      completionId: row?.completionId ?? null,
      completionUnread: !!row?.completionId && !row.readBy.includes(username),
    };
  }

  /**
   * 这个用户现在该处理的会话（notify-stream.mts 的清单），新的在前。发给谁与 _send 同一条规则：会话的主人，无主会话算机器的默认主人。
   * 每个会话最多一条，按「等你确认 > 等你回答 > 做完了还没看」取第一个没被关掉的种类。
   * @param openSince (machineId, sessionId) => 还没回答的提问的时间 | null
   * @param kinds     { permission, ask, done } 各种类开没开
   * @param known     (machineId) => 这台机器还归这个 relay 管；离线的照样算，移除了的不算
   * @returns {{ machineId: string, sessionId: string, kind: 'permission'|'ask'|'done', at: number, cwd: string }[]}
   */
  pendingFor(username, { openSince, kinds, known }) {
    const items = [];
    for (const [machineId, rows] of this.byMachine) {
      if (!known(machineId)) continue;
      for (const [sessionId, row] of rows) {
        const askedAt = openSince(machineId, sessionId) ?? (row.phase === 'question' ? row.statusAt : null);
        let kind = null;
        if (row.phase === 'permission' && kinds.permission) kind = 'permission';
        else if (askedAt !== null && kinds.ask) kind = 'ask';
        else if (row.completionId && !row.readBy.includes(username) && kinds.done) kind = 'done';
        if (!kind || this.ownerOf(machineId, sessionId) !== username) continue;
        items.push({ machineId, sessionId, kind, at: kind === 'ask' ? askedAt : row.statusAt, cwd: row.cwd });
      }
    }
    return items.sort((a, b) => b.at - a.at);
  }

  read(machineId, sessionId, completionId, username) {
    const list = this.byMachine.get(machineId);
    const row = list?.get(sessionId);
    if (!row || row.completionId !== completionId || row.readBy.includes(username)) return false;
    this._update(machineId, new Map(list).set(sessionId, { ...row, readBy: [...row.readBy, username] }));
    return true;
  }

  rename(machineId, oldId, newId) {
    const list = this.byMachine.get(machineId);
    if (!list || oldId === newId) return;
    const next = new Map(list);
    next.delete(newId);
    if (list.has(oldId)) next.set(newId, list.get(oldId));
    next.delete(oldId);
    this._update(machineId, next);
  }

  /** 开发机的 active_sessions（每 2.5 秒一轮）：phaseFromRunning + daemon 带的权威 phase。 */
  onActiveSessions(machineId, sessions) {
    const prev = this.byMachine.get(machineId) || new Map();
    const next = new Map();
    const transitions = [];
    let changed = false;
    const now = this.now();
    for (const s of sessions) {
      const sid = s?.sessionId ?? s?.id;
      if (typeof sid !== 'string' || !sid) continue;
      const prior = prev.get(sid);
      const createdAt = s.createdAt ?? null;
      const p = prior && prior.createdAt !== null && createdAt !== null && prior.createdAt !== createdAt ? undefined : prior;
      let running = s.phase === 'running' || !!s.isRunning;
      let phase = applyDaemonPhase(phaseFromRunning(p?.phase, p?.running, running), s.phase, running);
      let event = null;
      if (s.statusHook && Number.isFinite(s.statusHook.timestamp) && typeof s.statusHook.hookEvent === 'string') {
        if (s.statusHook.timestamp < createdAt) {
          running = false;
          phase = 'idle';
        } else if (p && s.statusHook.timestamp < p.lastEventAt) {
          running = p.running;
          phase = p.phase;
        } else if (!running) {
          event = s.statusHook;
          phase = phaseFromHook(phase, event);
        }
      }
      const current = nextState(p, phase, running, s.cwd || '', createdAt, now, event);
      next.set(sid, current);
      if (current !== prior) changed = true;
      if (p && this.online.has(machineId)) transitions.push([sid, p.phase, phase]);
    }
    if (changed || prev.size !== next.size) this._update(machineId, next);
    this.online.add(machineId);
    for (const [sid, before, after] of transitions) this._transition(machineId, sid, before, after);
    this._prune();
  }

  /** hook_event 可以先于下一份开发机会话列表。两条路径都用开发机的事件时间去重。 */
  onHookEvent(machineId, hook) {
    const list = this.byMachine.get(machineId);
    if (!list) return;
    const sid = this._resolve(list, hook);
    if (!sid) return;
    const cur = list.get(sid);
    const at = Number.isFinite(hook.timestamp) ? hook.timestamp : null;
    if (at !== null && (at < cur.createdAt || at < cur.lastEventAt)) return false;
    let phase = phaseFromHook(cur.phase, hook);
    let running = cur.running;
    if (hook.hookState) {
      running = hook.hookState === 'running';
      if (cur.running !== running) {
        phase = phaseFromRunning(phase, cur.running, running);
      }
    }
    const next = nextState(cur, phase, running, cur.cwd, cur.createdAt, this.now(), hook);
    if (next === cur) return false;
    this._update(machineId, new Map(list).set(sid, next));
    this._transition(machineId, sid, cur.phase, phase);
    return true;
  }

  /** agent 提了个问题（agent-questions.js ask）。 */
  onQuestionOpened(q) {
    this._send(q.from.machineId, q.from.sessionId, 'ask');
  }

  onMachineClosed(machineId) {
    this.online.delete(machineId);
    this._prune();
  }

  // ── 内部 ────────────────────────────────────────────────────

  /** hook 指的是哪个已知会话：sessionId、zmx 名、zmx 名去掉 cc- 依次试（与菜单栏同）。 */
  _resolve(list, hook) {
    const candidates = [hook.sessionId, hook.tmuxSession];
    if (typeof hook.tmuxSession === 'string' && hook.tmuxSession.startsWith('cc-')) candidates.push(hook.tmuxSession.slice(3));
    return candidates.find(c => typeof c === 'string' && c && list.has(c)) || null;
  }

  _transition(machineId, sessionId, before, after) {
    if (after !== before && NOTIFY_PHASES.has(after)) this._send(machineId, sessionId, after === 'question' ? 'ask' : after);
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
