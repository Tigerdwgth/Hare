#!/usr/bin/env node
// hooks/status.js —— 上报会话工作状态（黄灯 = 正在工作，绿灯 = 空闲）
//
// Claude Code 和 Codex 的 hook 直接调用本脚本，OpenCode 由插件 opencode-status.mjs 转调。
// 三家的 stdin 都带 hook_event_name / session_id / cwd。
//
// 【绝不阻塞 agent】读完 stdin 后把「查 tmux 名 + 写 evt」fork 到 detached 后台进程，父进程立即退出。
// stdout 必须保持干净：部分事件的 stdout 会被当作 JSON 解析或注入上下文。所有错误吞掉。

const { spawn } = require('node:child_process');

const RUNNING_EVENTS = new Set(['UserPromptSubmit']);
// 工具调用当心跳：daemon 重启丢了内存状态、或权限确认放行后，靠它们恢复黄灯。
const HEARTBEAT_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
const DONE_EVENTS = new Set(['Stop', 'StopFailure', 'Interrupt', 'SessionEnd', 'PermissionRequest']);
// 这几种通知说明 agent 在等人，其余通知（如 auth_success）不代表状态变化。
const WAITING_NOTIFICATIONS = new Set(['permission_prompt', 'idle_prompt', 'elicitation_dialog']);
// 这几个工具一调用就是停下来问人：Claude 的 AskUserQuestion（提问）、ExitPlanMode（请人批准计划），
// Codex 的 request_user_input。它们只触发 PreToolUse，不触发 PermissionRequest / Notification，
// 按心跳处理会一直亮黄灯。现在把这次 PreToolUse 记成「等人」（通知子类型 ask_user），并且照常转发给浏览器；
// 人答完之后工具结束的 PostToolUse 心跳会把灯点回黄色。
const ASK_USER_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode', 'request_user_input']);
const ASK_USER_NOTIFICATION = 'ask_user';

// 会话间消息（docs/session-messaging.md 3.2 节）要的三个字段：
//   tmuxPane：agent 所在窗格（%12），投递直接打到这个窗格，分屏后也不会打错；
//   inboundMessageIds：UserPromptSubmit 的 prompt 里带的投递标记，daemon 据此知道「这一轮在处理哪条消息」；
//   lastAssistantMessage：Stop 时本轮最后一段回答（前 8000 字），只写进 0700 的 IPC 目录，daemon 只在
//     「这一轮处理了投递消息」时才用它做自动回复，平时的回答不离开机器。
const LAST_MESSAGE_MAX = 8000;
// 投递标记的格式只在 protocol.js 定义一次（它是个没有依赖的小模块，不拖慢 hook）
const { extractMessageIds: inboundMessageIds } = require('../lib/messaging/protocol');

/**
 * 哪家 agent 调的本脚本。OpenCode 插件显式带 hare_agent；Claude Code 给 hook 进程设 CLAUDECODE=1，
 * transcript 在 ~/.claude/ 下；Codex 的 transcript 是 ~/.codex/sessions/…/rollout-*.jsonl。认不出时留空，
 * daemon 退回按会话的启动命令推断。
 */
function agentFor(data = {}, env = {}) {
  if (typeof data.hare_agent === 'string' && data.hare_agent) return data.hare_agent;
  const transcript = String(data.transcript_path || '');
  if (/[/\\]\.codex[/\\]|[/\\]rollout-[^/\\]*\.jsonl$/.test(transcript)) return 'codex';
  if (env.CLAUDECODE === '1' || /[/\\]\.claude[/\\]/.test(transcript)) return 'claude';
  return '';
}

/** 这次 hook 是不是 agent 停下来问人（见 ASK_USER_TOOLS）。 */
function isAskUser(hookEvent, data = {}) {
  return hookEvent === 'PreToolUse' && ASK_USER_TOOLS.has(data.tool_name);
}

/** 通知子类型：Notification 用 agent 给的；问人的 PreToolUse 记成 ask_user。 */
function notificationTypeFor(hookEvent, data = {}) {
  if (isAskUser(hookEvent, data)) return ASK_USER_NOTIFICATION;
  return typeof data.notification_type === 'string' ? data.notification_type : '';
}

