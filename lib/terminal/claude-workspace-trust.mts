import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import tmux from '../tmux-exec.js';
import * as zmx from './zmx-backend.mts';
import { spawnZmxSync } from './zmx-exec.mts';
import { isShellName } from './proc.mts';
import { foregroundProcesses, readClaudeRegistration } from './tmux-migration-plan.mts';
import { workspaceTrustDialog } from './migration-prompt.mts';
import { agentRoot } from './conversation-record.mts';
import { migrationEnvironment } from './process-argv.mts';

function unverified(reason: string) {
  return Object.assign(new Error(reason), { code: 'HARE_CLAUDE_RESTORE_UNVERIFIED' });
}

export function trustRequired(directory?: string, detail = '') {
  const where = directory ? ' (' + directory + ')' : '';
  return Object.assign(new Error('Claude 正等待本次启动的工作目录信任决定 / Claude requires a workspace trust decision for this launch' + where + detail),
    { code: 'HARE_CLAUDE_TRUST_REQUIRED' });
}

export function currentClaudeScreen(pane: string): string {
  const r = zmx.isPane(pane) ? spawnZmxSync(['history', '--screen', zmx.realOfPane(pane)])
    : tmux.spawnTmuxSync(['capture-pane', '-p', '-t', pane], { encoding: 'utf8' });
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
    const claude = processes.find(({ client, row, argv }) => {
      if (client?.agent !== 'claude') return false;
      if (row.command !== 'node' && row.command !== 'bun') return true;
      return path.isAbsolute(argv[1]) && fs.realpathSync(argv[1]).includes('/@anthropic-ai/claude-code/');
    });
    if (claude) {
      const hasOperand = claude.client!.args.some((arg, i, args) =>
        ['--resume', '-r'].some(flag => (arg === flag && args[i + 1] === conversationId) || arg === flag + '=' + conversationId));
      if (dialog && hasOperand) throw trustRequired(dialog.directory);
      // Registration can precede the first paint. Require the conversation composer as well.
      if (dialog || /^─+[^\n]*\n❯[ \u00a0][^\n]*\n─+/mu.test(screen)) {
        const root = agentRoot('claude', migrationEnvironment(claude.row.pid));
        const registration = readClaudeRegistration(root, claude.row.pid);
        if (registration?.id === conversationId || (!registration && hasOperand)) {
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
