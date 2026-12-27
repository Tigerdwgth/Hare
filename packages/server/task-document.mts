// packages/server/task-document.mts
// The document a task is to be done from (docs/agent-tasks.md 2.11): a file of a machine, or a page with an address.
// It is only a pointer. Whoever opens it needs the same rights as for any other document.
import path from 'node:path';

/** In the features of whoami: create_task takes `doc`, and tasks carry it. */
export const TASK_DOCUMENT_FEATURE = 'task-doc/1';
export type TaskDocument = { machineId: string, path: string, name: string } | { url: string, name: string };

const MAX_NAME = 200, MAX_PLACE = 4096;
const line = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= max && !/[\0\r\n]/.test(value);
const isPage = (url: string) => /^https?:$/.test(URL.parse(url)?.protocol ?? '');

/** The document in a request of the browser; undefined when it is not one. */
export function taskDocument(value: unknown): TaskDocument | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { machineId, path: file, url, name } = value as Record<string, unknown>;
  if (!line(name, MAX_NAME)) return undefined;
  if (url !== undefined) return line(url, MAX_PLACE) && isPage(url) ? { url, name } : undefined;
  return line(machineId, MAX_NAME) && line(file, MAX_PLACE) && path.posix.isAbsolute(file) ? { machineId, path: path.posix.normalize(file), name } : undefined;
}

/** What the session that gets the task is told about it. */
export function documentLine(doc: TaskDocument, machineId: string): string {
  if ('url' in doc) return `依据的文档：${doc.name} ${doc.url}`;
  return doc.machineId === machineId ? `依据的文档：${doc.path}` : `依据的文档在另一台机器 ${doc.machineId} 上：${doc.path}`;
}