/** 把 hook 事件映射成灯的状态；与灯无关的事件返回 null。 */
function hookStateFor(hookEvent, data = {}) {
  // 子代理的事件不代表主线状态：后台子代理在主线结束后触发 PreToolUse 会把灯错误点亮。
  if (data.agent_id) return null;
  if (isAskUser(hookEvent, data)) return 'done';
  if (RUNNING_EVENTS.has(hookEvent) || HEARTBEAT_EVENTS.has(hookEvent)) return 'running';
  if (DONE_EVENTS.has(hookEvent)) return 'done';
  if (hookEvent === 'Notification' && WAITING_NOTIFICATIONS.has(data.notification_type)) return 'done';
  return null;
}

// 所在 tmux 会话名，用于匹配 dashboard 列表。必须用 TMUX_PANE 指明窗格，否则多客户端时可能解析到别的会话。
function currentTmuxSession() {
  if (!process.env.TMUX) return '';
  const { spawnSync } = require('node:child_process');
  // 与 lib/tmux-exec.js 同一规则：给了 HARE_TMUX_SOCKET 就显式 -S；测试进程里没给就不碰 tmux（不连默认 socket）。
  // 经 sessionEnv 读：改名前启动的会话里只有旧名字的变量。
  const { sessionEnv } = require('../lib/legacy-names');
  const sock = sessionEnv('HARE_TMUX_SOCKET');
  if (!sock && (process.env.HARE_TMUX_GUARD === '1' || process.env.NODE_TEST_CONTEXT)) return '';
  const args = sock ? ['-S', sock, 'display-message', '-p'] : ['display-message', '-p'];
  if (process.env.TMUX_PANE) args.push('-t', process.env.TMUX_PANE);
  const r = spawnSync('tmux', [...args, '#S'], { encoding: 'utf8', timeout: 2000 });
  return r.status === 0 ? (r.stdout || '').trim() : '';
}

// 所在的 zmx 会话（docs/terminal-backends.md）。以父进程脱离前的祖先链识别真实终端。
// 返回 { tmuxSession: Hare 会话名（改过名就是标签 hare.name 里的那个）, tmuxPane: 'zmx:<zmx 会话名>' }；
// 不在 Hare 管的 zmx 会话里（别的 socket 目录、会话已结束、或其实在更里层的 tmux 窗格里）返回 null。
function currentZmxSession() {
  const { zmxSessionOfProcess } = require('../lib/terminal/identity.mts');
  return zmxSessionOfProcess({
    env: process.env,
    ancestors: process.env.HARE_HOOK_ANCESTORS.split(',').map(Number),
    tmuxPanePids: process.env.TMUX_PANE ? [tmuxPanePid()] : [],
  });
}

// $TMUX_PANE 那个窗格的初始进程 pid（规则同 currentTmuxSession：测试进程里没给私有 socket 就不碰 tmux）。
function tmuxPanePid() {
  if (!process.env.TMUX_PANE) return 0;
  const { spawnSync } = require('node:child_process');
  const { sessionEnv } = require('../lib/legacy-names');
  const sock = sessionEnv('HARE_TMUX_SOCKET');
  if (!sock && (process.env.HARE_TMUX_GUARD === '1' || process.env.NODE_TEST_CONTEXT)) return 0;
  const args = [...(sock ? ['-S', sock] : []), 'display-message', '-p', '-t', process.env.TMUX_PANE, '#{pane_pid}'];
  const r = spawnSync('tmux', args, { encoding: 'utf8', timeout: 2000 });
  return r.status === 0 ? Number((r.stdout || '').trim()) || 0 : 0;
}

// 后台 worker：数据由父进程经环境变量传入。
function hookTerminal() {
  if (process.env.HARE_AGENT === 'codex') {
    // Default tmux socket must be resolved exactly as it is by the daemon.
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
    const { codexSessionOfHook } = require('../lib/terminal/codex-identity.mts');
    return codexSessionOfHook(process.env.HARE_SESSION_ID, process.env.HARE_HOOK_ANCESTORS.split(',').map(Number));
  }
  const zmx = process.env.HARE_HOOK_ANCESTORS ? currentZmxSession() : null;
  return zmx || { tmuxSession: currentTmuxSession(), pane: process.env.TMUX_PANE };
}

