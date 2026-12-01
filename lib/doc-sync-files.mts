import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import projectDocs from './project-docs.js';
import atomicFile from './atomic-file.js';

export const DOC_SYNC_FEATURE = 'doc-sync/1';
export interface FileTarget { root: string; path: string }
export interface ImageFile { path: string; data: string }
export interface FileSnapshot extends FileTarget { content: string; sha256: string | null; mtime: number }
export class SyncError extends Error {
  code: string;
  params: Record<string, string | number>;
  constructor(code: string, params: Record<string, string | number> = {}) {
    super(code); this.code = code; this.params = params;
  }
}
export const sha256 = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex');
export const assetDirectory = (file: string): string => file.replace(/\.(md|markdown)$/i, '') + '.assets';
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif', '.tif', '.tiff']);
async function checkedPath(target: FileTarget, access: object, image = false): Promise<FileTarget & { absolute: string }> {
  if (!path.isAbsolute(target.root) || path.isAbsolute(target.path) || target.path.includes('\\') || target.path.split('/').some(p => !p || p === '..' || p === '.')) throw new SyncError('sync_bad_path');
  const suppliedRoot = fs.realpathSync(target.root);
  const root = fs.realpathSync((await projectDocs.resolveProjectRoot(suppliedRoot)).root);
  if (!fs.statSync(root).isDirectory()) throw new SyncError('sync_bad_path');
  const absolute = projectDocs.resolveInsideRoot(root, path.resolve(suppliedRoot, target.path), access);
  const relative = path.relative(root, absolute).split(path.sep).join('/');
  if (relative.startsWith('../') || projectDocs.privatePathReason(path.relative(root, path.resolve(suppliedRoot, target.path))) || projectDocs.privatePathReason(relative)) throw new SyncError('sync_bad_path');
  if (image ? !imageExtensions.has(path.extname(relative).toLowerCase()) : !/\.(md|markdown)$/i.test(relative)) throw new SyncError('sync_bad_path');
  return { root, path: relative, absolute };
}
export async function readMarkdown(target: FileTarget, access: object = {}): Promise<FileSnapshot> {
  return readChecked(await checkedPath(target, access));
}
function readChecked(file: FileTarget & { absolute: string }): FileSnapshot {
  let stat: fs.Stats;
  try { stat = fs.statSync(file.absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { root: file.root, path: file.path, content: '', sha256: null, mtime: 0 };
    throw error;
  }
  if (!stat.isFile()) throw new SyncError('sync_bad_path');
  const content = fs.readFileSync(file.absolute, 'utf8');
  return { root: file.root, path: file.path, content, sha256: sha256(content), mtime: stat.mtimeMs };
}
export async function readImage(target: FileTarget, access: object = {}): Promise<ImageFile> {
  const file = await checkedPath(target, access, true);
  if (!fs.statSync(file.absolute).isFile()) throw new SyncError('sync_bad_path');
  return { path: file.path, data: fs.readFileSync(file.absolute).toString('base64') };
}
export async function writeMarkdown(target: FileTarget, content: string, expected: string | null, images: ImageFile[], access: object = {}): Promise<FileSnapshot> {
  const file = await checkedPath(target, access);
  const assets = assetDirectory(file.path) + '/';
  const writes = await Promise.all(images.map(async image => {
    const dest = await checkedPath({ root: file.root, path: image.path }, access, true);
    if (!dest.path.startsWith(assets)) throw new SyncError('sync_bad_path');
    return { dest, data: Buffer.from(image.data, 'base64') };
  }));
  // No awaits between the precondition and atomic replacement.
  const current = readChecked(file);
  if (current.sha256 !== expected) throw new SyncError('sync_precondition', { currentSha256: current.sha256 === null ? 'missing' : current.sha256 });
  for (const { dest, data } of writes) atomicFile.writeFileAtomic(dest.absolute, data);
  atomicFile.writeFileAtomic(file.absolute, content);
  return readChecked(file);
}

type Message = Record<string, unknown>;
const str = (v: unknown): v is string => typeof v === 'string';
const targetValid = (v: unknown): v is FileTarget => !!v && typeof v === 'object' && str((v as FileTarget).root) && str((v as FileTarget).path);
export const DOC_SYNC_FIELDS: Record<string, Record<string, (v: unknown) => boolean>> = {
  doc_sync_read: { requestId: str, root: str, path: str },
  doc_sync_image: { requestId: str, root: str, path: str },
  doc_sync_write: { requestId: str, root: str, path: str, content: str, expected: v => v === null || str(v), images: v => Array.isArray(v) && v.every(x => x && str(x.path) && str(x.data)) },
  doc_sync_watch: { requestId: str, files: v => Array.isArray(v) && v.every(targetValid) },
};
export class DocSyncFiles {
  watchers: fs.FSWatcher[] = [];
  watchVersion = 0;
  send: (message: Message) => void;
  access: () => object;
  constructor(send: (message: Message) => void, access: () => object) { this.send = send; this.access = access; }
  close(): void { this.watchVersion++; for (const watcher of this.watchers) watcher.close(); this.watchers = []; }
  async watch(files: FileTarget[]): Promise<void> {
    this.close();
    const version = this.watchVersion;
    for (const target of files) {
      try {
        const file = await checkedPath(target, this.access());
        // A disconnect or newer watch list may arrive while git resolves the root.
        if (version !== this.watchVersion) return;
        let last = readChecked(file).sha256;
        // Watch the directory so editor save-by-rename keeps the subscription alive.
        const watcher = fs.watch(path.dirname(file.absolute), (_event, name) => {
          if (name !== null && name.toString() !== path.basename(file.absolute)) return;
          try {
            const snapshot = readChecked(file);
            if (snapshot.sha256 === last) return;
            last = snapshot.sha256;
            this.send({ type: 'doc_sync_changed', ...target, sha256: last });
          } catch (error) { this.send({ type: 'doc_sync_changed', ...target, ...syncErrorFields(error) }); }
        });
        watcher.on('error', error => this.send({ type: 'doc_sync_changed', ...target, ...syncErrorFields(error) }));
        this.watchers.push(watcher);
      } catch (error) { this.send({ type: 'doc_sync_changed', ...target, ...syncErrorFields(error) }); }
    }
  }
  async handle(msg: Message): Promise<void> {
    try {
      for (const [field, valid] of Object.entries(DOC_SYNC_FIELDS[msg.type as string])) {
        if (!valid(msg[field])) throw new SyncError('sync_invalid_field', { field });
      }
      const target = { root: msg.root as string, path: msg.path as string };
      let result: object;
      switch (msg.type) {
        case 'doc_sync_read': result = await readMarkdown(target, this.access()); break;
        case 'doc_sync_image': result = await readImage(target, this.access()); break;
        case 'doc_sync_write': result = await writeMarkdown(target, msg.content as string, msg.expected as string | null, msg.images as ImageFile[], this.access()); break;
        case 'doc_sync_watch': await this.watch(msg.files as FileTarget[]); result = {}; break;
        default: return;
      }
      this.send({ type: 'doc_sync_result', requestId: msg.requestId, ...result });
    } catch (error) { this.send({ type: 'doc_sync_result', requestId: msg.requestId, ...syncErrorFields(error) }); }
  }
}
export function syncErrorFields(error: unknown): { code: string; params: Record<string, string | number> } {
  if (error instanceof SyncError) return { code: error.code, params: error.params };
  return { code: 'sync_failed', params: { detail: error instanceof Error ? error.message : String(error) } };
}
