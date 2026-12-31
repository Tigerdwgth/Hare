// packages/server/cluster.mts
// 多入口 relay（docs/multi-relay.md）：几台机器各跑一个 relay，同一时间只有一台是主。
//   - 主：完整的 relay（账号、会话、终端、消息、任务……），数据只在它这里写；
//   - 其他节点（跟随者）：把浏览器和开发机的请求原样转给主（cluster-proxy.mts），并持续把主的数据文件同步到本地（cluster-sync.mts）；
//   - 主失联：排在最前、有数据的节点接任（cluster-election.mts），用同步来的数据起完整的 relay。
// 节点之间只走带签名的 HTTP（/api/cluster/*），每 pollMs 问一轮状态、跟一轮数据。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { ClusterConfig, ClusterNode } from './cluster-config.mts';
import { AUTH_HEADER, nodeById, signRequest, verifyRequest } from './cluster-config.mts';
import type { NodeStatus, PeerView, Role } from './cluster-election.mts';
import { decide } from './cluster-election.mts';
import type { Manifest } from './cluster-sync.mts';
import { backupDataFiles, FollowerFiles, LeaderFiles } from './cluster-sync.mts';
import { isForwarded, proxyHttp, proxyUpgrade, rejectUpgrade, unavailable } from './cluster-proxy.mts';
import { hostOf } from '../../lib/http-proxy.mts';
import type { Member } from './cluster-members.mts';
import { MEMBERS_FILE, memberId, mergeNodes, readMembers, writeMembers } from './cluster-members.mts';

const STATE_FILE = 'cluster-state.json';
const REQUEST_TIMEOUT_MS = 2000;
const FILE_TIMEOUT_MS = 30_000;
/** 取文件的回复只是 from 字节之后的部分时带这个头（只追加的日志，cluster-sync.mts APPEND_ONLY_FILES）。 */
const FROM_HEADER = 'x-hare-from';

export interface ClusterOptions {
  cfg: ClusterConfig;
  dataDir: string;
  /** 主当前用的 JWT 密钥（auth.js 的 jwtSecret）：同步给跟随者，接任后旧登录照样有效。 */
  jwtSecret: () => string;
  /** 接任：起完整的 relay（载入同步来的数据）。完成前请求一律 503。 */
  onPromote: () => Promise<void>;
  /** 让位：数据已备份，调用方退出进程，由 systemd / launchd 重新拉起后以跟随者身份加入。 */
  onDemote: (leader: string, backup: string | null) => void;
  now?: () => number;
  log?: (line: string) => void;
}

/** 发给开发机的集群地址表（relay_hello 的 cluster 字段）：主排第一，daemon 按顺序连，连不上换下一个。 */
export interface DaemonHint { leader: string; nodes: ClusterNode[] }

/** 开发机加入集群时写进它 cluster.json 的内容（docs/multi-relay.md 第 8 节）；members 写成它的 cluster-members.json。 */
export interface JoinConfig {
  self: string; member: true; secret: string; nodes: ClusterNode[];
  pollMs: number; failoverMs: number; startupMs: number;
  members: Member[];
}

interface Response { status: number; body: Buffer; headers: http.IncomingHttpHeaders }

