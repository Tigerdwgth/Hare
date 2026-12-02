// The local daemon is the only writer of both the migration journal and the
// binding ledger. The original tmux pane remains authoritative until cutover.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import agentRestore from '../agent-restore.js';
import bindings from '../agent-bindings.js';
import atomic from '../atomic-file.js';
import paths from '../paths.js';
import tmuxExec from '../tmux-exec.js';
import * as terminal from './index.mts';
import * as zx from './zmx-exec.mts';
import * as proc from './proc.mts';
import { migrationEnvironment } from './process-argv.mts';
import { foregroundClients, readMigrationHistory } from './tmux-migration-plan.mts';
import type { MigrationPlan } from './tmux-migration-plan.mts';
import { codexPositionals } from './codex-launch.mts';
import { currentClaudeScreen, trustRequired } from './claude-workspace-trust.mts';
import {
  captureMigrationPrompt, classifyMigrationPrompt, claudeComposerRows, claudeFooterRow,
  CODEX_EMPTY_LINE, OPENCODE_EMPTY_LINE, workspaceTrustDialog,
} from './migration-prompt.mts';

type Ledger = ReturnType<typeof bindings.createBindingLedger>;
type Source = NonNullable<MigrationPlan['source']>;
type Agent = 'claude' | 'codex' | 'opencode';
type Hook = {
  tmuxSession: string; tmuxPane: string; sessionId: string; agent: string;
  hookEvent: string; timestamp: number; hookState?: string; cwd?: string; localMigrationId?: string; startSource?: string;
  migrationAncestors?: number[];
};
type Binding = NonNullable<ReturnType<Ledger['get']>>;
type Journal = {
  name: string; id: string; real: string; source: Source; startedAt: number;
  previous: Binding | null; prepared: boolean;
};
type Stage = { last?: Hook; resumed?: Hook; error?: Error; id: string; generation: string; agent: string; name: string; startedAt: number };
const stages = new Map<string, Stage>();
const journalFile = () => path.join(paths.getBaseDir(), 'tmux-zmx-migration.json');
const save = (j: Journal) => atomic.writeFileAtomic(journalFile(), JSON.stringify(j));
const failure = (code: string, message: string) => Object.assign(new Error(message), { code });
const label = (j: Journal) => `hare.migration=${j.id}`;

/** Staging hooks must never erase a source binding or clear its busy flag.
 * The creation receipt distinguishes delayed hooks from an earlier attempt. */
export function observeMigrationHook(evt: Hook, ledger?: Ledger): boolean {
  const stage = stages.get(evt.tmuxPane);
  if (stage) {
    if (evt.timestamp >= stage.startedAt && (!evt.localMigrationId || evt.localMigrationId === stage.generation)) {
      if (evt.tmuxSession !== stage.name || evt.agent !== stage.agent || evt.sessionId !== stage.id || evt.hookEvent === 'SessionEnd') {
        stage.error = failure('zmx_resume_mismatch', '目标 agent 没有接回原对话 / The target agent did not resume the original conversation');
      } else {
        if (evt.agent === 'claude' && evt.hookEvent === 'SessionStart') {
          if (evt.startSource === 'resume') stage.resumed = evt;
          else stage.error = failure('zmx_resume_mismatch', 'Claude did not report resuming the saved conversation');
        }
        if (!stage.last || stage.last.timestamp <= evt.timestamp) stage.last = evt;
      }
    }
    return true;
  }
  if (evt.localMigrationId && terminal.zmx.isPane(evt.tmuxPane) &&
      ledger?.get(evt.tmuxSession, 'zmx')?.localMigrationId !== evt.localMigrationId) {
    return !terminal.zmx.labelsApplied(terminal.zmx.realOfPane(evt.tmuxPane), ['hare.migration=' + evt.localMigrationId]);
  }
  const old = ledger?.get(evt.tmuxSession, 'zmx')?.resurrectPane;
  return !!old && old.paneId === evt.tmuxPane && !terminal.tmux.paneLocation(evt.tmuxPane);
}

