// 机器负载纯逻辑（src/machine-load.js）的单测。stats 照契约 §2 的 machine_stats 形状写全字段（util 是 0–1 小数）。

import { describe, test, expect } from 'vitest';
import { EMPTY_LOAD_STATE, applyLoadMessage, gpuShortName, gpuLabel, loadView, pct, loadCounts } from '../src/machine-load.js';

function stats(over = {}) {
  return {
    at: 1_764_000_000_000,
    os: { platform: 'linux', arch: 'x64', release: '6.8.0' },
    cpu: { cores: 64, load1: 12.4, util: 0.19 },
    mem: { totalMB: 515000, availMB: 402000 },
    gpus: [
      { index: 3, busId: '00000000:81:00.0', name: 'NVIDIA L20', util: 0.0, memUsedMB: 512, memTotalMB: 46068 },
      { index: 0, busId: '00000000:01:00.0', name: 'NVIDIA GeForce RTX 3080 Ti', util: 0.93, memUsedMB: 11000, memTotalMB: 12288 },
    ],
    gpuError: null,
    disk: [{ path: '/home/sam/data', freeGB: 820 }, { path: '/', freeGB: 31 }],
    agents: { claude: '2.1.329', codex: '0.171.0', opencode: '1.19.5' },
    ...over,
  };
}
const load = { agentSessions: 5, running: 2, idle: 2, waiting: 1 };

describe('归并', () => {
  test('旧 relay 的 machine_list 没有 stats 键：available 一直为假', () => {
    const s = applyLoadMessage(EMPTY_LOAD_STATE, { type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
    expect(s.available).toBe(false);
  });

  test('新 relay：stats 为 null（旧 daemon）也算有负载字段；machine_stats 更新单台；下线的机器随全量列表消失', () => {
    let s = applyLoadMessage(EMPTY_LOAD_STATE, {
      type: 'machine_list', machines: [
        { machineId: 'mA', defaultWorkDir: '/w', stats: stats(), load, capabilities: ['messaging/1', 'tasks/1', 'stats/1'] },
        { machineId: 'old', defaultWorkDir: '/w', stats: null, load: { agentSessions: 0, running: 0, idle: 0, waiting: 0 }, capabilities: [] },
      ],
    });
    expect(s.available).toBe(true);
    expect(s.byMachine.old.stats).toBeNull();
    s = applyLoadMessage(s, { type: 'machine_stats', machineId: 'old', stats: stats({ cpu: { cores: 8, load1: 1, util: 0.5 } }), load });
    expect(s.byMachine.old.stats.cpu.util).toBe(0.5);
    s = applyLoadMessage(s, { type: 'machine_list', machines: [{ machineId: 'mA', stats: stats(), load, capabilities: [] }] });
    expect(Object.keys(s.byMachine)).toEqual(['mA']);
    expect(applyLoadMessage(s, { type: 'tasks' })).toBe(s);
  });
});

describe('显示', () => {
  test('GPU 名：去厂商前缀，带 nvidia-smi 编号', () => {
    expect(gpuShortName('NVIDIA L20')).toBe('L20');
    expect(gpuShortName('NVIDIA GeForce RTX 3080 Ti')).toBe('RTX 3080 Ti');
    expect(gpuLabel({ index: 3, name: 'NVIDIA L20' })).toBe('GPU 3 L20');
  });

  test('loadView：CPU、内存已用比例、每张 GPU；无数据为 null', () => {
    const v = loadView(stats());
    expect(pct(v.cpu)).toBe('19%');
    expect(pct(v.mem)).toBe('22%');
    expect(v.gpus.map(g => g.label)).toEqual(['GPU 3 L20', 'GPU 0 RTX 3080 Ti']);
    expect(pct(v.gpus[1].util)).toBe('93%');
    expect(v.gpus[0].title).toContain('00000000:81:00.0');
    expect(v.gpuError).toBeNull();
    expect(loadView(null)).toBeNull();
    expect(loadView(stats({ gpus: [], gpuError: 'Driver/library version mismatch' })).gpuError).toBe('Driver/library version mismatch');
    expect(pct(undefined)).toBe('—');
  });

  test('跑 / 闲 / 等', () => {
    expect(loadCounts(load)).toEqual({ running: 2, idle: 2, waiting: 1 });
    expect(loadCounts(null)).toBeNull();
  });
});
