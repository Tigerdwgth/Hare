import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type auth from './auth.js';
import { SyncError } from '../../lib/doc-sync-error.mts';

// What a project page keeps besides the folder's own todos and documents (docs/project-page.md):
//   roots   directories of any machine whose documents the page lists live
//   docs    documents of sessions that were stopped, copied here before the session's own history is cleared
//   hidden  session documents the user has taken off the page
// One row per folder in users.db. None of it gives access to anything: a directory is read under the rules of the file
// browser, and the document of a session only by those who may see that session.
//
// These do not belong in the folder's own document list: local-docs.mts lets a user comment on everything beside a
// document listed there.

type Ref = { machineId: string; sessionId: string };
export type Shown = { kind: 'html' | 'md' | 'feishu' | 'web'; target: string; title: string; at: number };
export interface Root { id: string; machineId: string; path: string; at: number }
export type KeptDocument = Shown & Ref;
export interface ProjectPage { roots: Root[]; docs: KeptDocument[]; hidden: string[] }
export type PageEdit =
  | { action: 'mount'; machineId: string; path: string }
  | { action: 'unmount'; id: string }
  | { action: 'hide'; kind: Shown['kind']; machineId: string; target: string };

export const MAX_ROOTS = 10;
const MAX_DOCS = 100, MAX_HIDDEN = 500, MAX_TEXT = 4096;
const KINDS = ['html', 'md', 'feishu', 'web'];

let accounts: typeof auth, db: Awaited<ReturnType<typeof auth.getDb>> | null = null;
const pages = new Map<string, ProjectPage>();
const empty = (): ProjectPage => ({ roots: [], docs: [], hidden: [] });

/** A file is one per machine, a link is the same everywhere. The browser builds the same key (project-work.ts). */
export const documentKey = (kind: Shown['kind'], machineId: string, target: string) => kind === 'html' || kind === 'md' ? `${machineId}\n${target}` : target;

export async function init(): Promise<number> {
  accounts = (await import('./auth.js')).default;   // it takes DB_PATH when it is loaded
  db = await accounts.getDb();
  db.run('CREATE TABLE IF NOT EXISTS project_pages (folder_id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  pages.clear();
  for (const [id, data] of db.exec('SELECT folder_id, data FROM project_pages')[0]?.values ?? []) {
    const { roots, docs, hidden } = JSON.parse(String(data));
    pages.set(String(id), { roots, docs, hidden });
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

export function parsePageEdit(input: unknown): PageEdit {
  const invalid = (field: string): never => { throw new SyncError('sync_invalid_field', { field }); };
  if (!input || typeof input !== 'object') return invalid('body');
  const body = input as Record<string, unknown>;
  const text = (field: string): string => {
    const value = body[field];
    return typeof value === 'string' && value && value.length <= MAX_TEXT && !/[\0\r\n]/.test(value) ? value : invalid(field);
  };
  if (body.action === 'mount') {
    const dir = text('path');
    return path.posix.isAbsolute(dir) ? { action: 'mount', machineId: text('machineId'), path: path.posix.resolve(dir) } : invalid('path');
  }
  if (body.action === 'unmount') return { action: 'unmount', id: text('id') };
  if (body.action !== 'hide') return invalid('action');
  if (!KINDS.includes(text('kind'))) return invalid('kind');
  return { action: 'hide', kind: body.kind as Shown['kind'], machineId: text('machineId'), target: text('target') };
}

export function editPage(folderId: string, edit: PageEdit): void {
  const page = pageOf(folderId);
  if (edit.action === 'mount') {
    if (page.roots.some(root => root.machineId === edit.machineId && root.path === edit.path)) return;
    if (page.roots.length >= MAX_ROOTS) throw new SyncError('too_many_roots', { max: MAX_ROOTS });
    const root = { id: randomUUID(), machineId: edit.machineId, path: edit.path, at: Date.now() };
    save(new Map([[folderId, { ...page, roots: [...page.roots, root] }]]));
  } else if (edit.action === 'unmount') {
    const roots = page.roots.filter(root => root.id !== edit.id);
    if (roots.length === page.roots.length) throw new SyncError('folder_item_not_found');
    save(new Map([[folderId, { ...page, roots }]]));
  } else {
    const key = documentKey(edit.kind, edit.machineId, edit.target);
    if (page.hidden.includes(key)) return;
    save(new Map([[folderId, {
      ...page, docs: page.docs.filter(doc => documentKey(doc.kind, doc.machineId, doc.target) !== key),
      hidden: [...page.hidden, key].slice(-MAX_HIDDEN),
    }]]));
  }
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
