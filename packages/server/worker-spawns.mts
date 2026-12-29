import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from '../../lib/atomic-file.js';
import { workerSessionName } from '../../lib/messaging/protocol.js';
import { AgentError, effectiveOwner } from './agent-identity.js';
import { orchestrationSettings } from './auth.js';
import { claimOwner, getOwner, getShares } from './session-owners.js';
import { sessionPins } from './session-pins.js';
import { folderOf, folderSessions, sessionFilings, pendingLaunch, reserveLaunch, cancelLaunch } from './session-folders.mts';
import { sessionKey } from './session-messages.js';
import type { RelayServer } from './relay.js';

// Sessions that a session starts (hare_spawn): a name, and what is to be done there. The relay reserves the name, the
// machine creates the session, and once its agent is idle the relay hands over the text as a message from the caller.
// The text is kept in memory only, like every message: after a restart of the relay the session stays, without it.

type Ref = { machineId: string, sessionId: string };
type Caller = Ref & { principal: string, shared: boolean };
type Request = { name?: unknown, text?: unknown, machine?: unknown, agent?: unknown, cwd?: unknown, hop: number };
type Session = { sessionId?: string, id?: string, cwd?: string, mtime?: number, agent?: string, phase?: string, workerLaunchId?: string };
type Worker = Ref & { owner: string, agent: string, cwd: string, seen: boolean, launchId?: string, baseName?: string, folderId?: string };

const error = (code: string, message: string, hint?: string) => new AgentError(code, message, hint, undefined);
const failed = (detail: string) => new AgentError('spawn_failed', detail, undefined, { params: { detail } });

export class WorkerSpawns {
  relay: InstanceType<typeof RelayServer>;
  file: string | null = null;
  workers = new Map<string, Worker>();
  // The caller learns the final name, including a suffix chosen after a collision on the machine.
  waiting = new Map<Worker, PromiseWithResolvers<Ref>>();
  /** What a new session is to be told, until its agent can take it. */
  first = new Map<Worker, { from: Caller, text: string, hop: number }>();
  sent = new Map<string, object>();
  inspecting = new Map<string, object>();

  constructor(relay: InstanceType<typeof RelayServer>) { this.relay = relay; }

