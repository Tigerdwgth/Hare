// lib/agent-titles.mts
// The name a session has inside its agent: read from the agent's own files, and the rule that decides whether Hare shows it
// instead of the session's own name (docs/session-folders.md, "Session titles").
//
// Only Claude Code says whether a person typed a name (nameSource). A generated title may therefore fill an automatic
// session id and nothing else. "Newer" is decided by a changed value, never by a clock: Claude gives every resumed
// conversation a new nameSince, so a restart would look like a rename.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isAutoSessionId } from './session-title.mts';
import { agentRoot } from './terminal/conversation-record.mts';
import { ancestorsOf, processRows } from './terminal/proc.mts';
import type { ListedSession } from './terminal/types.mts';
import { dashboardTmuxName } from './pty-manager.js';
import { ZMX_PANE_PREFIX } from './agent-bindings.js';

/** This daemon reports title / titleSource / agentTitle on session rows and accepts set_title_source. */
export const TITLES_CAPABILITY = 'titles/1';

const MAX_TITLE = 80;
/** Claude's registry shows the default name for up to 0.1 s before the typed one, at every start (measured with 2.1.358). */
const SETTLE_MS = 1000;
/** OpenCode's name for a conversation without a title. */
const OPENCODE_DEFAULT = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** name null: the agent has no usable title for this conversation. collision: Claude changed a name that was already taken. */
export type AgentTitle = { conversationId: string; name: string | null; source: 'user' | 'collision' | 'auto'; settled: boolean };
/**
 * What a session remembers in agent-bindings.json.
 *   conversationId  the conversation knownName belongs to; null: the next name seen is only noted
 *   knownName       the last typed name seen
 *   named           somebody typed the session's name in Hare, so it is not an automatic one, whatever it looks like
 *   choice          what the user picked in the menu
 */
export type TitleState = { conversationId: string | null; knownName: string | null; named?: true; typedWins?: true; choice?: 'hare' | 'agent' };
export type TitleChoice = 'hare' | 'agent';
export type TitleFields = { title?: string; titleSource?: 'user' | 'auto'; agentTitle?: string };

type Binding = {
  agent: 'claude' | 'codex' | 'opencode' | 'agy'; conversationId: string; tmuxPane: string; configDir?: string;
  endedAt?: number; migratedTo?: object; titles?: KeptTitleState;
};
/** terminal: the one it was noted in. A new terminal can get the name and the socket of one that is gone. */
export type KeptTitleState = TitleState & { terminal: string };
type Terminal = Pick<ListedSession, 'zmxName' | 'pid' | 'createdMs' | 'recoveryId'>;
/** What this module needs of the binding ledger (lib/agent-bindings.js). */
export type TitleBindings = {
  all(): Record<string, Binding>;
  get(name: string): Binding | null;
  forActiveSession(sessionId: string, dashboardName: (id: string) => string, workerLaunchId?: string): Binding | null;
  setTitleState(entry: Binding, state: KeptTitleState): void;
};
type Session = { sessionId: string; workerLaunchId?: string };
type ClaudeProcess = Omit<AgentTitle, 'settled'> & { pid: number; startedAt: number; since: number };

/** Characters that draw nothing of their own: joiners, fillers, variation selectors, combining marks, the empty Braille pattern. */
const UNSEEN = String.raw`\p{Default_Ignorable_Code_Point}\p{M}\u2800`;
/** No script and no emoji needs more of them in a row. */
const UNSEEN_RUN = new RegExp(`([${UNSEEN}]{4})[${UNSEEN}]+`, 'gu');
const SEEN = new RegExp(`[^\\s${UNSEEN}]`, 'u');

/** One line of text, at most 80 characters; '' when nothing visible is left. Joiners stay: scripts and emoji need them. */
export function cleanTitle(raw: string): string {
  const line = raw.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/(?![\u200c\u200d])[\p{Cf}\p{Cs}]/gu, '')
    .replace(UNSEEN_RUN, '$1').replace(/\s+/g, ' ').trim();
  const title = [...line].slice(0, MAX_TITLE).join('').trim();
  return SEEN.test(title) ? title : '';
}

const stampOf = ({ pid, createdMs }: Terminal): string => `${pid}:${createdMs}`;

const usable = (raw: unknown): string | null => (typeof raw === 'string' && cleanTitle(raw)) || null;

// ── The rule ─────────────────────────────────────────────────

