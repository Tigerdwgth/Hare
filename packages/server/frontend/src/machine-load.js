// 机器负载的纯逻辑（docs/machine-load-and-migration.md 4.1 / 4.2 / 6.1 节）。桌面「设置」面板（SettingsModal）、手机机器胶囊共用，可单测。
//
// 数据来源：machine_list.machines[] 的 stats / load / capabilities（新 relay 才有这几个字段），
// 之后的变化走 machine_stats { machineId, stats, load }。旧 relay 的 machine_list 没有 stats 键：
// 那时 available 为假，界面上不出现负载行，一切照旧。旧 daemon / 刚连上没数据时 stats 为 null → 显示「—」。

import { t } from './i18n';

export const EMPTY_LOAD_STATE = Object.freeze({ available: false, byMachine: {}, rebalanceSuggestions: [] });

// 每条上报都带新的采样时刻 stats.at，界面不显示它
const contentOf = (state) => JSON.stringify(state, (key, value) => (key === 'at' ? undefined : value));

/**
 * 归并一条 relay 消息。不认识的、内容没变的消息原样返回同一个对象。
 * machine_list 是全量：下线的机器的负载随之消失（离线机器的负载没有意义）。
 */
export function applyLoadMessage(state, msg) {
  const next = merge(state, msg);
  return next === state || contentOf(next) === contentOf(state) ? state : next;
}

function merge(state, msg) {
  if (msg?.type === 'machine_list') {
    const machines = msg.machines || [];
    const available = state.available || machines.some(m => m && 'stats' in m);
    const byMachine = {};
    for (const m of machines) {
      if (!m?.machineId) continue;
      byMachine[m.machineId] = { stats: m.stats ?? null, load: m.load ?? null };
    }
    return { available, byMachine, rebalanceSuggestions: msg.rebalanceSuggestions ?? [] };
  }
  if (msg?.type === 'machine_stats' && msg.machineId) {
    return {
      available: true,
      rebalanceSuggestions: msg.rebalanceSuggestions ?? state.rebalanceSuggestions,
      byMachine: { ...state.byMachine, [msg.machineId]: { stats: msg.stats ?? null, load: msg.load ?? null } },
    };
  }
  return state;
}

/** nvidia-smi 报的型号去掉厂商前缀：「NVIDIA GeForce RTX 3080 Ti」→「RTX 3080 Ti」，「NVIDIA L20」→「L20」。 */
export function gpuShortName(name) {
  return String(name || '').replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '').trim() || 'GPU';
}

/** 「GPU 3 L20」：编号用 nvidia-smi 的（与 PyTorch 默认编号可能不同，设计 4.1 节）。 */
export function gpuLabel(gpu) {
  return `GPU ${gpu.index} ${gpuShortName(gpu.name)}`;
}

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const ratio = (num, den) => (Number.isFinite(num) && Number.isFinite(den) && den > 0 ? clamp01(num / den) : null);

/**
 * 负载行要画的东西。stats 为 null（旧 daemon / 没数据）时返回 null，界面显示「—」。
 * 文字（title / memText）按调用那一刻的界面语言取词：渲染时调用，调用方组件要订阅语言（useT）。
 * @returns {null | { cpu: number|null, mem: number|null, memText: string,
 *   gpus: {label:string, util:number|null, mem:number|null, title:string}[], gpuError: string|null }}
 */
export function loadView(stats) {
  if (!stats) return null;
  const cpu = Number.isFinite(stats.cpu?.util) ? clamp01(stats.cpu.util) : null;
  const totalMB = stats.mem?.totalMB;
  const availMB = stats.mem?.availMB;
  const mem = Number.isFinite(totalMB) && Number.isFinite(availMB) ? ratio(totalMB - availMB, totalMB) : null;
  const gpus = (stats.gpus || []).map(g => ({
    label: gpuLabel(g),
    util: Number.isFinite(g.util) ? clamp01(g.util) : null,
    mem: ratio(g.memUsedMB, g.memTotalMB),
    title: t('machines.gpuTitle', {
      label: gpuLabel(g),
      bus: g.busId ? t('machines.gpuBus', { busId: g.busId }) : '',
      util: pct(g.util), used: gb(g.memUsedMB), total: gb(g.memTotalMB),
    }),
  }));
  return {
    cpu, mem,
    memText: Number.isFinite(totalMB) && Number.isFinite(availMB) ? t('machines.memFree', { avail: gb(availMB), total: gb(totalMB) }) : '',
    gpus,
    gpuError: stats.gpuError || null,
  };
}

/** 0–1 → 「18%」；拿不到时「—」。 */
export function pct(x) {
  return Number.isFinite(x) ? `${Math.round(clamp01(x) * 100)}%` : '—';
}

function gb(mb) {
  if (!Number.isFinite(mb)) return '—';
  return mb >= 10240 ? `${Math.round(mb / 1024)}GB` : `${(mb / 1024).toFixed(1)}GB`;
}

/** 可见会话的「跑 / 闲 / 等」数（relay 按看的人现算）。没有时 null。 */
export function loadCounts(load) {
  if (!load) return null;
  return { running: load.running || 0, idle: load.idle || 0, waiting: load.waiting || 0 };
}