  init(dir: string) {
    this.file = path.join(dir, 'spawned-workers.json');
    if (fs.existsSync(this.file)) {
      const rows: Worker[] = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const w of rows) this.workers.set(sessionKey(w.machineId, w.sessionId), w);
    }
  }

  save() {
    if (this.file) writeFileAtomic(this.file, JSON.stringify([...this.workers.values()]));
  }

  marked(machineId: string, sessionId: string) { return this.workers.get(sessionKey(machineId, sessionId))?.seen === true; }
  reserved(machineId: string, sessionId: string) { return this.workers.get(sessionKey(machineId, sessionId))?.seen === false; }

  launchId(machineId: string, sessionId: string) { return this.workers.get(sessionKey(machineId, sessionId))?.launchId; }
  matches(machineId: string, sessionId: string, entry: {workerLaunchId?: string}) {
    const w = this.workers.get(sessionKey(machineId, sessionId));
    return !w || (w.seen && (!w.launchId || entry.workerLaunchId === w.launchId));
  }

  #sessions(machineId: string): Session[] { return this.relay.machines.get(machineId)?.sessions ?? []; }
  #entry({ machineId, sessionId }: Ref) { return this.#sessions(machineId).find(s => (s.sessionId || s.id) === sessionId); }

  /** Where it starts: beside the caller, or on another machine of the same user. */
  #place(caller: Caller, { machine, cwd }: Request): { machineId: string, cwd: string } {
    const machineId = typeof machine === 'string' && machine ? machine : caller.machineId;
    const target = this.relay.machines.get(machineId), { principal } = caller;
    if (machineId !== caller.machineId) {
      if (caller.shared) throw error('denied', '共享账号仅可触达本机');
      const mine = this.relay._defaultOwnerOf(machineId) === principal
        || this.#sessions(machineId).some(s => effectiveOwner(machineId, s.sessionId || s.id || '')?.owner === principal);
      if (!target || !mine) throw error('no_target', `开发机 ${machineId} 不在线，或者不是你的`, '用 hare_list_sessions 看有哪些开发机');
    }
    if (!target.sessionsKnown || !target.capabilities.includes('spawn/2')) throw error('no_target', `开发机 ${machineId} 现在不能新开会话`);
    if (typeof cwd === 'string' && cwd) {
      if (!path.posix.isAbsolute(cwd)) throw error('bad_request', '工作目录要写绝对路径');
      return { machineId, cwd };
    }
    if (machineId === caller.machineId) return { machineId, cwd: this.#entry(caller)?.cwd || target.defaultWorkDir };
    // Where the project was last worked on over there
    const folderId = folderOf(principal, caller.machineId, caller.sessionId);
    const beside = (folderId ? folderSessions(principal, folderId) : []).filter(ref => ref.machineId === machineId)
      .flatMap(ref => this.#entry(ref) ?? []).filter(s => s.cwd).sort((a, b) => (b.mtime || 0) - (a.mtime || 0))[0];
    return { machineId, cwd: beside?.cwd ?? target.defaultWorkDir };
  }

  /** agent_spawn: answers once the machine has created the session. */
  async request(caller: Caller, asked: Request) {
    const baseName = workerSessionName(asked.name), { text } = asked;
    if (!baseName) throw error('bad_request', '请给新会话起一个说明用途的名字（name）');
    this.relay._agents._checkText(text);
    const settings = orchestrationSettings(caller.principal);
    if (!settings) throw error('no_owner', '会话主人不存在');
    const agent = asked.agent === undefined ? settings.defaultHarness : asked.agent;
    if (!['claude', 'codex', 'opencode'].includes(agent as string)) throw error('bad_request', 'agent 只能是 claude / codex / opencode');
    if ([...this.workers.values()].filter(w => w.owner === caller.principal).length >= settings.maxAutoWorkers) {
      throw error('worker_limit', `会话自己新开的会话已经有 ${settings.maxAutoWorkers} 个，到了上限`, '停掉一个再开，或者让用户在「设置」里调上限');
    }
    const place = this.#place(caller, asked);
    this.relay._agents._takeRate(caller, 1);
    const worker = this.#reserve(caller, { ...place, agent: agent as string }, baseName);
    this.first.set(worker, { from: caller, text: text as string, hop: asked.hop });
    const { machineId, sessionId } = await this.#address(worker);
    return { ref: `${machineId}/${sessionId}`, machineId, sessionId, agent, cwd: place.cwd };
  }

  #address(w: Worker) {
    const result = Promise.withResolvers<Ref>();
    this.waiting.set(w, result);
    this.#launch(w);
    return result.promise;
  }

  availableName(machineId: string, base: string, start = 1) {
    for (let n = start; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (!this.workers.has(sessionKey(machineId, id)) && !this.relay._machineHasSession(machineId, id)
        && !getOwner(machineId, id) && !getShares(machineId, id).length && !sessionPins(machineId, id).length
        && !sessionFilings(machineId, id).length && !pendingLaunch(machineId, id)
        && !this.relay._agents.hasSessionMessages(machineId, id)) return id;
    }
  }

  #reserve(caller: Caller, choice: { machineId: string, agent: string, cwd: string }, baseName: string) {
    const sessionId = this.availableName(choice.machineId, baseName);
    const folderId = folderOf(caller.principal, caller.machineId, caller.sessionId);
    const worker: Worker = { ...choice, sessionId, baseName, launchId: randomUUID(), owner: caller.principal, seen: false,
      ...(folderId && { folderId }) };
    const key = sessionKey(choice.machineId, sessionId);
    this.workers.set(key, worker);
    try {
      this.save();
      // 新会话一出现在 active_sessions 就归进项目文件夹（relay 的 confirmLaunch）
      if (folderId) reserveLaunch(caller.principal, choice.machineId, sessionId, folderId);
    } catch (cause) {
      this.workers.delete(key);
      cancelLaunch(choice.machineId, sessionId);
      throw failed(String(cause));
    }
    return worker;
  }

  #launch(w: Worker) {
    const key = sessionKey(w.machineId, w.sessionId), machine = this.relay.machines.get(w.machineId);
    if (this.sent.get(key) === machine.ws) return;
    if (this.relay._toMachine(w.machineId, { type: 'launch_worker', sessionId: w.sessionId, launchId: w.launchId, cwd: w.cwd, agent: w.agent })) this.sent.set(key, machine.ws);
  }

  #confirm(w: Worker) {
    const owner = getOwner(w.machineId, w.sessionId);
    if (owner && owner !== w.owner) {
      this.#fail(w, 'Worker session ownership changed');
      return;
    }
    if (!owner) claimOwner(w.machineId, w.sessionId, w.owner);
    w.seen = true;
    this.save();
    this.waiting.get(w)?.resolve({ machineId: w.machineId, sessionId: w.sessionId });
    this.waiting.delete(w);
  }

  #fail(w: Worker, detail: string) {
    const key = sessionKey(w.machineId, w.sessionId);
    this.workers.delete(key);
    this.sent.delete(key);
    this.inspecting.delete(key);
    this.first.delete(w);
    if (!w.seen) cancelLaunch(w.machineId, w.sessionId);
    this.save();
    this.waiting.get(w)?.reject(failed(detail));
    this.waiting.delete(w);
  }

  machineMessage(machineId: string, msg: { type: string, action?: string, sessionId?: string, launchId?: string, error?: string, code?: string, exists?: boolean, starting?: boolean }) {
    if (msg.type === 'worker_presence') {
      if (typeof msg.sessionId !== 'string' || typeof msg.exists !== 'boolean') return true;
      const key = sessionKey(machineId, msg.sessionId);
      const worker = this.workers.get(key);
      if (worker && msg.launchId === worker.launchId && this.inspecting.delete(key)) {
        if (!msg.exists) this.#fail(worker, 'Worker session exited');
        else if (!worker.seen && !msg.starting) {
          this.#confirm(worker);
          this.sessions(machineId);
        }
      }
      return true;
    }
    const refused = msg.type === 'pty_error' && msg.action === 'launch_worker';
    if (!refused && msg.type !== 'worker_launched') return false;
    if (typeof msg.sessionId !== 'string' || (refused && typeof msg.error !== 'string')) return true;
    const key = sessionKey(machineId, msg.sessionId);
    const w = this.workers.get(key);
    if (w && !w.seen && w.launchId && msg.launchId === w.launchId) {
      if (refused && msg.code === 'name_conflict' && w.baseName) {
        const next = w.sessionId === w.baseName ? 2 : Number(w.sessionId.slice(w.baseName.length + 1)) + 1;
        this.sent.delete(key);
        this.workers.delete(key);
        cancelLaunch(machineId, w.sessionId);
        w.sessionId = this.availableName(machineId, w.baseName, next);
        this.workers.set(sessionKey(machineId, w.sessionId), w);
        this.save();
        if (w.folderId) reserveLaunch(w.owner, machineId, w.sessionId, w.folderId);
        this.#launch(w);
      } else if (refused) this.#fail(w, msg.error!);
      else {
        this.#confirm(w);
        this.sessions(machineId);
      }
    }
    return true;
  }

  /** The machine has reported its sessions. */
  sessions(machineId: string) {
    for (const w of [...this.workers.values()]) {
      if (w.machineId !== machineId) continue;
      const entry = this.#entry(w), there = entry && (!w.launchId || entry.workerLaunchId === w.launchId);
      if (!w.seen && there) this.#confirm(w);
      if (!there || !w.seen) {
        // A scan can race creation or omit a live session. Verify on its backend before freeing quota.
        const key = sessionKey(machineId, w.sessionId), { ws } = this.relay.machines.get(machineId);
        if (this.workers.get(key) === w && this.inspecting.get(key) !== ws
          && this.relay._toMachine(machineId, { type: 'inspect_worker', sessionId: w.sessionId, launchId: w.launchId })) this.inspecting.set(key, ws);
        continue;
      }
      const first = this.first.get(w);
      // Not before its agent stands at an empty prompt: until then there may be a question on the screen
      if (!first || entry.agent !== w.agent || entry.phase !== 'idle') continue;
      this.first.delete(w);
      this.relay._agents.sendFirst(first.from, { machineId, sessionId: w.sessionId }, first);
    }
  }

  move(from: Ref, to: Ref) {
    for (const { from: caller } of this.first.values()) if (caller.machineId === from.machineId && caller.sessionId === from.sessionId) Object.assign(caller, to);
    const old = sessionKey(from.machineId, from.sessionId);
    const worker = this.workers.get(old);
    if (!worker || !worker.seen) return;
    this.workers.delete(old);
    this.sent.delete(old);
    this.inspecting.delete(old);
    Object.assign(worker, to);
    this.workers.set(sessionKey(to.machineId, to.sessionId), worker);
    this.save();
  }
}
