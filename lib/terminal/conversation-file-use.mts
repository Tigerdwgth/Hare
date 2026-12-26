import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { processArgvs } from './process-argv.mts';

type Visit = (pid: number, file: string) => void;
export interface ConversationUse { confirmed: boolean; reason: string }

async function visitDarwinFiles(visit: Visit): Promise<void> {
  // Omit mappings and cwd, which can dwarf the descriptor list on a desktop.
  // NUL fields preserve arbitrary paths. lsof adds LF after each record.
  const child = spawn('/usr/sbin/lsof', ['-nP', '-a', '-u', String(process.getuid!()), '-d', '^txt,^mem,^cwd,^rtd', '-F0pn'],
    { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, killSignal: 'SIGKILL' });
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', s => { diagnostic += s; });
  child.stdout.setEncoding('utf8');
  const closed = once(child, 'close');
  async function readFields(): Promise<void> {
    let tail = '';
    let pid = 0;
    for await (const chunk of child.stdout) {
      const fields = (tail + chunk).split('\0');
      tail = fields.pop()!;
      for (const raw of fields) {
        const field = raw.startsWith('\n') ? raw.slice(1) : raw;
        if (field.startsWith('p')) pid = Number(field.slice(1));
        else if (field.startsWith('n/') && pid !== process.pid) visit(pid, field.slice(1));
      }
    }
  }
  const [[code, signal]] = await Promise.all([closed, readFields()]);
  if (code !== 0) throw new Error(`lsof failed (${signal || code}): ${diagnostic.trim()}`);
}

// A CLI metadata query cannot own a conversation. Use the kernel's argument
// boundaries: a longer command or a prompt containing "--help" remains live.
export function agentMetadataQuery(argv: string[]): boolean {
  if (!argv.length) return false;
  const executable = path.basename(argv[0]);
  const script = ['node', 'bun'].includes(executable) && argv[1];
  const name = script ? path.basename(script).replace(/\.js$/, '') : executable;
  const args = argv.slice(script ? 2 : 1);
  return ['claude', 'codex', 'opencode', '.opencode'].includes(name) && args.length === 1 &&
    ['--version', '-V', '--help', '-h'].includes(args[0]);
}

function threadExited(pid: number, tid: string): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/task/${tid}/stat`, 'utf8');
    return ['Z', 'X'].includes(stat[stat.lastIndexOf(')') + 2]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

function processExited(pid: number): boolean {
  try {
    const tasks = fs.readdirSync(`/proc/${pid}/task`);
    return tasks.every(tid => threadExited(pid, tid));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

async function visitLinuxFiles(processes: Map<number, string>, visit: Visit): Promise<void> {
  for (const [pid, args] of processes) {
    const dir = `/proc/${pid}/fd`;
    try {
      for (const fd of fs.readdirSync(dir)) {
        try { visit(pid, fs.readlinkSync(path.join(dir, fd))); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      if (code !== 'EACCES' && code !== 'EPERM') throw error;
      // sshd, setuid helpers and processes changing credentials may deny
      // ptrace reads even to their login user. Inspect recognizable agents
      // conservatively without letting an unrelated protected job block startup.
      if (/^(?:\S*\/)?(?:\.?opencode|claude|codex)(?:\s|$)|^(?:\S*\/)?(?:node|bun|python[\d.]*)\s+\S*\/(?:codex|claude|opencode)(?:\.js)?(?:\s|$)/.test(args)) {
        const argv = (await processArgvs([pid])).get(pid);
        if (!argv || agentMetadataQuery(argv) || processExited(pid)) continue;
        // The kernel clears cmdline as the group leader exits. A short-lived
        // version probe can still have worker threads during this transition.
        if (!argv.length && agentMetadataQuery(args.split(/\s+/))) continue;
        throw new Error(`无法检查 agent 进程 ${pid} 正打开的文件`, { cause: error });
      }
    }
  }
}

const rollout = /\/rollout-[^/]+-([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\.jsonl$/i;
const lock = /\/thread-writer-locks\/([^/]+)\.lock$/;
const claude = /\/projects\/[^/]+\/([^/]+)\.jsonl$/;

function isOpenCode(argv: string[]): boolean {
  const executable = path.basename(argv[0]);
  if (['opencode', '.opencode'].includes(executable)) return true;
  return ['node', 'bun'].includes(executable) && !!argv[1] && path.basename(argv[1]) === 'opencode';
}

export async function addOpenConversationFiles(ids: ReadonlySet<string>, live: Map<string, ConversationUse>, processes: Map<number, string>, home: string): Promise<void> {
  const dbFile = process.env.OPENCODE_DB || path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode', 'opencode.db');
  const dbPath = fs.existsSync(dbFile) ? fs.realpathSync(dbFile) : undefined;
  const dbHolders = new Set<number>();
  const record: Visit = (pid, file) => {
    if (file === dbPath) dbHolders.add(pid);
    const match = rollout.exec(file) || lock.exec(file) || claude.exec(file);
    if (match && ids.has(match[1]) && !live.has(match[1])) {
      live.set(match[1], { confirmed: false, reason: `进程 ${pid} 打开了它的对话文件，暂不恢复` });
    }
  };
  if (process.platform === 'darwin') await visitDarwinFiles(record);
  else await visitLinuxFiles(processes, record);
  if (!dbPath) return;
  const holders = await processArgvs([...dbHolders]);
  for (const [pid, argv] of holders) {
    if (!isOpenCode(argv)) continue;
    // OpenCode may switch sessions after launch or serve multiple clients.
    // Its open SQLite handle establishes the store but doesn't identify a row.
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const exists = db.prepare('SELECT 1 FROM session WHERE id = ?');
      for (const id of ids) {
        if (!live.has(id) && exists.get(id)) live.set(id, { confirmed: false, reason: `无法排除正在使用此对话：OpenCode 进程 ${pid} 正打开包含它的会话库` });
      }
    } finally { db.close(); }
    break;
  }
}
