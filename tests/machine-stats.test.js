// tests/machine-stats.test.js
// lib/machine-stats.js：解析函数用真实采到的输出做夹具（tests/fixtures/machine-stats/），采集器在本机真跑。
//
// 夹具来源（2026-11-25 采集，均为原样输出，未改动）：
//   nvidia-smi-gpurig.csv       GpuRig 只读执行
//                              `nvidia-smi --query-gpu=index,pci.bus_id,name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits`
//   proc-meminfo-gpurig.txt     GpuRig `cat /proc/meminfo`
//   vm_stat-workbox.txt        workbox `vm_stat`
//   {claude,codex,opencode}-version.txt  workbox `<cli> --version`
//   nvidia-smi-driver-mismatch.txt  GpuRig 2026-09-12 驱动 / 内核模块版本不一致时 nvidia-smi 的报错原文
const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const ms = require('../lib/machine-stats');

const FIX = path.join(__dirname, 'fixtures', 'machine-stats');
const fixture = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');

test('nvidia-smi CSV（GpuRig 真实输出）：8 张卡的编号、busId、型号、利用率、显存逐项解析', () => {
  const gpus = ms.parseNvidiaSmiCsv(fixture('nvidia-smi-gpurig.csv'));
  assert.strictEqual(gpus.length, 8);
  assert.deepStrictEqual(gpus.map((g) => g.index), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepStrictEqual(gpus[0], {
    index: 0, busId: '00000000:01:00.0', name: 'NVIDIA GeForce RTX 3080 Ti', util: 1, memUsedMB: 6194, memTotalMB: 12288,
  });
  assert.deepStrictEqual(gpus[2], {
    index: 2, busId: '00000000:41:00.0', name: 'NVIDIA L20', util: 1, memUsedMB: 40813, memTotalMB: 46068,
  });
  assert.deepStrictEqual(gpus[7], {
    index: 7, busId: '00000000:E1:00.0', name: 'NVIDIA GeForce RTX 3080 Ti', util: 1, memUsedMB: 6162, memTotalMB: 12288,
  });
  assert.deepStrictEqual(gpus.map((g) => g.name.endsWith('L20')), [false, false, true, true, true, true, false, false]);
});

test('nvidia-smi 驱动不一致的报错原文 → gpuError 就是这行字', () => {
  const text = fixture('nvidia-smi-driver-mismatch.txt');
  assert.strictEqual(ms.nvidiaSmiErrorText(text, '', new Error('Command failed')),
    'Failed to initialize NVML: Driver/library version mismatch');
  // 报错写在 stderr 时同样取第一行非空文字
  assert.strictEqual(ms.nvidiaSmiErrorText('', `\n${text}`, null), 'Failed to initialize NVML: Driver/library version mismatch');
});

test('/proc/meminfo（GpuRig 真实输出）：总量与 MemAvailable 换算成 MB', () => {
  assert.deepStrictEqual(ms.parseMeminfo(fixture('proc-meminfo-gpurig.txt')), {
    totalMB: Math.floor(528177328 / 1024), availMB: Math.floor(34348428 / 1024),
  });
  assert.throws(() => ms.parseMeminfo('MemTotal: 1 kB\n'), /MemAvailable/);
});

test('vm_stat（workbox 真实输出）：页大小与各类页数', () => {
  const vm = ms.parseVmStat(fixture('vm_stat-workbox.txt'));
  assert.strictEqual(vm.pageSize, 16384);
  assert.strictEqual(vm.pages.free, 4630);
  assert.strictEqual(vm.pages.inactive, 206833);
  assert.strictEqual(vm.pages.speculative, 589);
  assert.ok(vm.pages['wired down'] > 0);
  // os.freemem() 已含 speculative：可用量 = freemem + inactive 页
  assert.strictEqual(ms.darwinAvailableBytes(1000, vm), 1000 + 206833 * 16384);
});

test('--version 输出（三家真实输出）→ 版本号', () => {
  assert.strictEqual(ms.parseVersion(fixture('claude-version.txt')), '2.1.329');
  assert.strictEqual(ms.parseVersion(fixture('codex-version.txt')), '0.171.0');
  assert.strictEqual(ms.parseVersion(fixture('opencode-version.txt')), '1.19.5');
  assert.strictEqual(ms.parseVersion('usage: foo'), null);
});

test('CPU 利用率：两次真实 os.cpus() 快照之差在 0–1；时间差为 0 时为 0', async () => {
  const a = ms.cpuTimes(os.cpus());
  // 让 CPU 忙一会儿，保证两次快照之间真有时间流逝
  const end = Date.now() + 200;
  while (Date.now() < end) Math.sqrt(Math.random());
  const b = ms.cpuTimes(os.cpus());
  const util = ms.cpuUtilization(a, b);
  assert.ok(util > 0 && util <= 1, `util=${util}`);
  assert.strictEqual(ms.cpuUtilization(b, b), 0);
});

test('变化判定：利用率 <10 个百分点、内存 / 显存 <5% 视为没变；结构变化一律算变化', async () => {
  const collector = ms.createMachineStatsCollector({ diskPaths: [os.homedir()], cpuSampleMs: 100 });
  const base = await collector.collect();
  // 在真实样本上做加减，GPU 用 GpuRig 的真实卡表
  base.gpus = ms.parseNvidiaSmiCsv(fixture('nvidia-smi-gpurig.csv'));
  const clone = () => structuredClone(base);
  assert.strictEqual(ms.statsChanged(null, base), true);
  assert.strictEqual(ms.statsChanged(base, clone()), false);

  const cpu = (d) => { const s = clone(); s.cpu.util = Math.min(1, Math.max(0, base.cpu.util + d)); return s; };
  const delta = base.cpu.util > 0.5 ? -1 : 1;
  assert.strictEqual(ms.statsChanged(base, cpu(delta * 0.09)), false);
  assert.strictEqual(ms.statsChanged(base, cpu(delta * 0.11)), true);

  const mem = (frac) => { const s = clone(); s.mem.availMB = base.mem.availMB - Math.round(base.mem.totalMB * frac); return s; };
  assert.strictEqual(ms.statsChanged(base, mem(0.04)), false);
  assert.strictEqual(ms.statsChanged(base, mem(0.06)), true);

  const gpuUtil = (u) => { const s = clone(); s.gpus[3].util = u; return s; };
  assert.strictEqual(ms.statsChanged(base, gpuUtil(0.95)), false);
  assert.strictEqual(ms.statsChanged(base, gpuUtil(0.85)), true);
  const vram = (mb) => { const s = clone(); s.gpus[3].memUsedMB += mb; return s; };
  assert.strictEqual(ms.statsChanged(base, vram(-2000)), false);   // L20 46068MB 的 4.3%
  assert.strictEqual(ms.statsChanged(base, vram(-2400)), true);    // 5.2%

  const s1 = clone(); s1.gpus.pop();
  assert.strictEqual(ms.statsChanged(base, s1), true);
  const s2 = clone(); s2.gpuError = 'Failed to initialize NVML: Driver/library version mismatch'; s2.gpus = [];
  assert.strictEqual(ms.statsChanged(base, s2), true);
  const s3 = clone(); s3.agents = { ...s3.agents, codex: '9.9.9' };
  assert.strictEqual(ms.statsChanged(base, s3), true);
  const s4 = clone(); s4.disk = [...s4.disk, { path: '/x', freeGB: 1 }];
  assert.strictEqual(ms.statsChanged(base, s4), true);
  // load1 与磁盘余量不单独触发（由 60 秒保底带上）
  const s5 = clone(); s5.cpu.load1 += 3; s5.disk = s5.disk.map((d) => ({ ...d, freeGB: d.freeGB + 1 }));
  assert.strictEqual(ms.statsChanged(base, s5), false);
});

test('采集器在本机真跑：字段齐全、核数、内存上下界、磁盘按分区去重、不存在的路径跳过', async () => {
  const home = os.homedir();
  const collector = ms.createMachineStatsCollector({
    diskPaths: [home, home, path.join(home, 'hare-no-such-dir-xyz')], cpuSampleMs: 100,
  });
  const s = await collector.collect();
  assert.deepStrictEqual(Object.keys(s).sort(), ['agents', 'at', 'cpu', 'disk', 'gpuError', 'gpus', 'mem', 'os'].sort());
  assert.deepStrictEqual(s.os, { platform: process.platform, arch: os.arch(), release: os.release() });
  assert.strictEqual(s.cpu.cores, os.cpus().length);
  assert.ok(s.cpu.util >= 0 && s.cpu.util <= 1);
  assert.strictEqual(typeof s.cpu.load1, 'number');
  assert.ok(s.mem.totalMB > 0 && s.mem.availMB > 0 && s.mem.availMB <= s.mem.totalMB, JSON.stringify(s.mem));
  assert.strictEqual(s.disk.length, 1);
  assert.strictEqual(s.disk[0].path, home);
  assert.ok(s.disk[0].freeGB > 0);
  // 第二次采集用上一次的快照，不再等采样间隔
  const t = Date.now();
  await collector.collect();
  assert.ok(Date.now() - t < 3000);
});

function runVmStat() {
  return new Promise((resolve, reject) => execFile('vm_stat', (err, out) => (err ? reject(err) : resolve(out))));
}

test('macOS 内存：与 vm_stat 算出的可用量（free + inactive + speculative 页）误差 < 5%', { skip: process.platform !== 'darwin' }, async () => {
  for (let i = 0; i < 3; i++) {
    const mem = await ms.collectMemory('darwin');
    const vm = ms.parseVmStat(await runVmStat());
    const expectMB = ((vm.pages.free + vm.pages.inactive + vm.pages.speculative) * vm.pageSize) / (1024 * 1024);
    const err = Math.abs(mem.availMB - expectMB) / expectMB;
    assert.ok(err < 0.05, `availMB=${mem.availMB} vm_stat=${expectMB.toFixed(0)} 误差 ${(err * 100).toFixed(2)}%`);
    assert.strictEqual(mem.totalMB, Math.floor(os.totalmem() / 1024 / 1024));
  }
});

test('Linux 内存：与 /proc/meminfo 的 MemAvailable 一致', { skip: process.platform !== 'linux' }, async () => {
  const mem = await ms.collectMemory('linux');
  const ref = ms.parseMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'));
  assert.strictEqual(mem.totalMB, ref.totalMB);
  assert.ok(Math.abs(mem.availMB - ref.availMB) / ref.availMB < 0.05);
});

test('GPU：本机真跑 nvidia-smi —— 没装就是空列表且无错误，装了要么有卡要么有 gpuError', async () => {
  const r = await ms.collectGpus();
  const hasSmi = await new Promise((resolve) => execFile('nvidia-smi', ['-L'], (err) => resolve(!(err && err.code === 'ENOENT'))));
  if (!hasSmi) {
    assert.deepStrictEqual(r, { gpus: [], gpuError: null });
  } else {
    assert.ok(r.gpus.length > 0 || typeof r.gpuError === 'string');
  }
});

test('agent 版本：本机真跑 --version；不在 PATH 上的不报', async () => {
  const versions = await ms.probeAgentVersions();
  for (const [cli, v] of Object.entries(versions)) {
    assert.ok(ms.AGENT_CLIS.includes(cli));
    assert.match(v, /^\d+\.\d+\.\d+/);
  }
  assert.deepStrictEqual(await ms.probeAgentVersions({ clis: ['hare-no-such-cli-xyz'] }), {});
  const collector = ms.createMachineStatsCollector({ diskPaths: [os.homedir()], cpuSampleMs: 50 });
  assert.deepStrictEqual(await collector.refreshAgents(), versions);
  assert.deepStrictEqual((await collector.collect()).agents, versions);
});

test('源码约束：采集全部异步，不用 spawnSync / execSync / 同步读文件', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'machine-stats.js'), 'utf8');
  for (const banned of ['spawnSync', 'execSync', 'execFileSync', 'readFileSync', 'statfsSync', 'statSync']) {
    assert.ok(!src.includes(banned), `lib/machine-stats.js 不应出现 ${banned}`);
  }
});
