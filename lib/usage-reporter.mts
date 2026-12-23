// lib/usage-reporter.mts
// daemon 自带的用量上报（docs/usage.md）：每小时用 ccusage 统计本机 Claude Code / Codex / OpenCode 用量，
// 报给 relay 的 /api/usage/report，「用量」视图的数据就从这里来。
//
// 从前要在每台机器上另装 ccusage、再手动装 launchd / crontab 定时任务，结果只有手动装过的那一台有数据。
// 现在 ccusage 是 Hare 自己的依赖，daemon 起来就报，不用另外装任何东西。
//
// 第一次上报不带 --since，把本机全部历史补上（relay 按五元组 upsert，重复报只覆盖不累加）；
// 每一路都补成功后在状态文件里记下「这台机器在这个 relay 已补过」，之后每次只回溯 usage.lookbackDays（默认 7）天。
// 机器改名或换了 relay 会再补一次。
import fs from 'node:fs';
import path from 'node:path';
import collector from './usage-collector.js';
import paths from './paths.js';
import { writeFileAtomic } from './atomic-file.js';

export const REPORT_INTERVAL_MS = 60 * 60_000;
// daemon 刚起来时要恢复会话、连 relay，扫日志的活往后放一放
export const FIRST_REPORT_DELAY_MS = 2 * 60_000;

interface HareConfig {
  machineId?: string;
  centralServer?: { url?: string; machineId?: string; machineToken?: string };
  usage?: { lookbackDays?: number; autoReport?: boolean; username?: string; ccusageCmd?: string; codexHome?: string; reportUrl?: string; proxy?: string };
}

interface ReporterOptions {
  config: HareConfig;
  /** daemon 当前连着的 relay（ws 地址）。集群里任何一台都会把上报转给主。 */
  relayUrl: () => string | undefined;
  log: (line: string) => void;
  statePath?: string;
}

interface ReporterState { backfilled: string[] }

export function defaultStatePath(): string {
  return path.join(paths.getBaseDir(), 'usage-report-state.json');
}

export class UsageReporter {
  private readonly opts: ReporterOptions;
  private readonly statePath: string;
  private running: Promise<void> | null = null;
  private timers: NodeJS.Timeout[] = [];
  private corruptLogged = false;

  constructor(opts: ReporterOptions) {
    this.opts = opts;
    this.statePath = opts.statePath || defaultStatePath();
  }

  /** 补历史的记号：同一台机器报给同一个 relay 只补一次 */
  private backfillKey(): string {
    return `${collector.reportMachineId(this.opts.config)}@${this.opts.config.centralServer?.url}`;
  }

  /** 状态文件坏了（断电后剩个空文件）就当没补过：重复报只覆盖不累加，补成功后会重写它。 */
  private readState(): ReporterState {
    let raw: string;
    try {
      raw = fs.readFileSync(this.statePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { backfilled: [] };
      throw error;
    }
    try {
      const { backfilled } = JSON.parse(raw);
      return { backfilled: Array.isArray(backfilled) ? backfilled : [] };
    } catch (error) {
      if (!this.corruptLogged) this.opts.log(`用量上报的状态文件 ${this.statePath} 读不懂，重新补一次历史：${(error as Error).message}`);
      this.corruptLogged = true;
      return { backfilled: [] };
    }
  }

  private markBackfilled(key: string): void {
    const state = this.readState();
    if (state.backfilled.includes(key)) return;
    state.backfilled.push(key);
    writeFileAtomic(this.statePath, JSON.stringify(state, null, 2));
  }

  /** 采集并上报一次。上一次还没跑完就等它，不会同时扫两遍日志。 */
  runOnce(): Promise<void> {
    if (!this.running) {
      this.running = this.report().finally(() => { this.running = null; });
    }
    return this.running;
  }

  private async report(): Promise<void> {
    const { config, log } = this.opts;
    const key = this.backfillKey();
    let scope = '';
    try {
      const backfill = !this.readState().backfilled.includes(key);
      const lookbackDays = backfill ? null : (config.usage?.lookbackDays || 7);
      scope = backfill ? '（全部历史）' : `（近 ${lookbackDays} 天）`;
      const result = await collector.collectAndReport(config, { lookbackDays, relayUrl: this.opts.relayUrl() });
      log(`用量上报${scope}：${result.written}/${result.collected} 条 → ${result.url}`);
      for (const e of result.errors) log(`用量采集 ${e.agent} 失败（其余照报）：${e.message}`);
      // 某一路（如 codex）这次没采到：它的旧历史还没报过，下次接着补全部
      if (backfill && result.errors.length === 0) this.markBackfilled(key);
    } catch (error) {
      log(`用量上报${scope}失败，下个小时再试：${(error as Error).message}`);
    }
  }

  start(firstDelayMs = FIRST_REPORT_DELAY_MS, intervalMs = REPORT_INTERVAL_MS): void {
    const first = setTimeout(() => {
      void this.runOnce();
      const every = setInterval(() => { void this.runOnce(); }, intervalMs);
      every.unref();
      this.timers.push(every);
    }, firstDelayMs);
    first.unref();
    this.timers.push(first);
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }
}
