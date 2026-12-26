#!/usr/bin/env node
// hooks/status.js —— 上报会话工作状态（黄灯 = 正在工作，绿灯 = 空闲）
//
// Claude Code 和 Codex 的 hook 直接调用本脚本，OpenCode 由插件 opencode-status.mjs 转调。
// 这三家的 stdin 都带 hook_event_name / session_id / cwd。agy（Antigravity CLI）带 --agy 调用，
// 它的 stdin 是 camelCase：hookEventName / conversationId / cwd，且要求 stdout 是一个 JSON 对象。
//
// 【绝不阻塞 agent】读完 stdin 后把「查 zmx 名 + 写 evt」fork 到 detached 后台进程，父进程立即退出。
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
// 按心跳处理会一直亮黄灯。PreToolUse 区分提问和批准计划，并且照常转发给浏览器；
// 人答完之后工具结束的 PostToolUse 心跳会把灯点回黄色。
const ASK_USER_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode', 'request_user_input']);

// 会话间消息（docs/session-messaging.md 3.2 节）要的三个字段：
//   tmuxPane：agent 所在窗格（zmx 会话 ID），投递直接打到这个窗格，分屏后也不会打错；
//   inboundMessageIds：UserPromptSubmit 的 prompt 里带的投递标记，daemon 据此知道「这一轮在处理哪条消息」；
//   lastAssistantMessage：Stop 时本轮最后一段回答（前 8000 字），只写进 0700 的 IPC 目录，daemon 只在
//     「这一轮处理了投递消息」时才用它做自动回复，平时的回答不离开机器。
const LAST_MESSAGE_MAX = 8000;
// 投递标记的格式只在 protocol.js 定义一次（它是个没有依赖的小模块，不拖慢 hook）
const { extractMessageIds: inboundMessageIds } = require('../lib/messaging/protocol');

// agy 的事件（~/.gemini/config/hooks.json，见 lib/agent-hooks.js）：PreInvocation 在每次调用模型前触发，
// 第 0 次是一轮的开始（相当于 UserPromptSubmit），之后的当心跳；Stop 是一轮结束；SessionStart 时在等输入。
const AGY_STATES = { SessionStart: 'done', PreInvocation: 'running', Stop: 'done' };

/** agy 的 camelCase 事件换成本脚本其余部分用的字段名；不是要上报的事件返回 null。 */
function fromAgy(data = {}) {
  const hookEvent = String(data.hookEventName || '');
  if (!AGY_STATES[hookEvent]) return null;
  const turnStart = hookEvent === 'PreInvocation' && !data.invocationNum;
  return {
    hook_event_name: hookEvent === 'PreInvocation' ? (turnStart ? 'UserPromptSubmit' : 'PreToolUse') : hookEvent,
    session_id: typeof data.conversationId === 'string' ? data.conversationId : '',
    cwd: typeof data.cwd === 'string' ? data.cwd : '',
    ...(turnStart && typeof data.lastUserInput === 'string' && { prompt: data.lastUserInput }),
    hare_state: AGY_STATES[hookEvent],
  };
}

const AGENT_PROCESS_NAMES = new Set(['claude', 'codex', 'opencode', 'agy']);

/**
 * 祖先链（从近到远）里有没有两段 agent：有就说明上报的 agent 是被另一个 agent 起的（agy 里跑 codex exec、
 * Claude 的 Bash 里跑 claude -p），它与窗格里的主 agent 共用终端，事件不能改窗格的状态与身份。
 * 相邻的同名进程（启动器 → 本体）算一段。
 * @param {string[]} names 祖先链各进程的命令名
 */
function isNestedAgent(names) {
  let runs = 0;
  let previous = '';
  for (const name of names) {
    const agent = AGENT_PROCESS_NAMES.has(name) ? name : '';
    if (agent && agent !== previous) runs += 1;
    previous = agent;
  }
  return runs >= 2;
}

/**
 * 哪家 agent 调的本脚本。OpenCode 插件显式带 hare_agent；Claude Code 给 hook 进程设 CLAUDECODE=1，
 * transcript 在 ~/.claude/ 下；Codex 的 transcript 是 ~/.codex/sessions/…/rollout-*.jsonl。认不出时留空，
 * daemon 退回按会话的启动命令推断。
 */
