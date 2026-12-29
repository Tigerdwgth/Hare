// lib/machine-stats.js
// 开发机负载采集（docs/machine-load-and-migration.md 4.1 节）：daemon 每 15 秒采一次，变化才经 ws-client 上报 machine_stats。
//
// 规矩：全部异步（子进程一律 execFile + 超时，文件一律 fs.promises），**不用任何同步子进程 / 同步文件调用** ——
// daemon 的事件循环还要转终端输出，nvidia-smi 偶发卡住几秒不能把终端一起卡住（设计第 9 节「负载采集拖慢 daemon」）。
//
// 文件分两层：纯函数解析（/proc/meminfo、vm_stat、nvidia-smi CSV、--version 输出、变化判定），可用真实采到的输出做夹具；
// 一个采集器（createMachineStatsCollector），只负责调系统接口与子进程，再交给解析函数。
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');

const STATS_CAPABILITY = 'stats/1';
const GPU_TIMEOUT_MS = 3000;
const AGENT_VERSION_TIMEOUT_MS = 5000;
const AGENT_CLIS = ['claude', 'codex', 'opencode'];
// 编号用 nvidia-smi 自己的编号并带上 busId：GpuRig 上不加 CUDA_DEVICE_ORDER=PCI_BUS_ID 时 PyTorch 的编号与之不一致
const NVIDIA_SMI_ARGS = [
  '--query-gpu=index,pci.bus_id,name,utilization.gpu,memory.used,memory.total',
  '--format=csv,noheader,nounits',
];
const NVIDIA_SMI_FIELDS = 6;
// 变化判定阈值：利用率按百分点，内存 / 显存按占总量的比例
const UTIL_CHANGE = 0.10;
const MEM_CHANGE = 0.05;
const DEFAULT_CPU_SAMPLE_MS = 500;

const MB = 1024 * 1024;
const GB = 1024 * MB;
const round = (v, digits) => {
  const k = 10 ** digits;
  return Math.round(v * k) / k;
};

// ───────────────────────── 纯函数解析 ─────────────────────────

/**
 * Linux /proc/meminfo → { totalMB, availMB }。可用量取内核算好的 MemAvailable（含可回收的 page cache），
 * 不自己拿 MemFree + Cached 去拼。
 */
function parseMeminfo(text) {
  const kb = {};
  for (const line of String(text).split('\n')) {
    const m = /^(\w+):\s+(\d+)\s*kB/.exec(line);
    if (m) kb[m[1]] = Number(m[2]);
  }
  if (!Number.isFinite(kb.MemTotal) || !Number.isFinite(kb.MemAvailable)) {
    throw new Error('/proc/meminfo 里没有 MemTotal / MemAvailable');
  }
  return { totalMB: Math.floor(kb.MemTotal / 1024), availMB: Math.floor(kb.MemAvailable / 1024) };
}

/**
 * macOS `vm_stat` 输出 → { pageSize, pages }。pages 的键是去掉 "Pages " 前缀后的小写标签
 * （free / active / inactive / speculative / wired down …），值是页数。
 */
function parseVmStat(text) {
  const str = String(text);
  const ps = /page size of (\d+) bytes/.exec(str);
  if (!ps) throw new Error('vm_stat 输出里没有 page size');
  const pages = {};
  for (const line of str.split('\n')) {
    const m = /^Pages ([^:]+):\s+(\d+)\.?\s*$/.exec(line.trim());
    if (m) pages[m[1].toLowerCase()] = Number(m[2]);
  }
  return { pageSize: Number(ps[1]), pages };
}

/**
 * macOS 可用内存（字节）。`os.freemem()` 是 Mach 的 free_count —— 已经含 speculative 页
 * （vm_stat 打印的 "Pages free" 是 free_count − speculative_count），但不含可回收的 inactive 页，
 * 直接用会把 workbox 永远显示成「快满了」。所以只再加 inactive，speculative 不重复加。
 */
function darwinAvailableBytes(freemem, vmStat) {
  return freemem + (vmStat.pages.inactive || 0) * vmStat.pageSize;
}

/** nvidia-smi 的数值列："[N/A]" / "[Not Supported]" 之类返回 null（该卡不支持此项，不是 0）。 */
function smiNumber(value) {
  const v = String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(v)) return null;
  return Number(v);
}

/**
 * `nvidia-smi --query-gpu=index,pci.bus_id,name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits`
 * → [{ index, busId, name, util(0–1), memUsedMB, memTotalMB }]。
 */