export class Cluster {
  readonly cfg: ClusterConfig;
  readonly #dir: string;
  readonly #opts: ClusterOptions;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #peers = new Map<string, PeerView>();
  /** 节点 → 上一次问状态得到的 HTTP 状态码 */
  readonly #refusals = new Map<string, number>();
  readonly #nodesListeners: Array<() => void> = [];
  readonly #proxied = new Set<Duplex>();
  readonly #leaderFiles: LeaderFiles;
  readonly #followerFiles: FollowerFiles;
  /** cluster.json 里写死的节点；cfg.nodes = 它们 + 成员名单（每轮重新并） */
  readonly #fixedNodes: ClusterNode[];
  #membersStamp = '';
  #role: Role = 'candidate';
  #leader: string | null = null;
  #term: number;
  #bootAt: number;
  #leaderSeenAt: number;
  #timer: NodeJS.Timeout | null = null;
  #ticking = false;
  #promoting = false;
  #ready = false;
  #lastSync = 0;
  /** 上一轮的错误：同样的错误连续出现只记一次，恢复时记一行。 */
  #lastError: string | null = null;
  /** 跟上这台主之后是否已经同步过一轮：第一轮记下同步了哪些文件，之后的日常变化不记。 */
  #syncedOnce = false;
  /** 上一次从这台主取到并已对齐的清单：主在 status 里报的 manifestHash 和它一样就不再取清单。换主时清掉。 */
  #synced: { leader: string; manifest: Manifest & { hash: string } } | null = null;

  constructor(opts: ClusterOptions) {
    this.cfg = opts.cfg;
    this.#dir = opts.dataDir;
    this.#opts = opts;
    this.#now = opts.now || Date.now;
    this.#log = opts.log || ((line) => console.log(`[cluster] ${line}`));
    this.#leaderFiles = new LeaderFiles(this.#dir, opts.jwtSecret);
    this.#followerFiles = new FollowerFiles(this.#dir);
    this.#fixedNodes = opts.cfg.nodes.map((n) => ({ ...n }));
    this.#refreshMembers();
    this.#term = this.#loadTerm();
    this.#bootAt = this.#now();
    this.#leaderSeenAt = this.#bootAt;
  }

