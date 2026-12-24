// packages/server/cluster.mts
// 多入口 relay（docs/multi-relay.md）：几台机器各跑一个 relay，同一时间只有一台是主。
//   - 主：完整的 relay（账号、会话、终端、消息、任务……），数据只在它这里写；
//   - 其他节点（跟随者）：把浏览器和开发机的请求原样转给主（cluster-proxy.mts），并持续把主的数据文件同步到本地（cluster-sync.mts）；
//   - 主失联：数据最新的节点里排在最前的那台接任（规则在 cluster-election.mts，状态在 cluster-state.mts），用同步来的数据起完整的 relay。
// 节点之间只走带签名的 HTTP（/api/cluster/*），每 pollMs 问一轮状态、跟一轮数据。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { ClusterConfig, ClusterNode } from './cluster-config.mts';
import { AUTH_HEADER, nodeById, signRequest, verifyRequest } from './cluster-config.mts';
import type { NodeStatus, Role } from './cluster-election.mts';
import { isOld, retryFailedMs } from './cluster-election.mts';
import type { Stamp } from './cluster-state.mts';
import { Election } from './cluster-state.mts';
import { StateStore } from './cluster-store.mts';
import type { Manifest } from './cluster-sync.mts';
import { backupDataFiles, FollowerFiles, LeaderFiles } from './cluster-sync.mts';
import { isForwarded, proxyHttp, proxyUpgrade, rejectUpgrade, unavailable } from './cluster-proxy.mts';
import type { Member } from './cluster-members.mts';
import { MEMBERS_FILE, memberId, mergeNodes, readMembers, writeMembers } from './cluster-members.mts';

const REQUEST_TIMEOUT_MS = 2000;
const FILE_TIMEOUT_MS = 30_000;
/** 跟随之前的备份失败后先隔 failoverMs 再试，每次加倍，最多隔这么多倍（默认约 8 分钟）。 */
const BACKUP_RETRY_MAX = 64;
/** 取文件的回复只是 from 字节之后的部分时带这个头（只追加的日志，cluster-sync.mts APPEND_ONLY_FILES）。 */
const FROM_HEADER = 'x-hare-from';

export interface ClusterOptions {
  cfg: ClusterConfig;
  dataDir: string;
  /** 主当前用的 JWT 密钥（auth.js 的 jwtSecret）：同步给跟随者，接任后旧登录照样有效。 */
  jwtSecret: () => string;
  /** 接任：起完整的 relay（载入同步来的数据）。完成前请求一律 503。 */
  onPromote: () => Promise<void>;
  /** 接任失败（onPromote 抛错）：调用方退出进程，扔掉起到一半的 relay；重新拉起后本节点不再抢着接任。 */
  onPromoteFailed: (error: Error) => void;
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
  pollMs: number; failoverMs: number; startupMs: number; isolatedMs: number;
  members: Member[];
}

interface Response { status: number; body: Buffer; headers: http.IncomingHttpHeaders }

/** 量时长用单调时钟：对时、改系统时间都不影响（刚开机的机器常常是联网之后时间才跳到对的）。 */
const steadyNow = () => performance.now();
/** 跨进程量停了多久：重启前后都读得到的两种时钟（cluster-state.mts 的 #away）。 */
const stamp = (): Stamp => ({ wall: Date.now(), up: os.uptime() * 1000 });

function drop(sockets: Set<Duplex>): void {
  for (const s of sockets) s.destroy();
  sockets.clear();
}

