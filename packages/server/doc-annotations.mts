import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import atomic from '../../lib/atomic-file.js';

export interface Quote {
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
}
export interface Author {
  username: string;
  kind: 'human' | 'agent';
  name: string;
  machineId: string;
  sessionId: string;
  agent: string;
}
export interface Comment {
  id: string;
  author: Author;
  text: string;
  createdAt: number;
  editedAt: number | null;
}
export interface Thread {
  id: string;
  machineId: string;
  path: string;
  quote: Quote;
  resolved: boolean;
  comments: Comment[];
}
export class AnnotationError extends Error {
  code: string;
  params: Record<string, string | number>;
  constructor(code: string, detail = '', params: Record<string, string | number> = { detail }) {
    super(detail || code);
    this.code = code;
    this.params = params;
  }
}
/**
 * 一段批注文字、一段引用的字数上限。全部批注在一个文件里，每次改动都整份重写，一条几十 MB 的会让所有人的改动都变慢。
 * 只在写入时查：已经存着的更长的照样载入。
 */
const MAX_TEXT = 100_000;
const obj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x);
const text = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
const time = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x) && x >= 0;
export function validQuote(x: unknown): x is Quote {
  return (
    obj(x) &&
    text(x.exact) &&
    typeof x.prefix === 'string' &&
    typeof x.suffix === 'string' &&
    Number.isSafeInteger(x.start) &&
    x.start >= 0
  );
}
export function documentRef(machineId: unknown, file: unknown): asserts machineId is string {
  if (
    !text(machineId) ||
    typeof file !== 'string' ||
    !path.posix.isAbsolute(file) ||
    !/\.(md|markdown|html|htm)$/i.test(file)
  )
    throw new AnnotationError('annotation_invalid');
}
export class AnnotationStore {
  file!: string;
  threads: Thread[] = [];
  init(dir: string) {
    const file = path.join(dir, 'doc-annotations.json');
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        this.file = file;
        this.threads = [];
        return;
      }
      throw e;
    }
    if (!obj(data) || ![1, 2].includes(data.version) || !Array.isArray(data.threads)) throw new Error('Invalid annotation store');
    const ids = new Set<string>();
    for (const t of data.threads) {
      if (
        !obj(t) ||
        !text(t.id) ||
        ids.has(t.id) ||
        !validQuote(t.quote) ||
        typeof t.resolved !== 'boolean' ||
        !Array.isArray(t.comments) ||
        !t.comments.length
      )
        throw new Error('Invalid annotation thread');
      ids.add(t.id);
      documentRef(t.machineId, t.path);
      if (data.version === 1) t.path = path.posix.normalize(t.path);
      for (const c of t.comments) {
        if (
          !obj(c) ||
          !text(c.id) ||
          ids.has(c.id) ||
          !text(c.text) ||
          !time(c.createdAt) ||
          !(c.editedAt === null || time(c.editedAt)) ||
          !obj(c.author)
        )
          throw new Error('Invalid annotation comment');
        ids.add(c.id);
        const a = c.author;
        if (
          !text(a.username) ||
          !text(a.name) ||
          !['human', 'agent'].includes(a.kind) ||
          !['machineId', 'sessionId', 'agent'].every((k) => typeof a[k] === 'string') ||
          (a.kind === 'agent' && (!a.machineId || !a.sessionId || !a.agent))
        )
          throw new Error('Invalid annotation author');
      }
    }
    if (data.version === 1) atomic.writeFileAtomic(file, JSON.stringify({ version: 2, threads: data.threads }, null, 2));
    this.file = file;
    this.threads = data.threads;
  }
  list(machineId: string, file: string) {
    return structuredClone(this.threads.filter((t) => t.machineId === machineId && t.path === file));
  }
  /** A renamed session stays the author of its comments. Returns the documents whose threads changed. */
  renameSession(machineId: string, oldId: string, newId: string): { machineId: string; path: string }[] {
    const next = structuredClone(this.threads);
    const changed = next.filter((t) => {
      const mine = t.comments.filter(({ author: a }) => a.kind === 'agent' && a.machineId === machineId && a.sessionId === oldId);
      for (const { author } of mine) {
        if (author.name === oldId) author.name = newId;
        author.sessionId = newId;
      }
      return mine.length > 0;
    });
    if (!changed.length) return [];
    this.save(next);
    return [...new Map(changed.map((t) => [JSON.stringify([t.machineId, t.path]), { machineId: t.machineId, path: t.path }])).values()];
  }
  private save(threads: Thread[]) {
    atomic.writeFileAtomic(this.file, JSON.stringify({ version: 2, threads }, null, 2));
    this.threads = threads;
  }
  change(machineId: string, file: string, author: Author, input: Record<string, any>): Thread[] {
    const next = structuredClone(this.threads);
    if (['create', 'reply', 'edit'].includes(input.action) && (!text(input.text) || !input.text.trim() || input.text.length > MAX_TEXT))
      throw new AnnotationError('annotation_invalid');
    const comment = (): Comment => ({
      id: randomUUID(),
      author,
      text: input.text,
      createdAt: Date.now(),
      editedAt: null,
    });
    if (input.action === 'create') {
      if (!validQuote(input.quote)) throw new AnnotationError('annotation_invalid');
      const { exact, prefix, suffix, start } = input.quote;
      if ([exact, prefix, suffix].some((s) => s.length > MAX_TEXT)) throw new AnnotationError('annotation_invalid');
      next.push({
        id: randomUUID(),
        machineId,
        path: file,
        quote: { exact, prefix, suffix, start },
        resolved: false,
        comments: [comment()],
      });
    } else {
      const t = next.find((t) => t.id === input.threadId && t.machineId === machineId && t.path === file);
      if (!t) throw new AnnotationError('annotation_not_found');
      if (input.action === 'reply') {
        const c = comment();
        if (author.kind === 'agent' && input.operationId !== undefined) {
          if (!text(input.operationId)) throw new AnnotationError('annotation_invalid');
          // Scope idempotency to the authenticated writer's machine and thread, not to its session: that can be renamed
          // before the retry. The receipt and the comment are the same disk write, including if the relay restarts before replying.
          c.id = createHash('sha256').update(JSON.stringify([
            author.username, author.machineId, t.id, input.operationId,
          ])).digest('hex');
          if (t.comments.some((item) => item.id === c.id)) return this.list(machineId, file);
        }
        t.comments.push(c);
      }
      else if (input.action === 'resolve') {
        if (typeof input.resolved !== 'boolean') throw new AnnotationError('annotation_invalid');
        t.resolved = input.resolved;
      } else if (input.action === 'edit' || input.action === 'delete') {
        const i = t.comments.findIndex((c) => c.id === input.commentId);
        if (i < 0) throw new AnnotationError('annotation_not_found');
        const a = t.comments[i].author;
        if (
          a.kind !== author.kind ||
          a.username !== author.username ||
          (a.kind === 'agent' && (a.machineId !== author.machineId || a.sessionId !== author.sessionId))
        )
          throw new AnnotationError('annotation_forbidden');
        if (input.action === 'edit') {
          t.comments[i].text = input.text;
          t.comments[i].editedAt = Date.now();
        } else {
          t.comments.splice(i, 1);
          if (!t.comments.length) next.splice(next.indexOf(t), 1);
        }
      } else throw new AnnotationError('annotation_invalid');
    }
    this.save(next);
    return this.list(machineId, file);
  }
}
