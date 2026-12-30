import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import atomic from '../../lib/atomic-file.js';
import identity from './agent-identity.js';

type Session = { machineId: string; sessionId: string };
type Item = { kind: 'html' | 'md' | 'feishu' | 'web'; target: string; title: string };
type Entry = Item & { at: number; pinned: boolean };
type State = Session & { entries: Entry[]; presentationId: string | null; presentationTarget: string | null; seenBy: string[] };
type Browser = { user: { username: string; role: string } };
type Receipt = { session: Session; viewers: Set<Browser>; finish: (displayed: boolean) => void };
type Lookup = { session: Session; browser: Browser; requestId: string; remember: boolean; timer: NodeJS.Timeout };
const key = (s: Session) => JSON.stringify([s.machineId, s.sessionId]);
const nonempty = (s: unknown): s is string => typeof s === 'string' && s.length > 0;
const blank = ({ machineId, sessionId }: Session): State => ({ machineId, sessionId, entries: [], presentationId: null, presentationTarget: null, seenBy: [] });
const validItem = (i: any): i is Item => {
  if (!i || !nonempty(i.target) || !nonempty(i.title)) return false;
  if (i.kind === 'html' || i.kind === 'md') return path.posix.isAbsolute(i.target)
    && (i.kind === 'html' ? /\.html?$/i : /\.(md|markdown)$/i).test(i.target);
  const url = URL.parse(i.target);
  return (i.kind === 'web' || i.kind === 'feishu') && !!url && ['https:', 'http:'].includes(url.protocol)
    && (i.kind !== 'feishu' || /(^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname));
};

// Keep the most recent 20 including pins. If all 20 are pinned, keep the latest
// unpinned presentation too so it is still available to a returning browser.
function retain(entries: Entry[]): Entry[] {
  let slots = Math.max(1, 20 - entries.filter(e => e.pinned).length);
  return entries.filter(e => e.pinned || slots-- > 0);
}

export class SessionShows {
  relay: any;
  file?: string;
  states = new Map<string, State>();
  /** The sessions on the screen of each browser: two while it shows two side by side. */
  views = new Map<Browser, Set<string>>();
  receipts = new Map<string, Receipt>();
  lookups = new Map<string, Lookup>();
  constructor(relay: any) { this.relay = relay; }

  init(dir: string) {
    this.file = path.join(dir, 'session-shows.json');
    if (!fs.existsSync(this.file)) return;
    const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (![1, 2].includes(data.version) || !Array.isArray(data.sessions)) throw new Error('Invalid session-shows.json');
    for (const s of data.sessions) {
      if (!s || !nonempty(s.machineId) || !nonempty(s.sessionId) || !Array.isArray(s.entries)
        || (data.version === 2 && (!Array.isArray(s.seenBy) || !s.seenBy.every(nonempty)))
        || !s.entries.every((e: any) => e && Number.isFinite(e.at) && typeof e.pinned === 'boolean' && validItem(e))
        || !(s.presentationId === null && s.presentationTarget === null
          || nonempty(s.presentationId) && s.entries.some((e: Entry) => e.target === s.presentationTarget))) {
        throw new Error('Invalid session presentation in session-shows.json');
      }
      this.states.set(key(s), data.version === 1 ? { ...s, seenBy: [] } : s);
    }
    if (data.version === 1) this.save(this.states);
  }

  save(states: Map<string, State>) {
    try {
      if (this.file) atomic.writeFileAtomic(this.file, JSON.stringify({ version: 2, sessions: [...states.values()] }));
    } catch (error) {
      throw new identity.AgentError('folder_save_failed', String(error), undefined, { params: { detail: String(error) } });
    }
    this.states = states;
  }

  commit(next: State, previous?: Session) {
    const states = new Map(this.states);
    if (previous) states.delete(key(previous));
    if (next.entries.length) states.set(key(next), next);
    else states.delete(key(next));
    this.save(states);
    this.relay._broadcast({ type: 'show_state', ...next });
  }

  remember(session: Session, item: Item, present: boolean, attach = false): State {
    const old = this.states.get(key(session)) ?? blank(session);
    const previous = old.entries.find(e => e.target === item.target);
    const entry = { kind: item.kind, target: item.target, title: item.title, at: Date.now(), pinned: attach || previous?.pinned === true };
    const entries = retain([entry, ...old.entries.filter(e => e !== previous)]);
    const retained = entries.some(e => e.target === old.presentationTarget);
    const next = { ...old, entries, presentationId: present ? randomUUID() : retained ? old.presentationId : null,
      presentationTarget: present ? entry.target : retained ? old.presentationTarget : null,
      seenBy: present || !retained ? [] : old.seenBy };
    this.commit(next);
    return next;
  }

