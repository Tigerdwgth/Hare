import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type auth from './auth.js';
import { SyncError } from '../../lib/doc-sync-error.mts';
import { documentPlace, type DocumentPlace } from './document-place.mts';

/** In the features of whoami: this relay has project pages. */
export const PROJECT_PAGE_FEATURE = 'project-page/1';

// What a project page keeps besides the folder's own todos and documents (docs/project-page.md):
//   roots   directories of any machine whose documents the page lists live
//   docs    documents of sessions that were stopped, copied here before the session's own history is cleared
//   hidden  session documents the user has taken off the page
//   refused directories the user does not want here: none of them is ever added without a request
//   main    the project document: the one that says what the project is for and where it stands. A pointer like the others
// One row per folder in users.db. None of it gives access to anything: a directory is read under the rules of the file
// browser, and the document of a session only by those who may see that session.
//
// These do not belong in the folder's own document list: local-docs.mts lets a user comment on everything beside a
// document listed there.

type Ref = { machineId: string; sessionId: string };
export type Shown = { kind: 'html' | 'md' | 'feishu' | 'web'; target: string; title: string; at: number };
/** `auto`: nobody asked for it, sessions of the project work there (lib/project-roots.mts). */
export interface Root { id: string; machineId: string; path: string; at: number; auto?: true }
/** What a daemon says of a directory; several: it has come to hold several projects, so it is none. */
export interface ReportedRoot { path: string; level: 'mount' | 'suggest' | 'several' }
export type KeptDocument = Shown & Ref;
export interface ProjectPage { roots: Root[]; docs: KeptDocument[]; hidden: string[]; refused: string[]; main: DocumentPlace | null }
export type PageEdit =
  | { action: 'mount'; machineId: string; path: string }
  | { action: 'unmount'; id: string }
  | { action: 'refuse'; machineId: string; path: string }
  | { action: 'hide'; kind: Shown['kind']; machineId: string; target: string }
  | { action: 'main'; document: DocumentPlace | null };

export const MAX_ROOTS = 10, MAX_AUTO = 3;
const MAX_DOCS = 100, MAX_HIDDEN = 500, MAX_TEXT = 4096;
const KINDS = ['html', 'md', 'feishu', 'web'];

let accounts: typeof auth, db: Awaited<ReturnType<typeof auth.getDb>> | null = null;
const pages = new Map<string, ProjectPage>();
const empty = (): ProjectPage => ({ roots: [], docs: [], hidden: [], refused: [], main: null });

/** A file is one per machine, a link is the same everywhere. The browser builds the same key (project-work.ts). */
export const documentKey = (kind: Shown['kind'], machineId: string, target: string) => kind === 'html' || kind === 'md' ? `${machineId}\n${target}` : target;

