// lib/setup.mts
// 一步到位的装机流水（docs/install.md 第 6 节）：`hare join --server … --code …` 与 `hare setup` 共用。
//
//   1. 终端后端自检  2. 加入 relay（setup 没有这一步）  3. 托管  4. 状态 hook  5. MCP 工具  6. 确认连上
//
// 先自检再加入：换了令牌 daemon 就要重启，没有 zmx 它起不来。每一步都可以重跑，做过的识别出来：已经加入同一个 relay、码又换不出
// 新令牌时，令牌照旧；托管单元内容一样、daemon 用的也是现在的配置时不重装；hook 与 MCP 的安装本身是幂等的。
// 任何一步失败就停在那里，把原因和下一步打出来。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import paths from './paths.js';
import configLib from './config.js';
import joinLib from './join.js';
import service from './service.js';
import agentHooks from './agent-hooks.js';
import messagingInstall from './messaging/install.js';
import { backendReport } from './terminal/report.mts';
import { isRunning, readPidFile, stopDaemon, stopDaemonAndWait } from './daemon-pid.mts';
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

/** 配置里已经是这个 relay、令牌也还有效时，这台机器在那里的名字。 */
async function joinedAs(server: string): Promise<{ url: string; machineId: string } | null> {
  const saved = joinLib.savedRelay(server);
  if (!saved?.machineToken) return null;
  const self = await fetchSelf();
  return self.kind === 'ok' ? { url: saved.url, machineId: self.body.machineId } : null;
}

/** 这个码不能用了，要换一个。 */
const SPENT_CODE = new Set(['invalid_code', 'code_used', 'code_expired']);
/** relay 不收这个码，说明里已经写了怎么办。 */
const EXPLAINED = new Set(['machine_exists', 'other_machine', 'invalid_machine_name']);

/** 加入失败后的下一步，按 relay 回的 code 说。 */
export function whatNext(code = ''): string {
  if (EXPLAINED.has(code)) return '';
  if (SPENT_CODE.has(code)) return '\n下一步：找管理员重新签发邀请码（hare invite，或 Dashboard 的「设置 → 管理 → 管理开发机」），再重跑这条命令';
  // 证书没过：请求根本没到 relay，邀请码还能用
  return `\n改好后重跑这条命令${code === 'RELAY_TLS_VERIFY' ? '（邀请码没有用掉）' : ''}`;
}

async function stepJoin(opts: SetupOptions): Promise<StepResult> {
  const step = '加入 relay';
  const server = opts.server as string;
  // 已经加入过也先用这个码：给这台机器签的码换一把新令牌，旧的当场失效。不指名的码换不了已登记的机器，relay 不收，令牌照旧。
  // 名字也照旧，写了 --machine-id 也一样
  const joined = await joinedAs(server);
  try {
    const r = await joinLib.join({
      server, code: opts.code as string, label: opts.label ?? undefined, caFile: opts.caFile, insecureSkipTlsVerify: opts.insecureSkipTlsVerify,
      machineId: joined ? undefined : opts.machineId ?? undefined,
    });
    return { step, status: 'done', detail: `${r.machineId} → ${r.wsUrl}，配置写入 ${r.configPath}（只写了 machineId 与 centralServer）` };
  } catch (e) {
    const { message, code = '' } = e as NodeJS.ErrnoException;
    const kept = code === 'machine_exists' ? '邀请码没有用掉' : SPENT_CODE.has(code) ? `令牌照旧（${message}）` : '';
    if (joined && kept) return { step, status: 'skipped', detail: `已经加入 ${joined.url}（${joined.machineId}），${kept}` };
    return { step, status: 'failed', detail: message + whatNext(code) };
  }
}