  present(caller: Session, msg: any) {
    if (!validItem(msg.item)) throw new identity.AgentError('invalid_message_field', 'Invalid presentation item', undefined, { params: { field: 'item' } });
    const state = this.remember(caller, msg.item, true);
    const viewers = new Set([...this.views].filter(([b, shown]) => shown.has(key(caller))
      && this.relay._canAccess(b, caller.machineId, caller.sessionId)).map(([b]) => b));
    if (!viewers.size) return { displayed: false, item: msg.item };
    const id = state.presentationId!;
    // A frozen browser can keep its WebSocket alive without rendering anything.
    // Only an explicit foreground receipt counts as displayed.
    const timer = setTimeout(() => finish(false), 2000);
    const finish = (displayed: boolean) => {
      clearTimeout(timer);
      this.receipts.delete(id);
      this.relay._agents._reply(caller.machineId, msg.requestId, { result: { displayed, item: msg.item } });
    };
    this.receipts.set(id, { session: caller, viewers, finish });
  }

  // 挂在会话上的文档就是置顶项：不会被最近展示挤掉，跟着会话改名、迁移（docs/project-docs.md 第 12 节）。
  // agent 挂上或取下都不弹出展示；取下只是取消置顶，记录仍留在最近展示里。
  documents(caller: Session, msg: any) {
    const listed = (state?: State) => ({
      documents: (state?.entries ?? []).filter(e => e.pinned).map(({ kind, target, title, at }) => ({ kind, target, title, at })),
    });
    if (msg.action === 'list') return listed(this.states.get(key(caller)));
    if (msg.action === 'attach') {
      if (!validItem(msg.item)) throw new identity.AgentError('invalid_message_field', 'Invalid document', undefined, { params: { field: 'item' } });
      return { attached: msg.item, ...listed(this.remember(caller, msg.item, false, true)) };
    }
    if (msg.action !== 'detach' || !nonempty(msg.target)) {
      throw new identity.AgentError('invalid_message_field', 'Expected list, attach or detach', undefined, { params: { field: 'action' } });
    }
    const state = this.states.get(key(caller));
    if (!state?.entries.some(e => e.pinned && e.target === msg.target)) {
      throw new identity.AgentError('folder_item_not_found', `Not attached to this session: ${msg.target}`);
    }
    const next = { ...state, entries: retain(state.entries.map(e => e.target === msg.target ? { ...e, pinned: false } : e)) };
    this.commit(next.entries.some(e => e.target === state.presentationTarget) ? next
      : { ...next, presentationId: null, presentationTarget: null, seenBy: [] });
    return { detached: msg.target, ...listed(next) };
  }

  /** One session left the screen of this browser; without a key, all of them did. Nobody there will confirm its presentations any more. */
  leave(browser: Browser, gone?: string) {
    const shown = this.views.get(browser);
    if (!shown || (gone !== undefined && !shown.delete(gone))) return;
    if (gone === undefined || !shown.size) this.views.delete(browser);
    for (const r of this.receipts.values()) {
      if ((gone === undefined || key(r.session) === gone) && r.viewers.delete(browser) && !r.viewers.size) r.finish(false);
    }
  }

  sendInitial(browser: Browser) {
    for (const state of this.states.values()) this.relay._sendTo(browser, { type: 'show_state', ...state });
  }

  reply(browser: Browser, session: Session, requestId: string, fields: object) {
    this.relay._sendTo(browser, { type: 'show_result', machineId: session.machineId, sessionId: session.sessionId, requestId, ...fields });
  }

  browser(browser: Browser, msg: any) {
    const session = { machineId: msg.machineId, sessionId: msg.sessionId };
    const k = key(session);
    const reply = (fields: object) => this.reply(browser, session, msg.requestId, fields);
    if (msg.type === 'show_view') {
      if (typeof msg.active !== 'boolean') return;
      if (msg.active) this.views.set(browser, (this.views.get(browser) ?? new Set()).add(k));
      else this.leave(browser, k);
      return;
    }
    if (msg.type === 'show_seen') {
      if (!nonempty(msg.presentationId) || typeof msg.displayed !== 'boolean') return;
      const state = this.states.get(k);
      const username = browser.user.username;
      if (state && state.presentationId === msg.presentationId && !state.seenBy.includes(username)) {
        try {
          this.commit({ ...state, seenBy: [...state.seenBy, username] });
        } catch (error) { this.replyError(browser, session, msg.requestId, error); return; }
      }
      const r = this.receipts.get(msg.presentationId);
      if (r && key(r.session) === k && r.viewers.delete(browser) && (msg.displayed || !r.viewers.size)) r.finish(msg.displayed);
      reply({});
      return;
    }
    if (!nonempty(msg.requestId)) return;
    const state = this.states.get(k) ?? blank(session);
    if (msg.type === 'show_history') {
      this.relay._sendTo(browser, { type: 'show_state', ...state, requestId: msg.requestId });
      return;
    }
    if (!nonempty(msg.target)) return reply({ code: 'invalid_message_field', params: { field: 'target' } });
    if (msg.type === 'show_pin' || msg.type === 'show_remove') {
      if (msg.type === 'show_pin' && typeof msg.pinned !== 'boolean') return reply({ code: 'invalid_message_field', params: { field: 'pinned' } });
      if (!state.entries.some(e => e.target === msg.target)) return reply({ code: 'folder_item_not_found' });
      const entries = msg.type === 'show_pin' ? retain(state.entries.map(e => e.target === msg.target ? { ...e, pinned: msg.pinned } : e))
        : state.entries.filter(e => e.target !== msg.target);
      try {
        this.commit(entries.some(e => e.target === state.presentationTarget) ? { ...state, entries }
          : { ...state, entries, presentationId: null, presentationTarget: null, seenBy: [] });
        reply({});
      } catch (error) { this.replyError(browser, session, msg.requestId, error); }
      return;
    }
    const m = this.relay.machines.get(session.machineId);
    if (!m) return reply({ code: 'machine_offline', params: { machineId: session.machineId } });
    if (!m.capabilities.includes('show/1')) return reply({ code: 'show_upgrade' });
    const row = m.sessions.find((s: any) => (s.sessionId || s.id) === session.sessionId);
    if (!row) return reply({ code: 'session_forbidden' });
    const id = randomUUID();
    const timer = setTimeout(() => {
      this.lookups.delete(id);
      reply({ code: 'annotation_no_response' });
    }, 15000);
    this.lookups.set(id, { browser, session, requestId: msg.requestId, remember: msg.type === 'show_open', timer });
    this.relay._toMachine(session.machineId, { type: 'show_resolve', requestId: id, sessionId: session.sessionId,
      target: msg.target, cwd: row.cwd || m.defaultWorkDir, title: msg.title });
  }

