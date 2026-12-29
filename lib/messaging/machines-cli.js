// lib/messaging/machines-cli.js
// `hare machines`：每台在线机器的负载、你看得见的 agent 会话忙闲数、已装 agent 版本。
const { execute } = require('./cli');

const USAGE = '用法: hare machines [--json]     每台在线机器的负载（CPU / 内存 / GPU / 磁盘）、你看得见的 agent 会话忙闲数、已装 agent 版本\n';
const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
const gb = (mb) => (mb == null ? '—' : (mb / 1024).toFixed(1));

function renderMachine(m) {
  const head = `${m.machineId}${m.messaging === false ? '（daemon 太旧，不支持消息）' : ''}`;
  const l = m.load;
  if (!l || l.at == null) {
    const counts = l ? `  会话 ${l.agentSessions}（跑 ${l.running} / 闲 ${l.idle} / 等 ${l.waiting}）` : '';
    return `${head}  负载 —（没有上报）${counts}`;
  }
  const parts = [
    `CPU ${pct(l.cpu?.util)}${l.cpu ? `/${l.cpu.cores}核 load ${l.cpu.load1}` : ''}`,
    `内存可用 ${gb(l.mem?.availMB)}/${gb(l.mem?.totalMB)}GB`,
    `磁盘 ${(l.disk || []).map(d => `${d.path} ${d.freeGB}GB`).join(' ') || '—'}`,
    `会话 ${l.agentSessions}（跑 ${l.running} / 闲 ${l.idle} / 等 ${l.waiting}）`,
  ];
  const agents = m.agents && Object.keys(m.agents).length
    ? Object.entries(m.agents).map(([k, v]) => `${k} ${v}`).join(' · ') : 'agent —';
  const lines = [`${head}  ${parts.join('  ')}  ${agents}`];
  if (l.gpuError) lines.push(`  GPU 出错：${l.gpuError}`);
  for (const g of l.gpus || []) {
    const free = g.memTotalMB != null && g.memUsedMB != null ? g.memTotalMB - g.memUsedMB : null;
    lines.push(`  GPU ${g.index} ${g.name}（${g.busId}）空闲显存 ${gb(free)}/${gb(g.memTotalMB)}GB  利用率 ${pct(g.util)}`);
  }
  return lines.join('\n');
}

const COMMANDS = {
  machines: async () => ({
    method: 'list_sessions', params: { limit: 1 },
    render: r => (r.machines.length ? r.machines.map(renderMachine).join('\n') : '（没有在线机器）'),
  }),
};

/** @param {string[]} argv `machines` 之后的参数 */
function run(argv, io = {}) {
  return execute({ commands: COMMANDS, usage: USAGE, argv, io, defaultSub: 'machines' });
}

module.exports = { run, renderMachine };