const given = (a: AgentTitle): string | null => (a.source === 'user' || a.source === 'collision' ? a.name : null);

/** What a first look notes. A title that has not settled may still be another conversation's: nothing is noted, the next look is the first. */
const noted = (a: AgentTitle | undefined): TitleState => (a?.settled
  ? { conversationId: a.conversationId, knownName: given(a) } : { conversationId: null, knownName: null });

/** The state after seeing a title. The first name seen in a conversation is only noted; a different typed one wins later. */
function observeTitle(s: TitleState | undefined, a: AgentTitle): TitleState | undefined {
  const name = given(a);
  if (!a.settled) return s;
  if (!s) return noted(a);
  if (s.conversationId !== a.conversationId && (name === null || name !== s.knownName)) {
    return { ...noted(a), ...(s.named && { named: s.named }), ...(s.choice && { choice: s.choice }) };
  }
  const same = s.conversationId === a.conversationId ? s : { ...s, conversationId: a.conversationId };   // Claude's /clear keeps the name
  if (name === null || name === s.knownName) return same;
  return { ...same, knownName: name, ...(a.source === 'user' && { typedWins: true as const }) };
}

/** The state after a rename in Hare: the name inside the agent is noted again, so it has to change once more to win. */
function stateAfterRename(s: TitleState | undefined, a: AgentTitle | undefined): TitleState {
  const { conversationId, knownName } = a ? noted(a) : s ?? noted(a);
  return { conversationId, knownName: knownName ?? s?.knownName ?? null, named: true, ...(s?.choice === 'hare' && { choice: s.choice }) };
}

function titleFields(s: TitleState | undefined, a: AgentTitle | undefined, session: Session): TitleFields {
  if (!a?.name || a.name === session.sessionId) return {};
  const auto = !session.workerLaunchId && !s?.named && isAutoSessionId(session.sessionId);
  const follows = auto || (!!s?.typedWins && given(a) !== null);
  const wins = s?.choice ? s.choice === 'agent' : follows;
  return { agentTitle: a.name, ...(wins && { title: a.name, titleSource: a.source === 'user' ? 'user' : 'auto' }) };
}

// ── Reading ──────────────────────────────────────────────────

/** Changes whenever the file does. Nanoseconds and size, because Claude rewrites its file in place. */
const stamp = ({ ino, size, mtimeNs }: fs.BigIntStats): string => `${ino}:${size}:${mtimeNs}`;
const version = (file: string): string => stamp(fs.statSync(file, { bigint: true }));

/**
 * Values read from files, read again only after the files changed. A failed read (half-written JSON, a locked database)
 * keeps the previous value and is tried again next time; a missing file has no value.
 */
class FileValues {
  #kept = new Map<string, { version: string; value: unknown }>();
  #used = new Map<string, { version: string; value: unknown }>();
  #reported = new Set<string>();

  /** Start a round: values the last round did not ask for are forgotten. */
  round(): void {
    this.#kept = this.#used;
    this.#used = new Map();
  }

  /** One look per round. versionOf null: read in every round. */
  get<T>(key: string, versionOf: (() => string) | null, read: () => T): T | undefined {
    const seen = this.#used.get(key);
    if (seen) return seen.value as T;
    const before = this.#kept.get(key);
    let now = before;
    try {
      const current = versionOf?.() ?? '';
      if (!versionOf || before?.version !== current) now = { version: current, value: read() };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') now = undefined;
      else this.report(key, error);
    }
    if (now) this.#used.set(key, now);
    return now?.value as T | undefined;
  }

  /** Once per place and kind of error. Never the message: JSON.parse quotes the text it failed on. */
  report(place: string, error: unknown): void {
    const { code, name } = error as NodeJS.ErrnoException;
    const line = `[agent-titles] ${place}: ${code ?? name}`;
    if (this.#reported.has(line)) return;
    this.#reported.add(line);
    console.error(line);
  }
}

function claudeProcess(file: string): ClaudeProcess {
  const { sessionId, name, nameSource, startedAt, sessionSince } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    pid: Number(path.basename(file, '.json')), conversationId: sessionId, name: nameSource === 'derived' ? null : usable(name),
    source: nameSource === 'user' || nameSource === 'collision' ? nameSource : 'auto',
    startedAt, since: sessionSince ?? startedAt,
  };
}

/**
 * Conversation id → title. Codex appends a line per rename, so the last one counts; a line without its newline is still
 * being written. The file is never rewritten: a damaged line stays, so it is left out instead of holding up all the others.
 */
