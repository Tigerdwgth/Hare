// packages/server/placement.js
// 推荐：给任务挑会话（docs/agent-tasks.md 2.7 节）、给新建会话 / 认领任务 / 迁移挑机器（4.3 节）。
// 纯函数：输入是调用方从 relay 的机器表、归属台账、任务台账里现拼的快照，输出排好序的候选。
// 同输入同输出（不读时钟，now 由调用方给），测试可以逐字断言。
//
// 候选：{ machineId, sessionId?, score, reasons: string[], blockers: string[] }
//   blockers 非空 = 硬条件不满足，排在最后、不删掉（让人知道为什么不行）；每一项加分都写进 reasons。

const { compareVersions } = require('../../lib/version-compare');

const AGENT_KINDS = new Set(['claude', 'codex', 'opencode']);
const MIN_DISK_GB = 2;
const PURPOSES = new Set(['new_session', 'task', 'migrate']);
const { MIGRATE_CAPABILITY } = require('../../lib/messaging/protocol');
const PURPOSE_CAPS = { task: ['messaging/1', 'tasks/1'], migrate: [MIGRATE_CAPABILITY], new_session: [] };

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : null);
const pct = (x) => `${Math.round(x * 100)}%`;
const round1 = (x) => Math.round(x * 10) / 10;
const clamp01 = (x) => Math.min(1, Math.max(0, x));

/**
 * 开发机上报的 machine_stats 只收已知字段、限长限个数（它是外部输入，原样存会被塞进任意大对象）。
 * 不是对象返回 null。
 */
function sanitizeStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const os = obj(raw.os);
  const cpu = obj(raw.cpu);
  const mem = obj(raw.mem);
  const agents = {};
  for (const k of AGENT_KINDS) if (str(raw.agents?.[k], 64)) agents[k] = str(raw.agents[k], 64);
  return {
    at: num(raw.at),
    os: { platform: str(os.platform, 32), arch: str(os.arch, 32), release: str(os.release, 64) },
    cpu: { cores: num(cpu.cores), load1: num(cpu.load1), util: num(cpu.util) },
    mem: { totalMB: num(mem.totalMB), availMB: num(mem.availMB) },
    gpus: (Array.isArray(raw.gpus) ? raw.gpus : []).slice(0, 16).filter(g => g && typeof g === 'object').map(g => ({
      index: num(g.index), busId: str(g.busId, 64), name: str(g.name, 128), util: num(g.util),
      memUsedMB: num(g.memUsedMB), memTotalMB: num(g.memTotalMB),
    })),
    gpuError: str(raw.gpuError, 500),
    disk: (Array.isArray(raw.disk) ? raw.disk : []).slice(0, 8).filter(d => d && typeof d === 'object')
      .map(d => ({ path: str(d.path, 512), freeGB: num(d.freeGB) })),
    agents,
  };
}

/** CPU / 内存空闲比例（0–1），没数据为 null。 */
function headroom(stats) {
  if (!stats) return { cpuFree: null, memFree: null };
  const util = num(stats.cpu?.util);
  const total = num(stats.mem?.totalMB);
  const avail = num(stats.mem?.availMB);
  return {
    cpuFree: util == null ? null : clamp01(1 - util),
    memFree: total && avail != null ? clamp01(avail / total) : null,
  };
}

// Daemons send changed samples and a heartbeat every minute. A gap starts a new observation window.
function recordPressure(machine, stats, receivedAt) {
  const { cpuFree, memFree } = headroom(stats);
  const hot = (cpuFree != null && cpuFree <= 0.1) || (memFree != null && memFree <= 0.1);
  const previous = machine.pressure;
  const at = stats.at ?? receivedAt;
  const continuous = previous && at >= previous.at && at - previous.at <= 90_000 && receivedAt - previous.receivedAt <= 90_000;
  const since = hot ? (continuous && previous.hot ? previous.since : at) : null;
  machine.pressure = { at, since, receivedAt, hot, sustained: hot && at - since >= 120_000 };
}