function parseNvidiaSmiCsv(text) {
  const gpus = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    const cols = line.split(',').map((c) => c.trim());
    if (cols.length < NVIDIA_SMI_FIELDS) throw new Error(`nvidia-smi 输出列数不对：${line}`);
    // 型号名理论上可能含逗号：首两列与末三列位置固定，中间的都拼回名字
    const name = cols.slice(2, cols.length - 3).join(', ');
    const [util, used, total] = cols.slice(-3).map(smiNumber);
    const index = smiNumber(cols[0]);
    if (index === null) throw new Error(`nvidia-smi 输出的编号不是数字：${line}`);
    gpus.push({
      index, busId: cols[1], name,
      util: util === null ? null : round(util / 100, 3),
      memUsedMB: used, memTotalMB: total,
    });
  }
  return gpus;
}

/**
 * nvidia-smi 失败时的报错文本：取输出的第一行非空文字（驱动与内核模块版本不一致时就是
 * "Failed to initialize NVML: Driver/library version mismatch"），没有输出用进程错误信息。
 */
function nvidiaSmiErrorText(stdout, stderr, error) {
  const line = `${stdout || ''}\n${stderr || ''}`.split('\n').map((l) => l.trim()).find(Boolean);
  if (line) return line;
  return error ? error.message : 'nvidia-smi 失败';
}

/** `--version` 输出 → 版本号（"2.1.329 (Claude Code)" → "2.1.329"、"codex-cli 0.171.0" → "0.171.0"），认不出返回 null。 */
function parseVersion(text) {
  const m = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/.exec(String(text));
  return m ? m[1] : null;
}

/** os.cpus() 快照 → 全部核的累计 { idle, total } 毫秒。 */
function cpuTimes(cpus) {
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** 两次 cpuTimes 之间的整机利用率（0–1）。时间差为 0（两次采样太近）时返回 0。 */
function cpuUtilization(prev, next) {
  const total = next.total - prev.total;
  if (total <= 0) return 0;
  const busy = total - (next.idle - prev.idle);
  return round(Math.min(1, Math.max(0, busy / total)), 3);
}

const changedBy = (a, b, limit) => {
  if (a === null || b === null || a === undefined || b === undefined) return a !== b;
  return Math.abs(a - b) >= limit;
};

/** 显存 / 内存变化按占总量的比例算（总量缺失时任何变化都算）。 */
const memChanged = (a, b, total) => {
  if (!total) return a !== b;
  return changedBy(a / total, b / total, MEM_CHANGE);
};

/**
 * 与上次发出的数据比，是否「有变化、值得发」（设计 4.1：CPU / GPU 利用率变化 <10 个百分点、内存 / 显存 <5% 视为没变）。
 * 结构性变化（GPU 增减或换卡、gpuError 变化、agent 版本变化、磁盘路径变化）一律算变化；磁盘余量与 load1 不单独触发，
 * 由 60 秒保底带上。
 */
function statsChanged(prev, next) {
  if (!prev) return true;
  if (changedBy(prev.cpu.util, next.cpu.util, UTIL_CHANGE)) return true;
  if (memChanged(prev.mem.availMB, next.mem.availMB, next.mem.totalMB)) return true;
  if (prev.gpuError !== next.gpuError) return true;
  if (prev.gpus.length !== next.gpus.length) return true;
  for (let i = 0; i < next.gpus.length; i++) {
    const a = prev.gpus[i];
    const b = next.gpus[i];
    if (a.index !== b.index || a.busId !== b.busId) return true;
    if (changedBy(a.util, b.util, UTIL_CHANGE)) return true;
    if (memChanged(a.memUsedMB, b.memUsedMB, b.memTotalMB)) return true;
  }
  if (prev.disk.map((d) => d.path).join('\n') !== next.disk.map((d) => d.path).join('\n')) return true;
  return JSON.stringify(prev.agents) !== JSON.stringify(next.agents);
}

// ───────────────────────── 采集器 ─────────────────────────

/** 异步跑子进程，永不 reject：{ stdout, stderr, error }。error.code === 'ENOENT' 表示命令不在 PATH 上，error.killed 表示超时被杀。 */
function run(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), error: error || null });
    });
  });
}

/** GPU：没装 nvidia-smi → 空列表、无错误；跑了但失败 / 超时 → gpuError（不当成「没有 GPU」）。 */
async function collectGpus({ timeout = GPU_TIMEOUT_MS } = {}) {
  const r = await run('nvidia-smi', NVIDIA_SMI_ARGS, timeout);
  if (r.error?.code === 'ENOENT') return { gpus: [], gpuError: null };
  if (r.error?.killed) return { gpus: [], gpuError: `nvidia-smi 超时（>${timeout}ms）` };
  if (r.error) return { gpus: [], gpuError: nvidiaSmiErrorText(r.stdout, r.stderr, r.error) };
  try {
    return { gpus: parseNvidiaSmiCsv(r.stdout), gpuError: null };
  } catch (err) {
    return { gpus: [], gpuError: err.message };
  }
}

