import { setTimeout as delay } from 'node:timers/promises';
import { SyncError, type ImageFile } from '../../lib/doc-sync-files.mts';
import type { Baseline, RemoteSnapshot } from './feishu-sync-state.mts';
import type { FeishuApi } from './feishu-api.mts';

export class RateLimited extends SyncError {
  retryAfter: number;
  constructor(retryAfter: number) { super('sync_rate_limited'); this.retryAfter = retryAfter; }
}
export function* uploadSequence(): Generator<{ kind: 'upload' } | { kind: 'backoff'; milliseconds: number }, void, RateLimited | undefined> {
  let backoff = 1000;
  for (;;) {
    const limited = yield { kind: 'upload' };
    if (!limited) return;
    yield { kind: 'backoff', milliseconds: limited.retryAfter || backoff };
    backoff = Math.min(backoff * 2, 60000);
  }
}
export async function retryUpload<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const sequence = uploadSequence();
  let step = sequence.next(), result: T | undefined;
  while (!step.done) {
    if (step.value.kind === 'backoff') { await delay(step.value.milliseconds, undefined, { signal }); step = sequence.next(); }
    else {
      try { result = await operation(); }
      catch (error) { if (!(error instanceof RateLimited)) throw error; step = sequence.next(error); continue; }
      step = sequence.next();
    }
  }
  return result!;
}
export type EditGuard = <T extends { document_revision_id: number }>(revision: number, operation: () => Promise<T>) => Promise<T>;
// A revision is advanced once per successful edit request, not once per inserted
// block. Never adopt an unexpected returned revision as our own baseline.
export function acceptEditRevision(before: number, after: number): void {
  if (after !== before + 1) throw new SyncError('sync_remote_changed');
}
type EditStep = { kind: 'revision' | 'write' } | { kind: 'backoff'; milliseconds: number };
export function* editSequence(revision: number): Generator<EditStep, void, number | RateLimited> {
  let backoff = 1000;
  for (;;) {
    const observed = yield { kind: 'revision' };
    if (observed !== revision) throw new SyncError('sync_remote_changed');
    const result = yield { kind: 'write' };
    if (result instanceof RateLimited) {
      yield { kind: 'backoff', milliseconds: result.retryAfter || backoff };
      backoff = Math.min(backoff * 2, 60000);
      continue;
    }
    acceptEditRevision(revision, result);
    return;
  }
}
export function documentEdits(api: FeishuApi, id: string, signal?: AbortSignal): EditGuard {
  return async <T extends { document_revision_id: number }>(revision: number, operation: () => Promise<T>): Promise<T> => {
    const sequence = editSequence(revision);
    let step = sequence.next(), result: T | undefined;
    while (!step.done) {
      if (step.value.kind === 'revision') step = sequence.next(await api.revision(id));
      else if (step.value.kind === 'backoff') {
        await delay(step.value.milliseconds, undefined, { signal });
        step = sequence.next(0);
      } else {
        try { result = await operation(); }
        catch (error) {
          if (!(error instanceof RateLimited)) throw error;
          step = sequence.next(error); continue;
        }
        step = sequence.next(result!.document_revision_id);
      }
    }
    return result!;
  };
}
export interface DocumentPort {
  revision(id: string): Promise<number>;
  read(id: string, filePath: string): Promise<RemoteSnapshot>;
  write(id: string, markdown: string, revision: number, readImage: (relative: string) => Promise<ImageFile>, baseline: Baseline | null): Promise<{ revision: number; blocks: import('./feishu-api.mts').Block[] }>;
}
/** For reading only: names of people and pictures are left out, so it is never written back. */
export interface DocumentText { id: string; title: string; revision: number; changedAt?: number; markdown: string }
export type DocumentOperation =
  | { kind: 'describe'; link: string; accept(value: { name: string; documentId: string | null }): void }
  | { kind: 'text'; link: string; known: DocumentText | null; /** null: it is still the known one */ accept(value: DocumentText | null): void }
  | { kind: 'revision'; id: string; accept(value: number): void }
  | { kind: 'read'; id: string; path: string; accept(value: RemoteSnapshot): void }
  | { kind: 'write'; id: string; markdown: string; revision: number; baseline: Baseline | null; readImage(relative: string): Promise<ImageFile>; accept(value: { revision: number; blocks: import('./feishu-api.mts').Block[] }): void };
export type DocumentRequest = DocumentOperation & { username: string; signal: AbortSignal; reject(error: unknown): void };
// The engine emits document operations; the adapter supplies observations and
// edit acknowledgments. The same queue is used by the live adapter and input-driven
// integration tests, without replacing the engine, filesystem, or Feishu HTTP.
export class DocumentChannel {
  queued: DocumentRequest[] = [];
  waiting: ((request: DocumentRequest) => void)[] = [];
  pending = new Set<DocumentRequest>();
  send<T>(username: string, signal: AbortSignal, operation: { kind: 'revision'; id: string } | { kind: 'describe'; link: string } | { kind: 'text'; link: string; known: DocumentText | null } | { kind: 'read'; id: string; path: string } | { kind: 'write'; id: string; markdown: string; revision: number; baseline: Baseline | null; readImage(relative: string): Promise<ImageFile> }): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const request = { ...operation, username, signal,
        accept: (value: T) => { this.pending.delete(request); resolve(value); },
        reject: (error: unknown) => { this.pending.delete(request); reject(error); },
      } as DocumentRequest;
      this.pending.add(request);
      const waiting = this.waiting.shift();
      if (waiting) waiting(request); else this.queued.push(request);
    });
  }
  next(): Promise<DocumentRequest> {
    const queued = this.queued.shift();
    return queued ? Promise.resolve(queued) : new Promise(resolve => this.waiting.push(resolve));
  }
  port(username: string, signal: AbortSignal): DocumentPort {
    return {
      revision: id => this.send<number>(username, signal, { kind: 'revision', id }),
      read: (id, path) => this.send<RemoteSnapshot>(username, signal, { kind: 'read', id, path }),
      write: (id, markdown, revision, readImage, baseline) => this.send(username, signal, { kind: 'write', id, markdown, revision, readImage, baseline }),
    };
  }
  close(): void {
    for (const request of this.pending) request.reject(new SyncError('sync_offline'));
    this.queued = [];
  }
}
export async function answerDocument(request: DocumentRequest, api: FeishuApi): Promise<void> {
  try {
    request.signal.throwIfAborted();
    switch (request.kind) {
      case 'describe': request.accept(await api.describe(request.link)); break;
      case 'text': request.accept(await api.text(request.link, request.known)); break;
      case 'revision': request.accept(await api.revision(request.id)); break;
      case 'read': request.accept(await api.read(request.id, request.path)); break;
      case 'write': {
        const revision = await api.write(request.id, request.markdown, request.revision, request.readImage, documentEdits(api, request.id, api.signal), request.baseline);
        request.accept({ revision, blocks: await api.blocks(request.id, revision) }); break;
      }
    }
  } catch (error) { request.reject(error); }
}
