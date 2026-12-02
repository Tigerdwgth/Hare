import fs from 'node:fs';
import bindings from '../agent-bindings.js';
import tmuxExec from '../tmux-exec.js';
import protocol from '../messaging/protocol.js';
import * as zx from './zmx-exec.mts';
import * as zmx from './zmx-backend.mts';
import { inspectTmuxSession } from './tmux-migration-plan.mts';
import { migrateSession } from './migrate-to-zmx.mts';

interface Context {
  ledger: ReturnType<typeof bindings.createBindingLedger>;
  templates: Record<string, string>;
  hookInfo: Parameters<typeof inspectTmuxSession>[1]['hookInfo'];
  drain(): void;
  committed(event: Awaited<ReturnType<typeof migrateSession>>): void;
}

function tmuxNames(): string[] {
  const r = tmuxExec.spawnTmuxSync(['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' });
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT') return [];
  if (r.error) throw r.error;
  if (r.status === 0) return String(r.stdout).trimEnd().split('\n');
  if (/no server running|no such file or directory/i.test(String(r.stderr))) return [];
  throw new protocol.MessagingError('tmux_list_failed', String(r.stderr).trim());
}

export async function runMigrations({ dryRun, session }: { dryRun: boolean; session?: string }, ctx: Context) {
  const from = new Set(tmuxNames());
  // A read-only plan must also work on a machine which has never used zmx.
  const target = fs.existsSync(zx.socketDir()) ? zmx.list() : [];
  const names = session === undefined ? new Set([...from, ...target.map(s => s.name)]) : [session];
  const sessions = [];
  const inspect = (name: string) => {
    ctx.drain();
    return inspectTmuxSession(name, ctx);
  };
  for (const name of names) {
    const id = protocol.tmuxNameToSessionId(name);
    const existing = target.find(t => protocol.tmuxNameToSessionId(t.name) === id);
    if (!from.has(name)) {
      sessions.push(existing?.name === name ? { name, status: 'skipped', code: 'already_zmx', reason: '会话已在 zmx' }
        : { name, status: 'failed', code: 'session_not_found', reason: '找不到指定会话' });
      continue;
    }
    try {
      const plan = await inspect(name);
      const { name: _, source: _identity, action, ...details } = plan;
      const result = { name, ...details };
      if (action === 'skip') sessions.push({ ...result, status: 'skipped' });
      else if (existing || ctx.ledger.get(name, 'zmx') || [...from].some(n => n !== name && protocol.tmuxNameToSessionId(n) === id)) {
        sessions.push({ ...result, status: 'skipped', code: 'name_conflict', reason: '同一面板名称已有另一个会话或绑定' });
      } else if (dryRun) sessions.push({ ...result, status: 'planned' });
      else {
        const evt = await migrateSession(plan, { ledger: ctx.ledger, templates: ctx.templates, sourceNow: () => inspect(name) });
        ctx.committed(evt);
        sessions.push({ ...result, status: 'migrated' });
      }
    } catch (err) {
      const error = err as Error & { code?: string };
      // The cutover inspection uses the same skip codes as the initial plan.
      const status = error.code?.startsWith('HARE_MIGRATION_') ? 'skipped' : 'failed';
      sessions.push({ name, status, code: error.code || 'migration_failed', reason: error.message });
    }
  }
  return { sessions };
}