function codexTitles(file: string, damaged: (error: unknown) => void): Map<string, string | null> {
  const titles = new Map<string, string | null>();
  for (const line of fs.readFileSync(file, 'utf8').split('\n').slice(0, -1)) {
    if (!line) continue;
    try {
      const { id, thread_name: name } = JSON.parse(line);
      titles.set(id, usable(name));
    } catch (error) { damaged(error); }
  }
  return titles;
}

function opencodeTitle(file: string, id: string): string | null {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT title, parent_id FROM session WHERE id = ?').get(id);
    return !row || row.parent_id || OPENCODE_DEFAULT.test(String(row.title)) ? null : usable(row.title);
  } finally { db.close(); }
}

/** The database and its write-ahead log, which holds the newest changes. */
function databaseVersion(file: string): string {
  const wal = fs.statSync(`${file}-wal`, { bigint: true, throwIfNoEntry: false });
  return `${version(file)} ${wal ? stamp(wal) : ''}`;
}

/** agy writes `title:"…"` first on the line, other fields may follow. */
function agyTitle(file: string): string | null {
  const literal = /^title:\s*("(?:[^"\\]|\\.)*")/m.exec(fs.readFileSync(file, 'utf8'));
  return literal && usable(JSON.parse(literal[1]!));
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Which terminal a process runs in. That never changes, so ps is asked once per process; a dead one stays dead when its pid is used again. */
class ProcessTerminals {
  /** Its ancestors. Empty for a process that is gone. */
  #ancestors = new Map<string, readonly number[]>();
  #strangers = new Map<string, number>();
  #asking: Promise<boolean> | null = null;

  /** rootPid: the first process of the terminal. A process seen for the first time runs nowhere until meet() has asked ps. */
  runsIn(rootPid: number, { pid, startedAt }: ClaudeProcess): boolean {
    const key = `${pid} ${startedAt}`;
    const chain = this.#ancestors.get(key);
    if (!chain && isAlive(pid)) {
      this.#strangers.set(key, pid);
      return false;
    }
    if (chain?.length && !isAlive(pid)) this.#ancestors.set(key, []);
    return !!this.#ancestors.get(key)?.includes(rootPid);
  }

  /** Null when there is nobody new. Otherwise whether it is known now where they run. */
  meet(): Promise<boolean> | null {
    if (!this.#asking && this.#strangers.size) this.#asking = this.#ask().finally(() => { this.#asking = null; });
    return this.#asking;
  }

  async #ask(): Promise<boolean> {
    const strangers = [...this.#strangers];
    this.#strangers.clear();
    try {
      const rows = await processRows();
      const running = new Set(rows.map(row => row.pid));
      // They were running before ps was, so one that is not in its list has ended
      for (const [key, pid] of strangers) this.#ancestors.set(key, running.has(pid) ? ancestorsOf(pid, rows) : []);
      return true;
    } catch (error) {
      console.error(`[agent-titles] ${(error as Error).message}`);
      return false;
    }
  }
}

/** The titles of every session with a running agent, and what each session remembers about them. */
export class SessionTitles {
  #bindings: TitleBindings;
  #env: NodeJS.ProcessEnv;
  #files = new FileValues();
  #processes = new ProcessTerminals();
  /** By pane id, as the ledger names them. */
  #terminals = new Map<string, Terminal>();
  #titles = new Map<Binding, AgentTitle>();

  constructor(bindings: TitleBindings, env: NodeJS.ProcessEnv = process.env) {
    this.#bindings = bindings;
    this.#env = env;
  }

  /** The terminals that exist now. Sessions in any other are left alone. */
  setTerminals(terminals: Terminal[]): void {
    this.#terminals = new Map(terminals.map(t => [ZMX_PANE_PREFIX + t.zmxName, t]));
  }

  /** refresh(), with the agents that have started since the last one. */
  async look(): Promise<void> {
    this.refresh();
    if (await this.meetNewAgents()) this.refresh();
  }

  /** The last refresh() saw agents it could not place yet: true when the next one can. Null when it knew them all. */
  meetNewAgents(): Promise<boolean> | null {
    return this.#processes.meet();
  }

