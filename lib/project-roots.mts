// lib/project-roots.mts
// Which project a conversation works in (docs/project-page.md): the hooks report the directory of every tool call, here they are
// counted per conversation and per project directory. Almost every session is started in the home directory, so the directory
// it was started in says nothing.
//
// Only the calls of the session itself count. What its helpers do never changed the result (tried on 23 sessions, 2026-12-27),
// and passing their events on would cost a process for each of their calls.
// The project of a directory is found when the directory is first seen, because worktrees are often deleted soon after.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import atomic from './atomic-file.js';
import fileAccess from './file-access.js';
import git from './git-info.js';
import projectDocs from './project-docs.js';

export interface FoundRoot { path: string; git: boolean }
/** mount: the project certainly works there. suggest: perhaps. several: it has come to hold several projects, so it is none. */
export type Level = 'mount' | 'suggest' | 'several';
export interface ReportedRoot extends FoundRoot { level: Level }
interface Count { n: number; git: boolean }
interface Conversation { at: number; roots: Record<string, Count> }

export const MOUNT_CALLS = 20, MOUNT_SHARE = 0.1, SUGGEST_CALLS = 5;
const MAX_REPORTED = 5, MAX_CONVERSATIONS = 500, CHECKED_AGAIN_MS = 10 * 60_000, SAVE_DELAY_MS = 5_000;
const VERSION = 1;

// Below home these hold everybody's things, not one project
const NEVER_FIRST = /^(downloads|desktop|documents|library|movies|music|pictures|videos|public|templates|applications|snap)$/i;
const NEVER = /^(\..*|tmp|temp|backups?|node_modules)$/i;
/** Says that the whole is one project, whatever else lies in it. Instructions for agents do not: shared directories have them too. */
const OWN = /^(readme(\..+)?|package\.json|pyproject\.toml|cargo\.toml|go\.mod)$/i;
/** What lies at the top of a project. */
const MARKS = /^(\.git|readme(\..+)?|package\.json|pyproject\.toml|cargo\.toml|go\.mod|claude\.md|agents\.md)$/i;

/** The records of the Claude conversations that sessions still have open. */
export function recordsOf(bindings: { agent: string; conversationId: string; configDir?: string; endedAt?: number }[], home = os.homedir()): string[] {
  return bindings.filter(entry => entry.agent === 'claude' && !entry.endedAt).flatMap(({ conversationId, configDir }) => {
    const projects = path.join(configDir || path.join(home, '.claude'), 'projects');
    if (!fs.existsSync(projects)) return [];
    return fs.readdirSync(projects).map(name => path.join(projects, name, `${conversationId}.jsonl`)).filter(file => fs.existsSync(file));
  });
}

/** Whether it is no project but holds two or more of them. */
export async function holdsProjects(dir: string): Promise<boolean> {
  let found = 0;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  if (entries.some(entry => OWN.test(entry.name))) return false;
  for (const entry of entries) {
    if (!entry.isDirectory() || NEVER.test(entry.name)) continue;
    const inside = await fs.promises.readdir(path.join(dir, entry.name)).catch(() => []);
    if (inside.some(name => MARKS.test(name)) && ++found === 2) return true;
  }
  return false;
}

/** The project a directory belongs to: its main repository, else the first directory below home that does not hold several projects. */
export async function findRoot(cwd: string, { home = os.homedir(), access = {} }: { home?: string; access?: object } = {}): Promise<FoundRoot | null> {
  if (!path.isAbsolute(cwd)) return null;
  let real: string, top: string;
  try { [real, top] = await Promise.all([fs.promises.realpath(cwd), fs.promises.realpath(home)]); } catch { return null; }
  const allowed = (dir: string) => {
    const parts = path.relative(top, dir).split(path.sep);
    return parts[0] !== '' && parts[0] !== '..' && !NEVER_FIRST.test(parts[0]) && !parts.some(part => NEVER.test(part)) && !fileAccess.isBlockedPath(dir, access);
  };
  const info = await git.gitInfoForCwd(real);
  // A home directory kept in git is still a home directory
  if (info && info.repoRoot !== top) return allowed(info.repoRoot) ? { path: info.repoRoot, git: true } : null;
  if (!allowed(real)) return null;
  let dir = top;
  for (const part of path.relative(top, real).split(path.sep)) {
    dir = path.join(dir, part);
    if (!await holdsProjects(dir)) return { path: dir, git: false };
  }
  return null;
}

