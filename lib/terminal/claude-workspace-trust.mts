import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import bindings from '../agent-bindings.js';
import * as zmx from './zmx-backend.mts';
import { spawnZmxSync } from './zmx-exec.mts';
import { ancestorsOf, foregroundOf, isShellName, processRows } from './proc.mts';
import { agentRoot } from './conversation-record.mts';
import { processArgvs, processEnvironment } from './process-argv.mts';

/** Inspect the visible selection dialog only. A resumed turn can quote the same text. */
export function workspaceTrustDialog(screen: string): { directory?: string } | undefined {
  const lines = stripVTControlCharacters(screen).split('\n').map(row => row.trim()).filter(Boolean);
  if (lines.at(-1) !== 'Enter to confirm · Esc to cancel') return;
  const choices = lines.slice(-3, -1);
  if (choices.filter(row => row.startsWith('❯ ')).length !== 1 ||
      choices.map(row => row.replace(/^(?:❯ )?(?:[12]\. )?/u, '')).sort().join('\n') !== 'No, exit\nYes, I trust this folder') return;
  const heading = lines.indexOf('Accessing workspace:');
  if (heading < 0) return;
  return { directory: lines[heading + 1] };
}

function claudeArgs(command: string, argv: string[]): string[] | undefined {
  let args: string[];
  if (command === 'claude') {
    args = argv.slice(1);
  } else if (command === 'node' || command === 'bun') {
    const script = argv[1];
    if (!script || !path.isAbsolute(script) || !['cli', 'claude'].includes(path.basename(script).replace(/\.js$/, ''))) return;
    if (!fs.realpathSync(script).includes('/@anthropic-ai/claude-code/')) return;
    args = argv.slice(2);
  } else return;
  if (!args.some(arg => ['--print', '-p', '--sdk-url', 'remote-control'].includes(arg))) return args;
}

function foregroundProcesses(root: number) {
  const group = foregroundOf([root]).get(root)?.tpgid;
  const rows = processRows();
  const parents = new Map(rows.map(row => [row.pid, row.ppid]));
  const candidates = rows.filter(row => row.pgid === group && ancestorsOf(row.pid, parents).includes(root));
  const argvs = processArgvs(candidates.map(row => row.pid));
  return candidates.flatMap(row => {
    const argv = argvs.get(row.pid);
    return argv ? [{ row, argv, args: claudeArgs(row.command, argv) }] : [];
  });
}

function registeredConversation(pid: number): string | undefined {
  const root = agentRoot('claude', processEnvironment(pid));
  try {
    const record = JSON.parse(fs.readFileSync(path.join(root, 'sessions', pid + '.json'), 'utf8'));
    if (record.pid === pid && bindings.isValidConversationId(record.sessionId)) return record.sessionId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function unverified(reason: string) {
  return Object.assign(new Error(reason), { code: 'HARE_CLAUDE_RESTORE_UNVERIFIED' });
}

function trustRequired(directory?: string) {
  const where = directory ? ' (' + directory + ')' : '';
  return Object.assign(new Error('Claude 正等待本次启动的工作目录信任决定 / Claude requires a workspace trust decision for this launch' + where),
    { code: 'HARE_CLAUDE_TRUST_REQUIRED' });
}

function currentClaudeScreen(pane: string): string {
  const r = spawnZmxSync(['history', '--screen', zmx.realOfPane(pane)]);
  if (r.error || r.status !== 0) throw unverified('读取恢复窗格失败 / Cannot read the restore pane: ' + (r.error?.message || String(r.stderr).trim()));
  return String(r.stdout);
}

/** A foreground process alone does not establish that Claude passed its startup dialogs. */
export async function waitForClaudeRestore({ paneId, rootPid, conversationId, existing = false }: {
  paneId: string; rootPid: number; conversationId: string; existing?: boolean;
}) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const screen = currentClaudeScreen(paneId);
    const dialog = workspaceTrustDialog(screen);
    if (existing && !dialog) return;
    const processes = foregroundProcesses(rootPid);
    const claude = processes.find(process => process.args);
    if (claude?.args) {
      const hasOperand = claude.args.some((arg, i, args) =>
        ['--resume', '-r'].some(flag => (arg === flag && args[i + 1] === conversationId) || arg === flag + '=' + conversationId));
      if (dialog && hasOperand) throw trustRequired(dialog.directory);
      // Registration can precede the first paint. Require the conversation composer as well.
      if (dialog || /^─+[^\n]*\n❯[ \u00a0][^\n]*\n─+/mu.test(screen)) {
        const registration = registeredConversation(claude.row.pid);
        if (registration === conversationId || (!registration && hasOperand)) {
          if (dialog) throw trustRequired(dialog.directory);
          return;
        }
      }
    } else if (processes.some(({row, argv}) => !isShellName(row.command) && argv.includes(conversationId))) {
      // Custom resume commands may run a different interactive client.
      return;
    }
    if (existing) return;
    if (Date.now() >= deadline) throw unverified('未核实 Claude 已进入恢复对话 / Could not verify that Claude entered the restored conversation');
    await delay(150);
  }
}