  get role(): Role { return this.#role; }
  get leader(): string | null { return this.#leader; }
  get term(): number { return this.#term; }
  /** 主已经起好完整的 relay：请求交给 relay 自己处理。 */
  get serving(): boolean { return this.#role === 'leader' && this.#ready; }
  get lastSyncAt(): number { return this.#lastSync; }

  status(): NodeStatus {
    return { id: this.cfg.self, role: this.#role, leader: this.#leader, term: this.#term, hasData: this.#hasData() };
  }

  daemonHint(): DaemonHint {
    return { leader: this.cfg.self, nodes: this.cfg.nodes };
  }

  start(): void {
    this.#log(`本节点 ${this.cfg.self}，共 ${this.cfg.nodes.length} 台：${this.cfg.nodes.map((n) => n.id).join(' > ')}`);
    void this.tick();
    this.#timer = setInterval(() => { void this.tick(); }, this.cfg.pollMs);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#dropProxied();
  }

  /** 一轮：问状态 → 决定角色 → 跟随者跟一轮数据。上一轮没完就跳过。 */
  async tick(): Promise<void> {
    if (this.#ticking || this.#promoting) return;
    this.#ticking = true;
    try {
      this.#refreshMembers();
      await this.#pollPeers();
      await this.#apply();
      if (this.#role === 'follower' && this.#leader && this.#leaderReachable()) await this.#syncFrom(this.#leader);
      if (this.#lastError) this.#log('恢复正常');
      this.#lastError = null;
    } catch (error) {
      const message = (error as Error).message;
      if (message !== this.#lastError) this.#log(`出错（恢复前不再重复记）：${message}`);
      this.#lastError = message;
    } finally {
      this.#ticking = false;
    }
  }

  // ── 加入集群的开发机（docs/multi-relay.md 第 8 节；只在主上调，主才写名单） ──────────

  members(): Member[] {
    return readMembers(this.#dir);
  }

  /** 加入 / 更新一台成员（地址变了就改地址，加入时间不变）。返回它的节点 id。 */
  addMember(machineId: string, url: string): string {
    const id = memberId(machineId);
    const origin = new URL(url).origin + '/';
    const list = readMembers(this.#dir);
    const at = list.findIndex((m) => m.id === id);
    if (at >= 0 && list[at]!.url === origin) return id;
    if (at >= 0) list[at] = { ...list[at]!, url: origin };
    else list.push({ id, machineId, url: origin, joinedAt: this.#now() });
    writeMembers(this.#dir, list);
    this.#refreshMembers();
    this.#log(`${machineId} ${at >= 0 ? '换了地址' : '加入集群'}：${id} ${origin}`);
    return id;
  }

  /** 移出一台成员；本来就不在返回 false。 */
  removeMember(machineId: string): boolean {
    const list = readMembers(this.#dir);
    const next = list.filter((m) => m.machineId !== machineId);
    if (next.length === list.length) return false;
    writeMembers(this.#dir, next);
    this.#refreshMembers();
    this.#log(`${machineId} 移出集群`);
    return true;
  }

  /** 发给加入的开发机的配置：固定节点、密钥、时间参数，外加当前的成员名单（里面已经有它自己）。 */
  joinConfig(machineId: string): JoinConfig {
    const { secret, pollMs, failoverMs, startupMs } = this.cfg;
    return { self: memberId(machineId), member: true, secret, nodes: this.#fixedNodes.map((n) => ({ ...n })), pollMs, failoverMs, startupMs, members: readMembers(this.#dir) };
  }

  /** 名单文件变了才重新并（按修改时间和大小）；不在表里的节点的旧状态一并丢掉。 */
  #refreshMembers(): void {
    let stamp = '';
    try { const st = fs.statSync(path.join(this.#dir, MEMBERS_FILE)); stamp = `${st.mtimeMs}:${st.size}`; } catch { /* 没有名单 */ }
    if (stamp === this.#membersStamp) return;
    this.#membersStamp = stamp;
    const before = this.cfg.nodes.map((n) => `${n.id} ${n.url}`).join('\n');
    this.cfg.nodes = mergeNodes(this.#fixedNodes, readMembers(this.#dir));
    for (const id of this.#peers.keys()) if (!this.cfg.nodes.some((n) => n.id === id)) this.#peers.delete(id);
    if (this.cfg.nodes.map((n) => `${n.id} ${n.url}`).join('\n') !== before) for (const cb of this.#nodesListeners) cb();
  }

  /** 节点表变了（成员加入 / 移出 / 换地址）时调：主据此把新的地址表重发给在线的开发机（relay_hello）。 */
  onNodesChanged(cb: () => void): void {
    this.#nodesListeners.push(cb);
  }

  // ── 请求分流（index.js 的 http server 先交给这里） ─────────────────────────

  /** 返回 true 表示已经处理（集群接口、转发或 503）；false 交给 relay 自己。 */
  handleRequest(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const url = req.url || '/';
    if (url.startsWith('/api/cluster/')) { this.#serveCluster(req, res, url); return true; }
    if (this.serving) return false;
    const target = this.#proxyTarget(req);
    if (target) proxyHttp(target, req, res);
    else unavailable(res);
    return true;
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (this.serving) return false;
    const target = this.#proxyTarget(req);
    if (!target) { rejectUpgrade(socket); return true; }
    this.#proxied.add(socket);
    socket.once('close', () => this.#proxied.delete(socket));
    proxyUpgrade(target, req, socket, head);
    return true;
  }

  #proxyTarget(req: http.IncomingMessage) {
    if (this.#role !== 'follower' || !this.#leader || isForwarded(req)) return null;
    const node = nodeById(this.cfg, this.#leader);
    return node ? { url: node.url, selfId: this.cfg.self } : null;
  }

  #serveCluster(req: http.IncomingMessage, res: http.ServerResponse, url: string): void {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return json(405, { code: 'method_not_allowed' });
    if (!verifyRequest(this.cfg, req.headers[AUTH_HEADER], 'GET', url, this.#now())) return json(401, { code: 'cluster_unauthorized' });
    const u = new URL(url, 'http://local');
    if (u.pathname === '/api/cluster/status') {
      return json(200, this.#role === 'leader' ? { ...this.status(), manifestHash: this.#leaderFiles.manifest(this.#term).hash } : this.status());
    }
    if (this.#role !== 'leader') return json(409, { code: 'not_leader', leader: this.#leader });
    if (u.pathname === '/api/cluster/manifest') return json(200, this.#leaderFiles.manifest(this.#term));
    if (u.pathname === '/api/cluster/file') {
      const from = u.searchParams.get('from');
      const prefix = u.searchParams.get('prefix');
      const since = from !== null && /^\d+$/.test(from) && prefix ? { size: Number(from), prefix } : null;
      const file = this.#leaderFiles.read(u.searchParams.get('name') || '', since);
      if (!file) return json(404, { code: 'not_found' });
      res.writeHead(200, {
        'content-type': 'application/gzip', 'x-sha256': file.sha256, 'cache-control': 'no-store',
        ...(file.from !== undefined && { [FROM_HEADER]: String(file.from) }),
      });
      res.end(file.body);
      return;
    }
    json(404, { code: 'not_found' });
  }

  // ── 选主 ────────────────────────────────────────────────────────────────

  async #apply(): Promise<void> {
    const now = this.#now();
    const self = { role: this.#role, leader: this.#leader, hasData: this.#hasData(), bootAt: this.#bootAt, leaderSeenAt: this.#leaderSeenAt };
    const d = decide(this.cfg, self, this.#peers, now);
    if (d.action === 'stay') { this.#leaderSeenAt = now; return; }
    if (d.action === 'follow') {
      if (this.#leader !== d.leader) {
        this.#log(`跟随 ${d.leader}`);
        this.#dropProxied();
        this.#syncedOnce = false;
        this.#synced = null;
      }
      this.#role = 'follower';
      this.#leader = d.leader;
      this.#leaderSeenAt = now;
      const seen = this.#peers.get(d.leader)?.status.term ?? 0;
      if (seen > this.#term) this.#saveTerm(seen);
      return;
    }
    if (d.action === 'promote') return this.#promote();
    if (d.action === 'demote') {
      this.#log(`${d.leader} 排得更前、也在当主：让位`);
      this.stop();
      const backup = backupDataFiles(this.#dir);
      if (backup) this.#log(`本机数据已备份到 ${backup}`);
      this.#opts.onDemote(d.leader, backup);
    }
  }

  async #promote(): Promise<void> {
    this.#promoting = true;
    const terms = [this.#term, ...[...this.#peers.values()].map((p) => p.status.term)];
    this.#saveTerm(Math.max(...terms) + 1);
    const was = this.#leader;
    this.#role = 'leader';
    this.#leader = this.cfg.self;
    this.#leaderSeenAt = this.#now();
    this.#dropProxied();
    this.#log(was ? `${was} 失联，本节点接任（第 ${this.#term} 届）` : `本节点当主（第 ${this.#term} 届）`);
    try {
      await this.#opts.onPromote();
      this.#ready = true;
    } finally {
      this.#promoting = false;
    }
  }

  #leaderReachable(): boolean {
    const view = this.#leader ? this.#peers.get(this.#leader) : undefined;
    return !!view && this.#now() - view.seenAt < this.cfg.failoverMs && view.status.role === 'leader';
  }

  #dropProxied(): void {
    for (const s of this.#proxied) s.destroy();
    this.#proxied.clear();
  }

  #hasData(): boolean {
    return this.#role === 'leader' || fs.existsSync(path.join(this.#dir, 'users.db'));
  }

  #loadTerm(): number {
    try {
      const t = JSON.parse(fs.readFileSync(path.join(this.#dir, STATE_FILE), 'utf8')).term;
      return Number.isSafeInteger(t) && t >= 0 ? t : 0;
    } catch { return 0; }
  }

  #saveTerm(term: number): void {
    this.#term = term;
    fs.writeFileSync(path.join(this.#dir, STATE_FILE), JSON.stringify({ term }) + '\n', { mode: 0o600 });
  }

  // ── 节点之间的请求 ──────────────────────────────────────────────────────

  /** 对端不认本节点的签名时（401）本节点一直没有主、也没有数据：每次变化记一行，否则看不出原因。 */
  #noteRefusal(id: string, status: number): void {
    const before = this.#refusals.get(id) ?? 200;
    if (status === before) return;
    this.#refusals.set(id, status);
    this.#log(status === 200 ? `${id} 又给状态了` : `${id} 不给状态：HTTP ${status}`);
  }

  async #pollPeers(): Promise<void> {
    await Promise.all(this.cfg.nodes.filter((n) => n.id !== this.cfg.self).map(async (node) => {
      try {
        const r = await this.#get(node, '/api/cluster/status', REQUEST_TIMEOUT_MS);
        this.#noteRefusal(node.id, r.status);
        if (r.status !== 200) return;
        const status = JSON.parse(r.body.toString()) as NodeStatus;
        if (status.id === node.id) this.#peers.set(node.id, { status, seenAt: this.#now() });
      } catch { /* 连不上：seenAt 不更新，failoverMs 后算失联 */ }
    }));
  }

  /**
   * 跟一轮数据。主在 status 里报的 manifestHash 和上次对齐过的清单一样时不再取清单（按 pollMs 一秒一次，绝大多数轮次都是这样），
   * 拿上次那份清单在本地再核一遍（只有 stat）：本地文件被删改照样补回来。旧版主不报 manifestHash，每轮照旧取清单。
   */
  async #syncFrom(leaderId: string): Promise<void> {
    const node = nodeById(this.cfg, leaderId);
    if (!node) return;
    const view = this.#peers.get(leaderId);
    const known = this.#synced?.leader === leaderId && view?.status.manifestHash === this.#synced.manifest.hash ? this.#synced.manifest : null;
    let manifest: Manifest;
    if (known) manifest = known;
    else {
      const r = await this.#get(node, '/api/cluster/manifest', REQUEST_TIMEOUT_MS);
      if (r.status !== 200) return;
      manifest = JSON.parse(r.body.toString()) as Manifest;
    }
    const changed = await this.#followerFiles.apply(manifest, async (name, since) => {
      const query = new URLSearchParams({ name, ...(since && { from: String(since.size), prefix: since.prefix }) });
      const f = await this.#get(node, `/api/cluster/file?${query}`, FILE_TIMEOUT_MS);
      if (f.status !== 200) throw new Error(`取 ${name} 失败：HTTP ${f.status}`);
      const from = f.headers[FROM_HEADER];
      return { body: f.body, sha256: String(f.headers['x-sha256'] || ''), ...(typeof from === 'string' && { from: Number(from) }) };
    });
    if (manifest.term > this.#term) this.#saveTerm(manifest.term);
    const hash = manifest.hash;
    this.#synced = typeof hash === 'string' ? { leader: leaderId, manifest: { ...manifest, hash } } : null;
    // 没取清单时，这一轮对上的是 status 那一刻主的数据
    this.#lastSync = known && view ? view.seenAt : this.#now();
    if (!this.#syncedOnce) this.#log(`已从 ${leaderId} 同步${changed.length ? `：${changed.join(', ')}` : '（本地已是最新）'}`);
    this.#syncedOnce = true;
  }

  #get(node: ClusterNode, pathWithQuery: string, timeoutMs: number): Promise<Response> {
    const base = new URL(node.url);
    const lib = base.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = lib.request({
        protocol: base.protocol, hostname: hostOf(base), port: base.port, method: 'GET', path: pathWithQuery,
        headers: { [AUTH_HEADER]: signRequest(this.cfg, 'GET', pathWithQuery, this.#now()) },
        timeout: timeoutMs,
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks), headers: res.headers }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    });
  }
}
