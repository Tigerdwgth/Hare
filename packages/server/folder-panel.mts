import { randomUUID } from 'node:crypto';
import { SyncError } from '../../lib/doc-sync-files.mts';
import { parseFeishuLink } from './feishu-api.mts';
export interface Todo { id: string; text: string; createdAt: number; completedAt: number | null }
export interface FeishuDocument { kind: 'feishu'; id: string; url: string; name: string; documentId: string | null }
export interface LocalDocument { kind: 'local'; id: string; name: string; machineId: string; path: string }
export interface WebDocument { kind: 'web'; id: string; url: string; name: string }
export type FolderDocument = FeishuDocument | LocalDocument | WebDocument;
export interface FolderPanel { todos: Todo[]; documents: FolderDocument[] }
export const emptyPanel = (): FolderPanel => ({ todos: [], documents: [] });
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && !/[\r\n]/.test(v);
const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
function webUrl(value: unknown): boolean {
  const url = typeof value === 'string' && URL.parse(value);
  return !!url && ['https:', 'http:'].includes(url.protocol);
}
export function documentLink(url: string): { kind: string; token: string } {
  return parseFeishuLink(url, /(^|\.)larksuite\.com$/.test(new URL(url).hostname) ? 'lark' : 'feishu', ['docx', 'wiki']);
}
const isDocumentLink = (url: string): boolean => {
  try { documentLink(url); return true; } catch { return false; }
};
export function validatePanel(value: unknown, migrateTodoTimes = false): asserts value is FolderPanel {
  if (!record(value) || !Array.isArray(value.todos) || !Array.isArray(value.documents)) throw new Error('Invalid folder panel');
  for (const rows of [value.todos, value.documents]) {
    const ids = new Set<string>();
    for (const row of rows) {
      if (!record(row) || !text(row.id) || ids.has(row.id)) throw new Error('Invalid or duplicate project item id');
      ids.add(row.id);
    }
  }
  for (const row of value.todos) {
    if (!text(row.text) || !time(row.createdAt) || !(row.completedAt === null || time(row.completedAt))) throw new Error('Invalid todo');
    if (row.completedAt !== null && row.completedAt < row.createdAt) {
      if (!migrateTodoTimes) throw new Error('Invalid todo');
      row.completedAt = row.createdAt;
    }
  }
  for (const row of value.documents) {
    if (row.kind === 'web') {
      if (typeof row.name !== 'string' || !webUrl(row.url)) throw new Error('Invalid web document');
      continue;
    }
    if (row.kind === 'local') {
      if (!text(row.machineId) || typeof row.name !== 'string' || typeof row.path !== 'string' || !row.path.startsWith('/') || !/\.(md|markdown|html|htm)$/i.test(row.path)) throw new Error('Invalid local document');
      continue;
    }
    if (row.kind !== 'feishu') throw new Error('Invalid document kind');
    if (typeof row.url !== 'string' || typeof row.name !== 'string' || !(row.documentId === null || text(row.documentId))) throw new Error('Invalid folder document');
    documentLink(row.url);
  }
}
export type PanelEdit = { collection: 'todos' | 'documents'; action: 'add' | 'edit' | 'delete' | 'move'; id?: string; text?: string; expectedText?: string; completed?: boolean; url?: string; name?: string; position?: number; kind?: FolderDocument['kind']; machineId?: string; path?: string };
export function parseEdit(input: unknown): PanelEdit {
  const invalid = (field: string): never => { throw new SyncError('sync_invalid_field', { field }); };
  if (!record(input)) return invalid('body');
  if (input.collection !== 'todos' && input.collection !== 'documents') return invalid('collection');
  if (!['add', 'edit', 'delete', 'move'].includes(String(input.action))) return invalid('action');
  if (input.action !== 'add' && !text(input.id)) return invalid('id');
  if (input.action === 'move' && (!Number.isSafeInteger(input.position) || Number(input.position) < 0)) return invalid('position');
  if (input.collection === 'todos') {
    if ((input.action === 'add' || input.text !== undefined) && !text(input.text)) return invalid('text');
    if (input.expectedText !== undefined && !text(input.expectedText)) return invalid('expectedText');
    if (input.completed !== undefined && typeof input.completed !== 'boolean') return invalid('completed');
  } else {
    if ((input.action === 'add' || input.name !== undefined) && typeof input.name !== 'string') return invalid('name');
    if (input.action === 'add') {
      if (input.kind === 'local') {
        if (!text(input.machineId)) return invalid('machineId');
        if (!text(input.path)) return invalid('path');
        return input as PanelEdit;
      }
      if (!webUrl(input.url)) return invalid('url');
      const document = isDocumentLink(input.url as string);
      // A pasted link carries no kind: Feishu documents get the Feishu viewer, anything else is a web page.
      if (input.kind === undefined) return { ...input, kind: document ? 'feishu' : 'web' } as PanelEdit;
      if (input.kind !== 'feishu' && input.kind !== 'web') return invalid('kind');
      if (input.kind === 'feishu' && !document) return invalid('url');
    }
  }
  return input as PanelEdit;
}
/** Apply an item operation to the latest tree, rather than replacing a browser's stale snapshot. */
export function editPanel(panel: FolderPanel, edit: PanelEdit, resolved?: { name: string; documentId: string | null }): FolderPanel {
  const next = structuredClone(panel);
  const rows = next[edit.collection];
  if (edit.action === 'add') {
    if (edit.collection === 'todos') next.todos.push({ id: randomUUID(), text: edit.text!, createdAt: Date.now(), completedAt: null });
    else if (edit.kind === 'local') next.documents.push({ kind: 'local', id: randomUUID(), name: edit.name!, machineId: edit.machineId!, path: edit.path! });
    else if (edit.kind === 'web') next.documents.push({ kind: 'web', id: randomUUID(), name: edit.name!, url: edit.url! });
    else next.documents.push({ kind: 'feishu', id: randomUUID(), url: edit.url!, name: resolved ? resolved.name : edit.name!, documentId: resolved ? resolved.documentId : documentLink(edit.url!).kind === 'docx' ? documentLink(edit.url!).token : null });
    return next;
  }
  const index = rows.findIndex(row => row.id === edit.id);
  if (index < 0) throw new SyncError('folder_item_not_found');
  if (edit.action === 'delete') rows.splice(index, 1);
  else if (edit.action === 'move') {
    const [row] = rows.splice(index, 1);
    (rows as (Todo | FolderDocument)[]).splice(edit.position!, 0, row);
  } else if (edit.collection === 'todos') {
    const row = next.todos[index];
    if (edit.expectedText !== undefined && row.text !== edit.expectedText && row.text !== edit.text)
      throw new SyncError('folder_todo_changed', { current: row.text });
    if (edit.text !== undefined) row.text = edit.text;
    if (edit.completed === false) row.completedAt = null;
    if (edit.completed === true && row.completedAt === null) row.completedAt = Math.max(row.createdAt, Date.now());
  } else if (edit.name !== undefined) next.documents[index].name = edit.name;
  return next;
}