export class Cluster {
  readonly cfg: ClusterConfig;
  readonly #dir: string;
  readonly #opts: ClusterOptions;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #election: Election;
  /** 节点 → 上一次问状态得到的 HTTP 状态码 */
  readonly #refusals = new Map<string, number>();
  readonly #nodesListeners: Array<() => void> = [];
  readonly #proxied = new Set<Duplex>();
  /** 当主时直接连上来的 WebSocket */
  readonly #direct = new Set<Duplex>();
  readonly #leaderFiles: LeaderFiles;
  readonly #followerFiles: FollowerFiles;
  /** cluster.json 里写死的节点；cfg.nodes = 它们 + 成员名单（每轮重新并） */
  readonly #fixedNodes: ClusterNode[];
  #membersStamp = '';
  #timer: NodeJS.Timeout | null = null;
  #ticking = false;
  #promoting = false;
  /** 上一次定时器响的时刻，两种时钟各记一个：隔得太久说明进程被挂起过（有的系统上单调时钟睡眠时不走） */
  #beat = { steady: 0, wall: 0 };
  /** 这一轮问状态的时候被挂起过：答话可能是停下之前的，这一轮作废 */
  #resumed = false;
  #lastSync = 0;
  /** 上一轮的错误：同样的错误连续出现只记一次，恢复时记一行。 */
  #lastError: string | null = null;
  /** 跟上这台主之后是否已经同步过一轮：第一轮记下同步了哪些文件，之后的日常变化不记。 */
  #syncedOnce = false;
  /** 上一次记下的「还没和谁核对过」 */
  #unchecked = '';
  /** 上一次从这台主取到并已对齐的清单：主在 status 里报的 manifestHash 和它一样就不再取清单。换主时清掉。 */
  #synced: { leader: string; manifest: Manifest & { hash: string } } | null = null;

  /** 跟随之前的备份没做成：原因、什么时候再试、下次再隔多久 */
  #backupRetry: { error: Error; at: number; wait: number } | null = null;

