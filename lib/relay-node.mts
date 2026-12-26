// lib/relay-node.mts
// 可接任的开发机（docs/multi-relay.md 第 8 节）在 daemon 这一端：relay 让它自检、加入、退出（协议见 packages/server/cluster-join.mts）。
//
// 加入 = 在本机跑一个 relay 节点：数据目录 <HARE_HOME>/relay-node/（cluster.json 0600、同步来的账号库等），
// 托管用和 `hare server init` 同一套 relay 服务（launchd com.hare.relay / systemd --user hare-relay.service），
// 不是 daemon 的子进程 —— daemon 重启不能顺手把一个正在当主的 relay 带走。
// 节点和 Dashboard 入口（lib/relay-entry.mts）用同一个端口：节点本身就是入口，起节点前先关掉入口，退出后再打开。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const RELAY_NODE_CAPABILITY = 'relay-node/1';
/** relay 启动要用到的依赖（packages/server/package.json） */
const SERVER_DEPS = ['express', 'sql.js', 'bcryptjs', 'jsonwebtoken', 'web-push', 'ws'];
const MIN_NODE: [number, number] = [22, 18];

export interface NodeSetup {
  /** 节点的数据目录（<HARE_HOME>/relay-node） */
  dir: string;
  /** packages/server 目录 */
  serverDir: string;
  /** 'launchd' | 'systemd-user' | null（lib/service.js 的 detectPlatform） */
  platform: string | null;
  /** 监听地址（本机 tailnet IP）；null = 不在 tailnet 里 */
  host: string | null;
  port: number;
  /** relay 托管文件的路径（lib/service.js 的 serviceFilePath(platform, 'relay')） */
  serviceFile: string | null;
  nodeVersion?: string;
}

export function nodeUrl(setup: Pick<NodeSetup, 'host' | 'port'>): string {
  const h = setup.host || '';
  return `http://${h.includes(':') ? `[${h}]` : h}:${setup.port}`;
}

/** 本机有没有装着节点（数据目录里有 cluster.json）。 */
export function nodeInstalled(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'cluster.json'));
}

/** 能不能跑 relay 节点：返回缺的东西（空 = 可以）。端口另查（portFree）。 */
export function preflight(setup: NodeSetup): string[] {
  const problems: string[] = [];
  if (!setup.platform) problems.push('这台机器没有现成的服务托管（只支持 macOS launchd、Linux systemd --user）');
  const [major, minor] = (setup.nodeVersion || process.versions.node).split('.').map(Number) as [number, number];
  if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) {
    problems.push(`daemon 用的 Node 是 ${setup.nodeVersion || process.versions.node}，relay 要 ≥ ${MIN_NODE.join('.')}`);
  }
  const missing = SERVER_DEPS.filter((dep) => {
    try { require.resolve(dep, { paths: [setup.serverDir] }); return false; } catch { return true; }
  });
  if (missing.length) problems.push(`缺 relay 依赖 ${missing.join('、')}（在 ${setup.serverDir} 里运行 npm install --omit=dev）`);
  if (!fs.existsSync(path.join(setup.serverDir, 'frontend', 'dist', 'index.html'))) problems.push(`没有前端构建产物 ${path.join(setup.serverDir, 'frontend', 'dist')}`);
  if (!setup.host) problems.push('本机没有 tailnet 地址（可在 config.json 的 relayEntry.host 指定）');
  if (setup.serviceFile && fs.existsSync(setup.serviceFile) && !nodeInstalled(setup.dir)) {
    problems.push(`本机已经装了别的 relay 服务（${setup.serviceFile}），不能再跑一个节点`);
  }
  return problems;
}

/** host:port 此刻能不能监听。 */
export function portFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

/** relay 发来的加入配置（cluster-join.mts 的 JoinConfig）：校验后拆成 cluster.json 与成员名单。 */
export function parseJoinConfig(raw: unknown): { cluster: Record<string, unknown>; members: unknown[] } {
  const c = (raw || {}) as Record<string, unknown>;
  if (typeof c.self !== 'string' || !/^m-[a-z0-9._-]+$/i.test(c.self)) throw new Error('加入配置的 self 不对');
  if (typeof c.secret !== 'string' || c.secret.length < 32) throw new Error('加入配置缺集群密钥');
  if (!Array.isArray(c.nodes) || c.nodes.length < 2) throw new Error('加入配置缺固定节点');
  if (!Array.isArray(c.members) || !c.members.some((m) => (m as { id?: unknown })?.id === c.self)) throw new Error('成员名单里没有本机');
  const { members, ...cluster } = c;
  return { cluster: { ...cluster, member: true }, members };
}

