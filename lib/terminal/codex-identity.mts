// Codex runs command hooks in its core process. With the shared app-server,
// that process and its environment belong to a different terminal client.
import path from 'node:path';
import fs from 'node:fs';
import { ancestorsOf, argsOf, foregroundGroup, processRows } from './proc.mts';
import { codexPositionals } from './codex-launch.mts';
import { processArgvs } from './process-argv.mts';
import * as zmx from './zmx-backend.mts';
import { socketDirOrNull } from './zmx-exec.mts';
import { identityOf } from './identity.mts';
import type { HookSession } from './identity.mts';

async function terminalRoots(): Promise<HookSession[]> {
  const dir = socketDirOrNull();
  return dir && fs.existsSync(dir) ? (await zmx.list()).map(identityOf) : [];
}

// Native binary or the official npm launcher (node .../codex.js).
function codexArgs(command: string, argv: string[]): string[] | null {
  if (command === 'codex') return argv.slice(1);
  if (command === 'node' && argv[1] && ['codex', 'codex.js'].includes(path.basename(argv[1]))) return argv.slice(2);
  return null;
}

export async function codexSessionOfHook(sessionId: string, ancestors: number[]): Promise<HookSession | null> {
  const roots = await terminalRoots();
  const byPid = new Map(roots.map(root => [root.pid, root]));
  const lines = await argsOf(ancestors);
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
  const rows = await processRows();
  const groups = new Map(roots.map(root => [root, foregroundGroup(root.pid, rows)]));
  const foreground = new Set(groups.values());
  const candidates = rows.filter(row => foreground.has(row.pgid) && (row.command === 'codex' || row.command === 'node'));
  const argvs = await processArgvs(candidates.map(row => row.pid));
  const matches = new Set<HookSession>();
  for (const row of candidates) {
    const argv = argvs.get(row.pid);
    if (!argv) continue;
    const args = codexArgs(row.command, argv);
    if (!args || args.includes('--last')) continue;
    const [subcommand, id] = codexPositionals(args);
    if (subcommand !== 'resume' || id !== sessionId) continue;
    const root = ancestorsOf(row.pid, rows).map(pid => byPid.get(pid)).find(Boolean);
    if (root && groups.get(root) === row.pgid) matches.add(root);
  }
  return matches.size === 1 ? [...matches][0] as HookSession : null;
}