/** 内存：Linux 读 /proc/meminfo；macOS 用 os.freemem() + vm_stat 的 inactive 页；其他平台只有 os.freemem()。 */
async function collectMemory(platform) {
  if (platform === 'linux') return parseMeminfo(await fs.promises.readFile('/proc/meminfo', 'utf8'));
  const totalMB = Math.floor(os.totalmem() / MB);
  if (platform === 'darwin') {
    const r = await run('vm_stat', [], GPU_TIMEOUT_MS);
    if (r.error) throw new Error(`vm_stat 失败：${r.error.message}`);
    const availMB = Math.floor(darwinAvailableBytes(os.freemem(), parseVmStat(r.stdout)) / MB);
    return { totalMB, availMB };
  }
  return { totalMB, availMB: Math.floor(os.freemem() / MB) };
}

/** 磁盘：每个路径所在分区的可用空间，同一分区（stat.dev 相同）只报第一个路径；不存在的路径跳过。 */
async function collectDisks(paths) {
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    if (typeof p !== 'string' || !p) continue;
    let st;
    let fsInfo;
    try {
      st = await fs.promises.stat(p);
      fsInfo = await fs.promises.statfs(p);
    } catch {
      continue;
    }
    if (seen.has(st.dev)) continue;
    seen.add(st.dev);
    out.push({ path: p, freeGB: round((fsInfo.bavail * fsInfo.bsize) / GB, 1) });
  }
  return out;
}

/** 已装 agent CLI 的版本：并行跑 `<cli> --version`（5 秒超时），不在 PATH 上、超时、认不出版本的不报。 */
async function probeAgentVersions({ clis = AGENT_CLIS, timeout = AGENT_VERSION_TIMEOUT_MS } = {}) {
  const results = await Promise.all(clis.map(async (cli) => {
    const r = await run(cli, ['--version'], timeout);
    if (r.error) return null;
    const version = parseVersion(r.stdout) || parseVersion(r.stderr);
    return version ? [cli, version] : null;
  }));
  return Object.fromEntries(results.filter(Boolean));
}

/**
 * 采集器。CPU 利用率是两次 os.cpus() 快照之差：第一次采集时先等 cpuSampleMs 再取第二个快照，
 * 之后用上一次采集留下的快照（覆盖整个 15 秒周期，比瞬时值稳）。
 * @param {{ diskPaths?: string[], platform?: string, cpuSampleMs?: number, now?: () => number,
 *           gpuTimeoutMs?: number, agentTimeoutMs?: number }} opts
 */
function createMachineStatsCollector(opts = {}) {
  const platform = opts.platform || process.platform;
  const cpuSampleMs = opts.cpuSampleMs ?? DEFAULT_CPU_SAMPLE_MS;
  const now = opts.now || Date.now;
  const diskPaths = opts.diskPaths || [os.homedir()];
  let lastCpu = null;
  let agents = {};

  async function sampleCpu() {
    let prev = lastCpu;
    if (!prev) {
      prev = cpuTimes(os.cpus());
      await new Promise((r) => setTimeout(r, cpuSampleMs));
    }
    const next = cpuTimes(os.cpus());
    lastCpu = next;
    return cpuUtilization(prev, next);
  }

  return {
    /** 刷新 agent CLI 版本（daemon 启动时与每小时各一次），结果并入之后的每次 collect。 */
    async refreshAgents() {
      agents = await probeAgentVersions({ timeout: opts.agentTimeoutMs });
      return agents;
    },
    get agents() { return agents; },

    /** 采一次，返回 machine_stats 的正文（不含 type）。 */
    async collect() {
      const [util, mem, gpu, disk] = await Promise.all([
        sampleCpu(),
        collectMemory(platform),
        collectGpus({ timeout: opts.gpuTimeoutMs }),
        collectDisks(diskPaths),
      ]);
      return {
        at: now(),
        os: { platform, arch: os.arch(), release: os.release() },
        cpu: { cores: os.cpus().length, load1: round(os.loadavg()[0], 2), util },
        mem,
        gpus: gpu.gpus,
        gpuError: gpu.gpuError,
        disk,
        agents: { ...agents },
      };
    },
  };
}

module.exports = {
  STATS_CAPABILITY,
  AGENT_CLIS,
  NVIDIA_SMI_ARGS,
  GPU_TIMEOUT_MS,
  AGENT_VERSION_TIMEOUT_MS,
  parseMeminfo,
  parseVmStat,
  darwinAvailableBytes,
  parseNvidiaSmiCsv,
  nvidiaSmiErrorText,
  parseVersion,
  cpuTimes,
  cpuUtilization,
  statsChanged,
  collectGpus,
  collectMemory,
  collectDisks,
  probeAgentVersions,
  createMachineStatsCollector,
};