/** Whether the page would have anything to show of it. */
function hasDocument(root: string, access: object): boolean {
  try { return projectDocs.scanProjectDocs(root, { access, limits: { maxDocs: 1, maxEntries: 2000 } }).docs.length > 0; } catch { return false; }
}

interface Options {
  /** Where the counts are kept; without it only in memory. */
  file?: string;
  home?: string; access?: () => object; now?: () => number;
}

export class ProjectRoots {
  /** What is reported of a conversation has changed. */
  onChange: () => void = () => {};
  readonly #options: Options;
  #seeded = false;
  /** Until the old records are in, a share would be one of a part, and what is added to a page stays there. */
  #ready: boolean;
  readonly #since: number;
  readonly #conversations = new Map<string, Conversation>();
  /** cwd → its project, asked again after a while: a repository may have been made there since */
  readonly #found = new Map<string, { at: number; root: Promise<FoundRoot | null> }>();
  readonly #checked = new Map<string, { at: number; documents: boolean; several: boolean }>();
  #saving: NodeJS.Timeout | null = null;

  constructor(options: Options = {}) {
    this.#options = options;
    this.#since = this.#now;
    if (options.file) this.#load(options.file);
    this.#ready = !options.file || this.#seeded;
  }

  get #now() { return (this.#options.now ?? Date.now)(); }

