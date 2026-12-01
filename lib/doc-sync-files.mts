import { SyncError } from './doc-sync-error.mts';
export { SyncError } from './doc-sync-error.mts';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fromMarkdown } from 'mdast-util-from-markdown';
import projectDocs from './project-docs.js';
import atomicFile from './atomic-file.js';

export const DOC_SYNC_FEATURE = 'doc-sync/2';
export interface FileTarget { root: string; path: string }
export interface ImageFile { path: string; data: string }
export interface FileSnapshot extends FileTarget { content: string; sha256: string | null; mtime: number }
export const sha256 = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex');
export const assetDirectory = (file: string): string => file.replace(/\.(md|markdown)$/i, '') + '.assets';
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif', '.tif', '.tiff']);
type CheckedFile = FileTarget & { absolute: string };
function checkProjectFile(root: string, absolutePath: string, access: object, image: boolean): CheckedFile | Error {
  const absolute = projectDocs.checkProjectPath(root, absolutePath, access);
  if (absolute instanceof Error) return absolute;
  const relative = path.relative(root, absolute).split(path.sep).join('/');
  if (projectDocs.privatePathReason(path.relative(root, absolutePath)) || projectDocs.privatePathReason(relative)) return new SyncError('sync_bad_path');
  if (image ? !imageExtensions.has(path.extname(relative).toLowerCase()) : !/\.(md|markdown)$/i.test(relative)) return new SyncError('sync_bad_path');
  return { root, path: relative, absolute };
}
function projectFile(root: string, absolutePath: string, access: object, image: boolean): CheckedFile {
  const file = checkProjectFile(root, absolutePath, access, image);
  if (file instanceof Error) throw file;
  return file;
}
async function checkedPath(target: FileTarget, access: object, image = false): Promise<CheckedFile> {
  if (!path.isAbsolute(target.root) || path.isAbsolute(target.path) || target.path.includes('\\') || target.path.split('/').some(p => !p || p === '..' || p === '.')) throw new SyncError('sync_bad_path');
  const suppliedRoot = fs.realpathSync(target.root);
  const root = fs.realpathSync((await projectDocs.resolveProjectRoot(suppliedRoot)).root);
  if (!fs.statSync(root).isDirectory()) throw new SyncError('sync_bad_path');
  return projectFile(root, path.resolve(suppliedRoot, target.path), access, image);
}
export async function readMarkdown(target: FileTarget, access: object = {}): Promise<FileSnapshot> {
  return readChecked(await checkedPath(target, access), access);
}
type MarkdownNode = ReturnType<typeof fromMarkdown>['children'][number];
type InlineNode = Extract<MarkdownNode, { type: 'paragraph' }>['children'][number];
type ImageLink = { url: string; start: number; end: number };
function localImageLinks(content: string): ImageLink[] {
  if (!content.includes('![')) return [];
  const links: ImageLink[] = [];
  const definitions = new Map<string, string>();
  const images: Extract<InlineNode, { type: 'image' | 'imageReference' }>[] = [];
  function visit(node: MarkdownNode | InlineNode): void {
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (node.type === 'image' || node.type === 'imageReference') images.push(node);
    if ('children' in node) node.children.forEach(visit);
  }
  fromMarkdown(content).children.forEach(visit);
  for (const node of images) {
    const url = node.type === 'image' ? node.url : definitions.get(node.identifier)!;
    if (!url || /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('/') || /[?#]/.test(url)) continue;
    let relative: string;
    try { relative = decodeURIComponent(url); }
    catch (error) { if (error instanceof URIError) continue; throw error; }
    if (path.isAbsolute(relative) || /[\\\0]/.test(relative) || !imageExtensions.has(path.extname(relative).toLowerCase())) continue;
    links.push({ url: relative, start: node.position!.start.offset!, end: node.position!.end.offset! });
  }
  return links;
}
export function snapshotSha256(content: string, images: Iterable<[string, string | null]>): string {
  const fingerprints = [...new Map(images)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return fingerprints.length ? sha256(JSON.stringify([sha256(content), fingerprints])) : sha256(content);
}
function imageBytes(absolute: string): Buffer | null {
  let fd: number;
  try { fd = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new SyncError('sync_bad_path');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}
function readChecked(file: CheckedFile, access: object, paths?: Set<string>): FileSnapshot {
  let stat: fs.Stats;
  try { stat = fs.statSync(file.absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { root: file.root, path: file.path, content: '', sha256: null, mtime: 0 };
    throw error;
  }
  if (!stat.isFile()) throw new SyncError('sync_bad_path');
  const content = fs.readFileSync(file.absolute, 'utf8');
  return { root: file.root, path: file.path, content, sha256: fingerprintMarkdown(file, content, access, paths), mtime: stat.mtimeMs };
}
function fingerprintMarkdown(file: CheckedFile, content: string, access: object, paths?: Set<string>): string {
  const fingerprints = new Map<string, string | null>();
  for (const link of localImageLinks(content)) {
    const source = path.resolve(path.dirname(file.absolute), link.url);
    const image = checkProjectFile(file.root, source, access, true);
    if (image instanceof Error) continue;
    paths?.add(source); paths?.add(image.absolute);
    if (fingerprints.has(image.path)) continue;
    const bytes = imageBytes(image.absolute);
    fingerprints.set(image.path, bytes === null ? null : sha256(bytes));
  }
  return snapshotSha256(content, fingerprints);
}
export async function readImage(target: FileTarget, access: object = {}): Promise<ImageFile> {
  const file = await checkedPath(target, access, true);
  if (!fs.statSync(file.absolute).isFile()) throw new SyncError('sync_bad_path');
  return { path: file.path, data: fs.readFileSync(file.absolute).toString('base64') };
}
// Publish the complete inode exclusively. A concurrently created file wins.
function publishNew(absolute: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  const temporary = path.join(path.dirname(absolute), '.' + randomUUID());
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.linkSync(temporary, absolute);
  } finally { fs.unlinkSync(temporary); }
}
function publishImage(dest: CheckedFile, data: Buffer, referenced: Set<string>, created: string[], access: object): string {
  const current = imageBytes(dest.absolute);
  let absolute = dest.absolute;
  if (current !== null || referenced.has(absolute)) {
    if (current !== null && current.equals(data)) return absolute;
    const { dir, name, ext } = path.parse(absolute);
    absolute = projectFile(dest.root, path.join(dir, name + '-' + sha256(data) + ext), access, true).absolute;
    const version = imageBytes(absolute);
    if (version !== null || referenced.has(absolute)) {
      if (version !== null && version.equals(data)) return absolute;
      absolute = path.join(dir, name + '-' + randomUUID() + ext);
    }
  }
  publishNew(absolute, data);
  created.push(absolute);
  return absolute;
}
export async function writeMarkdown(target: FileTarget, content: string, expected: string | null, images: ImageFile[], access: object = {}): Promise<FileSnapshot> {
  const file = await checkedPath(target, access);
  const assets = assetDirectory(file.path) + '/';
  const writes = await Promise.all(images.map(async image => {
    const dest = await checkedPath({ root: file.root, path: image.path }, access, true);
    if (!dest.path.startsWith(assets)) throw new SyncError('sync_bad_path');
    return { source: path.resolve(file.root, image.path), dest, data: Buffer.from(image.data, 'base64') };
  }));
  const check = (references?: Set<string>) => {
    const current = readChecked(file, access, references);
    if (current.sha256 !== expected) throw new SyncError('sync_precondition', { currentSha256: current.sha256 === null ? 'missing' : current.sha256 });
  };
  const references = new Set<string>();
  check(references);
  const created: string[] = [];
  const renamed = new Map<string, string>();
  let digest: string;
  try {
    for (const { source, dest, data } of writes) {
      const absolute = publishImage(dest, data, references, created, access);
      if (absolute !== dest.absolute) renamed.set(source, path.relative(path.dirname(file.absolute), absolute).split(path.sep).map(encodeURIComponent).join('/'));
    }
    if (renamed.size) {
      // Cloud exports use standalone inline image nodes. Keep identical prose and code intact.
      for (const link of localImageLinks(content).reverse()) {
        const url = renamed.get(path.resolve(path.dirname(file.absolute), link.url));
        if (url !== undefined) content = content.slice(0, link.start) + '![](' + url + ')' + content.slice(link.end);
      }
    }
    digest = fingerprintMarkdown(file, content, access);
    check();
    if (expected === null) {
      try { publishNew(file.absolute, content); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') check();
        throw error;
      }
    } else atomicFile.writeFileAtomic(file.absolute, content);
  } catch (error) {
    for (const absolute of created) fs.unlinkSync(absolute);
    throw error;
  }
  return { root: file.root, path: file.path, content, sha256: digest, mtime: fs.statSync(file.absolute).mtimeMs };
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
        this.watchDocument(file, target, version);
      } catch (error) { this.send({ type: 'doc_sync_changed', ...target, ...syncErrorFields(error) }); }
    }
  }
  watchDocument(file: CheckedFile, target: FileTarget, version: number): void {
    let last: string | null | undefined;
    let interests = new Map<string, Set<string>>();
    const active = new Map<string, fs.FSWatcher>();
    const failed = (error: unknown) => this.send({ type: 'doc_sync_changed', ...target, ...syncErrorFields(error) });
    const observe = () => {
      if (version !== this.watchVersion) return;
      const paths = new Set([file.absolute]);
      let snapshot: FileSnapshot | undefined;
      try { snapshot = readChecked(file, this.access(), paths); }
      catch (error) { failed(error); }
      interests = new Map();
      for (let source of paths) {
        // A referenced image may be in a directory the editor has yet to create.
        while (!fs.existsSync(path.dirname(source))) source = path.dirname(source);
        const dir = path.dirname(source);
        if (!interests.has(dir)) interests.set(dir, new Set());
        interests.get(dir)!.add(path.basename(source));
      }
      for (const [dir, watcher] of active) {
        if (interests.has(dir)) continue;
        watcher.close(); active.delete(dir); this.watchers.splice(this.watchers.indexOf(watcher), 1);
      }
      for (const dir of interests.keys()) {
        if (active.has(dir)) continue;
        const watcher = fs.watch(dir, (_event, name) => {
          if (name === null || interests.get(dir)?.has(name.toString()) || !fs.existsSync(dir)) {
            try { observe(); } catch (error) { failed(error); }
          }
        });
        watcher.on('error', failed);
        active.set(dir, watcher); this.watchers.push(watcher);
      }
      if (snapshot) {
        if (last !== undefined && last !== snapshot.sha256) this.send({ type: 'doc_sync_changed', ...target, sha256: snapshot.sha256 });
        last = snapshot.sha256;
      }
    };
    observe();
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
