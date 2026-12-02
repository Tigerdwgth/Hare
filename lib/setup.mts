// lib/setup.mts
// 一步到位的装机流水（docs/install.md 第 6 节）：`hare join --server … --code …` 与 `hare setup` 共用。
//
//   1. 加入 relay（setup 没有这一步）  2. 终端后端自检  3. 托管  4. 状态 hook  5. MCP 工具  6. 确认连上
//
// 每一步都可以重跑：做过的识别出来就跳过（配置里已是同一个 relay 且令牌有效时不再用掉邀请码；托管单元内容一样且在跑时不重装；
// hook 与 MCP 的安装本身是幂等的）。任何一步失败就停在那里，把原因和下一步打出来。
// 会改 ~/.tmux.conf 的 `--install-agent-restore` 不在流水里，只在最后提示。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import paths from './paths.js';
import configLib from './config.js';
import joinLib from './join.js';
import service from './service.js';
import agentHooks from './agent-hooks.js';
import messagingInstall from './messaging/install.js';
import { backendReport } from './terminal/report.mts';
import { fetchSelf, waitOnline, describeSelf } from './relay-self.mts';

export interface SetupOptions {
  /** 有 server + code 时先 join。 */
  server?: string | null;
  code?: string | null;
  machineId?: string | null;
  label?: string | null;
  /** relay 证书规则（写进 centralServer，见 lib/relay-http.mts）。 */
  caFile?: string;
  insecureSkipTlsVerify?: boolean;
  /** 托管（launchd / systemd）；false 时直接以后台方式起 daemon。 */
  service?: boolean;
  hooks?: boolean;
  messaging?: boolean;
  /** 等 relay 上看到本机在线的秒数；0 = 不等。 */
  waitSeconds?: number;
  log?: (line: string) => void;
}

export type StepStatus = 'done' | 'skipped' | 'failed';

export interface StepResult {
  step: string;
  status: StepStatus;
  detail: string;
}

const MARK: Record<StepStatus, string> = { done: '✅', skipped: '⏭ ', failed: '❌' };

/** 配置里已经是这个 relay、令牌也还有效：再 join 只会白白用掉一次性的邀请码。 */
async function alreadyJoined(server: string): Promise<string | null> {
  const cs = configLib.readRawConfig().centralServer || {};
  if (!cs.machineToken || cs.url !== joinLib.resolveServerUrls(server).wsUrl) return null;
  const self = await fetchSelf();
  return self.kind === 'ok' ? `已经加入 ${cs.url}（${self.body.machineId}），邀请码没有用掉` : null;
}

async function stepJoin(opts: SetupOptions): Promise<StepResult> {
  const step = '加入 relay';
  const server = opts.server as string;
  const skip = await alreadyJoined(server);
  if (skip) return { step, status: 'skipped', detail: skip };
  try {
    const r = await joinLib.join({
      server, code: opts.code as string, machineId: opts.machineId ?? undefined, label: opts.label ?? undefined,
      caFile: opts.caFile, insecureSkipTlsVerify: opts.insecureSkipTlsVerify,
    });
    return { step, status: 'done', detail: `${r.machineId} → ${r.wsUrl}，配置写入 ${r.configPath}（只写了 machineId 与 centralServer）` };
  } catch (e) {
    // 证书没过：请求根本没到 relay，邀请码还能用
    if ((e as NodeJS.ErrnoException).code === 'RELAY_TLS_VERIFY') return { step, status: 'failed', detail: `${(e as Error).message}\n改好后重跑这条命令（邀请码没有用掉）` };
    return { step, status: 'failed', detail: `${(e as Error).message}\n下一步：找管理员重新签发邀请码（hare invite，或 Dashboard 侧栏「开发机」面板），再重跑这条命令` };
  }
}

function stepBackend(): StepResult {
  const step = '终端后端';
  const report = backendReport({ pathLabel: '当前 PATH（托管单元会用它）' });
  if (report.ok) return { step, status: 'done', detail: report.lines.map((l) => l.trim()).join('；') };
  return { step, status: 'failed', detail: `${report.error}\n解决之后重跑 hare setup（没有装托管：装上也只会被反复拉起、反复报错退出）` };
}

/** 用户级 systemd 能不能用（没有 systemd 的容器里 `systemctl --user` 连不上总线）。 */
function userSystemdUsable(): boolean {
  return spawnSync('systemctl', ['--user', 'show-environment'], { stdio: 'ignore', timeout: 10000 }).status === 0;
}

/** 以后台方式起 daemon（子进程执行 `--daemon start`：它自己脱离、自己退出）。 */
function startDetachedDaemon(): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [paths.cliPath(), '--daemon', 'start'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (c) => { output += c; });
    child.stderr.on('data', (c) => { output += c; });
    child.on('close', (code) => resolve({ code: code ?? 1, output: output.trim() }));
  });
}

async function startWithoutService(reason: string): Promise<StepResult> {
  const step = '启动 daemon';
  const daemon = await import('./daemon.js');
  if (daemon.default.isRunning()) return { step, status: 'skipped', detail: `${reason}；daemon 已经在跑（PID ${daemon.default.readPidFile()?.pid}）` };
  const r = await startDetachedDaemon();
  if (r.code !== 0) return { step, status: 'failed', detail: `${reason}；以后台方式启动失败：${r.output}` };
  return { step, status: 'done', detail: `${reason}；已以后台方式启动（崩了不会自动拉起，开机也不会自启，需要的话用你自己的进程监管拉起 hare --daemon start --foreground）` };
}