  /** Look at every running agent. Call it once before the rows are built; it never throws. */
  refresh(): void {
    this.#files.round();
    this.#titles.clear();
    for (const entry of Object.values(this.#bindings.all())) {
      if (entry.endedAt || entry.migratedTo) continue;
      const terminal = this.#terminals.get(entry.tmuxPane);
      if (!terminal) continue;
      const title = this.#read(entry, terminal);
      if (title) this.#titles.set(entry, title);
      const state = this.#stateOf(entry);
      this.#remember(entry, title ? observeTitle(state, title) : state);
    }
  }

  fields(session: Session): TitleFields {
    const entry = this.#entryOf(session);
    return entry ? titleFields(this.#stateOf(entry), this.#titles.get(entry), session) : {};
  }

  /**
   * The terminal session has this name now, because somebody typed it in Hare. Also reaches a session whose agent has ended.
   * look() before this and before choose(): they read what the agent is called.
   */
  renamedInHare(name: string): void {
    this.refresh();   // a name typed in the agent just before counts as known
    const entry = this.#bindings.get(name);
    if (entry) this.#remember(entry, stateAfterRename(this.#stateOf(entry), this.#titles.get(entry)));
  }

  /** 'hare': do not show the agent's name, until chosen otherwise. 'agent': show it, until the next rename in Hare. */
  choose(session: Session, choice: TitleChoice): void {
    this.refresh();
    const entry = this.#entryOf(session);
    if (entry) this.#remember(entry, { ...this.#stateOf(entry) ?? noted(this.#titles.get(entry)), choice });
  }

  #entryOf({ sessionId, workerLaunchId }: Session): Binding | null {
    return this.#bindings.forActiveSession(sessionId, dashboardTmuxName, workerLaunchId);
  }

  /** What the session noted in this very terminal, or in the one the daemon recreated for this conversation after a reboot. */
  #stateOf(entry: Binding): TitleState | undefined {
    const terminal = this.#terminals.get(entry.tmuxPane);
    const known = terminal && entry.titles
      && (entry.titles.terminal === stampOf(terminal) || terminal.recoveryId === entry.conversationId);
    return known ? entry.titles : undefined;
  }

  /** The ledger keeps the state in memory and writes it with its next save when this one fails. */
  #remember(entry: Binding, state: TitleState | undefined): void {
    const terminal = this.#terminals.get(entry.tmuxPane);
    if (!state || !terminal) return;
    try {
      this.#bindings.setTitleState(entry, { ...state, terminal: stampOf(terminal) });
    } catch (error) { this.#files.report('agent-bindings.json', error); }
  }

  #read(entry: Binding, terminal: Terminal): AgentTitle | undefined {
    const { agent, conversationId } = entry;
    if (agent === 'claude') return this.#claude(entry, terminal);
    const root = agentRoot(agent, this.#env);
    let name: string | null | undefined;
    if (agent === 'codex') {
      const index = path.join(root, 'session_index.jsonl');
      name = this.#files.get(index, () => version(index), () => codexTitles(index, error => this.#files.report(index, error)))?.get(conversationId);
    } else if (agent === 'opencode') {
      name = this.#files.get(`${root} ${conversationId}`, () => databaseVersion(root), () => opencodeTitle(root, conversationId));
    } else {
      const file = path.join(root, 'annotations', `${conversationId}.pbtxt`);
      name = this.#files.get(file, () => version(file), () => agyTitle(file));
    }
    return { conversationId, name: name ?? null, source: 'auto', settled: true };
  }

  /** Two terminals can run one conversation, and a killed process leaves its file behind: only a process in this terminal counts. */
  #claude({ conversationId, configDir }: Binding, { pid }: Terminal): AgentTitle | undefined {
    const dir = path.join(configDir ?? agentRoot('claude', this.#env), 'sessions');
    const newest = this.#claudeProcesses(dir).filter(p => p.conversationId === conversationId && this.#processes.runsIn(pid, p))
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    return newest && { conversationId, name: newest.name, source: newest.source, settled: Date.now() - newest.since >= SETTLE_MS };
  }

  /** The directory also holds <pid>.<hash>.key files: only <pid>.json is ever opened. */
  #claudeProcesses(dir: string): ClaudeProcess[] {
    const names = this.#files.get(dir, null, () => fs.readdirSync(dir)) ?? [];
    return names.filter(name => /^\d+\.json$/.test(name)).flatMap((name) => {
      const file = path.join(dir, name);
      return this.#files.get(file, () => version(file), () => claudeProcess(file)) ?? [];
    });
  }
}
