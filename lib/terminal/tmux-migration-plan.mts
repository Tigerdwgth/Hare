import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { createZstdDecompress } from 'node:zlib';
import bindings from '../agent-bindings.js';
import agents from '../migration/agents.js';
import tmux from '../tmux-exec.js';
import { ancestorsOf, cwdOf, foregroundOf, isShellName, processRows } from './proc.mts';
import { migrationEnvironment, processArgvs } from './process-argv.mts';
import { codexPositionals } from './codex-launch.mts';
import { migrationPrompt } from './migration-prompt.mts';

type Agent = 'claude' | 'codex' | 'opencode';
type Row = ReturnType<typeof processRows>[number];

export interface Source {
  serverPid: number;
  sessionId: string;
  paneId: string;
  paneIndex: string;
  panePid: number;
  foregroundPid: number;
  cwd: string;
}

export interface MigrationPlan {
  name: string;
  action: 'migrate' | 'skip';
  kind: 'shell' | 'agent' | 'layout' | 'other';
  code?: string;
  reason?: string;
  source?: Source;
  command?: string;
  agent?: Agent;
  conversationId?: string;
  sources?: string[];
}

interface Context {
  ledger: Pick<ReturnType<typeof bindings.createBindingLedger>, 'get'>;
  hookInfo(key: string): { phase: string; pane?: string | null; agent?: string | null; timestamp: number } | null;
}

function skip(plan: MigrationPlan, code: string, reason: string): MigrationPlan {
  return { ...plan, action: 'skip', code: 'HARE_MIGRATION_' + code, reason };
}

// Match the executable or a known npm launcher, never a word in an editor,
// training job or shell's command line. Agent CLI service modes stay in tmux.
export function migrationAgentClient(row: Row, argv: string[]): { agent: Agent; args: string[] } | null {
  let name = row.command;
  let args = argv.slice(1);
  if (name === 'node' || name === 'bun') {
    const script = argv[1];
    if (!script) return null;
    name = path.basename(script).replace(/\.js$/, '');
    if (name === 'cli' && script.includes('/@anthropic-ai/claude-code/')) name = 'claude';
    args = argv.slice(2);
  }
  if (name === 'codex') {
    if (['app-server', 'exec-server', 'remote-control', 'exec', 'e', 'mcp', 'mcp-server'].includes(codexPositionals(args)[0])) return null;
  } else if (name === 'claude') {
    if (args.some(a => ['--print', '-p', '--sdk-url', 'remote-control'].includes(a))) return null;
  } else if (name === 'opencode') {
    if (args.some(a => ['serve', 'web', 'acp', 'run', 'attach'].includes(a))) return null;
  } else return null;
  return { agent: name, args };
}

function argumentId(agent: Agent, args: string[]): string | undefined {
  if (agent === 'codex') {
    const [verb, id] = codexPositionals(args);
    return verb === 'resume' && !args.includes('--last') ? id : undefined;
  }
  const flags = agent === 'claude' ? ['--resume', '-r', '--session-id'] : ['--session', '-s'];
  for (const [index, token] of args.entries()) {
    if (flags.includes(token)) return args[index + 1];
    for (const flag of flags) if (token.startsWith(flag + '=')) return token.slice(flag.length + 1);
  }
}

