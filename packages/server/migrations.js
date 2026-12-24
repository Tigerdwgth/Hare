// packages/server/migrations.js
// agent 对话跨机迁移的 relay 侧（docs/agent-tasks.md 第 5 节；第 11 节已拍板第 3、4 条）：
// 迁移记录、对话租约、步骤编排、失败回滚、relay 重启后的续跑 / 回滚。daemon 侧的每一步在 lib/migration/。
//
// 状态机：
//   planning ─▶ planned ─(人确认)─▶ freezing ─▶ copying ─▶ starting ─▶ verifying ─▶ finishing ─▶ done
//      └▶ blocked   └▶ canceled          └──────────┴───────────┴────────────┴─▶ rolling_back ─▶ rolled_back / failed
//
// 不两边同时跑（设计 5.6）：
//   - 冻结在先：源 agent 退出、文件写完后才打包；
//   - 租约：迁移进行中（含回滚没完成的 failed）这个对话不接受新迁移、不接受派活（agent-tasks._checkTarget 来问）；
//   - 回滚顺序：先让目标机关掉新会话、删掉放进去的东西，**确认之后**才在源机原窗格重新拉起；目标机可能已经在跑
//     （启动 / 验证阶段）而它又联系不上时，源机不拉起 —— 停在「两边都不跑」（failed），界面 / CLI 可重试；
//   - 收尾（源机标 migratedTo、归档对话文件、关源会话）在目标已验证之后，失败只记 finishPending，不回滚。
//
// 持久化：migrations.jsonl（与 tasks.jsonl 共用 append-log，users.db 同目录），每次变更追加整条记录，重放取最后一条。
// relay 在迁移中途重启：planning / planned 作废；freezing … verifying 一律回滚（不在不确定的状态上往前走）；
// finishing 记成 done + 待重试的收尾。
//
// 权限（设计 5.5）：只有会话的主人本人能迁（共享来的、管理员代操作都不行）；目标机必须是「我的机器」
// （主人是该机 defaultOwner，或在该机上有自己的会话），管理员可选任意在线机器；共用账号机器不能当目标。
const projectFolders = require('./session-folders.mts');
const crypto = require('node:crypto');
const path = require('node:path');
const owners = require('./session-owners');
const { createAppendLog } = require('./append-log');
const { AgentError, effectiveOwner, isSharedAccount, canReach, sessionIdOf } = require('./agent-identity');
const { rankMachines, note, AGENT_KINDS } = require('./placement');
const { orchestrationSettings } = require('./auth');
const { MIGRATE_CAPABILITY: CAPABILITY, tmuxNameToSessionId } = require('../../lib/messaging/protocol');

const TERMINAL = new Set(['blocked', 'canceled', 'done', 'rolled_back', 'failed']);
// 租约 = 这些状态的迁移占着这个对话（failed：回滚没完成，宁可两边都不跑）
const LEASED = new Set(['planning', 'planned', 'freezing', 'copying', 'starting', 'verifying', 'finishing', 'rolling_back', 'failed']);
const BROWSER_TYPES = new Set(['migrate_candidates', 'migrate_plan', 'migrate_confirm', 'migrate_cancel', 'migrate_retry', 'list_migrations']);
const MACHINE_TYPES = new Set(['migrate_result', 'migrate_pull', 'migrate_chunk', 'migrate_progress']);
const STEP_TIMEOUT_MS = {
  prepare: 120_000, probe: 180_000, freeze: 30_000, pack: 600_000, receive: 120_000, apply: 1_800_000,
  finish: 60_000, relaunch: 60_000, rollback: 180_000,
};
const VERIFY_TIMEOUT_MS = 120_000;
const ROLLBACK_WAIT_MS = 10 * 60_000;     // relay 重启后等相关机器重连来做回滚的期限，过了标 failed
const KEEP_DONE_MS = 30 * 24 * 3600_000;
const COMPACT_LINES = 2000;
const EVENT_LIMIT = 100;
const PROGRESS_PUBLISH_MS = 500;
const MAX_CHUNK_B64 = 400 * 1024;
const AGENT_WAIT_MAX_MS = 50_000;

const str = (v) => typeof v === 'string' && v.length > 0;
const refText = (r) => `${r.machineId}/${r.sessionId}`;
const bad = (message) => new AgentError('bad_request', message);
const notFound = () => new AgentError('not_found', '会话或迁移不存在，或无权访问');

/** 对话 ID 的前 8 位（分支名 hare/migrate/<它>、worktree 后缀用），只留小写字母数字。 */
function shortId(conversationId) {
  return (String(conversationId).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'session').padEnd(4, '0');
}

/** 给浏览器 / agent 的形状（不含内部字段）。 */
function wire(m) {
  return JSON.parse(JSON.stringify(m, (k, v) => (k.startsWith('_') ? undefined : v)));
}

class AgentMigrations {
  /**
   * @param relay RelayServer
   * @param {{ now?: () => number, verifyTimeoutMs?: number, stepTimeoutMs?: object, rollbackWaitMs?: number }} opts
   */
  constructor(relay, { now = Date.now, verifyTimeoutMs = VERIFY_TIMEOUT_MS, stepTimeoutMs = {}, rollbackWaitMs = ROLLBACK_WAIT_MS } = {}) {
    this.relay = relay;
    this.now = now;
    this.verifyTimeoutMs = verifyTimeoutMs;
    this.stepTimeoutMs = { ...STEP_TIMEOUT_MS, ...stepTimeoutMs };
    this.rollbackWaitMs = rollbackWaitMs;
    this.records = new Map();
    this.log = null;
    this._steps = new Map();          // `${id}:${step}` → { machineId, resolve, reject, timer, timeoutMs }
    this._waits = new Set();          // agent 的 wait：{ id, state, machineId, requestId, timer }
    this._lastProgressPush = new Map();
    this._listeners = new Set();      // 状态变化的观察者（测试用它在某一步当场停掉 relay）
    this._tick = setInterval(() => this._expireRollbacks(), 30_000);
    this._tick.unref?.();
  }

