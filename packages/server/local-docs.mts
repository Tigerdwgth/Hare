import protocol from '../../lib/messaging/protocol.js';
import { randomUUID } from 'node:crypto';
import { AnnotationStore, AnnotationError, documentRef, type Author } from './doc-annotations.mts';
const shellArg = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
type CallerRequest = { machineId: string; requestId: string };

/** Documents use the existing authenticated file-browser permission, with daemon filesystem checks. */
export class LocalDocs {
  relay: any;
  store = new AnnotationStore();
  pending = new Map<
    string,
    { machineId: string; caller?: CallerRequest; resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  subscriptions = new WeakMap<object, Map<string, { machineId: string; requested: string; file: string | null }>>();
  constructor(relay: any) {
    this.relay = relay;
  }
  check(machineId: string, file: string, caller?: CallerRequest): Promise<{ path: string }> {
    if (!this.relay.machines.has(machineId)) return Promise.reject(new AnnotationError('annotation_offline'));
    if (!this.relay.machines.get(machineId).capabilities?.includes('local-docs/1'))
      return Promise.reject(new AnnotationError('annotation_upgrade'));
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new AnnotationError('annotation_no_response'));
      }, 15000);
      this.pending.set(requestId, { machineId, caller, resolve, reject, timer });
      this.relay._toMachine(machineId, { type: 'local_doc_check', requestId, path: file });
    });
  }
  machine(machineId: string, msg: any): boolean {
    if (msg.type !== 'local_doc_checked') return false;
    const p = this.pending.get(msg.requestId);
    if (p && p.machineId === machineId) {
      clearTimeout(p.timer);
      this.pending.delete(msg.requestId);
      if (msg.error)
        p.reject(
          new AnnotationError(
            typeof msg.code === 'string' ? msg.code : 'annotation_failed',
            String(msg.error),
            msg.params,
          ),
        );
      else if (typeof msg.path !== 'string') p.reject(new AnnotationError('annotation_invalid'));
      else p.resolve({ path: msg.path });
    }
    return true;
  }
  closed(machineId: string) {
    for (const [id, p] of this.pending)
      if (p.machineId === machineId || p.caller?.machineId === machineId) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.reject(new AnnotationError('annotation_offline'));
      }
  }
  cancel(machineId: string, requestId: string) {
    for (const [id, p] of this.pending) {
      if (p.caller?.machineId !== machineId || p.caller.requestId !== requestId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new AnnotationError('cancelled'));
    }
  }
  watching(browser: object, msg: any) {
    return !!this.subscriptions.get(browser)?.get(JSON.stringify([msg.machineId, msg.path]))?.file;
  }
  push(machineId: string, file: string) {
    const threads = this.store.list(machineId, file);
    for (const browser of this.relay.browsers.values()) {
      const subscriptions = this.subscriptions.get(browser);
      if (!subscriptions) continue;
      for (const subscription of subscriptions.values()) {
        if (subscription.machineId === machineId && subscription.file === file)
          this.relay._sendTo(browser, { type: 'doc_annotations', machineId, path: subscription.requested, threads });
      }
    }
  }
  async browser(browser: any, msg: any) {
    const reply = (fields: object) =>
      this.relay._sendTo(browser, { type: 'doc_annotation_result', requestId: msg.requestId, ...fields });
    try {
      documentRef(msg.machineId, msg.path);
      const key = JSON.stringify([msg.machineId, msg.path]);
      if (msg.action === 'unsubscribe') {
        this.subscriptions.get(browser)?.delete(key);
        reply({ ok: true });
        return;
      }
      if (msg.action === 'subscribe') {
        let keys = this.subscriptions.get(browser);
        if (!keys) {
          keys = new Map();
          this.subscriptions.set(browser, keys);
        }
        const subscription = { machineId: msg.machineId, requested: msg.path, file: null as string | null };
        keys.set(key, subscription);
        try {
          const { path: file } = await this.check(msg.machineId, msg.path);
          subscription.file = file;
          reply({ threads: this.store.list(msg.machineId, file), username: browser.user.username });
        } catch (error) {
          if (keys.get(key) === subscription) keys.delete(key);
          throw error;
        }
        return;
      }
      const { path: file } = await this.check(msg.machineId, msg.path);
      if (msg.action === 'assign') {
        const target = msg.target;
        if (
          !target ||
          typeof target.machineId !== 'string' ||
          typeof target.sessionId !== 'string' ||
          !this.relay._canAccess(browser, target.machineId, target.sessionId)
        )
          throw new AnnotationError('annotation_forbidden');
        const machine = this.relay.machines.get(target.machineId);
        const session = machine && machine.sessions.find((s: any) => (s.sessionId || s.id) === target.sessionId);
        if (!session || !['claude', 'codex', 'opencode'].includes(session.agent))
          throw new AnnotationError('annotation_not_agent');
        const thread = this.store.list(msg.machineId, file).find((t) => t.id === msg.threadId);
        if (!thread) throw new AnnotationError('annotation_not_found');
        const command = `hare annotations reply --machine ${shellArg(msg.machineId)} --path ${shellArg(file)} --thread ${shellArg(thread.id)} -m 'Your reply'`;
        if (!machine.capabilities.includes('local-docs/1')) throw new AnnotationError('annotation_upgrade');
        const body = `Document: ${file}\nMachine: ${msg.machineId}\nThread: ${thread.id}\nReply using: ${command}\nYou may reply only, or edit the document and reply explaining the changes.\nQuote: ${thread.quote.exact}\n${thread.comments.map((c) => `${c.author.name}: ${c.text}`).join('\n')}`;
        // Use the existing delivery limit while preserving the entire quotation and discussion.
        for (let start = 0; start < body.length;) {
          let end = Math.min(start + protocol.MAX_TEXT, body.length);
          if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
          const message = this.relay._agents.createUserMessage({
            fromUser: browser.user.username,
            principal: browser.user.username,
            to: target,
            text: body.slice(start, end),
            questionId: undefined,
          });
          this.relay._agents._dispatch(message);
          start = end;
        }
        reply({ ok: true });
      } else {
        const author: Author = {
          kind: 'human',
          username: browser.user.username,
          name: browser.user.username,
          machineId: '',
          sessionId: '',
          agent: '',
        };
        this.store.change(msg.machineId, file, author, msg);
        this.push(msg.machineId, file);
        reply({ ok: true });
      }
    } catch (e) {
      const error = e as Error & { code?: string };
      reply({
        error: error.message,
        code: error instanceof AnnotationError ? error.code : 'annotation_failed',
        params: error instanceof AnnotationError ? error.params : { detail: error.message },
      });
    }
  }
  agent(caller: any, msg: any, machineId: string) {
    const callerAgent =
      this.relay.machines
        .get(machineId)
        ?.sessions.find((s: any) => (s.sessionId || s.id) === caller.sessionId)?.agent || 'unknown';
    void (async () => {
      const fileMachine = msg.documentMachine;
      documentRef(fileMachine, msg.path);
      if (caller.shared && fileMachine !== machineId) throw new AnnotationError('annotation_forbidden');
      const { path: file } = await this.check(fileMachine, msg.path, { machineId, requestId: msg.requestId });
      if (!['list', 'read', 'reply', 'resolve'].includes(msg.action)) throw new AnnotationError('annotation_invalid');
      let threads = this.store.list(fileMachine, file);
      if (msg.action === 'list') threads = threads.filter((t) => !t.resolved);
      else if (msg.action === 'read') {
        threads = threads.filter((t) => t.id === msg.threadId);
        if (!threads.length) throw new AnnotationError('annotation_not_found');
      } else {
        const s = this.relay.machines
          .get(machineId)
          ?.sessions.find((s: any) => (s.sessionId || s.id) === caller.sessionId);
        const author: Author = {
          kind: 'agent',
          username: caller.principal,
          name: caller.sessionId,
          machineId,
          sessionId: caller.sessionId,
          agent: s?.agent || callerAgent,
        };
        threads = this.store.change(fileMachine, file, author, { ...msg, resolved: true });
        this.push(fileMachine, file);
      }
      this.relay._agents._reply(machineId, msg.requestId, { result: { threads } });
    })().catch((e: Error & { code?: string }) =>
      this.relay._agents._replyError(machineId, msg.requestId, {
        code: e instanceof AnnotationError ? e.code : 'annotation_failed',
        message: e.message,
      }),
    );
  }
}