  constructor(opts: ClusterOptions) {
    this.cfg = opts.cfg;
    this.#dir = opts.dataDir;
    this.#opts = opts;
    this.#now = opts.now || Date.now;
    this.#log = opts.log || ((line) => console.log(`[cluster] ${line}`));
    this.#leaderFiles = new LeaderFiles(this.#dir, opts.jwtSecret);
    this.#followerFiles = new FollowerFiles(this.#dir);
    this.#fixedNodes = opts.cfg.nodes.map((n) => ({ ...n }));
    this.#beat = { steady: steadyNow(), wall: this.#now() };
    const store = new StateStore(this.#dir, this.#log);
    this.#election = new Election({
      cfg: this.cfg, state: store.load(this.cfg.self), now: this.#beat.steady,
      hasData: () => fs.existsSync(path.join(this.#dir, 'users.db')),
      save: (state) => store.save(state), stamp,
    });
    this.#refreshMembers();
  }

  get role(): Role { return this.#election.role; }
  get leader(): string | null { return this.#election.leader; }
  get term(): number { return this.#election.term; }
  /** 主已经起好完整的 relay：请求交给 relay 自己处理。 */
  get serving(): boolean { return this.#election.role === 'leader' && this.#election.ready; }
  get lastSyncAt(): number { return this.#lastSync; }

  /** 报给 requester 的状态（同一时刻对不同节点可能不一样，见 Election.wire）。 */
  status(requester: string): NodeStatus {
    return this.#election.wire(requester);
  }

  daemonHint(): DaemonHint {
    return { leader: this.cfg.self, nodes: this.cfg.nodes };
  }

  start(): void {
    if (this.#election.failed) this.#log(`上次接任没有成功：同步到别的主的数据之前不接任；一直看不到能接任的节点时，${Math.round(retryFailedMs(this.cfg) / 1000)} 秒后自己再试`);
    this.#log(`本节点 ${this.cfg.self}，共 ${this.cfg.nodes.length} 台：${this.cfg.nodes.map((n) => n.id).join(' > ')}`);
    void this.tick();
    this.#timer = setInterval(() => { void this.tick(); }, this.cfg.pollMs);
  }

  /** 停服务（进程要退出了）。 */
  stop(): void {
    this.#halt();
    this.#election.stop();
  }

  #halt(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#dropProxied();
  }

  /** 两次之间隔得比 failoverMs 还久：进程被挂起过，别的节点可能已经换了主。有请求来时先看，不等定时器。 */
  #checkResumed(): void {
    const gap = Math.max(steadyNow() - this.#beat.steady, this.#now() - this.#beat.wall);
    if (gap <= this.cfg.failoverMs) return;
    this.#beat = { steady: steadyNow(), wall: this.#now() };
    this.#log(`停了 ${Math.round(gap / 1000)} 秒（睡眠、进程被挂起，或系统时间跳了）：重新看一遍其他节点`);
    const served = this.serving;
    this.#election.resumed(this.#beat.steady, gap);
    this.#resumed = true;
    if (!served || this.serving) return;
    this.#log('可能已经换了主：问完一轮之前先不服务');
    drop(this.#direct);
  }

  /** 一轮：问状态 → 决定角色 → 跟随者跟一轮数据。上一轮没完就跳过。 */
  async tick(): Promise<void> {
    this.#checkResumed();
    this.#beat = { steady: steadyNow(), wall: this.#now() };
    this.#election.beat();
    if (this.#ticking || this.#promoting) return;
    this.#ticking = true;
    try {
      this.#refreshMembers();
      const woken = this.#resumed;
      this.#resumed = false;
      await this.#pollPeers(woken);
      if (this.#resumed) return;
      await this.#apply();
      if (this.role === 'follower' && this.leader && this.#leaderReachable()) await this.#syncFrom(this.leader);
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
    const { secret, pollMs, failoverMs, startupMs, isolatedMs } = this.cfg;
    return { self: memberId(machineId), member: true, secret, nodes: this.#fixedNodes.map((n) => ({ ...n })), pollMs, failoverMs, startupMs, isolatedMs, members: readMembers(this.#dir) };
  }

  /** 名单文件变了才重新并（按修改时间和大小）；不在表里的节点的旧状态一并丢掉。 */
  #refreshMembers(): void {
    let stamp = '';
    try { const st = fs.statSync(path.join(this.#dir, MEMBERS_FILE)); stamp = `${st.mtimeMs}:${st.size}`; } catch { /* 没有名单 */ }
    if (stamp === this.#membersStamp) return;
    this.#membersStamp = stamp;
    const before = this.cfg.nodes.map((n) => `${n.id} ${n.url}`).join('\n');
    this.cfg.nodes = mergeNodes(this.#fixedNodes, readMembers(this.#dir));
    this.#election.forget((id) => this.cfg.nodes.some((n) => n.id === id));
    if (this.cfg.nodes.map((n) => `${n.id} ${n.url}`).join('\n') !== before) for (const cb of this.#nodesListeners) cb();
  }

  /** 节点表变了（成员加入 / 移出 / 换地址）时调：主据此把新的地址表重发给在线的开发机（relay_hello）。 */
  onNodesChanged(cb: () => void): void {
    this.#nodesListeners.push(cb);
  }

  // ── 请求分流（index.js 的 http server 先交给这里） ─────────────────────────

  /** 返回 true 表示已经处理（集群接口、转发或 503）；false 交给 relay 自己。 */
  handleRequest(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    this.#checkResumed();
    const url = req.url || '/';
    if (url.startsWith('/api/cluster/')) { this.#serveCluster(req, res, url); return true; }
    if (this.serving) return false;
    const target = this.#proxyTarget(req);
    if (target) proxyHttp(target, req, res);
    else unavailable(res);
    return true;
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): boolean {
    this.#checkResumed();
    const { serving } = this;
    const target = serving ? null : this.#proxyTarget(req);
    if (!serving && !target) { rejectUpgrade(socket); return true; }
    const open = serving ? this.#direct : this.#proxied;
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    if (!target) return false;
    proxyUpgrade(target, req, socket, head);
    return true;
  }

  #proxyTarget(req: http.IncomingMessage) {
    if (this.role !== 'follower' || !this.leader || isForwarded(req)) return null;
    const node = nodeById(this.cfg, this.leader);
    return node ? { url: node.url, selfId: this.cfg.self } : null;
  }

  #serveCluster(req: http.IncomingMessage, res: http.ServerResponse, url: string): void {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return json(405, { code: 'method_not_allowed' });
    const requester = verifyRequest(this.cfg, req.headers[AUTH_HEADER], 'GET', url, this.#now());
    if (!requester) return json(401, { code: 'cluster_unauthorized' });
    const u = new URL(url, 'http://local');
    if (u.searchParams.has('accept')) this.#election.accepted(requester);
    const leads = this.#election.leads(requester);
    if (u.pathname === '/api/cluster/status') {
      return json(200, leads ? { ...this.status(requester), manifestHash: this.#leaderFiles.manifest(this.term).hash } : this.status(requester));
    }
    if (!leads) return json(409, { code: 'not_leader', leader: this.leader });
    if (u.pathname === '/api/cluster/manifest') {
      this.#election.pulled(requester);
      return json(200, this.#leaderFiles.manifest(this.term));
    }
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
    const before = this.leader;
    const d = this.#election.step(steadyNow());
    this.#noteUnchecked();
    if (d.action === 'follow' && before !== d.leader) {
      this.#log(`跟随 ${d.leader}`);
      this.#dropProxied();
      this.#syncedOnce = false;
      this.#synced = null;
    }
    if (d.action === 'promote') return this.#promote(before);
    if (d.action === 'demote') this.#demote(d.leader, d.why);
  }

  async #promote(was: string | null): Promise<void> {
    if (!this.#election.promoting(steadyNow())) return;
    this.#promoting = true;
    this.#dropProxied();
    this.#log(was ? `${was} 失联，本节点接任` : '没有主，本节点当主');
    try {
      await this.#opts.onPromote();
      this.#election.serving(steadyNow());
      this.#log(`本节点当主（第 ${this.term} 届）`);
      this.#noteUnchecked();
    } catch (error) {
      this.#election.promoteFailed(steadyNow());
      this.#log(`接任失败，不再当主，退出后重新加入：${(error as Error).stack}`);
      this.#halt();
      this.#opts.onPromoteFailed(error as Error);
    } finally {
      this.#promoting = false;
    }
  }

  #demote(leader: string, why: 'rank' | 'older' | 'stale'): void {
    this.#election.demoted(leader, why);
    this.#log({
      rank: `${leader} 排得更前、也在当主：让位`,
      older: `${leader} 也在当主，留下的是它：让位`,
      stale: `本节点当主没有别的节点作证（单独启动，或停过一阵），${leader} 那边可能接着往下写过：让位`,
    }[why]);
    this.#halt();
    let backup: string | null = null;
    try {
      backup = backupDataFiles(this.#dir);
      this.#election.backedUp();
      if (backup) this.#log(`本机数据已备份到 ${backup}`);
    } catch (error) {
      // 备份不了（磁盘满）也得让位；重新加入后备份成功之前不会覆盖本机的数据（#syncFrom）
      this.#log(`让位前备份失败，同步新主的数据之前会再备份：${(error as Error).message}`);
    }
    this.#opts.onDemote(leader, backup);
  }

  /** 当主之后数据还没和谁核对过：每次变化记一行。 */
  #noteUnchecked(): void {
    const ids = this.serving ? this.#election.unchecked.join('、') : '';
    if (ids === this.#unchecked) return;
    this.#unchecked = ids;
    if (this.serving) this.#log(ids ? `数据还没和 ${ids} 核对过` : '数据和每台都核对过了');
  }

  #leaderReachable(): boolean {
    const view = this.leader ? this.#election.peer(this.leader) : undefined;
    return !!view && steadyNow() - view.seenAt < this.cfg.failoverMs && view.status.role === 'leader';
  }

  #dropProxied(): void { drop(this.#proxied); }

  // ── 节点之间的请求 ──────────────────────────────────────────────────────

  /** 对端不认本节点的签名时（401）本节点一直没有主、也没有数据：每次变化记一行，否则看不出原因。 */
  #noteRefusal(id: string, status: number): void {
    const before = this.#refusals.get(id) ?? 200;
    if (status === before) return;
    this.#refusals.set(id, status);
    this.#log(status === 200 ? `${id} 又给状态了` : `${id} 不给状态：HTTP ${status}`);
  }

  /** 停住期间对方早关了留着复用的连接：醒来第一轮都开新的，不然整轮出错，会以为谁都问不到。 */
  async #pollPeers(woken: boolean): Promise<void> {
    await Promise.all(this.cfg.nodes.filter((n) => n.id !== this.cfg.self).map(async (node) => {
      const askedAt = steadyNow();
      try {
        const query = this.#election.accepts(node.id, askedAt) ? '?accept=1' : '';
        const r = await this.#get(node, `/api/cluster/status${query}`, REQUEST_TIMEOUT_MS, woken);
        this.#noteRefusal(node.id, r.status);
        if (r.status !== 200) return;
        const status = JSON.parse(r.body.toString()) as NodeStatus;
        if (status.id !== node.id) return;
        // 旧版节点一开始接任就报自己是主，起不来也一直这么报：另外问一次它是不是真的在服务
        const claims = status.role === 'leader' && isOld(status);
        const serving = !claims || (await this.#get(node, '/api/build', REQUEST_TIMEOUT_MS, woken)).status !== 503;
        this.#election.observe(status, serving, steadyNow(), askedAt);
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
    const view = this.#election.peer(leaderId);
    if (!view) return;
    const from = view.status;
    const known = this.#synced?.leader === leaderId && from.manifestHash === this.#synced.manifest.hash ? this.#synced.manifest : null;
    const asked = this.#now();
    let manifest: Manifest;
    if (known) manifest = known;
    else {
      const r = await this.#get(node, '/api/cluster/manifest', REQUEST_TIMEOUT_MS);
      if (r.status !== 200) return;
      manifest = JSON.parse(r.body.toString()) as Manifest;
    }
    if (this.#election.needsBackup(from)) {
      const backup = this.#backup();
      this.#election.backedUp();
      this.#log(`跟随 ${leaderId} 之前，本机原来的数据已备份到 ${backup}`);
    }
    this.#election.overwriting();
    const changed = await this.#followerFiles.apply(manifest, async (name, since) => {
      const query = new URLSearchParams({ name, ...(since && { from: String(since.size), prefix: since.prefix }) });
      const f = await this.#get(node, `/api/cluster/file?${query}`, FILE_TIMEOUT_MS);
      if (f.status !== 200) throw new Error(`取 ${name} 失败：HTTP ${f.status}`);
      const from = f.headers[FROM_HEADER];
      return { body: f.body, sha256: String(f.headers['x-sha256'] || ''), ...(typeof from === 'string' && { from: Number(from) }) };
    });
    this.#election.synced(from, manifest.term, steadyNow());
    const hash = manifest.hash;
    this.#synced = typeof hash === 'string' ? { leader: leaderId, manifest: { ...manifest, hash } } : null;
    // 没取清单时，这一轮对上的是 status 那一刻主的数据
    this.#lastSync = known ? asked : this.#now();
    if (!this.#syncedOnce) this.#log(`已从 ${leaderId} 同步${changed.length ? `：${changed.join(', ')}` : '（本地已是最新）'}`);
    this.#syncedOnce = true;
  }

  /** 跟随之前的备份：没做成就不覆盖本机数据，隔一阵再试；没到时候抛的是上次的原因，日志里不重复。 */
  #backup(): string | null {
    const retry = this.#backupRetry;
    if (retry && steadyNow() < retry.at) throw retry.error;
    try {
      const backup = backupDataFiles(this.#dir);
      this.#backupRetry = null;
      return backup;
    } catch (error) {
      const wait = retry?.wait ?? this.cfg.failoverMs;
      this.#backupRetry = { error: error as Error, at: steadyNow() + wait, wait: Math.min(2 * wait, BACKUP_RETRY_MAX * this.cfg.failoverMs) };
      throw error;
    }
  }

  #get(node: ClusterNode, pathWithQuery: string, timeoutMs: number, newConnection = false): Promise<Response> {
    const base = new URL(node.url);
    const lib = base.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = lib.request({
        protocol: base.protocol, hostname: base.hostname, port: base.port, method: 'GET', path: pathWithQuery,
        headers: { [AUTH_HEADER]: signRequest(this.cfg, 'GET', pathWithQuery, this.#now()) },
        timeout: timeoutMs, ...(newConnection && { agent: false }),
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