  // ── 持久化 ───────────────────────────────────────────────────

  /** 绑定数据目录并重放 migrations.jsonl；中途的迁移按阶段作废或转回滚（设计 5.6 末段）。 */
  async init(dataDir) {
    this.log = createAppendLog({ file: path.join(dataDir, 'migrations.jsonl') });
    const { records } = this.log.replay();
    for (const r of records) if (r && r.m && str(r.m.id)) this.records.set(r.m.id, r.m);
    const t = this.now();
    for (const m of this.records.values()) {
      // v5 移动归属后才写完成标记。源已空时无法区分已移动和原先就未归类，保留现有目标。
      if (m.foldersTransferred === undefined && (m.state === 'finishing' || (m.state === 'done' && m.finishPending?.length))) {
        m.foldersTransferred = !projectFolders.hasSessionAssignment(m.source.machineId, m.source.sessionId);
      }
      if (m.state === 'planning' || m.state === 'planned') {
        this._event(m, 'canceled', 'relay 重启，计划作废（重新发起即可）');
        m.state = 'canceled';
      } else if (['freezing', 'copying', 'starting', 'verifying'].includes(m.state)) {
        this._event(m, 'rolling_back', `relay 在「${m.state}」阶段重启，不在不确定的状态上往前走，回滚`);
        m.error = m.error || { step: m.state, message: 'relay 重启' };
        m.rollback = { sourceRelaunched: false, targetCleaned: false, targetMayRun: ['starting', 'verifying'].includes(m.state), waitUntil: t + this.rollbackWaitMs };
        m.state = 'rolling_back';
      } else if (m.state === 'finishing') {
        m.finishPending = [...(m.finishPending || []), 'relay 重启时收尾未完成'];
        m.state = 'done';
        this._event(m, 'done', '目标已验证；relay 重启时源机收尾未完成，可重试收尾');
      } else if (m.state === 'rolling_back') {
        m.rollback = { ...(m.rollback || {}), waitUntil: t + this.rollbackWaitMs };
      } else continue;
      m.updatedAt = t;
    }
    const keep = [...this.records.values()].filter(m => !(TERMINAL.has(m.state) && m.state !== 'failed' && t - m.updatedAt > KEEP_DONE_MS));
    this.records = new Map(keep.map(m => [m.id, m]));
    try {
      this.log.compact(keep.map(m => ({ m })));
      projectFolders.forgetTransferReceipts(id => !this.records.has(id) || this.records.get(id).foldersTransferred);
    } catch (error) {
      // 磁盘满时压实写不出新文件。旧日志原样还在、下次启动会重放出同样的结果，不能因此起不来
      console.error('[relay] migrations.jsonl 压实失败，沿用原文件:', error);
    }
    return { migrations: this.records.size };
  }

  _save(m) {
    m.updatedAt = this.now();
    if (this.log) {
      this.log.append({ m: wire(m) });
      if (this.log.lineCount() > COMPACT_LINES) this.log.compact([...this.records.values()].map(x => ({ m: wire(x) })));
    }
    this._publish(m);
  }