export async function init(): Promise<number> {
  accounts = (await import('./auth.js')).default;   // it takes DB_PATH when it is loaded
  db = await accounts.getDb();
  db.run('CREATE TABLE IF NOT EXISTS project_pages (folder_id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  pages.clear();
  for (const [id, data] of db.exec('SELECT folder_id, data FROM project_pages')[0]?.values ?? []) {
    const { roots, docs, hidden, refused = [], main = null } = JSON.parse(String(data));   // before 2026-12-28 there was neither of the two
    pages.set(String(id), { roots, docs, hidden, refused, main });
  }
  return pages.size;
}

export const pageOf = (folderId: string): ProjectPage => pages.get(folderId) ?? empty();

/** All of them, or none when the disk refuses. */
function save(changes: Map<string, ProjectPage | null>): void {
  const write = (id: string, page: ProjectPage | null | undefined) => page
    ? db!.run('INSERT OR REPLACE INTO project_pages (folder_id, data) VALUES (?, ?)', [id, JSON.stringify({ v: 1, ...page })])
    : db!.run('DELETE FROM project_pages WHERE folder_id = ?', [id]);
  if (db) {
    for (const [id, page] of changes) write(id, page);
    try { accounts.saveDb(db); } catch (error) {
      for (const id of changes.keys()) write(id, pages.get(id));
      throw new SyncError('folder_save_failed', { detail: String(error) });
    }
  }
  for (const [id, page] of changes) if (page) pages.set(id, page); else pages.delete(id);
}

export function removePage(folderId: string): void {
  if (pages.has(folderId)) save(new Map([[folderId, null]]));
}

const directory = (value: string) => path.posix.isAbsolute(value) ? path.posix.resolve(value) : null;
const rootKey = ({ machineId, path: dir }: { machineId: string; path: string }) => `${machineId}\n${dir}`;

export function parsePageEdit(input: unknown): PageEdit {
  const invalid = (field: string): never => { throw new SyncError('sync_invalid_field', { field }); };
  if (!input || typeof input !== 'object') return invalid('body');
  const body = input as Record<string, unknown>;
  const text = (field: string): string => {
    const value = body[field];
    return typeof value === 'string' && value && value.length <= MAX_TEXT && !/[\0\r\n]/.test(value) ? value : invalid(field);
  };
  if (body.action === 'mount' || body.action === 'refuse') {
    const dir = directory(text('path'));
    return dir ? { action: body.action, machineId: text('machineId'), path: dir } : invalid('path');
  }
  if (body.action === 'unmount') return { action: 'unmount', id: text('id') };
  if (body.action === 'main') {
    const document = body.document === null ? null : documentPlace(body.document);
    return document === undefined ? invalid('document') : { action: 'main', document };
  }
  if (body.action !== 'hide') return invalid('action');
  if (!KINDS.includes(text('kind'))) return invalid('kind');
  return { action: 'hide', kind: body.kind as Shown['kind'], machineId: text('machineId'), target: text('target') };
}

export function editPage(folderId: string, edit: PageEdit): void {
  const page = pageOf(folderId);
  if (edit.action === 'mount') {
    // Asked for, it is no longer an automatic one: it stays whatever the sessions do
    const others = page.roots.filter(root => rootKey(root) !== rootKey(edit)), known = page.roots.find(root => rootKey(root) === rootKey(edit));
    if (known && !known.auto) return;
    if (others.length >= MAX_ROOTS) throw new SyncError('too_many_roots', { max: MAX_ROOTS });
    const root = { id: known?.id ?? randomUUID(), machineId: edit.machineId, path: edit.path, at: Date.now() };
    save(new Map([[folderId, { ...page, roots: [...others, root], refused: page.refused.filter(key => key !== rootKey(edit)) }]]));
  } else if (edit.action === 'unmount') {
    const roots = page.roots.filter(root => root.id !== edit.id);
    if (roots.length === page.roots.length) throw new SyncError('folder_item_not_found');
    const gone = page.roots.find(root => root.id === edit.id)!;
    save(new Map([[folderId, { ...page, roots, refused: [...page.refused.filter(key => key !== rootKey(gone)), rootKey(gone)] }]]));
  } else if (edit.action === 'main') {
    save(new Map([[folderId, { ...page, main: edit.document }]]));
  } else if (edit.action === 'refuse') {
    if (!page.refused.includes(rootKey(edit))) save(new Map([[folderId, { ...page, refused: [...page.refused, rootKey(edit)] }]]));
  } else {
    const key = documentKey(edit.kind, edit.machineId, edit.target);
    if (page.hidden.includes(key)) return;
    save(new Map([[folderId, {
      ...page, docs: page.docs.filter(doc => documentKey(doc.kind, doc.machineId, doc.target) !== key),
      hidden: [...page.hidden, key].slice(-MAX_HIDDEN),
    }]]));
  }
}

/**
 * Where a session of the project works, as its daemon reports it. Adds what is certain, takes back what has turned out to
 * hold several projects, and leaves alone whatever the user has decided. Returns whether the page has changed.
 */
export function takeReported(folderId: string, machineId: string, reported: ReportedRoot[]): boolean {
  const page = pageOf(folderId);
  let roots = page.roots;
  for (const { path: dir, level } of validRoots(reported)) {
    const key = rootKey({ machineId, path: dir }), known = roots.find(root => rootKey(root) === key);
    if (level === 'several' && known?.auto) roots = roots.filter(root => root !== known);
    else if (level === 'mount' && !known && !page.refused.includes(key) && roots.length < MAX_ROOTS && roots.filter(root => root.auto).length < MAX_AUTO) {
      roots = [...roots, { id: randomUUID(), machineId, path: dir, at: Date.now(), auto: true }];
    }
  }
  if (roots === page.roots) return false;
  save(new Map([[folderId, { ...page, roots }]]));
  return true;
}

/** What comes from a machine: only complete, ordinary paths. */
const validRoots = (reported: unknown): ReportedRoot[] => (Array.isArray(reported) ? reported : []).filter(root => typeof root?.path === 'string'
  && root.path.length <= MAX_TEXT && !/[\0\r\n]/.test(root.path) && directory(root.path) === root.path).slice(0, 10);

/** Directories the user could add with one press: those of the live sessions that are neither here nor refused. */
export function suggestedRoots(folderId: string, live: { machineId: string; roots: ReportedRoot[] }[]): { machineId: string; path: string }[] {
  const { roots, refused } = pageOf(folderId), known = new Set([...roots.map(rootKey), ...refused]);
  return live.flatMap(({ machineId, roots: found }) => validRoots(found).filter(root => root.level !== 'several').map(root => ({ machineId, path: root.path })))
    .filter(root => !known.has(rootKey(root)) && known.add(rootKey(root))).slice(0, MAX_AUTO);
}

/** Newest first, each document once, without the hidden ones. */
export function newestOnce(docs: KeptDocument[], hidden: readonly string[]): KeptDocument[] {
  const known = new Set(hidden);
  return [...docs].sort((a, b) => b.at - a.at).filter(({ kind, machineId, target }) => {
    const key = documentKey(kind, machineId, target);
    return !known.has(key) && known.add(key);
  }).slice(0, MAX_DOCS);
}

/** A stopped session leaves its documents in the folders it was in. Doing it again changes nothing. */
export function keepDocuments(folderIds: string[], { machineId, sessionId }: Ref, shown: Shown[]): void {
  if (!shown.length || !folderIds.length) return;
  const added = shown.map(({ kind, target, title, at }): KeptDocument => ({ kind, target, title, at, machineId, sessionId }));
  save(new Map(folderIds.map(id => {
    const page = pageOf(id);
    return [id, { ...page, docs: newestOnce([...added, ...page.docs], page.hidden) }];
  })));
}

export function _resetForTest(): void { db = null; pages.clear(); }