function runWorker() {
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    // Dashboard 只列 tmux 会话。不在 tmux 里的多是 `codex exec` 这类批量任务，
    // 它们的灯没地方显示，转发过去只会让浏览器不停响提示音。
    const terminal = hookTerminal();
    if (!terminal || !terminal.tmuxSession) return;
    const hookEvent = process.env.HARE_HOOK_EVENT;
    const sessionId = process.env.HARE_SESSION_ID || '';
    const { getMachineId } = require('../lib/config');
    const { ensureIpcDir } = require('../lib/ipc');
    const ipcDir = ensureIpcDir();
    const timestamp = Number(process.env.HARE_HOOK_TS);
    const evtFile = path.join(ipcDir, `evt-${timestamp}-${process.pid}.json`);
    const tmpFile = `${evtFile}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify({
      hookEvent,
      ...(hookEvent === 'SessionStart' && { startSource: process.env.HARE_HOOK_START_SOURCE }),
      hookState: process.env.HARE_HOOK_STATE,
      // 问人的 PreToolUse 状态是 done，不算心跳：它要转发给浏览器
      heartbeat: HEARTBEAT_EVENTS.has(hookEvent) && process.env.HARE_HOOK_STATE === 'running',
      sessionId,
      tmuxSession: terminal.tmuxSession,
      machineId: getMachineId(),
      cwd: process.env.HARE_CWD || process.cwd(),
      // 等权限（permission_prompt）还是干完了等输入（idle_prompt）：灯都是绿的，像素小镇要区分
      notificationType: process.env.HARE_NOTIFICATION_TYPE || undefined,
      tmuxPane: terminal.pane,
      ...(process.env.HARE_LOCAL_MIGRATION && {
        localMigrationId: process.env.HARE_LOCAL_MIGRATION,
        migrationAncestors: process.env.HARE_HOOK_ANCESTORS.split(',').map(Number),
      }),
      agent: process.env.HARE_AGENT || undefined,
      inboundMessageIds: process.env.HARE_INBOUND_IDS ? process.env.HARE_INBOUND_IDS.split(',') : undefined,
      lastAssistantMessage: process.env.HARE_LAST_MESSAGE || undefined,
      timestamp,
    }));
    fs.renameSync(tmpFile, evtFile);   // 原子落盘：daemon 轮询不会读到写了一半的文件
  } catch { /* 后台进程，任何错误都吞掉 */ }
}

function hookAncestors(agent) {
  if (agent === 'codex') return require('../lib/terminal/proc.mts').ancestorsOf(process.pid).join(',');
  const dir = require('../lib/terminal/zmx-exec.mts').socketDirOrNull();
  return dir && require('node:fs').existsSync(dir) ? require('../lib/terminal/proc.mts').ancestorsOf(process.pid).join(',') : '';
}

async function main() {
  // 在 hook 触发时取时间：异步 worker 落盘先后不固定，daemon 靠它丢弃迟到的旧事件。
  const firedAt = Date.now();
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  let data = {};
  try { data = JSON.parse(input); } catch { return; }

  const hookEvent = data.hook_event_name || '';
  const hookState = hookStateFor(hookEvent, data);
  // SessionStart（含 --resume）在第一轮输入前登记对话。它没有工作状态，子代理也不登记。
  if (!hookState && (hookEvent !== 'SessionStart' || data.agent_id)) return;

  const agent = process.argv.includes('--codex') ? 'codex' : agentFor(data, process.env);
  const child = spawn(process.execPath, [__filename, '--worker'], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      // Codex can filter terminal environment variables. Capture ancestry before detaching.
      HARE_HOOK_ANCESTORS: hookAncestors(agent),
      HARE_HOOK_EVENT: hookEvent,
      HARE_HOOK_START_SOURCE: data.source || '',
      HARE_HOOK_STATE: hookState || '',
      HARE_HOOK_TS: String(firedAt),
      HARE_SESSION_ID: data.session_id || '',
      HARE_CWD: data.cwd || '',
      HARE_NOTIFICATION_TYPE: notificationTypeFor(hookEvent, data),
      HARE_AGENT: agent,
      HARE_INBOUND_IDS: hookEvent === 'UserPromptSubmit' ? inboundMessageIds(data.prompt).join(',') : '',
      HARE_LAST_MESSAGE: hookEvent === 'Stop' && typeof data.last_assistant_message === 'string'
        ? data.last_assistant_message.slice(0, LAST_MESSAGE_MAX) : '',
    },
  });
  child.unref();
}

module.exports = { hookStateFor, notificationTypeFor, inboundMessageIds, agentFor };

if (require.main === module) {
  if (process.argv.includes('--worker')) runWorker();
  else main().catch(() => {});
}
