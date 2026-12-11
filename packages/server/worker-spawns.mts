import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from '../../lib/atomic-file.js';
import { workerSessionName } from '../../lib/messaging/protocol.js';
import { AgentError, effectiveOwner } from './agent-identity.js';
import { orchestrationSettings } from './auth.js';
import { pathRelation, rankSessions } from './placement.js';
import { full, workerKey } from './task-store.js';
import { claimOwner, getOwner, getShares } from './session-owners.js';
import { sessionPins } from './session-pins.js';
import { sessionFilings, pendingLaunch, reserveLaunch, cancelLaunch } from './session-folders.mts';
import type { RelayServer } from './relay.js';

type Ref = { machineId: string, sessionId: string };
type Task = { id: string, title: string, owner: string, auto: boolean, status: string, assignee: Ref | null,
  createdBy: { ref?: Ref }, requirements: { machine?: string, cwd?: string, agent?: string },
  projectScope?: { folderId: string } | { machineId: string, cwd: string } | null };
type Worker = Ref & { owner: string, taskId: string | null, agent: string, cwd: string, seen: boolean,
  launchId?: string, baseName?: string, folderId?: string };
const system = { name: 'system', human: true, auto: true };
const error = (code: string, message: string) => new AgentError(code, message, undefined, undefined);
const titleName = (task: Task) => workerSessionName(Array.from(task.title).slice(0, 40).join('')) || task.id;

export class WorkerSpawns {
  relay: InstanceType<typeof RelayServer>;
  file: string | null = null;
  workers = new Map<string, Worker>();
  // Explicit callers share the outcome, including a suffix chosen after a daemon-side collision.
  waiting = new Map<Worker, PromiseWithResolvers<Ref>>();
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
  marked(machineId: string, sessionId: string) { return this.workers.get(workerKey(machineId, sessionId))?.seen === true; }
  reserved(machineId: string, sessionId: string) { return this.workers.get(workerKey(machineId, sessionId))?.seen === false; }

