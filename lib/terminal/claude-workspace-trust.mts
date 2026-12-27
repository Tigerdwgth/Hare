import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import bindings from '../agent-bindings.js';
import * as zmx from './zmx-backend.mts';
import { ancestorsOf, foregroundGroup, isShellName, processRows } from './proc.mts';
import { agentRoot } from './conversation-record.mts';
import { processArgvs, processEnvironment } from './process-argv.mts';
import subprocess from '../migration/proc.js';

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

async function foregroundProcesses(root: number) {
  const rows = await processRows();
  const group = foregroundGroup(root, rows);
  const candidates = rows.filter(row => row.pgid === group && ancestorsOf(row.pid, rows).includes(root));
  const argvs = await processArgvs(candidates.map(row => row.pid));
  return candidates.flatMap(row => {
    const argv = argvs.get(row.pid);
    return argv ? [{ row, argv, args: claudeArgs(row.command, argv) }] : [];
  });
}

async function registeredConversation(pid: number): Promise<string | undefined> {
  const root = agentRoot('claude', await processEnvironment(pid));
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

async function currentClaudeScreen(pane: string): Promise<string> {
  try { return await zmx.screenText(pane); } catch (error) {
    throw unverified('读取恢复窗格失败 / Cannot read the restore pane: ' + (error as Error).message);
  }
}

interface RestoredPane { paneId: string; rootPid: number; conversationId: string; existing?: boolean }

/** One look at the pane: whether there is nothing left to wait for. Throws when Claude asks for a trust decision. */
async function restoreSettled({ paneId, rootPid, conversationId, existing = false }: RestoredPane): Promise<boolean> {
  const screen = await currentClaudeScreen(paneId);
  const dialog = workspaceTrustDialog(screen);
  if (existing && !dialog) return true;
  const processes = await foregroundProcesses(rootPid);
  const claude = processes.find(process => process.args);
  if (claude?.args) {
    const hasOperand = claude.args.some((arg, i, args) =>
      ['--resume', '-r'].some(flag => (arg === flag && args[i + 1] === conversationId) || arg === flag + '=' + conversationId));
    if (dialog && hasOperand) throw trustRequired(dialog.directory);
    // Registration can precede the first paint. Require the conversation composer as well.
    if (dialog || /^─+[^\n]*\n❯[ \u00a0][^\n]*\n─+/mu.test(screen)) {
      const registration = await registeredConversation(claude.row.pid);
      if (registration === conversationId || (!registration && hasOperand)) {
        if (dialog) throw trustRequired(dialog.directory);
        return true;
      }
    }
  } else if (processes.some(({row, argv}) => !isShellName(row.command) && argv.includes(conversationId))) {
    // Custom resume commands may run a different interactive client.
    return true;
  }
  return existing;
}

/** A foreground process alone does not establish that Claude passed its startup dialogs. */
export async function waitForClaudeRestore(pane: RestoredPane) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    // On a busy machine ps may not answer in time. That says nothing about Claude: look again.
    if ((await subprocess.ask(restoreSettled(pane))).answer) return;
    if (Date.now() >= deadline) throw unverified('未核实 Claude 已进入恢复对话 / Could not verify that Claude entered the restored conversation');
    await delay(150);
  }
}
