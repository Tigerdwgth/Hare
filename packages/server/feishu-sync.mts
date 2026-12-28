import { FeishuTexts } from './feishu-text.mts';
import { DocumentChannel, answerDocument } from './feishu-document.mts';
import { randomUUID, randomBytes } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import auth from './auth.js';
import { SyncError, syncErrorFields, DOC_SYNC_FEATURE, sha256, snapshotSha256, type FileSnapshot, type ImageFile } from '../../lib/doc-sync-files.mts';
import { FeishuApi, exchangeToken, hosts, SCOPES, feishuConfig, parseFeishuLink, type FeishuConfig } from './feishu-api.mts';
import { FeishuStore, type Tokens } from './feishu-store.mts';
import { decideSync, type Binding, type RemoteSnapshot } from './feishu-sync-state.mts';
interface Relay {
  machines: Map<string, { ws: { readyState: number }; capabilities: string[] }>;
  _toMachine(machineId: string, message: object): boolean;
}
interface Pending { machineId: string; resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
export interface BindInput { machineId: string; root: string; path: string; mode: 'create' | 'bind' | 'import'; link: string; folder: string }
export class FeishuSync {
  relay: Relay;
  store: FeishuStore;
  config: FeishuConfig;
  pending = new Map<string, Pending>();
  running = new Map<string, Promise<Binding>>();
  polling = new Set<string>();
  removing = new Set<string>();
  refreshes = new Map<string, { refresh: string; promise: Promise<string> }>();
  states = new Map<string, { username: string; redirect: string; returnPath: string; expires: number; tv: number; nonce: string; exchanging: boolean }>();
  controller = new AbortController();
  timer: NodeJS.Timeout;
  keeper: NodeJS.Timeout;
  creatingPaths = new Set<string>();
  accounts = new Map<string, AbortController>();
  documents = new DocumentChannel();
  texts = new FeishuTexts(this);
  constructor(relay: Relay, store: FeishuStore, config: FeishuConfig) {
    this.relay = relay; this.store = store; this.config = config;
    this.timer = setInterval(() => this.detach(this.poll()), 20000);
    this.timer.unref();
    this.keeper = setInterval(() => void this.keep(), 3600_000);
    this.keeper.unref();
  }
  static async create(relay: Relay): Promise<FeishuSync | null> {
    const config = feishuConfig();
    if (!config) return null;
    const sync = new FeishuSync(relay, new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens')), config);
    sync.serveDocuments();
    return sync;
  }
  serveDocuments(): void {
    const consume = async (): Promise<void> => {
      while (!this.controller.signal.aborted) {
        const request = await this.documents.next();
        void answerDocument(request, this.api(request.username, request.signal));
      }
    };
    void consume();
  }
  close(): void {
    clearInterval(this.timer); clearInterval(this.keeper); this.controller.abort();
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new SyncError('sync_offline')); }
    this.pending.clear(); this.states.clear(); this.documents.close();
    this.store.flush();
  }
  accountSignal(username: string): AbortSignal {
    let account = this.accounts.get(username);
    if (!account) { account = new AbortController(); this.accounts.set(username, account); }
    return account.signal;
  }
  api(username: string, account = this.accountSignal(username)): FeishuApi { return new FeishuApi(this.config.domain, () => this.accessToken(username), AbortSignal.any([this.controller.signal, account]), access => this.store.expireIfCurrent(username, access)); }
  async accessToken(username: string): Promise<string> {
    const tokens = this.store.connection(username);
    if (!tokens) throw new SyncError('sync_reauthorize');
    const existing = this.refreshes.get(username);
    if (existing && existing.refresh === tokens.refresh) return existing.promise;
    if (tokens.expiresAt > Date.now() + 60000) return tokens.access;
    if (tokens.refreshExpiresAt <= Date.now()) { this.store.expireIfCurrent(username, tokens.access); throw new SyncError('sync_reauthorize'); }
    const refresh = (async () => {
      try {
        const response = await exchangeToken(this.config, { grant_type: 'refresh_token', refresh_token: tokens.refresh }, this.controller.signal);
        const next = tokensFrom(response);
        // Disconnect/reconnect while a refresh is in flight must not restore the old account.
        this.finishRefresh(username, tokens, next); return next.access;
      } catch (error) {
        if (error instanceof SyncError && error.code === 'sync_reauthorize') this.store.expireIfCurrent(username, tokens.access);
        throw error;
      } finally { if (this.refreshes.get(username)?.refresh === tokens.refresh) this.refreshes.delete(username); }
    })();
    this.refreshes.set(username, { refresh: tokens.refresh, promise: refresh }); return refresh;
  }
  /** A sign-in ends when it is not renewed for some days. Once a day is enough for those nobody uses meanwhile. */
  async keep(renew: (username: string) => Promise<unknown> = username => this.accessToken(username)): Promise<void> {
    for (const username of this.store.unusedSince(Date.now() - 22 * 3600_000)) {
      try { await renew(username); }
      catch (error) { console.error('[feishu] sign-in not renewed:', error instanceof SyncError ? error.code : error); }
    }
  }
  finishRefresh(username: string, previous: Tokens, next: Tokens): void {
    const current = this.store.connection(username);
    if (!current || current.refresh !== previous.refresh) throw new SyncError('sync_connection_changed');
    this.store.connect(username, next);
  }
  authorize(username: string, origin: string, returnPath: string, nonce: string): string {
    for (const [key, state] of this.states) if (state.expires < Date.now()) this.states.delete(key);
    const state = randomBytes(24).toString('base64url');
    const redirect = `${origin}/api/feishu/callback`;
    this.states.set(state, { username, redirect, returnPath: returnPath === '/m' ? '/m' : '/', expires: Date.now() + 300000, tv: auth.tokenVersionOf(username)!, nonce, exchanging: false });
    const url = new URL(`https://${hosts(this.config.domain).accounts}/open-apis/authen/v1/authorize`);
    url.search = new URLSearchParams({ client_id: this.config.appId, response_type: 'code', redirect_uri: redirect, scope: (this.config.domain === 'feishu' ? [...SCOPES, 'drive:drive'] : SCOPES).join(' '), state }).toString();
    return url.href;
  }
  async callback(stateKey: string, code: string, denied: boolean, nonce: string): Promise<string> {
    const state = this.states.get(stateKey);
    if (!state || !nonce || state.nonce !== nonce || state.exchanging || state.expires < Date.now() || auth.tokenVersionOf(state.username) !== state.tv) throw new SyncError('sync_oauth_state');
    state.exchanging = true;
    try {
      if (denied) return `${state.returnPath}?feishu=denied`;
      const response = await exchangeToken(this.config, { grant_type: 'authorization_code', code, redirect_uri: state.redirect }, this.controller.signal);
      // Disconnect removes even authorizations whose token exchange is in flight.
      this.finishAuthorization(stateKey, state, tokensFrom(response));
      for (const b of this.store.bindings.values()) if (b.username === state.username) this.schedule(b.id);
      return `${state.returnPath}?feishu=connected`;
    } finally { this.states.delete(stateKey); }
  }
  finishAuthorization(stateKey: string, state: NonNullable<ReturnType<typeof this.states.get>>, tokens: Tokens): void {
    if (this.states.get(stateKey) !== state || auth.tokenVersionOf(state.username) !== state.tv) throw new SyncError('sync_oauth_state');
    this.store.connect(state.username, tokens);
    this.texts.forget(state.username);
  }
  connectionStatus(username: string): 'connected' | 'disconnected' | 'reauthorize' {
    try { return this.store.connection(username) ? 'connected' : 'disconnected'; }
    catch (error) { if (error instanceof SyncError && error.code === 'sync_reauthorize') return 'reauthorize'; throw error; }
  }
  list(username: string): object {
    return { enabled: true, connection: this.connectionStatus(username), bindings: [...this.store.bindings.values()].filter(b => b.username === username).map(b => this.summary(b)), machines: [...this.relay.machines.keys()] };
  }
  summary(b: Binding): object {
    const { id, machineId, root, path, url, documentId, status, lastSyncAt, error, conflict } = b;
    return { id, machineId, root, path, url, documentId, status: this.running.has(id) && status !== 'reauthorize' ? 'syncing' : status,
      online: this.online(machineId), lastSyncAt, error, conflict: conflict && { sha256: conflict.sha256, revision: conflict.revision } };
  }
  online(machineId: string): boolean { const m = this.relay.machines.get(machineId); return !!m && m.ws.readyState === 1; }
  request(machineId: string, type: string, fields: object): Promise<Record<string, unknown>> {
    if (!this.online(machineId)) return Promise.reject(new SyncError('sync_offline'));
    const machine = this.relay.machines.get(machineId)!;
    if (!machine.capabilities.includes(DOC_SYNC_FEATURE)) return Promise.reject(new SyncError('sync_daemon_outdated'));
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new SyncError('sync_daemon_timeout')); }, 15000);
      this.pending.set(requestId, { machineId, resolve, reject, timer });
      this.relay._toMachine(machineId, { type, requestId, ...fields });
    });
  }
  handleMachineMessage(machineId: string, msg: Record<string, unknown>): boolean {
    if (msg.type === 'doc_sync_result') {
      if (typeof msg.requestId !== 'string') return true;
      const p = this.pending.get(msg.requestId);
      if (!p || p.machineId !== machineId) return true;
      this.pending.delete(msg.requestId); clearTimeout(p.timer);
      if (typeof msg.code === 'string') p.reject(new SyncError(msg.code, msg.params as Record<string, string | number>));
      else p.resolve(msg);
      return true;
    }
    if (msg.type !== 'doc_sync_changed') return false;
    if (typeof msg.root !== 'string' || typeof msg.path !== 'string' || (msg.code === undefined && msg.sha256 !== null && typeof msg.sha256 !== 'string')) return true;
    for (const b of this.store.bindings.values()) {
      if (b.machineId !== machineId || b.root !== msg.root || b.path !== msg.path) continue;
      if (typeof msg.code === 'string') this.failed(b, new SyncError(msg.code, msg.params as Record<string, string | number>));
      else if (!b.baseline || b.baseline.sha256 !== msg.sha256) this.schedule(b.id);
    }
    return true;
  }
  onMachineClosed(machineId: string): void {
    for (const [id, p] of this.pending) if (p.machineId === machineId) { clearTimeout(p.timer); p.reject(new SyncError('sync_offline')); this.pending.delete(id); }
    for (const b of this.store.bindings.values()) if (b.machineId === machineId && b.status !== 'reauthorize') this.offline(b);
  }
  offline(b: Binding): void {
    if (b.status !== 'offline') { b.status = 'offline'; this.save(b); }
  }
  save(b: Binding): void { this.store.save(b, !this.polling.has(b.id)); }
  async watch(machineId: string): Promise<void> {
    if (!this.online(machineId)) return;
    const bindings = [...this.store.bindings.values()].filter(b => b.machineId === machineId);
    try { await this.request(machineId, 'doc_sync_watch', { files: bindings.map(b => ({ root: b.root, path: b.path })) }); }
    catch (error) { for (const b of bindings) this.failed(b, error); }
  }
  onMachineRegistered(machineId: string): void {
    this.detach(this.watch(machineId));
    for (const b of this.store.bindings.values()) if (b.machineId === machineId) this.schedule(b.id);
  }
  async readLocal(b: Pick<Binding, 'machineId' | 'root' | 'path'>): Promise<FileSnapshot> {
    const result = await this.request(b.machineId, 'doc_sync_read', { root: b.root, path: b.path });
    if (typeof result.content !== 'string' || (result.sha256 !== null && typeof result.sha256 !== 'string') || typeof result.root !== 'string' || typeof result.path !== 'string' || typeof result.mtime !== 'number') throw new SyncError('sync_invalid_field', { field: 'snapshot' });
    return { root: result.root, path: result.path, content: result.content, sha256: result.sha256, mtime: result.mtime };
  }
  failed(b: Binding, error: unknown): void {
    if (!this.store.bindings.has(b.id)) return;
    if (b.status === 'reauthorize' && this.connectionStatus(b.username) !== 'connected') return;
    const failure = syncErrorFields(error);
    if (failure.code === 'sync_reauthorize' && this.connectionStatus(b.username) === 'connected') failure.code = 'sync_connection_changed';
    const status = failure.code === 'sync_reauthorize' ? 'reauthorize' : failure.code === 'sync_offline' ? 'offline' : failure.code === 'sync_precondition' || failure.code === 'sync_remote_changed' ? 'conflict' : 'error';
    if (b.status === status && b.error?.code === failure.code && isDeepStrictEqual(b.error.params, failure.params)) return;
    b.error = { ...failure, at: Date.now() };
    b.status = status;
    this.save(b);
  }
  async bind(username: string, input: BindInput): Promise<Binding> {
    const signal = this.accountSignal(username);
    await this.accessToken(username);
    const local = await this.readLocal(input);
    signal.throwIfAborted();
    if (input.mode === 'import' ? local.sha256 !== null : local.sha256 === null) throw new SyncError(input.mode === 'import' ? 'sync_file_exists' : 'sync_file_missing');
    this.store.assertAvailable(input.machineId, local.root, local.path);
    const file = JSON.stringify([input.machineId, path.posix.join(local.root, local.path)]);
    if (this.creatingPaths.has(file)) throw new SyncError('sync_already_bound');
    this.creatingPaths.add(file);
    try {
      const api = this.api(username);
      let documentId: string;
      if (input.mode === 'create') {
        const title = await api.title(local.content, path.posix.basename(local.path));
        const folder = input.folder ? parseFeishuLink(input.folder, this.config.domain, ['folder']).token : '';
        documentId = await api.create(title, folder);
      } else documentId = await api.resolve(input.link);
      signal.throwIfAborted();
      this.store.assertAvailable(input.machineId, local.root, local.path, documentId);
      const b: Binding = { id: randomUUID(), username, machineId: input.machineId, root: local.root, path: local.path, documentId, url: input.mode === 'create' ? `https://${hosts(this.config.domain).docs}/docx/${documentId}` : input.link, baseline: null, status: 'syncing', lastSyncAt: null, error: null, conflict: null };
      if (input.mode === 'import') b.importPending = true;
      this.store.save(b);
      await this.sync(b.id, input.mode === 'create' ? 'local' : undefined);
      await this.watch(b.machineId);
      return b;
    } finally { this.creatingPaths.delete(file); }
  }
  schedule(id: string): void {
    if (!this.removing.has(id) && this.store.bindings.has(id)) this.detach(this.sync(id));
  }
  /** 后台同步失败已经记在绑定上；剩下的是保存绑定本身失败（磁盘满），没人接的拒绝会结束进程。 */
  private detach(running: Promise<unknown>): void {
    running.catch(error => console.error('[feishu] 后台同步中断:', error));
  }
  async poll(): Promise<void> {
    // A long-running document can span poll rounds. Commit finished work before starting the next round.
    this.store.flush();
    this.texts.prune();
    const runs: Promise<Binding>[] = [];
    for (const id of this.store.bindings.keys()) {
      if (this.running.has(id) || this.removing.has(id)) continue;
      this.polling.add(id);
      runs.push(this.enqueue(id).finally(() => this.polling.delete(id)));
    }
    try { await Promise.all(runs); }
    finally { this.store.flush(); }
  }
  sync(id: string, choice?: 'local' | 'remote', expected?: { sha256: string | null; revision: number }): Promise<Binding> {
    return this.enqueue(id, choice, expected).then(b => { this.store.flush(); return b; });
  }
  private enqueue(id: string, choice?: 'local' | 'remote', expected?: { sha256: string | null; revision: number }): Promise<Binding> {
    if (this.removing.has(id) || !this.store.bindings.has(id)) return Promise.reject(new SyncError('sync_binding_missing'));
    const active = this.running.get(id);
    if (active && !choice) return active;
    const b = this.store.bindings.get(id)!;
    const signal = this.accountSignal(b.username);
    const run = (active ? active.then(() => this.perform(b, signal, choice, expected)) : this.perform(b, signal, choice, expected))
      .then(result => ({ ...result }))
      .finally(() => { if (this.running.get(id) === run) this.running.delete(id); });
    this.running.set(id, run); return run;
  }
  async perform(b: Binding, signal: AbortSignal, choice?: 'local' | 'remote', expected?: { sha256: string | null; revision: number }): Promise<Binding> {
    if (!this.store.bindings.has(b.id)) throw new SyncError('sync_binding_missing');
    try {
      if (signal.aborted || (b.status === 'reauthorize' && this.connectionStatus(b.username) !== 'connected')) return b;
      if (!this.online(b.machineId)) { this.offline(b); return b; }
      const local = await this.readLocal(b);
      signal.throwIfAborted();
      if (b.root !== local.root || b.path !== local.path) {
        b.root = local.root; b.path = local.path; this.save(b);
        await this.watch(b.machineId);
        signal.throwIfAborted();
      }
      const api = this.documents.port(b.username, signal), revision = await api.revision(b.documentId);
      signal.throwIfAborted();
      const staleChoice = expected && (expected.sha256 !== local.sha256 || expected.revision !== revision);
      const importing = b.importPending && !choice;
      const decision = staleChoice ? 'conflict' : importing ? (local.sha256 === null ? 'pull' : 'conflict') : decideSync(b.baseline, local, revision, true, choice);
      if (decision === 'missing') throw new SyncError('sync_file_missing');
      if (decision === 'conflict') {
        // Reading the document means every block and every image. Nothing moved since this conflict was stored,
        // unless a stale choice left a first sync with two equal sides behind: the read below completes that one.
        if (!choice && !expected && b.status === 'conflict' && !b.error && b.conflict
          && (b.baseline !== null || b.conflict.local !== b.conflict.remote)
          && b.conflict.sha256 === local.sha256 && b.conflict.revision === revision) return b;
        const remote = await api.read(b.documentId, b.path);
        signal.throwIfAborted();
        if (!b.importPending && !expected && b.baseline === null && local.sha256 === snapshotSha256(remote.markdown,
          remote.images.map(image => [image.path, sha256(Buffer.from(image.data, 'base64'))]))) this.completed(b, local, remote.revision, remote.blocks);
        else this.showConflict(b, local, remote);
      } else if (decision === 'push') {
        const next = await api.write(b.documentId, local.content, revision, async relative => {
          signal.throwIfAborted();
          const imagePath = path.posix.normalize(path.posix.join(path.posix.dirname(b.path), relative));
          const result = await this.request(b.machineId, 'doc_sync_image', { root: b.root, path: imagePath });
          if (typeof result.data !== 'string' || typeof result.path !== 'string') throw new SyncError('sync_invalid_field', { field: 'image' });
          return result as unknown as ImageFile;
        }, choice === 'local' ? null : b.baseline);
        signal.throwIfAborted();
        this.completed(b, local, next.revision, next.blocks);
      } else if (decision === 'pull') {
        const remote = await api.read(b.documentId, b.path);
        signal.throwIfAborted();
        if (expected && expected.revision !== remote.revision) this.showConflict(b, local, remote);
        else await this.applyRemote(b, local, remote, signal);
      } else if (b.status !== 'synced' || b.error || b.conflict) {
        b.status = 'synced'; b.error = null; b.conflict = null; this.save(b);
      }
    } catch (error) {
      if (signal.aborted) return b;
      if (error instanceof SyncError && ['sync_remote_changed', 'sync_precondition'].includes(error.code)) {
        try {
          const local = await this.readLocal(b);
          signal.throwIfAborted();
          const remote = await this.documents.port(b.username, signal).read(b.documentId, b.path);
          if (!signal.aborted) this.showConflict(b, local, remote, error);
        } catch (readError) { if (!signal.aborted) this.failed(b, readError); }
      } else this.failed(b, error);
    }
    return b;
  }
  showConflict(b: Binding, local: FileSnapshot, remote: RemoteSnapshot, error?: SyncError): void {
    const failure = error ? syncErrorFields(error) : null;
    if (b.status === 'conflict' && b.conflict && b.conflict.sha256 === local.sha256 && b.conflict.revision === remote.revision &&
        b.error?.code === failure?.code && isDeepStrictEqual(b.error?.params, failure?.params)) return;
    b.status = 'conflict';
    b.conflict = { local: local.content, remote: remote.markdown, sha256: local.sha256, revision: remote.revision };
    b.error = failure && { ...failure, at: Date.now() };
    this.save(b);
  }
  // A remote observation enters here after the official adapter has fetched a stable revision.
  async applyRemote(b: Binding, local: FileSnapshot, remote: RemoteSnapshot, signal = this.accountSignal(b.username)): Promise<void> {
    signal.throwIfAborted();
    const result = await this.request(b.machineId, 'doc_sync_write', { root: b.root, path: b.path, expected: local.sha256, content: remote.markdown, images: remote.images });
    if (typeof result.sha256 !== 'string') throw new SyncError('sync_invalid_field', { field: 'sha256' });
    signal.throwIfAborted();
    if (typeof result.content !== 'string') throw new SyncError('sync_invalid_field', { field: 'content' });
    this.completed(b, { ...local, content: result.content, sha256: result.sha256 }, remote.revision, remote.blocks);
  }
  completed(b: Binding, local: FileSnapshot, revision: number, blocks?: import('./feishu-api.mts').Block[]): void {
    delete b.importPending;
    b.baseline = { sha256: local.sha256!, revision, markdown: local.content, ...(blocks === undefined ? {} : { blocks }) }; b.status = 'synced'; b.lastSyncAt = Date.now(); b.error = null; b.conflict = null; this.save(b);
  }
  async unbind(username: string, id: string): Promise<void> {
    const b = this.store.owned(id, username);
    this.removing.add(id);
    const active = this.running.get(id);
    const removal = (async () => {
      if (active) await active;
      this.store.remove(id);
      await this.watch(b.machineId);
      return b;
    })();
    this.running.set(id, removal);
    try { await removal; }
    finally { this.running.delete(id); this.removing.delete(id); }
  }
  async disconnect(username: string): Promise<void> {
    for (const [key, state] of this.states) if (state.username === username) this.states.delete(key);
    this.accounts.get(username)?.abort(new SyncError('sync_reauthorize'));
    this.accounts.delete(username);
    this.texts.forget(username);
    this.store.disconnect(username);
    await Promise.all([...this.store.bindings.values()].filter(b => b.username === username).map(b => this.running.get(b.id)));
  }
}
function tokensFrom(response: Awaited<ReturnType<typeof exchangeToken>>): Tokens {
  return { access: response.access_token, refresh: response.refresh_token, expiresAt: Date.now() + response.expires_in * 1000, refreshExpiresAt: Date.now() + response.refresh_token_expires_in * 1000 };
}