function stepBackend(opts: SetupOptions): StepResult {
  const step = '终端后端';
  const report = backendReport({ pathLabel: '当前 PATH（托管单元会用它）' });
  if (report.ok) return { step, status: 'done', detail: report.lines.map((l) => l.trim()).join('；') };
  const next = opts.code ? '重跑这条命令（邀请码没有用掉）' : '重跑 hare setup（没有装托管：装上也只会被反复拉起、反复报错退出）';
  return { step, status: 'failed', detail: `${report.error}\n解决之后${next}` };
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

/** 在跑的 daemon 是配置最后一次改动之前起的：它只在启动时读 relay 地址和令牌，不重启就一直用旧的。 */
function runsOldConfig(): boolean {
  const startedAt = isRunning() && readPidFile()?.startedAt;
  return !!startedAt && startedAt < fs.statSync(paths.getConfigPath()).mtimeMs;
}

/** 在跑的 daemon 是系统托管的那个。只看单元文件在不在不够：容器里会有装到一半留下的，也可能装过又没有加载，还可能是另一个 Hare 的。 */
async function isManaged(platform: string | null): Promise<boolean> {
  return !!platform && fs.existsSync(service.serviceFilePath(platform) as string) && service.serviceRunning({ platform }) && !await service.anotherHare(platform);
}

async function startWithoutService(reason: string): Promise<StepResult> {
  const step = '启动 daemon';
  let restarted = '';
  if (runsOldConfig()) {
    const managed = await isManaged(service.detectPlatform());
    restarted = `停掉了还在用旧配置的 daemon（PID ${await stopDaemonAndWait()}，会话不受影响）；`;
    // 托管着的由托管拉起：这里再起一个，两个会抢 pid 文件（2026-07-30 的事故）
    if (managed) return { step, status: 'done', detail: `${reason}；${restarted}托管会重新拉起它` };
  } else if (isRunning()) {
    return { step, status: 'skipped', detail: `${reason}；daemon 已经在跑（PID ${readPidFile()?.pid}）` };
  }
  const r = await startDetachedDaemon();
  if (r.code !== 0) return { step, status: 'failed', detail: `${reason}；${restarted}以后台方式启动失败：${r.output}` };
  return { step, status: 'done', detail: `${reason}；${restarted}已以后台方式启动（崩了不会自动拉起，开机也不会自启，需要的话用你自己的进程监管拉起 hare --daemon start --foreground）` };
}

async function stepService(opts: SetupOptions): Promise<StepResult> {
  if (opts.service === false) return startWithoutService('按 --no-service 不装托管');
  const platform = service.detectPlatform();
  if (!platform) return startWithoutService(`这个平台（${process.platform}）没有现成的托管`);
  if (platform === 'systemd-user' && !service.userSystemdUsable()) return startWithoutService('这台机器上用不了用户级 systemd（systemctl --user 连不上，常见于容器）');
  const other = await service.anotherHare(platform);
  if (other) return startWithoutService(`这个账号下由系统托管的是另一个 Hare（数据目录 ${other}），一个账号只能托管一个`);
  const step = '托管';
  const file = service.serviceFilePath(platform) as string;
  const managed = await isManaged(platform);
  if (managed && fs.readFileSync(file, 'utf8') === service.plannedServiceFile(platform) && !runsOldConfig()) {
    return { step, status: 'skipped', detail: `${file} 已是最新、服务在运行` };
  }
  // 手动起的 daemon 占着 pid 文件时，托管拉起的那一个会判「已在运行」直接退出、被反复拉起（2026-07-30 的事故）：先停掉它。
  // 会话不受影响：zmx 会话各有自己的守护进程。
  const stopped = !managed && isRunning() ? `先停掉了手动起的 daemon（PID ${readPidFile()?.pid}，会话不受影响）；` : '';
  if (stopped) stopDaemon();
  try {
    const r = await service.installService({ platform });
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
  const plan: Array<[string, () => Promise<StepResult> | StepResult]> = [['终端后端', () => stepBackend(opts)]];
  if (opts.code) plan.push(['加入 relay', () => stepJoin(opts)]);
  else if (!configLib.readRawConfig().centralServer?.machineToken) {
    const detail = '这台机器还没加入 relay：hare join --server <relay 地址> --code <邀请码>（邀请码由管理员签发：hare invite，或 Dashboard 的「设置 → 管理 → 管理开发机」）';
    log(`❌ ${detail}`);
    return { ok: false, steps: [{ step: '加入 relay', status: 'failed', detail }] };
  }
  plan.push(['托管', () => stepService(opts)]);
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
  return { ok: true, steps };
}
