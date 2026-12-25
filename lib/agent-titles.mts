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
import { dashboardTmuxName } from './pty-manager.js';

/** This daemon reports title / titleSource / agentTitle on session rows and accepts set_title_source. */
export const TITLES_CAPABILITY = 'titles/1';

const MAX_TITLE = 80;
/** Claude's registry shows the default name for up to 0.1 s before the typed one, at every start (measured with 2.1.358). */
const SETTLE_MS = 1000;
/** OpenCode's name for a conversation without a title. */
const OPENCODE_DEFAULT = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** name null: the agent has no usable title for this conversation. collision: Claude changed a name that was already taken. */
export type AgentTitle = { conversationId: string; name: string | null; source: 'user' | 'collision' | 'auto'; settled: boolean };
/** What a session remembers in agent-bindings.json. knownName: the last typed name seen; choice: what the user picked in the menu. */
export type TitleState = { conversationId: string; knownName: string | null; typedWins?: true; choice?: 'hare' | 'agent' };
export type TitleChoice = 'hare' | 'agent';
export type TitleFields = { title?: string; titleSource?: 'user' | 'auto'; agentTitle?: string };

type Binding = {
  agent: 'claude' | 'codex' | 'opencode' | 'agy'; conversationId: string; configDir?: string;
  endedAt?: number; migratedTo?: object; titles?: TitleState;
};
/** What this module needs of the binding ledger (lib/agent-bindings.js). */
export type TitleBindings = {
  all(): Record<string, Binding>;
  get(name: string): Binding | null;
  forActiveSession(sessionId: string, dashboardName: (id: string) => string, workerLaunchId?: string): Binding | null;
  setTitleState(entry: Binding, state: TitleState): void;
};
type Session = { sessionId: string; workerLaunchId?: string };
type ClaudeProcess = Omit<AgentTitle, 'settled'> & { startedAt: number; since: number };

/** One line of visible text, at most 80 characters; '' when nothing visible is left. Joiners stay: scripts and emoji need them. */
export function cleanTitle(raw: string): string {
  const line = raw.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/(?![\u200c\u200d])[\p{Cf}\p{Cs}]/gu, '')
    .replace(/\s+/g, ' ').trim();
  return /[^\s\u200c\u200d]/.test(line) ? [...line].slice(0, MAX_TITLE).join('').trim() : '';
}

const usable = (raw: unknown): string | null => (typeof raw === 'string' && cleanTitle(raw)) || null;

// ── The rule ─────────────────────────────────────────────────

const given = (a: AgentTitle): string | null => (a.source === 'user' || a.source === 'collision' ? a.name : null);

/** The state after seeing a title. The first name seen in a conversation is only noted; a different typed one wins later. */
function observeTitle(s: TitleState | undefined, a: AgentTitle): TitleState | undefined {
  const name = given(a);
  if (!a.settled) return s;
  if (!s) return { conversationId: a.conversationId, knownName: name };
  if (s.conversationId !== a.conversationId && (name === null || name !== s.knownName)) {
    return { conversationId: a.conversationId, knownName: name, ...(s.choice && { choice: s.choice }) };
  }
  const same = s.conversationId === a.conversationId ? s : { ...s, conversationId: a.conversationId };   // Claude's /clear keeps the name
  if (name === null || name === s.knownName) return same;
  return { ...same, knownName: name, ...(a.source === 'user' && { typedWins: true as const }) };
}

/** The state after a rename in Hare: the name inside the agent is noted again, so it has to change once more to win. */
function stateAfterRename(s: TitleState | undefined, a: AgentTitle | undefined): TitleState | undefined {
  if (!s && !a?.settled) return undefined;
  return {
    conversationId: a?.conversationId ?? s!.conversationId, knownName: (a && given(a)) ?? s?.knownName ?? null,
    ...(s?.choice === 'hare' && { choice: 'hare' as const }),
  };
}

function titleFields(s: TitleState | undefined, a: AgentTitle | undefined, session: Session): TitleFields {
  if (!a?.name || a.name === session.sessionId) return {};
  const auto = !session.workerLaunchId && isAutoSessionId(session.sessionId);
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

  /** versionOf null: always read. */
  get<T>(key: string, versionOf: (() => string) | null, read: () => T): T | undefined {
    const before = this.#used.get(key) ?? this.#kept.get(key);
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
    conversationId: sessionId, name: nameSource === 'derived' ? null : usable(name),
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

/** The titles of every session with a running agent, and what each session remembers about them. */
export class SessionTitles {
  #bindings: TitleBindings;
  #env: NodeJS.ProcessEnv;
  #files = new FileValues();
  #titles = new Map<Binding, AgentTitle>();

  constructor(bindings: TitleBindings, env: NodeJS.ProcessEnv = process.env) {
    this.#bindings = bindings;
    this.#env = env;
  }

  /** Look at every running agent. Call it once before the rows are built; it never throws. */
  refresh(): void {
    this.#files.round();
    this.#titles.clear();
    for (const entry of Object.values(this.#bindings.all())) {
      if (entry.endedAt || entry.migratedTo) continue;
      const title = this.#read(entry);
      if (!title) continue;
      this.#titles.set(entry, title);
      this.#remember(entry, observeTitle(entry.titles, title));
    }
  }

  fields(session: Session): TitleFields {
    const entry = this.#entryOf(session);
    return entry ? titleFields(entry.titles, this.#titles.get(entry), session) : {};
  }

  /** The terminal session has this name now, because somebody typed it in Hare. Also reaches a session whose agent has ended. */
  renamedInHare(name: string): void {
    this.refresh();   // a name typed in the agent just before counts as known
    const entry = this.#bindings.get(name);
    if (entry) this.#remember(entry, stateAfterRename(entry.titles, this.#titles.get(entry)));
  }

  /** 'hare': do not show the agent's name, until chosen otherwise. 'agent': show it, until the next rename in Hare. */
  choose(session: Session, choice: TitleChoice): void {
    this.refresh();
    const entry = this.#entryOf(session);
    if (!entry) return;
    const title = this.#titles.get(entry);
    const state = entry.titles ?? { conversationId: entry.conversationId, knownName: title ? given(title) : null };
    this.#remember(entry, { ...state, choice });
  }

  #entryOf({ sessionId, workerLaunchId }: Session): Binding | null {
    return this.#bindings.forActiveSession(sessionId, dashboardTmuxName, workerLaunchId);
  }

  /** The ledger keeps the state in memory and writes it with its next save when this one fails. */
  #remember(entry: Binding, state: TitleState | undefined): void {
    if (!state) return;
    try { this.#bindings.setTitleState(entry, state); } catch (error) { this.#files.report('agent-bindings.json', error); }
  }

  #read(entry: Binding): AgentTitle | undefined {
    const { agent, conversationId } = entry;
    if (agent === 'claude') return this.#claude(entry);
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

  /** Two terminals can run one conversation, and a killed process leaves its file behind: the newest process counts. */
  #claude({ conversationId, configDir }: Binding): AgentTitle | undefined {
    const dir = path.join(configDir ?? agentRoot('claude', this.#env), 'sessions');
    const newest = this.#claudeProcesses(dir).filter(p => p.conversationId === conversationId)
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