  _publish(m) {
    this.relay._broadcast({ type: 'migration', migration: wire(m) });
    for (const fn of this._listeners) { try { fn(m); } catch { /* 观察者自己的错 */ } }
    this._checkWaits(m);
  }

  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }

  _event(m, kind, text) {
    m.events = [...(m.events || []), { at: this.now(), kind, text }].slice(-EVENT_LIMIT);
  }

  _setState(m, state, text) {
    m.state = state;
    if (text) this._event(m, state, text);
    this._save(m);
  }

  // ── 查询 / 租约 ──────────────────────────────────────────────

  get(id) { return this.records.get(id) || null; }

  /** 占着这个对话的迁移（租约）。 */
  leaseOf(conversationId) {
    for (const m of this.records.values()) if (m.conversationId === conversationId && LEASED.has(m.state)) return m;
    return null;
  }

  /** 这个会话是不是正被迁移占着（源或目标）：任务派活据此拒绝。 */
  blockingMigration(machineId, sessionId) {
    for (const m of this.records.values()) {
      if (!LEASED.has(m.state) || m.state === 'planning' || m.state === 'planned') continue;
      const hit = (r) => r && r.machineId === machineId && r.sessionId === sessionId;
      if (hit(m.source) || hit(m.target)) return m;
    }
    return null;
  }

  _sees(browser, owner) {
    return owner === browser.user.username || (browser.user.role === 'admin' && !browser.ownOnly);
  }

  canBrowserSee(browser, id) {
    const m = this.records.get(id);
    return !!m && this._sees(browser, m.owner);
  }

  listMessage() {
    return { type: 'migrations', migrations: [...this.records.values()].map(wire) };
  }

  projectList(browser, msg) {
    return { ...msg, migrations: (msg.migrations || []).filter(m => this._sees(browser, m.owner)) };
  }

  // ── 发起：校验 + 规划 ────────────────────────────────────────

  _sessionEntry(machineId, sessionId) {
    return (this.relay.machines.get(machineId)?.sessions || []).find(s => sessionIdOf(s) === sessionId) || null;
  }

  _capable(machineId) {
    return !!this.relay.machines.get(machineId)?.capabilities?.includes(CAPABILITY);
  }

  _ownsMachine(principal, machineId) {
    return this.relay._defaultOwnerOf(machineId) === principal ||
      this.relay.machines.get(machineId).sessions.some(s => effectiveOwner(machineId, sessionIdOf(s))?.owner === principal);
  }

  _targetRestriction(who, machineId, mine) {
    if (!mine && !who.admin) return ['不是你的机器（你在上面没有会话，也不是它的默认主人）', 'place_machine_not_yours'];
    if (isSharedAccount(this.relay, machineId)) return ['共用账号机器（上面有多个人的会话），不能当迁移目标', 'place_machine_shared'];
    return null;
  }

  /** 发起前的共同校验：会话在、是主人本人的 agent 对话、有绑定、机器支持、没被别的迁移占着。 */
  _checkSource(who, machineId, sessionId, currentPlan) {
    if (who.self && who.self.machineId === machineId && who.self.sessionId === sessionId) {
      throw bad('不能迁移调用方自己所在的会话（agent 迁移自己等于在一轮中途把自己杀掉）');
    }
    const entry = this._sessionEntry(machineId, sessionId);
    if (!entry || !who.canSee(machineId, sessionId)) throw notFound();
    if (effectiveOwner(machineId, sessionId)?.owner !== who.principal) {
      throw new AgentError('denied', '只有会话的主人本人能迁移它（共享来的会话、管理员代操作都不行）');
    }
    if (!AGENT_KINDS.has(entry.agent)) throw new AgentError('not_agent', '这个会话里没有 claude / codex / opencode');
    if (!str(entry.conversationId)) {
      throw new AgentError('no_binding', '还不知道这个会话在跑哪个对话（对话绑定台账没有它）', '让 agent 先答一轮（hook 上报对话 ID）再迁');
    }
    if (!this._capable(machineId)) throw new AgentError('unsupported_daemon', `机器 ${machineId} 的 daemon 版本不支持迁移`, '升级 hare 并重启 daemon');
    const lease = this.leaseOf(entry.conversationId);
    if (lease && lease !== currentPlan) throw new AgentError('conflict', `这个对话已有一个迁移 ${lease.id}（${lease.state}）`, lease.state === 'failed' ? '先处理那次失败的迁移（重试回滚）' : undefined, { migrationId: lease.id });
    return entry;
  }

  /** 候选目标机（placement 打分 + 迁移专属的硬条件）。 */
  candidates(who, machineId, sessionId, entry) {
    const src = this.relay.machines.get(machineId);
    const machines = [];
    const mineSet = new Set();
    for (const [id, m] of this.relay.machines) {
      if (id === machineId) continue;
      const mine = this._ownsMachine(who.principal, id);
      if (mine) mineSet.add(id);
      machines.push({
        machineId: id, online: true, capabilities: m.capabilities || [], stats: m.stats || null,
        running: this.relay._visibleLoad(id, who.canSee).running, mine,
      });
    }
    const ranked = rankMachines({
      machines, purpose: 'migrate', requirements: { agent: entry.agent }, mineOnly: false,
      source: { agentVersion: src?.stats?.agents?.[entry.agent] || null },
    });
    for (const c of ranked) {
      if (!this.relay.machines.get(c.machineId).sessionsKnown) note(c, 'blocker', '目标机还没有上报会话列表', 'place_sessions_unknown');
      // 不是「我的机器」：普通用户不能选（灰显并注明），管理员可以（界面上二次确认）
      c.mine = mineSet.has(c.machineId);
      const restriction = this._targetRestriction(who, c.machineId, c.mine);
      if (restriction) note(c, 'blocker', ...restriction);
    }
    return ranked.sort((a, b) => (!!a.blockers.length - !!b.blockers.length));
  }

  /**
   * 新建一次迁移并开始规划（只读）。目标没给时用推荐第一的那台。
   * @param who { principal, admin, name, canSee(machineId, sessionId), self?: {machineId, sessionId} }
   */
  plan(who, { machineId, sessionId, to }) {
    if (!str(machineId) || !str(sessionId)) throw bad('缺少要迁移的会话');
    const entry = this._checkSource(who, machineId, sessionId);
    if (who.self && entry.phase !== 'idle') throw new AgentError('busy', '会话必须空闲才能由 agent 发起迁移');
    const ranked = this.candidates(who, machineId, sessionId, entry);
    let target = to;
    if (to != null && !str(to)) throw bad('目标机器格式不对');
    if (!target) {
      const best = ranked.find(c => !c.blockers.length);
      if (!best) throw new AgentError('no_target', '没有可用的目标机', ranked.map(c => `${c.machineId}：${c.blockers.join('；')}`).join(' | ') || '没有其他在线机器');
      target = best.machineId;
    }
    if (target === machineId) throw bad('目标机就是源机');
    const t = this.now();
    const m = {
      id: `mg-${crypto.randomBytes(5).toString('hex')}`, owner: who.principal, createdBy: who.name,
      conversationId: entry.conversationId, agent: entry.agent, short: shortId(entry.conversationId),
      source: { machineId, sessionId }, target: { machineId: target, sessionId: null },
      state: 'planning', plan: null, progress: null, error: null, rollback: null, finishPending: [], foldersTransferred: false,
      createdAt: t, updatedAt: t, events: [],
    };
    this._event(m, 'planning', `${who.name} 发起：${refText(m.source)} → ${target}`);
    this.records.set(m.id, m);
    const cand = ranked.find(c => c.machineId === target);
    const refused = cand ?? { blockers: [], blockerCodes: [] };
    if (!this.relay.machines.has(target)) note(refused, 'blocker', `目标机 ${target} 不在线`, 'place_offline');
    else if (!cand) note(refused, 'blocker', `${target} 不能当迁移目标`, 'place_not_a_target');
    if (refused.blockers.length) {
      m.plan = { blockers: refused.blockers, blockerCodes: refused.blockerCodes, warnings: [], files: [], totalBytes: 0 };
      this._setState(m, 'blocked', refused.blockers.join('；'));
      return m;
    }
    this._save(m);
    this._detach(m, this._runPlanning(m, cand));
    return m;
  }

  /** 不等结果的后台步骤：它自己的错误处理也要写日志文件，磁盘满时会再抛一次，没人接的拒绝会结束进程。 */
  _detach(m, running) {
    running.catch(e => console.error(`[relay] 迁移 ${m.id} 中断:`, e));
  }

  async _runPlanning(m, cand) {
    try {
      const prep = await this._step(m, 'source', 'prepare', {
        sessionId: m.source.sessionId, conversationId: m.conversationId, agent: m.agent, short: m.short,
      });
      if (m.state !== 'planning') return;
      const plan = {
        sourceCwd: prep.cwd || null, targetCwd: null, totalBytes: prep.totalBytes || 0, files: prep.files || [],
        git: prep.repo ? { ...prep.repo, mode: null } : null, sourceVersion: prep.agentVersion || null,
        launchArgs: prep.launchArgs || [], tmuxName: prep.tmuxName || null, resumeCommand: null,
        warnings: [...(prep.warnings || [])], blockers: [...(prep.blockers || [])], reasons: cand?.reasons || [],
      };
      m.plan = plan;
      if (!plan.blockers.length) {
        const repo = prep.repo;
        const probe = await this._step(m, 'target', 'probe', {
          agent: m.agent, conversationId: m.conversationId, short: m.short, sourceVersion: prep.agentVersion,
          transcriptSha: prep.transcriptSha, totalBytes: prep.totalBytes,
          repo: { root: repo.root, relCwd: repo.relCwd, origin: repo.origin, branch: repo.branch, head: repo.head,
            hasLocalChanges: repo.unpushed > 0 || repo.dirty > 0 || repo.untracked > 0 },
        });
        if (m.state !== 'planning') return;
        plan.blockers.push(...(probe.blockers || []));
        plan.warnings.push(...(probe.warnings || []));
        plan.targetCwd = probe.targetCwd;
        plan.targetVersion = probe.agentVersion;
        if (plan.git && probe.git) Object.assign(plan.git, { mode: probe.git.mode, targetRepo: probe.git.targetRepo, branch: probe.git.branch || plan.git.branch, worktree: probe.git.worktree });
        plan.resumeCommand = resumeCommandText(m.agent, m.conversationId, probe.targetCwd, plan.launchArgs);
      }
      this._setState(m, plan.blockers.length ? 'blocked' : 'planned', plan.blockers.length ? `不能迁移：${plan.blockers.join('；')}` : '计划已就绪，等确认');
    } catch (e) {
      if (m.state !== 'planning') return;
      m.error = { step: 'planning', message: e.message };
      const before = m.plan?.blockers || [];
      m.plan = { ...(m.plan || {}), blockers: [...before, e.message], blockerCodes: [...before.map(() => ({})), { code: e.code }], warnings: m.plan?.warnings || [], files: m.plan?.files || [], totalBytes: m.plan?.totalBytes || 0 };
      this._setState(m, 'blocked', `规划失败：${e.message}`);
    }
  }

  // ── 确认后执行 ───────────────────────────────────────────────

  _checkPlannedEndpoints(who, m) {
    const entry = this._checkSource(who, m.source.machineId, m.source.sessionId, m);
    if (entry.conversationId !== m.conversationId || entry.agent !== m.agent) {
      throw new AgentError('conflict', '源会话里的对话已经换了，重新发起迁移');
    }
    const target = this.candidates(who, m.source.machineId, m.source.sessionId, entry).find(c => c.machineId === m.target.machineId);
    if (!target) throw new AgentError('offline', `目标机 ${m.target.machineId} 不在线`);
    if (target.blockers.length) {
      const restriction = this._targetRestriction(who, target.machineId, target.mine);
      const error = restriction ? new AgentError('denied', restriction[0]) : new AgentError('no_target', target.blockers.join('；'));
      error.refused = target;   // confirm() 把每一条原因连同 code 记进计划
      throw error;
    }
    return entry;
  }

  confirm(who, id) {
    const m = this._own(who, id);
    if (m.state !== 'planned') throw new AgentError('bad_state', `迁移 ${m.id} 当前是 ${m.state}，只有 planned 能确认`);
    if (m.plan?.blockers?.length) throw new AgentError('bad_state', '计划里有 blocker，不能确认');
    let entry;
    try {
      entry = this._checkPlannedEndpoints(who, m);
    } catch (error) {
      if (!(error instanceof AgentError)) throw error;
      const { blockers, blockerCodes } = error.refused ?? { blockers: [error.message], blockerCodes: [{ code: error.code }] };
      m.plan = { ...m.plan, blockers, blockerCodes };
      this._setState(m, 'blocked', error.message);
      throw error;
    }
    // 不打断正在干活或等人确认的 agent（设计 5.2 ④）
    if (entry.phase !== 'idle') throw new AgentError('busy', `源会话正在 ${entry.phase || 'unknown'}，等它空闲（idle）再确认`);
    this._setState(m, 'freezing', `${who.name} 确认，开始冻结源 agent`);
    this._detach(m, this._runMigration(m));
    return m;
  }

  async _runMigration(m) {
    let stage = 'freezing';
    try {
      await this._step(m, 'source', 'freeze', { targetMachineId: m.target.machineId });
      stage = 'copying';
      this._setState(m, 'copying', '源 agent 已退出，开始打包传输');
      const packed = await this._step(m, 'source', 'pack', {});
      m.progress = { bytes: 0, totalBytes: packed.totalBytes };
      m.plan.totalBytes = packed.totalBytes;
      this._save(m);
      await this._step(m, 'target', 'receive', { manifest: packed.manifest });
      m.progress = { bytes: packed.totalBytes, totalBytes: packed.totalBytes };
      const applied = await this._step(m, 'target', 'apply', { repo: packed.repo, short: m.short });
      stage = 'starting';
      m.plan.targetCwd = applied.targetCwd;
      Object.assign(m.plan.git, applied.git);
      if (applied.warnings?.length) m.plan.warnings.push(...applied.warnings);
      const desired = m.plan.tmuxName || `cc-${m.source.sessionId}`;
      if (!Array.isArray(applied.occupiedSessionIds) || !applied.occupiedSessionIds.every(str)) throw new Error('目标机没有返回有效的会话列表');
      const occupied = new Set(applied.occupiedSessionIds);
      const machineId = m.target.machineId;
      let sessionName = desired;
      for (let suffix = 1; ; suffix++) {
        const id = tmuxNameToSessionId(sessionName);
        if (!occupied.has(id) && !this.relay._machineHasSession(machineId, id) && !this.relay._workerSpawns.reserved(machineId, id)
          && !owners.getOwner(machineId, id) && !owners.getShares(machineId, id).length) {
          m.target.sessionId = id;
          break;
        }
        sessionName = `${desired}-m${suffix === 1 ? '' : suffix}`;
      }
      this._setState(m, 'starting', `代码与对话已落地到 ${machineId}:${applied.targetCwd}，启动 agent`);
      owners.reserveMigrationTarget(machineId, m.target.sessionId, m.owner, m.id);
      const workerLaunchId = this.relay._workerSpawns.launchId(m.source.machineId, m.source.sessionId);
      const started = await this._step(m, 'target', 'start', {
        ...(workerLaunchId && { workerLaunchId }),
        sessionName, sourceMachineId: m.source.machineId, sourceCwd: m.plan.sourceCwd,
        targetMachineId: m.target.machineId, launchArgs: m.plan.launchArgs, verifyTimeoutMs: this.verifyTimeoutMs,
      }, { timeoutMs: this.verifyTimeoutMs + 60_000 });
      stage = 'finishing';
      m.plan.resumeCommand = started.command || m.plan.resumeCommand;
      this._setState(m, 'finishing', `新会话 ${refText(m.target)} 已接回同一对话并答完迁移说明`);
      this.relay._tasks?.onConversationMoved(m.source, m.target, m.conversationId, m.agent);
      this.relay._workerSpawns.move(m.source, m.target);
      this.relay._agents?.onSessionMoved(m.source, m.target);
      await this._finish(m);
    } catch (e) {
      if (stage === 'finishing') {
        m.finishPending = [...(m.finishPending || []), e.message];
        this._setState(m, 'done', `目标已在跑；收尾未完成：${e.message}`);
        return;
      }
      m.error = { step: stage, message: e.message };
      m.rollback = { sourceRelaunched: false, targetCleaned: false, targetMayRun: stage === 'starting' || stage === 'verifying' || m.state === 'verifying' };
      this._setState(m, 'rolling_back', `「${stage}」失败：${e.message}；开始回滚`);
      await this._continueRollback(m);
    }
  }

  async _finish(m) {
    try {
      // 按仓库根换路径，不按会话目录：会话常在子目录里，挂着的文档在它上面。源机的根是解析过软链接的，展示的路径也是。
      // 目标的根从落地后的目录去掉 relCwd 得到，新开 worktree、clone、直接用已有仓库都对
      const { git: { root, relCwd }, targetCwd } = m.plan;
      this.relay.shows.move(m.source, m.target, root, relCwd ? targetCwd.slice(0, -(relCwd.length + 1)) : targetCwd);
      if (!m.foldersTransferred) {
        for (const username of projectFolders.transferSession(m.source, m.target, m.id)) {
          this.relay._pushSessions(username);
        }
        m.foldersTransferred = true;
        this._save(m);
        projectFolders.forgetTransferReceipts(id => id === m.id);
      }
      const fin = await this._step(m, 'source', 'finish', { targetMachineId: m.target.machineId, targetSessionId: m.target.sessionId });
      m.finishPending = fin.pending || [];
    } catch (e) {
      m.finishPending = [e.message];
    }
    this._setState(m, 'done', m.finishPending.length ? `迁移完成；收尾未完成：${m.finishPending.join('；')}` : '迁移完成，源对话已归档、源会话已关闭');
  }

  /**
   * 回滚：先目标（关新会话、删放进去的东西），再源（原窗格拉起）。目标可能在跑而又联系不上时不拉起源 —— 两边都不跑。
   * 相关机器离线：relay 重启后的回滚在 waitUntil 之前等它重连（onMachineRegistered 再来），过期或步骤报错 → failed。
   *
   * 一轮正在跑（在等源机拉起之类的步骤）时又来了触发（另一台机器重连上了），不能丢掉：记下来，这一轮结束后再跑一轮。
   * 以前直接 return，于是「源先重连、拉起源要几秒、目标在这几秒里重连」时目标那次触发被吞掉，回滚卡在 rolling_back
   * 一直到 waitUntil（10 分钟）过期才标 failed（2026-11-30 CI 上 migration-e2e「relay 在传输中被杀」因此超时）。
   */
  async _continueRollback(m) {
    if (m._rolling) { m._rollAgain = true; return; }
    m._rolling = true;
    try {
      const rb = m.rollback || (m.rollback = { sourceRelaunched: false, targetCleaned: false, targetMayRun: true });
      const errors = [];
      if (!rb.targetCleaned && this._online(m.target.machineId)) {
        try {
          const r = await this._step(m, 'target', 'rollback', {});
          if (r.cleaned && m.target.sessionId) {
            owners.releaseMigrationTarget(m.target.machineId, m.target.sessionId, m.id);
          }
          rb.targetCleaned = !!r.cleaned;
          if (!r.cleaned) rb.manual = `目标机 ${m.target.machineId} 上没清干净：${(r.left || []).join('；')}`;
        } catch (e) { errors.push(`目标机回滚：${e.message}`); }
      }
      const targetSafe = rb.targetCleaned || !rb.targetMayRun;
      if (!rb.sourceRelaunched && targetSafe && this._online(m.source.machineId)) {
        try {
          const r = await this._step(m, 'source', 'relaunch', {});
          rb.sourceRelaunched = true;
          rb.sourceNote = r.reason || r.command || null;
        } catch (e) { errors.push(`源机拉起：${e.message}`); }
      }
      if (rb.targetCleaned && rb.sourceRelaunched) {
        this._setState(m, 'rolled_back', `已回滚：目标已清理，源会话${rb.sourceNote ? `（${rb.sourceNote}）` : '已重新拉起'}`);
        return;
      }
      const waiting = !errors.length && rb.waitUntil && this.now() < rb.waitUntil;
      if (waiting) { this._save(m); return; }
      rb.manual = rb.manual || manualSteps(m);
      this._setState(m, 'failed', `回滚未完成（${errors.join('；') || '相关机器不在线'}）；对话保持冻结，两边都不跑`);
    } finally {
      m._rolling = false;
      const again = m._rollAgain;
      m._rollAgain = false;
      if (again && m.state === 'rolling_back') this._detach(m, this._continueRollback(m));
    }
  }

  _expireRollbacks() {
    for (const m of this.records.values()) {
      if (m.state === 'rolling_back' && m.rollback?.waitUntil && this.now() >= m.rollback.waitUntil) this._detach(m, this._continueRollback(m));
    }
  }

  retry(who, id) {
    const m = this._own(who, id);
    if (m.state === 'failed') {
      m.rollback = { ...(m.rollback || {}), waitUntil: null };
      this._setState(m, 'rolling_back', `${who.name} 重试回滚`);
      this._detach(m, this._continueRollback(m));
      return m;
    }
    if (m.state === 'done' && m.finishPending?.length) {
      m.finishPending = [];
      this._setState(m, 'finishing', `${who.name} 重试收尾`);
      this._detach(m, this._finish(m));
      return m;
    }
    throw new AgentError('bad_state', `迁移 ${m.id} 当前是 ${m.state}，没有可重试的`);
  }

  cancel(who, id) {
    const m = this._own(who, id);
    if (!['planning', 'planned', 'blocked'].includes(m.state)) throw new AgentError('bad_state', `迁移 ${m.id} 已开始执行（${m.state}），不能取消`);
    if (m.state === 'blocked') return m;
    this._setState(m, 'canceled', `${who.name} 取消`);
    return m;
  }

  _own(who, id) {
    const m = this.records.get(id);
    if (!m || m.owner !== who.principal) throw notFound();
    return m;
  }

  _online(machineId) {
    return this._capable(machineId) && this.relay.machines.get(machineId)?.ws?.readyState === 1;
  }

  // ── 与 daemon 的步骤往返 ──────────────────────────────────────

  _step(m, side, step, args, { timeoutMs } = {}) {
    const machineId = side === 'source' ? m.source.machineId : m.target.machineId;
    const key = `${m.id}:${step}`;
    return new Promise((resolve, reject) => {
      if (!this._online(machineId)) { reject(new Error(`${side === 'source' ? '源' : '目标'}机 ${machineId} 不在线`)); return; }
      const ms = timeoutMs || this.stepTimeoutMs[step] || 60_000;
      const entry = { machineId, resolve, reject, timeoutMs: ms, timer: null };
      entry.arm = () => {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          this._steps.delete(key);
          reject(new Error(`${machineId} 的「${step}」${Math.round(ms / 1000)} 秒没有回应`));
        }, ms);
        entry.timer.unref?.();
      };
      entry.arm();
      this._steps.set(key, entry);
      this.relay._toMachine(machineId, { type: 'migrate_step', migrationId: m.id, step, args });
    });
  }

  handleMachineMessage(machineId, msg) {
    if (!MACHINE_TYPES.has(msg.type)) return false;
    const m = str(msg.migrationId) ? this.records.get(msg.migrationId) : null;
    if (!m) return true;
    if (msg.type === 'migrate_result') {
      const key = `${m.id}:${msg.step}`;
      const p = this._steps.get(key);
      if (!p || p.machineId !== machineId) return true;
      clearTimeout(p.timer);
      this._steps.delete(key);
      if (msg.ok) p.resolve(msg.result && typeof msg.result === 'object' ? msg.result : {});
      else p.reject(new Error(String(msg.error?.message || '失败').slice(0, 2000)));
      return true;
    }
    if (msg.type === 'migrate_progress' && machineId === m.target.machineId && msg.phase === 'verifying') {
      if (m.state === 'starting') this._setState(m, 'verifying', `已在 ${m.target.machineId} 新会话 ${msg.tmuxSession || ''} 里送出恢复命令，等它接回对话`);
      return true;
    }
    if (m.state !== 'copying') return true;
    // 数据面：relay 只转发不落盘；拉取只认目标机发、数据块只认源机发
    if (msg.type === 'migrate_pull' && machineId === m.target.machineId && str(msg.fileId) && Number.isInteger(msg.offset)) {
      this.relay._toMachine(m.source.machineId, { type: 'migrate_pull', migrationId: m.id, fileId: msg.fileId, offset: msg.offset });
    } else if (msg.type === 'migrate_chunk' && machineId === m.source.machineId && str(msg.fileId) && Number.isInteger(msg.offset)
      && (msg.data == null || (typeof msg.data === 'string' && msg.data.length <= MAX_CHUNK_B64))) {
      this.relay._toMachine(m.target.machineId, {
        type: 'migrate_chunk', migrationId: m.id, fileId: msg.fileId, offset: msg.offset,
        ...(typeof msg.data === 'string' ? { data: msg.data } : {}), eof: !!msg.eof, ...(str(msg.error) ? { error: msg.error.slice(0, 500) } : {}),
      });
    } else if (msg.type === 'migrate_progress' && machineId === m.target.machineId) {
      this._steps.get(`${m.id}:receive`)?.arm();          // 有进展就重新计时（大文件传得慢不算超时）
      if (Number.isFinite(msg.bytes) && Number.isFinite(msg.totalBytes)) m.progress = { bytes: msg.bytes, totalBytes: msg.totalBytes };
      const t = this.now();
      if (t - (this._lastProgressPush.get(m.id) || 0) >= PROGRESS_PUBLISH_MS) {
        this._lastProgressPush.set(m.id, t);
        this._publish(m);
      }
    }
    return true;
  }

  /** 机器重连（register 到达）：等着它的回滚继续。 */
  onMachineRegistered(machineId) {
    for (const m of this.records.values()) {
      if (m.state === 'rolling_back' && (m.source.machineId === machineId || m.target.machineId === machineId)) this._detach(m, this._continueRollback(m));
    }
  }

  /** 机器断开：在等它回应的步骤立即失败（触发回滚），不等超时。 */
  onMachineClosed(machineId) {
    for (const [key, p] of [...this._steps]) {
      if (p.machineId !== machineId) continue;
      clearTimeout(p.timer);
      this._steps.delete(key);
      p.reject(new Error(`机器 ${machineId} 断开了`));
    }
  }

  // ── 入口：浏览器 / agent ─────────────────────────────────────

  _browserWho(browser) {
    return {
      principal: browser.user.username, admin: browser.user.role === 'admin', name: browser.user.username,
      canSee: (machineId, sessionId) => this.relay._canAccess(browser, machineId, sessionId),
    };
  }

  rebalanceSuggestions(browser) {
    return this._rebalance(this._browserWho(browser));
  }

  agentSuggestions(caller) {
    // A local-only caller cannot reach both ends of any cross-machine migration.
    if (caller.shared) return [];
    return this._rebalance({ principal: caller.principal, admin: false,
      canSee: (mid, sid) => canReach(caller, mid, sid) }, caller);
  }

  _rebalance(who, self = null) {
    const suggestions = [];
    const now = this.now();
    const fresh = pressure => pressure && now - pressure.receivedAt <= 90_000;
    for (const [machineId, machine] of this.relay.machines) {
      if (!fresh(machine.pressure) || !machine.pressure.sustained || !this._capable(machineId)) continue;
      for (const entry of machine.sessions) {
        const sessionId = sessionIdOf(entry);
        if (self && self.machineId === machineId && self.sessionId === sessionId) continue;
        if (entry.phase !== 'idle' || !AGENT_KINDS.has(entry.agent) || !entry.conversationId
          || !who.canSee(machineId, sessionId) || effectiveOwner(machineId, sessionId)?.owner !== who.principal
          || this.leaseOf(entry.conversationId)) continue;
        const target = this.candidates(who, machineId, sessionId, entry).find(c => {
          const dest = this.relay.machines.get(c.machineId);
          return !c.blockers.length && fresh(dest.pressure) && !dest.pressure.hot
            && dest.stats.cpu.util !== null && dest.stats.mem.totalMB > 0 && dest.stats.mem.availMB !== null;
        });
        if (target) suggestions.push({ machineId, sessionId, to: target.machineId });
      }
    }
    return suggestions;
  }

  /** 浏览器请求（relay._authorize 已校验会话可见 / 迁移归属）。错误一律回 migration_error（不回 pty_error：它会关终端标签）。 */
  handleBrowser(browser, msg) {
    const who = this._browserWho(browser);
    const reply = (payload) => this.relay._sendTo(browser, { ...payload, ...(msg.requestId != null ? { requestId: msg.requestId } : {}) });
    try {
      switch (msg.type) {
        case 'list_migrations': reply(this.listMessage()); return;
        case 'migrate_candidates': {
          const entry = this._checkSource(who, msg.machineId, msg.sessionId);
          reply({
            type: 'migration_candidates', machineId: msg.machineId, sessionId: msg.sessionId, agent: entry.agent,
            conversationId: entry.conversationId, machines: this.candidates(who, msg.machineId, msg.sessionId, entry),
          });
          return;
        }
        case 'migrate_plan': reply({ type: 'migration', migration: wire(this.plan(who, { machineId: msg.machineId, sessionId: msg.sessionId, to: msg.to })) }); return;
        case 'migrate_confirm': reply({ type: 'migration', migration: wire(this.confirm(who, msg.migrationId)) }); return;
        case 'migrate_cancel': reply({ type: 'migration', migration: wire(this.cancel(who, msg.migrationId)) }); return;
        case 'migrate_retry': reply({ type: 'migration', migration: wire(this.retry(who, msg.migrationId)) }); return;
        default: throw bad(`未知请求 ${msg.type}`);
      }
    } catch (e) {
      if (!(e instanceof AgentError)) throw e;
      reply({
        type: 'migration_error', ...(str(msg.migrationId) ? { migrationId: msg.migrationId } : {}),
        error: { ...(e.extra || {}), code: e.code, message: e.message, ...(e.hint ? { hint: e.hint } : {}) },
      });
    }
  }

  /**
   * agent_migrate（经 agent-messaging 认定了调用方身份）。action：plan | confirm | cancel | retry | get | list | wait。
   * plan 与 wait 是长请求：返回 undefined，之后自己回 agent_result。
   */
  handleAgent(caller, msg, machineId) {
    const who = {
      principal: caller.principal, admin: false, name: `${caller.principal}@${refText(caller)}`,
      canSee: (mid, sid) => canReach(caller, mid, sid), self: { machineId: caller.machineId, sessionId: caller.sessionId },
    };
    if (['plan', 'confirm', 'retry', 'cancel'].includes(msg.action)) {
      if (!orchestrationSettings(caller.principal)?.migration.allowAgents) {
        throw new AgentError('migration_agents_disabled', '主人尚未允许 agent 发起迁移');
      }
      if (caller.shared) throw new AgentError('denied', '共用账号上的 agent 只能触达本机，不能发起跨机迁移');
      if (msg.action !== 'plan') {
        const { source } = this._own(who, msg.id);
        if (!who.canSee(source.machineId, source.sessionId) || effectiveOwner(source.machineId, source.sessionId)?.owner !== who.principal) throw notFound();
        if (source.machineId === caller.machineId && source.sessionId === caller.sessionId) throw bad('不能迁移调用方自己所在的会话');
      }
    }
    const waitMs = Math.min(Number.isFinite(msg.timeoutMs) ? msg.timeoutMs : AGENT_WAIT_MAX_MS, AGENT_WAIT_MAX_MS);
    switch (msg.action) {
      case 'list': return { migrations: [...this.records.values()].filter(m => m.owner === caller.principal).map(wire) };
      case 'get': return { migration: wire(this._own(who, msg.id)) };
      case 'plan': {
        const s = msg.session && typeof msg.session === 'object' ? msg.session : {};
        const m = this.plan(who, { machineId: str(s.machineId) ? s.machineId : caller.machineId, sessionId: s.sessionId, to: msg.to || null });
        if (m.state !== 'planning') return { migration: wire(m) };
        this._addWait({ id: m.id, state: 'planning', machineId, requestId: msg.requestId, ms: waitMs });
        return undefined;
      }
      case 'confirm': return { migration: wire(this.confirm(who, msg.id)) };
      case 'cancel': return { migration: wire(this.cancel(who, msg.id)) };
      case 'retry': return { migration: wire(this.retry(who, msg.id)) };
      case 'wait': {
        const m = this._own(who, msg.id);
        if (TERMINAL.has(m.state) || (str(msg.state) && m.state !== msg.state)) return { migration: wire(m) };
        this._addWait({ id: m.id, state: m.state, machineId, requestId: msg.requestId, ms: waitMs });
        return undefined;
      }
      default: throw bad('action 只能是 plan / confirm / cancel / retry / get / list / wait');
    }
  }
  _addWait({ id, state, machineId, requestId, ms }) {
    const w = { id, state, machineId, requestId, timer: null };
    w.timer = setTimeout(() => this._resolveWait(w), ms);
    w.timer.unref?.();
    this._waits.add(w);
  }

  _resolveWait(w) {
    clearTimeout(w.timer);
    this._waits.delete(w);
    const m = this.records.get(w.id);
    this.relay._toMachine(w.machineId, { type: 'agent_result', requestId: w.requestId, result: { migration: m ? wire(m) : null } });
  }

  _checkWaits(m) {
    for (const w of [...this._waits]) if (w.id === m.id && m.state !== w.state) this._resolveWait(w);
  }

  stop() {
    clearInterval(this._tick);
    for (const p of this._steps.values()) clearTimeout(p.timer);
    for (const w of this._waits) clearTimeout(w.timer);
    this._steps.clear();
    this._waits.clear();
    this.log?.close();
  }
}