  replyError(browser: Browser, session: Session, requestId: string, error: unknown) {
    if (!(error instanceof identity.AgentError)) throw error;
    this.reply(browser, session, requestId, { code: error.code, ...error.extra, error: error.message });
  }

  resolved(machineId: string, msg: any) {
    const p = this.lookups.get(msg.requestId);
    if (!p || p.session.machineId !== machineId) return;
    clearTimeout(p.timer);
    this.lookups.delete(msg.requestId);
    const reply = (fields: object) => this.reply(p.browser, p.session, p.requestId, fields);
    if (!this.relay._canAccess(p.browser, machineId, p.session.sessionId) || !this.relay._machineHasSession(machineId, p.session.sessionId)) {
      return reply({ code: 'session_forbidden' });
    }
    if (nonempty(msg.code)) return reply({ code: msg.code, error: msg.error, params: msg.params });
    if (!validItem(msg.item)) return reply({ code: 'invalid_message_field', params: { field: 'item' } });
    try {
      const state = p.remember ? this.remember(p.session, msg.item, false) : undefined;
      const presentationId = state && state.presentationTarget === msg.item.target && !state.seenBy.includes(p.browser.user.username)
        ? state.presentationId : null;
      reply({ item: msg.item, ...(presentationId && { presentationId }) });
    } catch (error) { this.replyError(p.browser, p.session, p.requestId, error); }
  }

  disconnect(browser: Browser) {
    this.leave(browser);
    for (const [id, p] of this.lookups) if (p.browser === browser) {
      clearTimeout(p.timer);
      this.lookups.delete(id);
    }
  }

  offline(machineId: string) {
    for (const [id, p] of this.lookups) if (p.session.machineId === machineId) {
      clearTimeout(p.timer);
      this.lookups.delete(id);
      this.reply(p.browser, p.session, p.requestId, { code: 'machine_offline', params: { machineId } });
    }
    for (const r of this.receipts.values()) if (r.session.machineId === machineId) r.finish(false);
  }

  move(from: Session, to: Session, sourceCwd?: string, targetCwd?: string) {
    const old = this.states.get(key(from));
    if (!old) return;
    const translate = (target: string) => {
      if (!sourceCwd || !targetCwd || !path.posix.isAbsolute(target)) return target;
      const rest = path.posix.relative(sourceCwd, target);
      return rest === '..' || rest.startsWith('../') ? target : path.posix.join(targetCwd, rest);
    };
    const moved = { ...old, machineId: to.machineId, sessionId: to.sessionId,
      presentationTarget: old.presentationTarget && translate(old.presentationTarget),
      entries: old.entries.map(e => ({ ...e, target: translate(e.target) })) };
    // After the target starts, its owner can open or present another document
    // before migration finishes. Rename instead replaces any stale destination.
    const destination = sourceCwd && this.states.get(key(to));
    if (destination) {
      const byTarget = new Map<string, Entry>();
      for (const entry of [...destination.entries, ...moved.entries].sort((a, b) => b.at - a.at)) {
        const newer = byTarget.get(entry.target);
        if (!newer) byTarget.set(entry.target, { ...entry });
        else if (entry.pinned) newer.pinned = true;
      }
      moved.entries = retain([...byTarget.values()]);
      if (destination.presentationId) {
        moved.presentationId = destination.presentationId;
        moved.presentationTarget = destination.presentationTarget;
        moved.seenBy = destination.seenBy;
      }
      if (!moved.entries.some(entry => entry.target === moved.presentationTarget)) {
        moved.presentationId = null;
        moved.presentationTarget = null;
        moved.seenBy = [];
      }
    }
    this.commit(moved, from);
  }

  shownIn(session: Session): Entry[] { return this.states.get(key(session))?.entries ?? []; }

  removeSession(machineId: string, sessionId: string) {
    const session = { machineId, sessionId };
    if (this.states.has(key(session))) this.commit(blank(session));
  }
}
