import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from '../../lib/atomic-file.js';
import { AgentError, effectiveOwner } from './agent-identity.js';
import { orchestrationSettings } from './auth.js';
import { rankSessions } from './placement.js';
import { full, workerKey } from './task-store.js';
import { setOwner, removeOwner } from './session-owners.js';
import type { RelayServer } from './relay.js';

type Ref = { machineId: string, sessionId: string };
type Task = { id: string, owner: string, auto: boolean, status: string, assignee: Ref | null,
  createdBy: { ref?: Ref }, requirements: { machine?: string, cwd?: string, agent?: string } };
type Worker = Ref & { owner: string, taskId: string | null, agent: string, cwd: string, seen: boolean };
const system = { name: 'system', human: true, auto: true };
const error = (code: string, message: string) => new AgentError(code, message, undefined, undefined);

export class WorkerSpawns {
  relay: InstanceType<typeof RelayServer>;
  file: string | null = null;
  workers = new Map<string, Worker>();
  // Only one launch command per reservation per connection. Reconnect replays the same UUID.
  sent = new Map<string, object>();
  inspecting = new Map<string, object>();

  constructor(relay: InstanceType<typeof RelayServer>) { this.relay = relay; }

  init(dir: string) {
    this.file = path.join(dir, 'spawned-workers.json');
    if (fs.existsSync(this.file)) {
      const rows: Worker[] = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const w of rows) this.workers.set(workerKey(w.machineId, w.sessionId), w);
    }
  }

  save() {
    if (this.file) writeFileAtomic(this.file, JSON.stringify([...this.workers.values()]));
  }

  isPending(id: string) { return [...this.workers.values()].some(w => w.taskId === id); }
  marked(machineId: string, sessionId: string) { return this.workers.has(workerKey(machineId, sessionId)); }

  localMachine(task: Task, caller?: { machineId: string, shared: boolean }) {
    const origin = this.relay._tasks.autoMachine(task);
    if (caller?.shared && origin && origin !== caller.machineId) throw error('denied', '共享账号仅可触达本机');
    return caller?.shared ? caller.machineId : origin;
  }

  choose(task: Task, local: string | null) {
    const settings = orchestrationSettings(task.owner);
    if (!settings) return null;
    const running = [...this.workers.values()].filter(w => w.owner === task.owner);
    if (running.length >= settings.maxAutoWorkers) return { code: 'worker_limit', message: '自动 worker 已达到用户上限' };
    const agent: string = task.requirements.agent ?? settings.defaultHarness;
    const mine = (m: string, s: string) => effectiveOwner(m, s)?.owner === task.owner;
    const candidates = this.relay._tasks._rankMachines(task.owner, 'task', { ...task.requirements, agent }, mine, true)
      .filter(c => !c.blockers.length && (!local || c.machineId === local)
        && this.relay.machines.get(c.machineId).sessionsKnown && this.relay.machines.get(c.machineId).capabilities.includes('spawn/1'));
    const selected = candidates.find(c => c.machineId === settings.defaultMachine) ?? candidates[0];
    if (!selected) return { code: 'no_target', message: '没有可启动此 worker 的开发机' };
    const machineId: string = selected.machineId;
    const cwd: string = task.requirements.cwd ?? this.relay.machines.get(machineId).defaultWorkDir;
    return { machineId, agent, cwd };
  }

  request(task: Task, caller?: { machineId: string, shared: boolean }) {
    const tasks = this.relay._tasks;
    if (task.status !== 'todo' || task.assignee) throw error('bad_transition', '只能为未分派的待办任务启动 worker');
    const local = this.localMachine(task, caller);
    const pending = [...this.workers.values()].find(w => w.taskId === task.id);
    if (pending) {
      if (local && pending.machineId !== local) throw error('denied', '共享账号仅可触达本机');
      return { task: full(task), worker: { machineId: pending.machineId, sessionId: pending.sessionId } };
    }
    const sessions = tasks._sessionInputs((m: string, s: string) =>
      (!local || m === local) && tasks.store.isWorker(m, s) && !tasks._failedTargets.get(task.id)?.has(workerKey(m, s)));
    const idle = rankSessions({ sessions, requirements: task.requirements, principal: task.owner, now: tasks.now() }).find(c => !c.blockers.length);
    if (idle) {
      const worker = { machineId: idle.machineId, sessionId: idle.sessionId };
      return { task: full(tasks._assign(task, worker, tasks._sessionEntry(worker), system)), worker };
    }
    const choice = this.choose(task, local);
    if (!choice) throw error('no_owner', '任务主人不存在');
    if ('code' in choice) throw error(choice.code!, choice.message!);
    return { task: full(task), worker: this.reserve(task, choice) };
  }

  tryAuto(task: Task) {
    const local = this.localMachine(task);
    const choice = this.choose(task, local);
    if (choice && !('code' in choice)) this.reserve(task, choice);
  }

  reserve(task: Task, choice: { machineId: string, agent: string, cwd: string }) {
    const sessionId = 'worker-' + randomUUID();
    const worker: Worker = { ...choice, sessionId, owner: task.owner, taskId: task.id, seen: false };
    this.workers.set(workerKey(choice.machineId, sessionId), worker);
    this.save();
    this.launch(worker);
    return { machineId: choice.machineId, sessionId };
  }

  launch(w: Worker) {
    const key = workerKey(w.machineId, w.sessionId);
    const connection = this.relay.machines.get(w.machineId).ws;
    if (this.sent.get(key) === connection) return;
    setOwner(w.machineId, w.sessionId, w.owner);
    if (this.relay._toMachine(w.machineId, { type: 'launch_worker', sessionId: w.sessionId, cwd: w.cwd, agent: w.agent })) this.sent.set(key, connection);
  }

  fail(w: Worker, detail: string) {
    const tasks = this.relay._tasks;
    const task = w.taskId && tasks.store.get(w.taskId);
    if (task && task.status === 'todo' && !task.assignee) tasks._commit(task, { auto: false }, [{
      actor: 'system', kind: 'dispatch_failed', text: detail, code: 'spawn_failed', params: { detail },
    }]);
    this.workers.delete(workerKey(w.machineId, w.sessionId));
    this.sent.delete(workerKey(w.machineId, w.sessionId));
    if (!w.seen) removeOwner(w.machineId, w.sessionId);
    if (tasks.store.setWorker(w.machineId, w.sessionId, false)) tasks._publishWorkers();
    this.save();
  }

  machineMessage(machineId: string, msg: { type: string, action?: string, sessionId?: string, error?: string, exists?: boolean }) {
    if (msg.type === 'worker_presence') {
      if (typeof msg.sessionId !== 'string' || typeof msg.exists !== 'boolean') return true;
      const key = workerKey(machineId, msg.sessionId);
      const worker = this.workers.get(key);
      if (this.inspecting.delete(key) && worker && !msg.exists) this.fail(worker, 'Worker session exited');
      return true;
    }
    const failed = msg.type === 'pty_error' && msg.action === 'launch_worker';
    if (!failed && msg.type !== 'worker_launched') return false;
    if (typeof msg.sessionId !== 'string' || (failed && typeof msg.error !== 'string')) return true;
    const worker = this.workers.get(workerKey(machineId, msg.sessionId));
    if (worker && worker.taskId) {
      if (failed) this.fail(worker, msg.error!);
      else { worker.seen = true; this.save(); }
    }
    return true;
  }

  sessions(machineId: string) {
    const tasks = this.relay._tasks;
    for (const w of this.workers.values()) {
      if (w.machineId !== machineId) continue;
      const entry = tasks._sessionEntry(w);
      if (!entry) {
        const task = w.taskId && tasks.store.get(w.taskId);
        const local = task ? this.localMachine(task) : null;
        if (!w.seen && task && !task.assignee && task.status === 'todo' && !tasks.isBlocked(task) && (!local || local === machineId)) {
          this.launch(w);
        } else {
          // A scan can race creation or omit a live session. Verify on its backend before freeing quota.
          const key = workerKey(machineId, w.sessionId);
          const ws = this.relay.machines.get(machineId).ws;
          if (this.inspecting.get(key) !== ws && this.relay._toMachine(machineId, { type: 'inspect_worker', sessionId: w.sessionId })) this.inspecting.set(key, ws);
        }
        continue;
      }
      if (!w.seen) { w.seen = true; this.save(); }
      if (!w.taskId) continue;
      const task = tasks.store.get(w.taskId);
      if (task && task.status === 'todo' && !task.assignee && !tasks.isBlocked(task)) {
        if (entry.agent !== w.agent || entry.phase !== 'idle') continue;
        const local = this.localMachine(task);
        if ((!local || local === machineId) && effectiveOwner(machineId, w.sessionId)?.owner === task.owner) {
          tasks._assign(task, { machineId, sessionId: w.sessionId }, entry, system);
        }
      }
      w.taskId = null;
      if (tasks.store.setWorker(machineId, w.sessionId, true)) tasks._publishWorkers();
      this.save();
    }
  }

  move(from: Ref, to: Ref) {
    const old = workerKey(from.machineId, from.sessionId);
    const worker = this.workers.get(old);
    if (!worker) return;
    this.workers.delete(old);
    this.sent.delete(old);
    this.workers.set(workerKey(to.machineId, to.sessionId), { ...worker, ...to });
    this.save();
  }
}