/** 计划里展示的恢复命令（实际命令由目标机按落地结果拼，见 lib/migration/agents.js resumeArgvs）。 */
function resumeCommandText(agent, id, cwd, extra = []) {
  const args = (extra || []).join(' ');
  if (agent === 'claude') return `claude ${args ? `${args} ` : ''}--resume ${id} "<迁移说明>"`;
  if (agent === 'codex') return `codex resume ${args ? `${args} ` : ''}-C ${cwd} ${id} "<迁移说明>"`;
  return `opencode run ${args ? `${args} ` : ''}--session ${id} "<迁移说明>" && opencode ${args ? `${args} ` : ''}--session ${id}`;
}

/** 回滚没完成时给人的手工步骤。 */
function manualSteps(m) {
  return `确认 ${m.target.machineId} 上没有在跑对话 ${m.conversationId}（迁移时创建的 zmx 会话、${m.plan?.targetCwd || '目标目录'}），`
    + `再在 ${m.source.machineId} 的原会话里手动恢复：${m.agent === 'claude' ? `claude --resume ${m.conversationId}` : m.agent === 'codex' ? `codex resume ${m.conversationId}` : `opencode --session ${m.conversationId}`}；`
    + '机器重新在线后可在界面上「重试回滚」。';
}

module.exports = { AgentMigrations, BROWSER_TYPES, CAPABILITY, shortId, wire, TERMINAL, LEASED };