  #load(file: string): void {
    try {
      const { version, conversations, seeded } = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Stopped before the old records were read: they will be read up to a later time, so what was counted would count twice
      if (version !== VERSION || !seeded) return;
      this.#seeded = true;
      for (const [id, kept] of Object.entries(conversations)) this.#conversations.set(id, kept as Conversation);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[project-roots] ${file} cannot be read, counting starts again: ${(error as Error).message}`);
    }
  }

  /** Never rejects: it is called from the timer that takes in the events of the hooks. */
  async add(conversation: string, cwd: string, calls = 1): Promise<void> {
    try {
      const before = JSON.stringify(this.of(conversation));
      await this.#count(conversation, cwd, calls);
      await this.#checkAll(conversation);
      if (JSON.stringify(this.of(conversation)) !== before) this.onChange();
    } catch (error) { console.error('[project-roots]', (error as Error).message); }
  }

  async #count(conversation: string, cwd: string, calls: number): Promise<void> {
    const { home, access } = this.#options, now = this.#now;
    let known = this.#found.get(cwd);
    if (!known || now - known.at > CHECKED_AGAIN_MS) {
      if (this.#found.size > MAX_CONVERSATIONS) this.#found.clear();
      this.#found.set(cwd, known = { at: now, root: findRoot(cwd, { home, access: access?.() }) });
    }
    const root = await known.root, kept = this.#conversations.get(conversation);
    if (!root && !kept) return;
    const entry = kept ?? { at: now, roots: {} };
    this.#conversations.delete(conversation);   // the one used last comes last
    this.#conversations.set(conversation, entry);
    entry.at = now;
    if (root) entry.roots[root.path] = { n: (entry.roots[root.path]?.n ?? 0) + calls, git: root.git };
    if (this.#conversations.size > MAX_CONVERSATIONS) this.#conversations.delete(this.#conversations.keys().next().value!);
    this.#save();
  }

  /** All of them: one that has come to hold several projects is not found any more, so nothing is added to it. */
  async #checkAll(conversation: string): Promise<void> {
    if (!this.#ready) return;
    for (const [dir, { n, git }] of Object.entries(this.#conversations.get(conversation)?.roots ?? {})) if (n >= SUGGEST_CALLS) await this.#check(dir, git);
  }

  async #check(root: string, git: boolean): Promise<void> {
    const now = this.#now, known = this.#checked.get(root);
    if (known && now - known.at < CHECKED_AGAIN_MS) return;
    const several = !git && await holdsProjects(root).catch(() => false);   // it may have been deleted since
    this.#checked.set(root, { at: now, several, documents: hasDocument(root, this.#options.access?.() ?? {}) });
  }

  /** After a start nothing is known yet of the directories counted before. */
  #checkSoon(root: string, git: boolean): void {
    this.#checked.set(root, { at: -Infinity, several: false, documents: false });
    void this.#check(root, git).then(() => { if (this.#checked.get(root)!.documents) this.onChange(); });
  }

  /** Counts once what the open Claude conversations did before this began to count: `records` gives their files. Never rejects. */
  async seed(records: () => string[]): Promise<void> {
    if (this.#ready) return;
    try {
      const args = [path.join(import.meta.dirname, 'project-roots-seed.mts'), String(this.#since), ...records()];
      const calls = await new Promise<string>((resolve, reject) => {
        const child = execFile(process.execPath, args, { maxBuffer: 16 << 20 }, (error, stdout) => error ? reject(error) : resolve(stdout));
        try { if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* it has ended already */ }
      });
      for (const [conversation, cwds] of Object.entries(JSON.parse(calls) as Record<string, Record<string, number>>)) {
        for (const [cwd, n] of Object.entries(cwds)) await this.#count(conversation, cwd, n);
      }
      this.#seeded = true;
      this.#save();
    } catch (error) { console.error('[project-roots] the old records could not be read:', (error as Error).message); }
    this.#ready = true;
    for (const conversation of this.#conversations.keys()) await this.#checkAll(conversation);
    this.onChange();
  }

  /** What the session row says. No counts: the row would change with every tool call. */
  of(conversation: string): ReportedRoot[] {
    if (!this.#ready) return [];
    const roots = Object.entries(this.#conversations.get(conversation)?.roots ?? {});
    const all = roots.reduce((sum, [, { n }]) => sum + n, 0);
    return roots.sort(([, a], [, b]) => b.n - a.n).flatMap(([root, { n, git }]): ReportedRoot[] => {
      if (n < SUGGEST_CALLS) return [];
      const checked = this.#checked.get(root);
      if (!checked) this.#checkSoon(root, git);
      if (!checked?.documents) return [];
      return [{ path: root, git, level: checked.several ? 'several' : n >= MOUNT_CALLS && n >= all * MOUNT_SHARE ? 'mount' : 'suggest' }];
    }).sort((a, b) => Number(a.level === 'suggest') - Number(b.level === 'suggest')).slice(0, MAX_REPORTED).sort((a, b) => a.path < b.path ? -1 : 1);
  }

  counts(conversation: string): Record<string, number> {
    return Object.fromEntries(Object.entries(this.#conversations.get(conversation)?.roots ?? {}).map(([root, { n }]) => [root, n]));
  }

  #save(): void {
    if (!this.#options.file || this.#saving) return;
    this.#saving = setTimeout(() => this.flush(), SAVE_DELAY_MS);
    this.#saving.unref();
  }

  flush(): void {
    if (!this.#saving) return;
    clearTimeout(this.#saving);
    this.#saving = null;
    try { atomic.writeFileAtomic(this.#options.file!, JSON.stringify({ version: VERSION, seeded: this.#seeded, conversations: Object.fromEntries(this.#conversations) }), { mode: 0o600 }); }
    catch (error) { console.error('[project-roots] not saved:', (error as Error).message); }
  }
}