/** 写节点的数据目录：cluster.json 与成员名单，都是 0600（cluster.json 里有集群密钥）。 */
export function writeNodeFiles(dir: string, config: unknown): { self: string } {
  const { cluster, members } = parseJoinConfig(config);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const put = (name: string, body: unknown) => {
    const file = path.join(dir, name);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  put('cluster-members.json', { members });
  put('cluster.json', cluster);
  return { self: cluster.self as string };
}

export interface RelayNodeOptions {
  setup: () => NodeSetup;
  /** 往 relay 发一条消息 */
  send: (msg: Record<string, unknown>) => void;
  /** Dashboard 入口：节点起来前关掉（让出端口），退出后重新打开；holds = 入口此刻占着这个端口 */
  entry: { close(): void; open(): void; holds(port: number): boolean };
  /** lib/service.js 的 installRelayService / uninstallService(kind relay) */
  service: {
    install(opts: { platform: string; dbPath: string; port: number; host: string }): Promise<unknown>;
    uninstall(opts: { platform: string; kind: 'relay' }): Promise<unknown>;
  };
  log: (line: string) => void;
}

export class RelayNode {
  readonly #o: RelayNodeOptions;
  /** relay 说的事按先后一件件做：装和卸服务都要等，做到一半时 cluster.json 说明不了节点在不在。 */
  #last: Promise<void> = Promise.resolve();

  constructor(opts: RelayNodeOptions) {
    this.#o = opts;
  }

  get installed(): boolean {
    return nodeInstalled(this.#o.setup().dir);
  }

  #inTurn(step: () => Promise<void>): Promise<void> {
    return this.#last = this.#last.catch(() => {}).then(step);
  }

  /** 每次连上 relay：本机跑着节点就报一声（没标可接任的机器上还跑着，relay 会让它退出）。 */
  onConnected(): void {
    this.#inTurn(async () => {
      const setup = this.#o.setup();
      if (nodeInstalled(setup.dir)) this.#o.send({ type: 'relay_node_status', state: 'running', url: nodeUrl(setup) });
    }).catch((error: Error) => this.#o.log(`报 relay 节点的状态失败：${error.message}`));
  }

  /** relay_node_prepare：自检。已经在跑就直接报 running。 */
  prepare(): Promise<void> {
    return this.#inTurn(() => this.#prepare());
  }

  async #prepare(): Promise<void> {
    const setup = this.#o.setup();
    if (nodeInstalled(setup.dir)) { this.#o.send({ type: 'relay_node_status', state: 'running', url: nodeUrl(setup) }); return; }
    const problems = preflight(setup);
    if (setup.host && !this.#o.entry.holds(setup.port) && !await portFree(setup.host, setup.port)) {
      problems.push(`端口 ${setup.host}:${setup.port} 被别的程序占着（可在 config.json 的 relayEntry.port 换一个）`);
    }
    if (problems.length) {
      this.#o.log(`relay 节点自检没过：${problems.join('；')}`);
      this.#o.send({ type: 'relay_node_status', state: 'unavailable', error: problems.join('；') });
      return;
    }
    this.#o.send({ type: 'relay_node_status', state: 'ready', url: nodeUrl(setup) });
  }

  /** relay_node_join：写配置、关入口、装好并启动 relay 服务。 */
  join(config: unknown): Promise<void> {
    return this.#inTurn(() => this.#join(config));
  }

  async #join(config: unknown): Promise<void> {
    const setup = this.#o.setup();
    try {
      const { self } = writeNodeFiles(setup.dir, config);
      this.#o.entry.close();
      await this.#o.service.install({ platform: setup.platform!, dbPath: path.join(setup.dir, 'users.db'), port: setup.port, host: setup.host! });
      this.#o.log(`已加入 relay 集群：本机节点 ${self}，${nodeUrl(setup)}，数据在 ${setup.dir}`);
      this.#o.send({ type: 'relay_node_status', state: 'running', url: nodeUrl(setup) });
    } catch (error) {
      const message = (error as Error).message;
      this.#o.log(`加入 relay 集群失败：${message}`);
      await this.#removeNode(setup);
      this.#o.entry.open();
      this.#o.send({ type: 'relay_node_status', state: 'failed', error: message });
    }
  }

  /** relay_node_leave：停服务、删数据目录（里面是账号库的副本和集群密钥）、重新打开入口。 */
  leave(): Promise<void> {
    return this.#inTurn(() => this.#leave());
  }

  async #leave(): Promise<void> {
    const setup = this.#o.setup();
    await this.#removeNode(setup);
    this.#o.entry.open();
    this.#o.log('已退出 relay 集群：节点已停，本机的集群数据已删');
    this.#o.send({ type: 'relay_node_status', state: 'left' });
  }

  async #removeNode(setup: NodeSetup): Promise<void> {
    if (setup.platform && nodeInstalled(setup.dir)) {
      try { await this.#o.service.uninstall({ platform: setup.platform, kind: 'relay' }); } catch (e) { this.#o.log(`停 relay 服务失败：${(e as Error).message}`); }
    }
    fs.rmSync(setup.dir, { recursive: true, force: true });
  }
}