function agentFor(data = {}, env = {}, argv = []) {
  if (argv.includes('--agy')) return 'agy';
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
  if (isAskUser(hookEvent, data)) return data.tool_name === 'ExitPlanMode' ? 'permission_prompt' : 'ask_user';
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

// Resolve the actual zmx client before the hook worker detaches.
async function hookTerminal() {
  if (!process.env.HARE_HOOK_ANCESTORS) return null;
  const ancestors = process.env.HARE_HOOK_ANCESTORS.split(',').map(Number);
  if (process.env.HARE_AGENT === 'codex') {
    const { codexSessionOfHook } = require('../lib/terminal/codex-identity.mts');
    return codexSessionOfHook(process.env.HARE_SESSION_ID, ancestors);
  }
  const { zmxSessionOfProcess } = require('../lib/terminal/identity.mts');
  return zmxSessionOfProcess({ env: process.env, ancestors });
}

async function runWorker() {
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    // Dashboard 只列 zmx 会话。不在 zmx 里的多是 `codex exec` 这类批量任务，
    // 它们的灯没地方显示，转发过去只会让浏览器不停响提示音。
    const terminal = await hookTerminal();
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
      hookState: process.env.HARE_HOOK_STATE,
      // 问人的 PreToolUse 状态是 done，不算心跳：它要转发给浏览器
      heartbeat: HEARTBEAT_EVENTS.has(hookEvent) && process.env.HARE_HOOK_STATE === 'running',
      sessionId,
      tmuxSession: terminal.tmuxSession,
      machineId: getMachineId(),
      cwd: process.env.HARE_CWD,
      // 等权限（permission_prompt）还是干完了等输入（idle_prompt）：灯都是绿的，像素小镇要区分
      notificationType: process.env.HARE_NOTIFICATION_TYPE || undefined,
      tmuxPane: terminal.pane,
      // 是哪一个会话实例：daemon 不用再为每个事件跑一次 `zmx list`
      session: { pid: terminal.pid, createdMs: terminal.createdMs, workerLaunchId: terminal.workerLaunchId },
      agent: process.env.HARE_AGENT || undefined,
      // Claude 被 Esc 打断时没有 hook，daemon 要从对话记录里认（lib/claude-interrupt.mts）
      transcriptPath: process.env.HARE_TRANSCRIPT || undefined,
      inboundMessageIds: process.env.HARE_INBOUND_IDS ? process.env.HARE_INBOUND_IDS.split(',') : undefined,
      lastAssistantMessage: process.env.HARE_LAST_MESSAGE || undefined,
      timestamp,
    }));
    fs.renameSync(tmpFile, evtFile);   // 原子落盘：daemon 轮询不会读到写了一半的文件
  } catch { /* 后台进程，任何错误都吞掉 */ }
}

/** 祖先链上的进程，从近到远。要在 hook 退出前查：父进程（sh -c）随后就退出。这台机器没有 zmx 会话时不用查。 */
async function hookAncestors() {
  const dir = require('../lib/terminal/zmx-exec.mts').socketDirOrNull();
  if (!dir || !require('node:fs').existsSync(dir)) return [];
  const { ancestorsOf, processRows } = require('../lib/terminal/proc.mts');
  // ps 太慢或跑不起来时还能按环境变量认出会话，别丢了这条事件。Codex 和 agy 停下来等 hook，agy 最多等 10 秒
  const rows = await processRows({ timeout: 5000 }).catch(() => []);
  const names = new Map(rows.map(row => [row.pid, row.command]));
  return ancestorsOf(process.pid, rows).map(pid => ({ pid, command: names.get(pid) || '' }));
}

/** 祖先链在会话以内（zmx 会话进程以下）是不是嵌套的 agent。 */
function inNestedAgent(ancestors) {
  const chain = ancestors.map(row => row.command);
  const root = chain.indexOf('zmx');
  return isNestedAgent(root < 0 ? chain : chain.slice(0, root));
}

async function main() {
  // 在 hook 触发时取时间：异步 worker 落盘先后不固定，daemon 靠它丢弃迟到的旧事件。
  const firedAt = Date.now();
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  const agy = process.argv.includes('--agy');
  // agy 严格按 JSON 解析 hook 的 stdout，空输出会记一条错误；其余几家的 stdout 必须保持干净
  if (agy) process.stdout.write('{}');
  let data = {};
  try { data = JSON.parse(input); } catch { return; }
  if (agy) {
    data = fromAgy(data);
    if (!data) return;
  }

  const hookEvent = data.hook_event_name || '';
  const hookState = data.hare_state || hookStateFor(hookEvent, data);
  // SessionStart（含 --resume）在第一轮输入前登记对话。它没有工作状态，子代理也不登记。
  if (!hookState && (hookEvent !== 'SessionStart' || data.agent_id)) return;

  const agent = process.argv.includes('--codex') ? 'codex' : agentFor(data, process.env, process.argv);
  const ancestors = await hookAncestors();
  if (ancestors.length && inNestedAgent(ancestors)) return;
  const child = spawn(process.execPath, [__filename, '--worker'], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      // Codex can filter terminal environment variables. Capture ancestry before detaching.
      HARE_HOOK_ANCESTORS: ancestors.map(row => row.pid).join(','),
      HARE_HOOK_EVENT: hookEvent,
      HARE_HOOK_STATE: hookState || '',
      HARE_HOOK_TS: String(firedAt),
      HARE_SESSION_ID: data.session_id || '',
      HARE_CWD: data.cwd || '',
      HARE_NOTIFICATION_TYPE: notificationTypeFor(hookEvent, data),
      HARE_AGENT: agent,
      HARE_TRANSCRIPT: agent === 'claude' ? data.transcript_path : '',
      HARE_INBOUND_IDS: hookEvent === 'UserPromptSubmit' ? inboundMessageIds(data.prompt).join(',') : '',
      HARE_LAST_MESSAGE: hookEvent === 'Stop' && typeof data.last_assistant_message === 'string'
        ? data.last_assistant_message.slice(0, LAST_MESSAGE_MAX) : '',
    },
  });
  child.unref();
}

module.exports = { hookStateFor, notificationTypeFor, inboundMessageIds, agentFor, fromAgy, isNestedAgent };

if (require.main === module) {
  if (process.argv.includes('--worker')) void runWorker();
  else main().catch(() => {});
}