async function stepService(opts: SetupOptions): Promise<StepResult> {
  if (opts.service === false) return startWithoutService('按 --no-service 不装托管');
  const platform = service.detectPlatform();
  if (!platform) return startWithoutService(`这个平台（${process.platform}）没有现成的托管`);
  if (platform === 'systemd-user' && !userSystemdUsable()) return startWithoutService('这台机器上用不了用户级 systemd（systemctl --user 连不上，常见于容器）');
  const step = '托管';
  const file = service.serviceFilePath(platform) as string;
  const planned = service.plannedServiceFile(platform);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === planned && service.serviceRunning({ platform })) {
    return { step, status: 'skipped', detail: `${file} 已是最新、服务在运行` };
  }
  // 手动起的 daemon 占着 pid 文件时，托管拉起的那一个会判「已在运行」直接退出、被反复拉起（2026-07-30 的事故）：先停掉它。
  // 会话不受影响：zmx 会话各有自己的守护进程，tmux 会话在 tmux server 里。
  const daemon = (await import('./daemon.js')).default;
  const stopped = !fs.existsSync(file) && daemon.isRunning() ? `先停掉了手动起的 daemon（PID ${daemon.readPidFile()?.pid}，会话不受影响）；` : '';
  if (stopped) daemon.stopDaemon();
  try {
    const r = service.installService({ platform });
    return { step, status: 'done', detail: `${stopped}已安装并启动（${r.platform}）：${r.file}\n${r.hints.filter((h: string) => !h.startsWith('新建会话') && !h.startsWith('  ')).join('\n')}` };
  } catch (e) {
    return { step, status: 'failed', detail: `${(e as Error).message}\n不想用托管时加 --no-service（直接以后台方式起 daemon）` };
  }
}

async function stepHooks(): Promise<StepResult> {
  const step = '状态 hook';
  try {
    const r = await agentHooks.installStatusHooks({ statusScript: path.join(paths.repoRoot(), 'hooks', 'status.js') });
    return { step, status: 'done', detail: `Claude Code ${r.claude}；Codex ${r.codex}；OpenCode ${r.opencode}（skipped = 本机没装）` };
  } catch (e) {
    return { step, status: 'failed', detail: `${(e as Error).message}\n修好后单独重跑：hare --install-status-hooks` };
  }
}

async function stepMessaging(): Promise<StepResult> {
  const step = 'MCP 工具';
  try {
    const r = await messagingInstall.installMessaging();
    return { step, status: 'done', detail: `Claude Code ${r.claude}；Codex ${r.codex}；OpenCode ${r.opencode}（已开的 agent 会话要重开才看得到 hare_* 工具）` };
  } catch (e) {
    return { step, status: 'failed', detail: `${(e as Error).message}\n修好后单独重跑：hare --install-messaging` };
  }
}

async function stepOnline(seconds: number): Promise<StepResult> {
  const step = '确认连上';
  const { ok, last } = await waitOnline({ timeoutMs: seconds * 1000 });
  if (ok) return { step, status: 'done', detail: describeSelf(last) };
  return { step, status: 'failed', detail: `${seconds} 秒内没确认：${describeSelf(last)}\n下一步：hare doctor（逐项检查并给修法）；daemon 日志 ${paths.getLogPath()}` };
}

/** 跑整条流水；任何一步失败就停。 */
export async function runSetup(opts: SetupOptions): Promise<{ ok: boolean; steps: StepResult[] }> {
  const log = opts.log || ((line: string) => console.log(line));
  const plan: Array<[string, () => Promise<StepResult> | StepResult]> = [];
  if (opts.code) plan.push(['加入 relay', () => stepJoin(opts)]);
  else if (!configLib.readRawConfig().centralServer?.machineToken) {
    const detail = '这台机器还没加入 relay：hare join --server <relay 地址> --code <邀请码>（邀请码由管理员签发：hare invite，或 Dashboard 侧栏「开发机」面板）';
    log(`❌ ${detail}`);
    return { ok: false, steps: [{ step: '加入 relay', status: 'failed', detail }] };
  }
  plan.push(['终端后端', stepBackend], ['托管', () => stepService(opts)]);
  if (opts.hooks !== false) plan.push(['状态 hook', stepHooks]);
  if (opts.messaging !== false) plan.push(['MCP 工具', stepMessaging]);
  const wait = opts.waitSeconds ?? 20;
  if (wait > 0) plan.push(['确认连上', () => stepOnline(wait)]);

  const steps: StepResult[] = [];
  for (const [i, [name, run]] of plan.entries()) {
    log(`[${i + 1}/${plan.length}] ${name} …`);
    const r = await run();
    steps.push(r);
    const [first, ...rest] = r.detail.split('\n');
    log(`  ${MARK[r.status]} ${first}`);
    for (const line of rest) log(`     ${line}`);
    if (r.status === 'failed') return { ok: false, steps };
  }
  log('');
  log('✅ 这台机器已经接上 Dashboard。随时可以 hare doctor 自检。');
  if (configLib.loadConfig().terminal?.backend === 'tmux') {
    log('使用 tmux-resurrect 的机器请执行 hare --install-agent-restore，让它跳过 agent 进程。已装旧版也请重新执行一次。开机后由 daemon 在 zmx 接回原对话。');
  }
  return { ok: true, steps };
}