/** 空闲显存最多的那张卡（满足 minFreeMB 的里挑）；没有返回 null。 */
function bestGpu(stats, minFreeMB = 0) {
  let best = null;
  for (const g of stats?.gpus || []) {
    if (g.memTotalMB == null || g.memUsedMB == null) continue;
    const freeMB = g.memTotalMB - g.memUsedMB;
    if (freeMB < minFreeMB) continue;
    if (!best || freeMB > best.freeMB) best = { ...g, freeMB };
  }
  return best;
}

/** 「GPU 3（NVIDIA L20）空闲显存 44GB」：用 nvidia-smi 编号并带卡名，免得人或 agent 用错卡（GpuRig 的 PyTorch 编号不同）。 */
function gpuFreeText(g) {
  return `GPU ${g.index}${g.name ? `（${g.name}）` : ' '}空闲显存 ${Math.round(g.freeMB / 1024)}GB`;
}

/**
 * 记一条理由（reason）或硬条件（blocker）。中文句子给 CLI 和旧页面；同一位置的 code / params 给页面按自己的语言显示
 * （词条在前端 errors 功能域，同 docs/i18n.md 第 5 节）。
 */
function note(c, kind, text, code, params) {
  c[`${kind}s`].push(text);
  c[`${kind}Codes`].push(params ? { code, params } : { code });
}

/** 给 agent 的推荐只留中文句子：code 是给页面翻译用的，会白占它的上下文。 */
const withoutCodes = (candidates) => candidates.map(({ reasonCodes, blockerCodes, ...c }) => c);

function noteGpuFree(c, g) {
  note(c, 'reason', gpuFreeText(g), 'place_gpu_free', { gpu: [g.index, g.name].filter(x => x != null && x !== '').join(' · '), size: Math.round(g.freeMB / 1024) });
}

/** GPU 要求的硬条件：不满足就记一条并返回 true。 */
function noteGpuMissing(c, stats, gpuReq) {
  if (!gpuReq) return false;
  const min = num(gpuReq.minFreeMB) ?? 0;
  if (!stats) note(c, 'blocker', '没有负载数据，无法确认 GPU', 'place_gpu_unknown');
  else if (stats.gpuError) note(c, 'blocker', `GPU 不可用：${stats.gpuError}`, 'place_gpu_error', { detail: stats.gpuError });
  else if (!bestGpu(stats, min)) note(c, 'blocker', `没有空闲显存 ≥ ${min}MB 的 GPU`, 'place_gpu_busy', { size: min });
  else return false;
  return true;
}