function readClaudeRegistration(root: string, pid: number): { id: string; status: unknown } | undefined {
  const file = path.join(root, 'sessions', pid + '.json');
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record.pid === pid && bindings.isValidConversationId(record.sessionId)) {
      return { id: record.sessionId, status: record.status };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function openFiles(pid: number): string[] {
  if (process.platform === 'darwin') {
    const lines = execFileSync('/usr/sbin/lsof', ['-nP', '-p', String(pid), '-Fn'], { encoding: 'utf8' });
    return lines.split('\n').filter(l => l.startsWith('n/')).map(l => l.slice(1));
  }
  const dir = `/proc/${pid}/fd`;
  const files = new Set<string>();
  for (const fd of fs.readdirSync(dir)) {
    try { files.add(fs.readlinkSync(path.join(dir, fd))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return [...files];
}

async function* records(file: string): AsyncGenerator<Record<string, any>> {
  const input = fs.createReadStream(file);
  const stream = file.endsWith('.zst') ? input.pipe(createZstdDecompress()) : input;
  if (stream !== input) input.on('error', err => stream.destroy(err));
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) if (line.trim()) yield JSON.parse(line);
  } finally { lines.close(); stream.destroy(); input.destroy(); }
}

function transcripts(agent: 'claude' | 'codex', id: string, root: string): string[] {
  return agent === 'claude' ? agents.findClaudeTranscripts(id, root) : agents.findCodexRollouts(id, root);
}

/** Read the agent's own turn state, including packed rollouts, without retaining conversation text. */
async function storedConversation(agent: Agent, id: string, root: string,
  claudeActivity?: { startedAt: number; idleAt: number }): Promise<'missing' | 'present' | 'busy' | 'unknown'> {
  if (agent === 'opencode') {
    if (!fs.existsSync(root)) return 'missing';
    const db = new DatabaseSync(root, { readOnly: true });
    try {
      if (!db.prepare('SELECT id FROM session WHERE id = ?').get(id)) return 'missing';
      const last = db.prepare('SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1').get(id);
      if (last) {
        const msg = JSON.parse(String(last.data));
        if (msg.role === 'user' || (msg.role === 'assistant' && !msg.error &&
            (!msg.time.completed || msg.finish === 'tool-calls'))) return 'busy';
      }
      return 'present';
    } finally { db.close(); }
  }
  const paths = transcripts(agent, id, root);
  if (paths.length !== 1) return 'missing';
  let state: 'missing' | 'present' | 'busy' | 'unknown' = 'missing';
  for await (const row of records(paths[0])) {
    if (agent === 'claude') {
      if (row.sessionId !== id) continue;
      if (!claudeActivity) return 'present';
      if (state === 'missing') state = claudeActivity.idleAt ? 'present' : 'unknown';
      const at = Date.parse(row.timestamp);
      if (row.isSidechain || row.isMeta || !(at >= claudeActivity.startedAt && at > claudeActivity.idleAt)) continue;
      // An unanswered prompt or tool use is evidence of outstanding work.
      // A saved reply alone cannot establish that this live process is idle.
      if (row.type === 'user' && row.message?.role === 'user') state = 'busy';
      if (row.type === 'assistant' && row.message?.role === 'assistant') {
        state = row.message.stop_reason === 'end_turn' ? 'unknown' : 'busy';
      }
      if (row.type === 'system' && row.subtype === 'turn_duration') state = 'unknown';
    } else if (state === 'missing') {
      if (row.type !== 'session_meta' || row.payload?.id !== id) return 'missing';
      state = 'present';
    } else if (row.type === 'event_msg') {
      if (['task_started', 'turn_started'].includes(row.payload.type)) state = 'busy';
      if (['task_complete', 'turn_complete', 'turn_aborted'].includes(row.payload.type)) state = 'present';
    }
  }
  return state;
}

function agentRoot(agent: Agent, env: NodeJS.ProcessEnv): string {
  const home = env.HOME || os.homedir();
  if (agent === 'claude') return env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  if (agent === 'codex') return env.CODEX_HOME || path.join(home, '.codex');
  return env.OPENCODE_DB || path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode', 'opencode.db');
}

/** User-visible text only. Kept in daemon memory while proving the resumed TUI rendered this conversation. */
export async function readMigrationHistory(agent: Agent, id: string, env: NodeJS.ProcessEnv): Promise<{ user: string[]; assistant: string[] }> {
  const turns = { user: [] as string[], assistant: [] as string[] };
  const root = agentRoot(agent, env);
  if (agent === 'opencode') {
    const db = new DatabaseSync(root, { readOnly: true });
    try {
      const rows = db.prepare(`SELECT json_extract(m.data, '$.role') AS role, json_extract(p.data, '$.text') AS text
        FROM message m JOIN part p ON p.message_id = m.id
        WHERE m.session_id = ? AND json_extract(p.data, '$.type') = 'text' ORDER BY p.id`).iterate(id);
      for (const row of rows) if ((row.role === 'user' || row.role === 'assistant') && typeof row.text === 'string') turns[row.role].push(row.text);
    } finally { db.close(); }
    return turns;
  }
  const files = transcripts(agent, id, root);
  if (files.length !== 1) throw new Error('Conversation record changed during migration');
  for await (const record of records(files[0])) {
    const msg = agent === 'claude' ? record.message : record.type === 'response_item' && record.payload;
    if (!msg || record.isMeta || (msg.role !== 'user' && msg.role !== 'assistant')) continue;
    const role: 'user' | 'assistant' = msg.role;
    if (typeof msg.content === 'string') turns[role].push(msg.content);
    else if (Array.isArray(msg.content)) for (const part of msg.content) {
      if (['text', 'input_text', 'output_text'].includes(part.type) && typeof part.text === 'string') turns[role].push(part.text);
    }
  }
  return turns;
}

async function inspectAgent(plan: MigrationPlan, source: Source, agent: Agent, args: string[], ctx: Context): Promise<MigrationPlan> {
  const hook = ctx.hookInfo(plan.name);
  if (hook && (!hook.pane || hook.pane === source.paneId) && (hook.phase === 'running' || hook.phase === 'waiting')) {
    return skip(plan, 'BUSY', '忙，稍后重跑 / Agent busy, rerun later');
  }
  const evidence = new Map<string, string>();
  const entry = ctx.ledger.get(plan.name, 'tmux');
  const start = execFileSync('ps', ['-o', 'lstart=', '-p', String(source.foregroundPid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  const startedAt = Date.parse(start.trim());
  // PID/creation fields bind ledger evidence to this instance of tmux.
  if (entry && !entry.endedAt && !entry.migratedTo && entry.agent === agent &&
      entry.tmuxPane === source.paneId && entry.serverPid === source.serverPid && bindings.isValidConversationId(entry.conversationId)) {
    if (entry.seenAt >= startedAt) evidence.set('daemon ledger', entry.conversationId);
  }
  const argId = argumentId(agent, args);
  if (argId && bindings.isValidConversationId(argId)) evidence.set('foreground argv', argId);
  const root = agentRoot(agent, migrationEnvironment(source.foregroundPid));
  let claudeIdle = false;
  if (agent === 'claude') {
    const registered = readClaudeRegistration(root, source.foregroundPid);
    if (registered) {
      evidence.set('Claude PID registration', registered.id);
      if (registered.status === 'busy' || registered.status === 'waiting') return skip({ ...plan, conversationId: registered.id, sources: ['Claude PID registration'] },
        'BUSY', 'Claude 进程登记为工作中或等待输入 / Claude reports a running turn or a pending interaction');
      claudeIdle = registered.status === 'idle';
    }
  } else if (agent === 'codex') {
    for (const file of openFiles(source.foregroundPid)) {
      if (!file.startsWith(path.join(root, 'sessions') + path.sep)) continue;
      const match = /^rollout-.*-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl$/i.exec(path.basename(file));
      if (match) evidence.set(`open rollout ${match[1]}`, match[1]);
    }
  }
  const ids = new Set(evidence.values());
  if (ids.size !== 1) return skip(plan, 'IDENTITY', ids.size
    ? '对话 ID 证据冲突 / Conflicting conversation IDs'
    : '无法核实当前对话 ID / Current conversation ID is unknown');
  const [id] = ids;
  const sources = [...evidence.keys()];
  const identified = { ...plan, conversationId: id, sources };
  const conversationHook = ctx.hookInfo(id);
  const idleAt = conversationHook?.phase === 'idle' && conversationHook.pane === source.paneId &&
    conversationHook.agent === agent && conversationHook.timestamp >= startedAt && evidence.has('daemon ledger')
    ? conversationHook.timestamp : 0;
  const record = await storedConversation(agent, id, root, agent === 'claude' && !claudeIdle ? { startedAt, idleAt } : undefined);
  if (record === 'missing') return skip(identified, 'RECORD', '未找到唯一匹配的对话记录 / No unique matching conversation record');
  sources.push(agent + ' session record');
  if (record === 'busy') return skip(identified, 'BUSY', '对话记录显示回合未完成 / The session record shows an unfinished turn');
  const prompt = migrationPrompt(source.paneId, agent);
  if (prompt === 'workspace-trust') return skip(identified, 'BUSY', 'Claude 正等待你在原窗格选择是否信任工作目录 / Claude is waiting for a workspace trust decision in the source pane');
  if (prompt === 'interruptible') return skip(identified, 'BUSY', 'Claude 显示当前回合仍可中断 / Claude shows an interruptible turn in the source pane');
  if (record === 'unknown') return skip(identified, 'ACTIVITY_UNKNOWN', '无法核实当前进程空闲 / Cannot verify that the source agent is idle');
  if (prompt === 'draft') return skip(identified, 'DRAFT', '输入框有未发送的草稿，请处理后重跑 / Unsent draft in the source pane');
  if (prompt === 'unknown') return skip(identified, 'PROMPT_UNKNOWN', '无法核实输入框为空，保留原窗格 / Cannot verify an empty source prompt');
  return identified;
}

export async function inspectTmuxSession(name: string, ctx: Context): Promise<MigrationPlan> {
  const item: MigrationPlan = { name, kind: 'other', action: 'migrate' };
  const format = '#{pid}\t#{session_id}\t#{pane_id}\t#{pane_pid}\t#{pane_dead}\t#{window_linked}\t#{window_index}.#{pane_index}';
  const { stdout } = await tmux.execTmux(['list-panes', '-s', '-t', '=' + name + ':', '-F', format]);
  const panes: string[] = stdout.trimEnd().split('\n');
  const [server, sessionId, paneId, pane, dead, shared, paneIndex] = panes[0].split('\t');
  if (panes.length > 1 || shared === '1') return skip({ ...item, kind: 'layout' }, 'LAYOUT', '多个窗口、窗格或共享窗口 / Multiple or linked windows or panes');
  const panePid = Number(pane);
  if (dead === '1') return skip(item, 'PROCESS', '窗格已退出 / Pane has exited');
  const group = foregroundOf([panePid]).get(panePid);
  if (!group || group.tpgid <= 0) return skip(item, 'PROCESS', '无法识别前台进程 / No terminal foreground process');
  const rows = processRows();
  const parents = new Map(rows.map(row => [row.pid, row.ppid]));
  const tree = rows.filter(row => ancestorsOf(row.pid, parents).includes(panePid));
  if (!tree.some(row => row.pid === panePid) || !tree.some(row => row.pid === group.tpgid)) {
    return skip(item, 'PROCESS', '进程已变化 / Foreground process changed');
  }
  const foreground = tree.filter(row => row.pgid === group.tpgid);
  const argvs = processArgvs(foreground.map(row => row.pid));
  const clients = foreground.flatMap(row => {
    const argv = argvs.get(row.pid);
    const match = argv && migrationAgentClient(row, argv);
    return match ? [{ row, ...match }] : [];
  });
  // The npm launcher can parent the native binary. Only the primary client
  // and its own children may disappear. This also protects background jobs.
  const agent = clients.find(c => !clients.some(other => other !== c && ancestorsOf(other.row.ppid, parents).includes(c.row.pid)));
  const row = agent ? agent.row : foreground.find(r => r.pid === group.tpgid)!;
  const chain = ancestorsOf(row.pid, parents);
  const other = tree.find(r => {
    if (r.pid === row.pid) return false;
    if (agent && ancestorsOf(r.pid, parents).includes(row.pid)) return false;
    if (!chain.includes(r.pid)) return true;
    return !isShellName(r.command) && !clients.some(c => c.row.pid === r.pid && c.agent === agent?.agent);
  });
  if (other) return skip({ ...item, command: other.command }, 'PROCESS', `独立进程 / Separate process: ${other.command} (PID ${other.pid})`);
  if (!agent) {
    const argv = argvs.get(row.pid);
    const interactiveOption = (arg: string) => /^-[il]+$/.test(arg) ||
      ['--interactive', '--login', '--noprofile', '--norc', '--no-config'].includes(arg);
    if (!isShellName(row.command) || !argv || argv.slice(1).some(a => !interactiveOption(a))) {
      return skip({ ...item, command: row.command }, 'PROCESS', `其他前台进程 / Other foreground process: ${row.command}`);
    }
  }
  const cwd = cwdOf([row.pid]).get(row.pid);
  if (!cwd) return skip(item, 'CWD', '无法读取原目录 / Cannot read working directory');
  const source = { serverPid: Number(server), sessionId, paneId, paneIndex, panePid, foregroundPid: row.pid, cwd };
  if (!agent) return { ...item, kind: 'shell', command: row.command, source };
  return inspectAgent({ ...item, kind: 'agent', agent: agent.agent, command: agent.agent, source }, source, agent.agent, agent.args, ctx);
}