  launchId(machineId: string, sessionId: string) { return this.workers.get(workerKey(machineId, sessionId))?.launchId; }
  matches(machineId: string, sessionId: string, entry: {workerLaunchId?: string}) {
    const w = this.workers.get(workerKey(machineId, sessionId));
    return !w || (w.seen && (!w.launchId || entry.workerLaunchId === w.launchId));
  }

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
    // 受限任务只在项目所在的机器上开，目录就是项目目录；明确要求的目录也必须在项目里
    const dirs: Map<string, string> | null = this.relay._tasks.projectDirectories(task);
    const wanted = task.requirements.cwd;
    const inside = (machineId: string) => !dirs || (dirs.has(machineId)
      && (!wanted || ['same', 'sub'].includes(pathRelation(wanted, dirs.get(machineId)) ?? '')));
    const candidates = this.relay._tasks._rankMachines(task.owner, 'task', { ...task.requirements, agent }, mine, true)
      .filter(c => !c.blockers.length && (!local || c.machineId === local) && inside(c.machineId)
        && this.relay.machines.get(c.machineId).sessionsKnown && this.relay.machines.get(c.machineId).capabilities.includes('spawn/2'));
    const selected = candidates.find(c => c.machineId === settings.defaultMachine) ?? candidates[0];
    if (!selected) {
      if (dirs && !dirs.size) return { code: 'no_target', message: '这个项目在在线的开发机上还没有会话，不知道该在哪个目录开 worker' };
      return { code: 'no_target', message: dirs ? '项目所在的开发机都不能启动此 worker' : '没有可启动此 worker 的开发机' };
    }
    const machineId: string = selected.machineId;
    const cwd: string = wanted ?? dirs?.get(machineId) ?? this.relay.machines.get(machineId).defaultWorkDir;
    return { machineId, agent, cwd };
  }

  async request(task: Task, caller?: { machineId: string, shared: boolean }, name?: unknown) {
    const tasks = this.relay._tasks;
    const baseName = caller ? workerSessionName(name) : titleName(task);
    if (!baseName) throw error('bad_request', '请给新 worker 起一个说明用途的名字（name）');
    tasks._requireReady(task);
    if (task.status !== 'todo' || task.assignee) throw error('bad_transition', '只能为未分派的待办任务启动 worker');
    const local = this.localMachine(task, caller);
    const pending = [...this.workers.values()].find(w => w.taskId === task.id);
    if (pending) {
      if (local && pending.machineId !== local) throw error('denied', '共享账号仅可触达本机');
      return { task: full(task), worker: await this.address(pending) };
    }
    const sessions = tasks._sessionInputs((m: string, s: string, entry: {workerLaunchId?: string}) =>
      (!local || m === local) && tasks.acceptsWork(m, s, entry) && tasks.inProject(task, m, s, entry)
      && !tasks._failedTargets.get(task.id)?.has(workerKey(m, s)));
    const idle = rankSessions({ sessions, requirements: task.requirements, principal: task.owner, now: tasks.now() }).find(c => !c.blockers.length);
    if (idle) {
      const worker = { machineId: idle.machineId, sessionId: idle.sessionId };
      return { task: full(tasks._assign(task, worker, tasks._sessionEntry(worker), system)), worker };
    }
    const choice = this.choose(task, local);
    if (!choice) throw error('no_owner', '任务主人不存在');
    if ('code' in choice) throw error(choice.code!, choice.message!);
    return { task: full(task), worker: await this.address(this.reserve(task, choice, baseName)) };
  }

  tryAuto(task: Task) {
    const local = this.localMachine(task);
    const choice = this.choose(task, local);
    if (choice && !('code' in choice)) this.reserve(task, choice, titleName(task));
  }

  address(w: Worker) {
    if (w.seen) return { machineId: w.machineId, sessionId: w.sessionId };
    let result = this.waiting.get(w);
    if (!result) {
      result = Promise.withResolvers<Ref>();
      this.waiting.set(w, result);
    }
    return result.promise;
  }

  availableName(machineId: string, base: string, start = 1) {
    for (let n = start; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (!this.workers.has(workerKey(machineId, id)) && !this.relay._machineHasSession(machineId, id)
        && !getOwner(machineId, id) && !getShares(machineId, id).length && !sessionPins(machineId, id).length
        && !sessionFilings(machineId, id).length && !pendingLaunch(machineId, id)
        && !this.relay._tasks.store.isWorker(machineId, id) && !this.relay._tasks.hasSessionRef(machineId, id)
        && !this.relay._agents.hasSessionMessages(machineId, id)) return id;
    }
  }

  reserve(task: Task, choice: { machineId: string, agent: string, cwd: string }, baseName: string) {
    const sessionId = this.availableName(choice.machineId, baseName);
    const folderId = task.projectScope && 'folderId' in task.projectScope ? task.projectScope.folderId : undefined;
    const worker: Worker = { ...choice, sessionId, baseName, launchId: randomUUID(), owner: task.owner, taskId: task.id, seen: false,
      ...(folderId && { folderId }) };
    const key = workerKey(choice.machineId, sessionId);
    this.workers.set(key, worker);
    try {
      this.save();
      // 新会话一出现在 active_sessions 就归进项目文件夹（relay 的 confirmLaunch）
      if (folderId) reserveLaunch(task.owner, choice.machineId, sessionId, folderId);
    } catch (cause) {
      this.workers.delete(key);
      cancelLaunch(choice.machineId, sessionId);
      const detail = String(cause);
      throw new AgentError('spawn_failed', detail, undefined, { params: { detail } });
    }
    this.launch(worker);
    return worker;
  }

  launch(w: Worker) {
    const key = workerKey(w.machineId, w.sessionId);
    const machine = this.relay.machines.get(w.machineId);
    if (!machine.capabilities.includes('spawn/2') || this.sent.get(key) === machine.ws) return;
    if (!w.launchId) {
      // A pre-upgrade UUID reservation whose session does not exist yet.
      w.launchId = randomUUID();
      this.save();
    }
    if (this.relay._toMachine(w.machineId, { type: 'launch_worker', sessionId: w.sessionId, launchId: w.launchId, cwd: w.cwd, agent: w.agent })) this.sent.set(key, machine.ws);
  }

  confirm(w: Worker) {
    const owner = getOwner(w.machineId, w.sessionId);
    if (owner && owner !== w.owner) {
      this.fail(w, 'Worker session ownership changed');
      return;
    }
    if (!owner) claimOwner(w.machineId, w.sessionId, w.owner);
    w.seen = true;
    this.save();
    this.waiting.get(w)?.resolve({ machineId: w.machineId, sessionId: w.sessionId });
    this.waiting.delete(w);
  }

  fail(w: Worker, detail: string) {
    const tasks = this.relay._tasks;
    const task = w.taskId && tasks.store.get(w.taskId);
    if (task && task.status === 'todo' && !task.assignee) tasks._commit(task, { auto: false }, [{
      actor: 'system', kind: 'dispatch_failed', text: detail, code: 'spawn_failed', params: { detail },
    }]);
    const key = workerKey(w.machineId, w.sessionId);
    this.workers.delete(key);
    this.sent.delete(key);
    this.inspecting.delete(key);
    if (!w.seen) cancelLaunch(w.machineId, w.sessionId);
    if (w.seen && tasks.store.setWorker(w.machineId, w.sessionId, false)) tasks._publishWorkers();
    this.save();
    this.waiting.get(w)?.reject(new AgentError('spawn_failed', detail, undefined, { params: { detail } }));
    this.waiting.delete(w);
  }

  machineMessage(machineId: string, msg: { type: string, action?: string, sessionId?: string, launchId?: string, error?: string, code?: string, exists?: boolean, starting?: boolean }) {
    if (msg.type === 'worker_presence') {
      if (typeof msg.sessionId !== 'string' || typeof msg.exists !== 'boolean') return true;
      const key = workerKey(machineId, msg.sessionId);
      const worker = this.workers.get(key);
      if (worker && msg.launchId === worker.launchId && this.inspecting.delete(key)) {
        if (!msg.exists) this.fail(worker, 'Worker session exited');
        else if (!worker.seen && !msg.starting) {
          this.confirm(worker);
          const entry = this.relay._tasks._sessionEntry(worker);
          if (worker.seen && entry && (!worker.launchId || entry.workerLaunchId === worker.launchId)) this.sessions(machineId);
        }
      }
      return true;
    }
    const failed = msg.type === 'pty_error' && msg.action === 'launch_worker';
    if (!failed && msg.type !== 'worker_launched') return false;
    if (typeof msg.sessionId !== 'string' || (failed && typeof msg.error !== 'string')) return true;
    const key = workerKey(machineId, msg.sessionId);
    const w = this.workers.get(key);
    if (w && !w.seen && w.launchId && msg.launchId === w.launchId) {
      if (failed && msg.code === 'name_conflict' && w.baseName) {
        const next = w.sessionId === w.baseName ? 2 : Number(w.sessionId.slice(w.baseName.length + 1)) + 1;
        this.sent.delete(key);
        this.workers.delete(key);
        cancelLaunch(machineId, w.sessionId);
        w.sessionId = this.availableName(machineId, w.baseName, next);
        this.workers.set(workerKey(machineId, w.sessionId), w);
        this.save();
        if (w.folderId) reserveLaunch(w.owner, machineId, w.sessionId, w.folderId);
        this.launch(w);
      } else if (failed) this.fail(w, msg.error!);
      else {
        this.confirm(w);
        this.sessions(machineId);
      }
    }
    return true;
  }

  sessions(machineId: string) {
    const tasks = this.relay._tasks;
    for (const w of this.workers.values()) {
      if (w.machineId !== machineId) continue;
      const entry = tasks._sessionEntry(w);
      const task = w.taskId && tasks.store.get(w.taskId);
      if (!w.seen) {
        if (entry && (!w.launchId || entry.workerLaunchId === w.launchId)) {
          this.confirm(w);
          if (!w.seen) continue;
        } else if (task && !task.assignee && task.status === 'todo' && !tasks.isBlocked(task)) {
          this.launch(w);
          continue;
        }
      }
      if (!entry || !w.seen || (w.launchId && entry.workerLaunchId !== w.launchId)) {
        // A scan can race creation or omit a live session. Verify on its backend before freeing quota.
        const key = workerKey(machineId, w.sessionId);
        const ws = this.relay.machines.get(machineId).ws;
        if (this.inspecting.get(key) !== ws && this.relay._toMachine(machineId, { type: 'inspect_worker', sessionId: w.sessionId, launchId: w.launchId })) this.inspecting.set(key, ws);
        continue;
      }
      if (!w.taskId) continue;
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
    if (!worker || !worker.seen) return;
    this.workers.delete(old);
    this.sent.delete(old);
    this.inspecting.delete(old);
    Object.assign(worker, to);
    this.workers.set(workerKey(to.machineId, to.sessionId), worker);
    this.save();
  }
}