function trimSlash(p) {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/** 目录关系：same / sub（a 在 b 下面）/ parent（a 是 b 的上级）/ repo（最后一级同名）/ null。 */
function pathRelation(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return null;
  const x = trimSlash(a);
  const y = trimSlash(b);
  if (x === y) return 'same';
  if (x.startsWith(`${y}/`)) return 'sub';
  if (y.startsWith(`${x}/`)) return 'parent';
  const base = (p) => p.split('/').filter(Boolean).pop();
  return base(x) && base(x) === base(y) ? 'repo' : null;
}

const DIR_SCORE = { same: 40, sub: 25, parent: 25, repo: 10 };
const DIR_REASON = { same: ['目录相同', 'place_dir_same'], sub: ['在要求目录的子目录里', 'place_dir_sub'], parent: ['在要求目录的上级目录', 'place_dir_parent'], repo: ['同名仓库', 'place_dir_repo'] };

function byCandidate(a, b) {
  if (!!a.blockers.length !== !!b.blockers.length) return a.blockers.length ? 1 : -1;
  if (b.score !== a.score) return b.score - a.score;
  const ka = `${a.machineId}/${a.sessionId ?? ''}`;
  const kb = `${b.machineId}/${b.sessionId ?? ''}`;
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/**
 * 给一个任务挑会话（2.7 节）。
 * @param {{ sessions: Array<{ machineId, sessionId, phase, agent, cwd, owner, capabilities, busy, idleSince, stats }>,
 *           requirements?: object, principal: string, now: number }} input
 */
function rankSessions({ sessions, requirements = {}, principal, now }) {
  const req = requirements || {};
  const out = sessions.map((s) => {
    const c = { machineId: s.machineId, sessionId: s.sessionId, score: 0, reasons: [], blockers: [], reasonCodes: [], blockerCodes: [] };
    let score = 0;
    if (!AGENT_KINDS.has(s.agent)) note(c, 'blocker', '不是 agent 会话', 'place_not_agent');
    if (s.phase !== 'idle') note(c, 'blocker', `会话不空闲（${s.phase || 'unknown'}）`, 'place_not_idle');
    const caps = s.capabilities || [];
    if (!PURPOSE_CAPS.task.every(cap => caps.includes(cap))) note(c, 'blocker', '这台机器的 daemon 不支持任务（缺 tasks/1）', 'place_daemon_old');
    if (s.owner !== principal) note(c, 'blocker', '会话的主人不是任务主人', 'place_other_owner');
    if (s.busy) note(c, 'blocker', '已有进行中的任务', 'place_has_task');
    if (req.machine && req.machine !== s.machineId) note(c, 'blocker', `不在要求的机器 ${req.machine} 上`, 'place_wrong_machine', { machineId: req.machine });
    if (req.agent && req.agent !== s.agent) note(c, 'blocker', `agent 不是 ${req.agent}`, 'place_wrong_agent', { agent: req.agent });
    if (req.cwd) {
      const rel = pathRelation(s.cwd, req.cwd);
      if (!rel) note(c, 'blocker', `目录与 ${req.cwd} 无关`, 'place_wrong_dir', { path: req.cwd });
      else { score += DIR_SCORE[rel]; note(c, 'reason', ...DIR_REASON[rel]); }
    }
    const gpuMissing = noteGpuMissing(c, s.stats, req.gpu);
    const { cpuFree, memFree } = headroom(s.stats);
    if (cpuFree != null) { score += cpuFree * 15; note(c, 'reason', `${s.machineId} CPU 空闲 ${pct(cpuFree)}`, 'place_cpu_free', { percent: pct(cpuFree) }); }
    if (memFree != null) { score += memFree * 10; note(c, 'reason', `内存可用 ${pct(memFree)}`, 'place_memory_free', { percent: pct(memFree) }); }
    if (!s.stats) note(c, 'reason', `${s.machineId} 没有负载数据`, 'place_no_stats');
    if (req.gpu && !gpuMissing) {
      const g = bestGpu(s.stats, num(req.gpu.minFreeMB) ?? 0);
      score += clamp01(g.freeMB / g.memTotalMB) * 20;
      noteGpuFree(c, g);
    }
    if (s.phase === 'idle' && Number.isFinite(s.idleSince)) {
      const minutes = Math.max(0, Math.floor((now - s.idleSince) / 60_000));
      if (minutes > 0) { score += Math.min(15, minutes); note(c, 'reason', `空闲 ${minutes} 分钟`, 'place_idle_for', { minutes }); }
    }
    return { ...c, score: round1(score) };
  });
  return out.sort(byCandidate);
}

/**
 * 推荐目标机（4.3 节）。
 * @param {{ machines: Array<{ machineId, online, capabilities, stats, running, mine, cwds?, hasRepo? }>,
 *           purpose: 'new_session'|'task'|'migrate', requirements?: object, mineOnly?: boolean,
 *           source?: { agentVersion?: string, sizeGB?: number } }} input
 *   mine = 主人是该机 defaultOwner，或在该机上有自己的会话；mineOnly（agent 发起）时只在这些里挑
 */
function rankMachines({ machines, purpose, requirements = {}, mineOnly = false, source = null }) {
  if (!PURPOSES.has(purpose)) throw new Error(`purpose 只能是 ${[...PURPOSES].join(' / ')}`);
  const req = requirements || {};
  const out = [];
  for (const m of machines) {
    if (mineOnly && !m.mine) continue;
    const c = { machineId: m.machineId, score: 0, reasons: [], blockers: [], reasonCodes: [], blockerCodes: [] };
    let score = 0;
    const stats = m.stats || null;
    if (!m.online) note(c, 'blocker', '离线', 'place_offline');
    const caps = m.capabilities || [];
    const missing = PURPOSE_CAPS[purpose].filter(cap => !caps.includes(cap));
    if (missing.length) note(c, 'blocker', `daemon 不支持（缺 ${missing.join('、')}）`, 'place_daemon_old');
    if (req.machine && req.machine !== m.machineId) note(c, 'blocker', `不是要求的机器 ${req.machine}`, 'place_wrong_machine', { machineId: req.machine });
    if (req.agent && stats) {
      const v = stats.agents?.[req.agent];
      if (!v) note(c, 'blocker', `没装 ${req.agent}`, 'place_agent_missing', { agent: req.agent });
      else if (purpose === 'migrate' && source?.agentVersion && compareVersions(v, source.agentVersion) < 0) {
        note(c, 'blocker', `${req.agent} 版本 ${v} 低于源机的 ${source.agentVersion}`, 'place_agent_old', { agent: req.agent, version: v, source: source.agentVersion });
      }
    }
    const gpuMissing = noteGpuMissing(c, stats, req.gpu);
    if (stats?.disk?.length) {
      const freeGB = Math.max(...stats.disk.map(d => d.freeGB ?? 0));
      const need = MIN_DISK_GB + (purpose === 'migrate' ? num(source?.sizeGB) ?? 0 : 0);
      if (freeGB < need) note(c, 'blocker', `磁盘可用 ${round1(freeGB)}GB，不足 ${round1(need)}GB`, 'place_disk_low', { free: round1(freeGB), need: round1(need) });
    }
    if (stats) {
      const { cpuFree, memFree } = headroom(stats);
      const g = req.gpu && !gpuMissing ? bestGpu(stats, num(req.gpu.minFreeMB) ?? 0) : null;
      // 没有 GPU 要求时，GPU 的 25 分按比例摊给 CPU 与内存
      const wCpu = req.gpu ? 30 : 30 + 25 * 30 / 55;
      const wMem = req.gpu ? 25 : 25 + 25 * 25 / 55;
      if (cpuFree != null) { score += cpuFree * wCpu; note(c, 'reason', `CPU 空闲 ${pct(cpuFree)}`, 'place_cpu_free', { percent: pct(cpuFree) }); }
      if (memFree != null) { score += memFree * wMem; note(c, 'reason', `内存可用 ${pct(memFree)}`, 'place_memory_free', { percent: pct(memFree) }); }
      if (g) {
        score += clamp01(g.freeMB / g.memTotalMB) * 25;
        noteGpuFree(c, g);
      }
      const cores = num(stats.cpu?.cores);
      if (cores) {
        const running = m.running || 0;
        score += 20 * (1 - Math.min(1, running / cores));
        note(c, 'reason', `在跑 ${running} 个 agent 会话`, 'place_running', { count: running });
      }
    } else {
      note(c, 'reason', '没有负载数据', 'place_no_stats');
    }
    if (purpose === 'migrate' && m.hasRepo) { score += 15; note(c, 'reason', '已有同一仓库', 'place_has_repo'); }
    if (purpose === 'new_session' && req.cwd && (m.cwds || []).includes(req.cwd)) { score += 10; note(c, 'reason', '已有同目录的会话', 'place_has_dir'); }
    if (!m.mine) note(c, 'reason', '不是我的机器', 'place_not_mine');
    out.push({ ...c, score: round1(score), _noStats: !stats, _notMine: !m.mine });
  }
  out.sort((a, b) => {
    if (!!a.blockers.length !== !!b.blockers.length) return a.blockers.length ? 1 : -1;
    if (a._noStats !== b._noStats) return a._noStats ? 1 : -1;        // 旧 daemon 不报负载：排在有数据的后面（不排除）
    if (a._notMine !== b._notMine) return a._notMine ? 1 : -1;
    return byCandidate(a, b);
  });
  return out.map(({ _noStats, _notMine, ...c }) => c);
}

module.exports = {
  sanitizeStats, headroom, recordPressure, bestGpu, pathRelation, rankSessions, rankMachines, compareVersions, note, withoutCodes,
  AGENT_KINDS, PURPOSES, MIN_DISK_GB,
};
