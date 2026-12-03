// Codex runs command hooks in its core process. With the shared app-server,
// that process and its environment belong to a different terminal client.
import path from 'node:path';
import fs from 'node:fs';
import { ancestorsOf, argsOf, foregroundOf, processRows } from './proc.mts';
import { codexPositionals } from './codex-launch.mts';
import { processArgvs } from './process-argv.mts';
import * as zmx from './zmx-backend.mts';
import { socketDirOrNull } from './zmx-exec.mts';
import type { SessionIdentity } from './identity.mts';

type PaneRoot = SessionIdentity & { pid: number };

function terminalRoots(): PaneRoot[] {
  const roots: PaneRoot[] = [];
  const dir = socketDirOrNull();
  if (dir && fs.existsSync(dir)) {
    for (const entry of zmx.list()) {
      roots.push({ pane: zmx.paneIdOf(entry.real), tmuxSession: entry.name, pid: entry.pid });
    }
  }
  return roots;
}

// Native binary or the official npm launcher (node .../codex.js).
function codexArgs(command: string, argv: string[]): string[] | null {
  if (command === 'codex') return argv.slice(1);
  if (command === 'node' && argv[1] && ['codex', 'codex.js'].includes(path.basename(argv[1]))) return argv.slice(2);
  return null;
}

export function codexSessionOfHook(sessionId: string, ancestors: number[]): SessionIdentity | null {
  const roots = terminalRoots();
  const byPid = new Map(roots.map(root => [root.pid, root]));
  const lines = argsOf(ancestors);
  for (const pid of ancestors) {
    const line = lines.get(pid);
    // ps flattens argument boundaries on Darwin. This check can only rule out
    // ancestry, never select a shared client. Selection below uses exact argv.
    if (line && /(?:^|[\s/])codex(?:\.js)?\s.*\bapp-server\b/.test(line)) break;
    const root = byPid.get(pid);
    if (root) return root;
  }

  // A shared server can serve several TUIs in the same directory. Only a live
  // client in the pane's foreground process group can claim a resume target.
  const rows = processRows();
  const parents = new Map(rows.map(row => [row.pid, row.ppid]));
  const groups = foregroundOf([...byPid.keys()]);
  const foreground = new Set([...groups.values()].map(group => group.tpgid));
  const candidates = rows.filter(row => foreground.has(row.pgid) && (row.command === 'codex' || row.command === 'node'));
  const argvs = processArgvs(candidates.map(row => row.pid));
  const matches = new Set<PaneRoot>();
  for (const row of candidates) {
    const argv = argvs.get(row.pid);
    if (!argv) continue;
    const args = codexArgs(row.command, argv);
    if (!args || args.includes('--last')) continue;
    const [subcommand, id] = codexPositionals(args);
    if (subcommand !== 'resume' || id !== sessionId) continue;
    const root = ancestorsOf(row.pid, parents).map(pid => byPid.get(pid)).find(Boolean);
    if (root && groups.get(root.pid)?.tpgid === row.pgid) matches.add(root);
  }
  return matches.size === 1 ? [...matches][0] as PaneRoot : null;
}