function tmux(args: string[]) {
  return tmuxExec.spawnTmuxSync(args, { encoding: 'utf8' });
}

function sourceState(j: Journal): 'present' | 'replaced' | 'gone' {
  const r = tmux(['list-sessions', '-F', '#{pid} #{session_id}\t#{session_name}']);
  if (r.error) throw r.error;
  if (r.status !== 0) {
    if (/no server running|No such file or directory|Connection refused/.test(String(r.stderr))) return 'gone';
    throw failure('tmux_snapshot_failed', String(r.stderr).trim());
  }
  const lines = String(r.stdout).split('\n');
  const identity = `${j.source.serverPid} ${j.source.sessionId}\t`;
  if (lines.some(line => line.startsWith(identity))) return 'present';
  return lines.some(line => line.slice(line.indexOf('\t') + 1) === j.name) ? 'replaced' : 'gone';
}

function discardTarget(j: Journal) {
  if (!fs.existsSync(path.join(zx.socketDir(), j.real))) return;
  if (!terminal.zmx.labelsApplied(j.real, [label(j)])) {
    throw failure('zmx_migration_cleanup_failed', '目标 socket 身份未核实 / Cannot confirm ownership of the target socket');
  }
  const r = zx.spawnZmxSync(['kill', j.real]);
  if (r.status !== 0) throw failure('zmx_migration_cleanup_failed', r.stderr.trim());
  const deadline = Date.now() + 3000;
  while (fs.existsSync(path.join(zx.socketDir(), j.real))) {
    if (Date.now() >= deadline) throw failure('zmx_migration_cleanup_failed', '目标会话没有退出 / Target session is still present');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

function rollback(j: Journal, ledger: Ledger) {
  discardTarget(j);
  if (j.prepared) ledger.replaceMigrationBindings(j.name, j.previous, null);
  fs.unlinkSync(journalFile());
}

/** A crash before the exact tmux session disappears rolls back; after its
 * removal both the target and its new binding have already been verified. */
export function recoverInterruptedMigration(ledger: Ledger): void {
  if (!fs.existsSync(journalFile())) return;
  const j: Journal = JSON.parse(fs.readFileSync(journalFile(), 'utf8'));
  if (!j.prepared || sourceState(j) === 'present') rollback(j, ledger);
  else fs.unlinkSync(journalFile());
}

// Codex and OpenCode do not always emit an idle hook when resuming. Verify the
// native resume operand *and* a pair of previously persisted turns on the TUI.
function renderedBy(root: number, real: string, agent: Agent, id: string, history: { user: string[]; assistant: string[] }): number | undefined {
  if (!history.user.length || !history.assistant.length) return;
  const matched = foregroundClients(root, agent).find(({args}) => {
    if (agent === 'codex') {
      const [subcommand, target] = codexPositionals(args);
      return subcommand === 'resume' && target === id;
    }
    return args.some((arg, i) => (arg === '-s' || arg === '--session') && args[i + 1] === id);
  });
  if (!matched) return;
  const r = zx.spawnZmxSync(['history', real]);
  if (r.status !== 0) throw failure('zmx_verify_failed', r.stderr.trim());
  const compact = (s: string) => s.replace(/\s/gu, '');
  const lines = r.stdout.split('\n').map(line => compact(line.trim().replace(/^[│┃›>•●❯]+\s*/u, '').replace(/[│┃]$/u, '')));
  const boundaries = new Set<number>([0]);
  let offset = 0;
  for (const line of lines) { offset += line.length; boundaries.add(offset); }
  const screen = lines.join('');
  // Compare complete rendered turns, including turns wrapped over multiple
  // rows. A short reply must not match a substring of the TUI's welcome text.
  const rendered = [history.user, history.assistant].every(turns => turns.some(turn => {
    const text = compact(turn);
    if (!text) return false;
    for (let pos = screen.indexOf(text); pos >= 0; pos = screen.indexOf(text, pos + 1)) {
      if (boundaries.has(pos) && boundaries.has(pos + text.length)) return true;
    }
    return false;
  }));
  return rendered ? matched.pid : undefined;
}

function getOwnedTarget(j: Journal) {
  const entry = terminal.zmx.findByReal(j.real);
  if (!entry || entry.name !== j.name || !terminal.zmx.labelsApplied(j.real, [label(j)])) {
    throw failure('zmx_migration_target_changed', '目标会话已退出或被替换 / Target session exited or changed');
  }
  return entry;
}

export type TrustReview = { notify: (real: string, cwd: string) => void; cancelled: () => boolean };

async function verifyResume(j: Journal, stage: Stage, agent: Agent, env: NodeJS.ProcessEnv, review?: TrustReview) {
  const history = agent === 'claude' ? null : await readMigrationHistory(agent, stage.id, env);
  let deadline = Date.now() + 30_000;
  let reviewing = false;
  for (;;) {
    if (review?.cancelled()) throw failure('zmx_migration_cancelled', '迁移已取消 / Migration cancelled');
    if (stage.error) throw stage.error;
    const target = getOwnedTarget(j);
    const receipt = stage.resumed;
    if (receipt?.localMigrationId === stage.generation && receipt.migrationAncestors) {
      const reporting = foregroundClients(target.pid, agent).find(({pid}) => receipt.migrationAncestors!.includes(pid));
      if (!reporting) throw failure('zmx_resume_exited', '报告对话的目标 agent 已退出 / The agent that reported the resumed conversation has exited');
      return reporting.pid;
    }
    if (agent === 'claude') {
      const dialog = workspaceTrustDialog(currentClaudeScreen(terminal.zmx.paneIdOf(j.real)));
      if (dialog) {
        if (dialog.directory !== j.source.cwd) throw trustRequired(dialog.directory,
          '。目标与原目录不符 / Target differs from the original directory: ' + j.source.cwd);
        if (!review) throw trustRequired(dialog.directory,
          '。请在交互式终端重跑迁移 / Rerun migration in an interactive terminal to review the prompt.');
        if (!reviewing) {
          const clients = foregroundClients(target.pid, 'claude');
          if (!clients.some(({pid}) => proc.cwdOf([pid]).get(pid) === j.source.cwd)) throw trustRequired(dialog.directory);
          review.notify(j.real, j.source.cwd);
          reviewing = true;
        }
        await delay(150);
        continue;
      }
      if (reviewing) {
        reviewing = false;
        deadline = Date.now() + 30_000;
      }
    } else if (history) {
      const pid = renderedBy(target.pid, j.real, agent, stage.id, history);
      if (pid) return pid;
    }
    if (Date.now() >= deadline) throw failure('zmx_resume_unverified', '没有收到原对话的加载证据 / Could not verify that the target loaded the original conversation');
    await delay(150);
  }
}

// The server evaluates the layout/pane identity and executes the close in one
// command queue. No name or directory is interpolated into tmux syntax.
function closeSource(source: Source, agent: Agent | undefined): void {
  const checks = [
    ['pid', source.serverPid], ['session_id', source.sessionId],
    // display-message also expands strftime: compare the pane number so a
    // literal ID such as %12 cannot be interpreted as a field width there.
    ['s/^%//:pane_id', source.paneId.slice(1)],
    ['pane_pid', source.panePid], ['session_windows', 1], ['window_panes', 1], ['window_linked', 0],
  ].map(([key, val]) => `#{==:#{${key}},${val}}`);
  const identity = checks.reduce((a, b) => `#{&&:${a},${b}}`);
  // C/r returns a one-based screen row.
  const sameRow = (regex: string, offset: number) =>
    `#{==:#{C/r:${regex}},#{e|+:#{cursor_y},${offset}}}`;
  let empty = '1';
  if (agent === 'claude') {
    const capture = captureMigrationPrompt(source.paneId);
    if (classifyMigrationPrompt(capture, agent) !== 'empty') {
      throw promptChanged();
    }
    const [x, y] = capture.split(' ', 2).map(Number);
    const rows = capture.split('\n').map(stripVTControlCharacters);
    const footer = claudeFooterRow(capture);
    // Claude removes its empty-input shortcut on the first keystroke, even
    // if the cursor moves back over identical text. Custom status lines can
    // sit between the composer and the shortcut. Recheck the native footer
    // in the same command queue as kill-session.
    const sameCursor = `#{&&:#{==:#{cursor_x},${x}},#{==:#{cursor_y},${y}}}`;
    const { top } = claudeComposerRows(rows);
    // With a parked cursor, typing can change the composer without moving
    // the terminal cursor. Check the bare marker at the verified screen row.
    const onPrompt = top === y + 1 && x === 2 ? sameCursor : `#{&&:${sameCursor},#{==:#{C/r:^❯\u00a0$},${top}}}`;
    // Match the verified footer literally. A working footer can retain the
    // agent shortcut while adding "esc to interrupt". Quote both the POSIX
    // regular expression and tmux format metacharacters in the captured text.
    const footerText = rows[footer].trimEnd();
    const literal = footerText.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/[#},]/gu, '#$&');
    empty = `#{&&:${onPrompt},#{==:#{C/r:^${literal} *$},${footer}}}`;
  } else if (agent) {
    empty = sameRow(agent === 'codex' ? CODEX_EMPTY_LINE : OPENCODE_EMPTY_LINE, 1);
  }
  const prompt = agent ? `#{&&:#{==:#{pane_in_mode},0},${empty}}` : empty;
  const r = tmux(['if-shell', '-Ft', source.paneId, `#{&&:${identity},${prompt}}`,
    'kill-session -t ' + source.sessionId, `display-message -p -t ${source.paneId} "#{?${identity},prompt_changed,changed}"`]);
  if (r.error) throw r.error;
  if (r.status === 0 && String(r.stdout).trim() === 'prompt_changed') {
    throw promptChanged();
  }
  if (r.status !== 0 || String(r.stdout).trim() === 'changed') {
    throw failure('tmux_source_changed', '原窗格已变化或未能关闭 / Original pane changed or could not be closed: ' + String(r.stderr).trim());
  }
}

function promptChanged() {
  return failure('HARE_MIGRATION_PROMPT_CHANGED', '切换时输入框已变化，原窗格已保留 / The source prompt changed at cutover');
}

function processStart(pid: number): string {
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' });
  if (r.error) throw r.error;
  return r.stdout.trim();
}

async function execute(plan: MigrationPlan, source: Source, context: Context): Promise<Hook | undefined> {
  const { ledger } = context;
  const env = migrationEnvironment(source.foregroundPid);
  const probe = zx.probeZmx();
  const problem = zx.probeProblem(probe);
  if (problem || !probe.bin) throw failure('zmx_unavailable', String(problem));
  zx.ensureSocketDir();
  if (terminal.zmx.hasSession(plan.name) || ledger.get(plan.name, 'zmx')) throw failure('zmx_name_taken', 'zmx 已有同名会话 / zmx name already in use');
  const id = randomUUID();
  const j: Journal = { id, name: plan.name, real: terminal.zmx.planNew(plan.name).real,
    source, startedAt: Date.now(), previous: null, prepared: false };
  const agent = plan.agent as Agent | undefined;
  const pane = terminal.zmx.paneIdOf(j.real);
  const stage: Stage = { name: plan.name, generation: id, id: plan.conversationId || '', agent: agent || '', startedAt: j.startedAt };
  // The source environment has already been initialized. A login profile may
  // reset its PATH or cd elsewhere, so resume in a non-login command shell.
  const resume = agent && agentRestore.buildResumeCommand({ agent, conversationId: stage.id, cwd: source.cwd }, context.templates);
  const shell = env.SHELL || '/bin/sh';
  const argv = resume ? ['/bin/sh', '-c', resume + '\nexec "$1" -i', 'hare-restore', shell] : [shell, '-i'];
  const oldStart = processStart(source.foregroundPid);
  if (!oldStart) throw failure('tmux_source_changed', '原进程已退出 / Source process exited');
  save(j);
  stages.set(pane, stage);
  let closeAttempted = false;
  try {
    const made = await terminal.createShellSessionIn('zmx', j.name, {
      cwd: source.cwd, env: { ...env, HARE_LOCAL_MIGRATION: id, HARE_LOCAL_MIGRATION_ZMX: probe.bin },
      argv, tool: agent, real: j.real, migrationId: id, zmxBinary: probe.bin,
    });
    if (!made.ok) throw failure('zmx_create_failed', made.error);
    const verifiedPid = agent && await verifyResume(j, stage, agent, env, context.review);
    const current = await context.sourceNow();
    if (current.action !== 'migrate') throw failure(current.code || 'tmux_source_changed', current.reason || 'Source changed');
    if (current.kind !== plan.kind || current.agent !== plan.agent || current.conversationId !== plan.conversationId ||
        !current.source || Object.keys(source).some(key => source[key as keyof Source] !== current.source![key as keyof Source]) ||
        processStart(source.foregroundPid) !== oldStart) {
      throw failure('tmux_source_changed', '原进程、目录或对话已改变 / Source process, directory or conversation changed');
    }
    if (stage.error) throw stage.error;
    const target = getOwnedTarget(j);
    if (agent && !foregroundClients(target.pid, agent).some(({pid}) => pid === verifiedPid)) {
      throw failure('zmx_resume_exited', '目标 agent 已经退出 / Resumed agent has exited');
    }
    j.previous = ledger.get(j.name, 'tmux');
    j.prepared = true;
    save(j);
    if (agent) {
      // A resurrect layout may later recreate a same-name shell. Publish the
      // recovery receipt only after the target proved it loaded the dialogue.
      const publish = zx.spawnZmxSync(['set', j.real, 'hare.recovery=' + stage.id]);
      if (publish.status !== 0) throw failure('zmx_publish_failed', publish.error?.message || publish.stderr.trim());
    }
    const at = Date.now();
    const targetBinding = agent ? {
      agent, conversationId: plan.conversationId, cwd: source.cwd, tmuxPane: pane, paneIndex: '0.0', serverPid: 0,
      seenAt: at, updatedAt: at, localMigrationId: id, resurrectPane: { session: j.name, paneIndex: current.source.paneIndex,
        paneId: source.paneId, migratedAt: at },
    } : null;
    ledger.replaceMigrationBindings(j.name, null, targetBinding);
    closeAttempted = true;
    closeSource(source, agent);
    const state = sourceState(j);
    if (state === 'present') throw failure('tmux_source_still_present', '原 tmux 会话仍在 / Original tmux session is still present');
    // Closing the last pane normally delivers SIGHUP. A surviving agent can
    // be terminated by PID only after checking that PID still names that process.
    if (agent && processStart(source.foregroundPid) === oldStart) {
      try { process.kill(source.foregroundPid, 'SIGTERM'); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
    }
    fs.unlinkSync(journalFile());
    if (state === 'replaced') throw failure('tmux_source_replaced',
      '原 tmux 会话已关闭，另一个同名 tmux 会话已出现，已保留 zmx 目标 / Another tmux session took the original name. The zmx target was kept');
    return stage.last;
  } catch (cause) {
    try {
      // Once a close was attempted, removing the target is safe only while
      // the original source still exists. A failed snapshot keeps the journal.
      if (closeAttempted) recoverInterruptedMigration(ledger);
      else rollback(j, ledger);
    } catch (undo) {
      throw failure('zmx_migration_rollback_failed', `${(cause as Error).message} / rollback: ${(undo as Error).message}`);
    }
    throw cause;
  } finally {
    stages.delete(pane);
  }
}

type Context = { ledger: Ledger; templates: Record<string, string>; sourceNow: () => Promise<MigrationPlan>; review?: TrustReview };

export async function migrateSession(plan: MigrationPlan, context: Context): Promise<Hook | undefined> {
  const release = await agentRestore.acquireRestoreLock();
  if (!release) throw failure('zmx_migration_in_progress', '已有恢复或迁移任务 / Another restore or migration is running');
  try {
    recoverInterruptedMigration(context.ledger);
    return await execute(plan, plan.source!, context);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code) throw cause;
    throw failure('zmx_migration_failed', (cause as Error).message);
  } finally {
    release();
  }
}
