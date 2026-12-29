// packages/server/placement.js
// 推荐：给新建会话 / 迁移挑机器（docs/machine-load-and-migration.md 4.3 节）。
// 纯函数：输入是调用方从 relay 的机器表、归属台账里现拼的快照，输出排好序的候选。
// 同输入同输出（不读时钟），测试可以逐字断言。
//
// 候选：{ machineId, score, reasons: string[], blockers: string[] }
//   blockers 非空 = 硬条件不满足，排在最后、不删掉（让人知道为什么不行）；每一项加分都写进 reasons。

const { compareVersions } = require('../../lib/version-compare');

const AGENT_KINDS = new Set(['claude', 'codex', 'opencode']);
const MIN_DISK_GB = 2;
/** 满分：CPU、内存全空时各得多少，另有 20 分看在跑的会话数。 */
const CPU_POINTS = 480 / 11, MEMORY_POINTS = 400 / 11;
const PURPOSES = new Set(['new_session', 'migrate']);
const { MIGRATE_CAPABILITY } = require('../../lib/messaging/protocol');
const PURPOSE_CAPS = { migrate: [MIGRATE_CAPABILITY], new_session: [] };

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

/**
 * 记一条理由（reason）或硬条件（blocker）。中文句子给 CLI 和旧页面；同一位置的 code / params 给页面按自己的语言显示
 * （词条在前端 errors 功能域，同 docs/i18n.md 第 5 节）。
 */
function note(c, kind, text, code, params) {
  c[`${kind}s`].push(text);
  c[`${kind}Codes`].push(params ? { code, params } : { code });
}

function byCandidate(a, b) {
  if (!!a.blockers.length !== !!b.blockers.length) return a.blockers.length ? 1 : -1;
  if (b.score !== a.score) return b.score - a.score;
  return a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0;
}

/**
 * 推荐目标机（4.3 节）。
 * @param {{ machines: Array<{ machineId, online, capabilities, stats, running, mine, hasRepo? }>,
 *           purpose: 'new_session'|'migrate', agent?: string,
 *           source?: { agentVersion?: string, sizeGB?: number } }} input
 *   mine = 主人是该机 defaultOwner，或在该机上有自己的会话
 */
function rankMachines({ machines, purpose, agent = null, source = null }) {
  if (!PURPOSES.has(purpose)) throw new Error(`purpose 只能是 ${[...PURPOSES].join(' / ')}`);
  const out = [];
  for (const m of machines) {
    const c = { machineId: m.machineId, score: 0, reasons: [], blockers: [], reasonCodes: [], blockerCodes: [] };
    let score = 0;
    const stats = m.stats || null;
    if (!m.online) note(c, 'blocker', '离线', 'place_offline');
    const caps = m.capabilities || [];
    const missing = PURPOSE_CAPS[purpose].filter(cap => !caps.includes(cap));
    if (missing.length) note(c, 'blocker', `daemon 不支持（缺 ${missing.join('、')}）`, 'place_daemon_old');
    if (agent && stats) {
      const v = stats.agents?.[agent];
      if (!v) note(c, 'blocker', `没装 ${agent}`, 'place_agent_missing', { agent });
      else if (purpose === 'migrate' && source?.agentVersion && compareVersions(v, source.agentVersion) < 0) {
        note(c, 'blocker', `${agent} 版本 ${v} 低于源机的 ${source.agentVersion}`, 'place_agent_old', { agent, version: v, source: source.agentVersion });
      }
    }
    if (stats?.disk?.length) {
      const freeGB = Math.max(...stats.disk.map(d => d.freeGB ?? 0));
      const need = MIN_DISK_GB + (purpose === 'migrate' ? num(source?.sizeGB) ?? 0 : 0);
      if (freeGB < need) note(c, 'blocker', `磁盘可用 ${round1(freeGB)}GB，不足 ${round1(need)}GB`, 'place_disk_low', { free: round1(freeGB), need: round1(need) });
    }
    if (stats) {
      const { cpuFree, memFree } = headroom(stats);
      if (cpuFree != null) { score += cpuFree * CPU_POINTS; note(c, 'reason', `CPU 空闲 ${pct(cpuFree)}`, 'place_cpu_free', { percent: pct(cpuFree) }); }
      if (memFree != null) { score += memFree * MEMORY_POINTS; note(c, 'reason', `内存可用 ${pct(memFree)}`, 'place_memory_free', { percent: pct(memFree) }); }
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
  sanitizeStats, headroom, recordPressure, rankMachines, compareVersions, note,
  AGENT_KINDS, PURPOSES, MIN_DISK_GB,
};
