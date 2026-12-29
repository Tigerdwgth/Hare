// packages/server/document-place.mts
// Where a document is: a file of a machine, or a page with an address.
// It is only a pointer. Whoever opens it needs the same rights as for any other document.
import path from 'node:path';

export type DocumentPlace = { machineId: string, path: string, name: string } | { url: string, name: string };

const MAX_NAME = 200, MAX_PLACE = 4096;
const line = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= max && !/[\0\r\n]/.test(value);
const isPage = (url: string) => /^https?:$/.test(URL.parse(url)?.protocol ?? '');

/** The document in a request of the browser; undefined when it is not one. */
export function documentPlace(value: unknown): DocumentPlace | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { machineId, path: file, url, name } = value as Record<string, unknown>;
  if (!line(name, MAX_NAME)) return undefined;
  if (url !== undefined) return line(url, MAX_PLACE) && isPage(url) ? { url, name } : undefined;
  return line(machineId, MAX_NAME) && line(file, MAX_PLACE) && path.posix.isAbsolute(file) ? { machineId, path: path.posix.normalize(file), name } : undefined;
}
