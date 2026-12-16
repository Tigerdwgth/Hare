// packages/server/cluster-join.mts
// 多入口 relay（docs/multi-relay.md 第 8 节）：管理员把一台开发机标为「可接任」后，让它的 daemon 在本机跑一个 relay 节点加入集群。
//
// 只在主上跑（daemon 的连接经任何一台入口最后都到主）。和 daemon 之间三条消息（daemon 声明 relay-node/1 才发）：
//   主 → daemon  relay_node_prepare          自检：能不能跑 relay（依赖、Node 版本、前端、端口）
//   daemon → 主  relay_node_status {state, url?, error?}
//                  ready = 自检通过（url = 它的 relay 地址）· unavailable = 自检没过（error 说缺什么）
//                  running = 节点在跑 · failed = 装服务失败 · left = 已退出、数据已删
//   主 → daemon  relay_node_join {config}     只发给标了「可接任」、自检通过的机器：config 里有集群密钥
//   主 → daemon  relay_node_leave             取消标记（或没标记的机器上还跑着节点）：停掉、删掉本机的集群数据
// 没标记的机器发来 ready 也拿不到密钥。
import type { Cluster } from './cluster.mts';

export const RELAY_NODE_CAPABILITY = 'relay-node/1';

export type NodeState = 'checking' | 'ready' | 'unavailable' | 'joining' | 'running' | 'failed' | 'leaving' | 'left';

/** 管理员面板里显示的这台机器的节点状态 */
export interface NodeStatus { state: NodeState; url?: string; error?: string; at: number }

const REPORTED: ReadonlySet<string> = new Set(['ready', 'unavailable', 'running', 'failed', 'left']);

export interface ClusterJoinOptions {
  cluster: Cluster;
  send: (machineId: string, msg: Record<string, unknown>) => void;
  /** 管理员有没有把这台标为可接任（machine-tokens.js 的 relayStandby） */
  isStandby: (machineId: string) => boolean;
  /** 在线、并且 daemon 声明了 relay-node/1 */
  canRunNode: (machineId: string) => boolean;
  now?: () => number;
  log?: (line: string) => void;
}

export class ClusterJoin {
  readonly #o: ClusterJoinOptions;
  readonly #states = new Map<string, NodeStatus>();
  readonly #now: () => number;
  readonly #log: (line: string) => void;

  constructor(opts: ClusterJoinOptions) {
    this.#o = opts;
    this.#now = opts.now || Date.now;
    this.#log = opts.log || ((line) => console.log(`[cluster] ${line}`));
  }

  status(machineId: string): NodeStatus | null {
    return this.#states.get(machineId) || null;
  }

  /** daemon register 到了：标了就让它自检；没标但名单里还有它，让它退出。 */
  onMachineRegistered(machineId: string): void {
    if (!this.#o.canRunNode(machineId)) return;
    if (this.#o.isStandby(machineId)) this.#prepare(machineId);
    else if (this.#o.cluster.members().some((m) => m.machineId === machineId)) this.#leave(machineId);
  }

  /** 管理员改了标记。 */
  setStandby(machineId: string, enabled: boolean): void {
    if (enabled) {
      if (this.#o.canRunNode(machineId)) this.#prepare(machineId);
      return;
    }
    this.#o.cluster.removeMember(machineId);
    if (this.#o.canRunNode(machineId)) this.#leave(machineId);
    else this.#states.delete(machineId);
  }

  /** daemon 发来的消息；是这里的返回 true。 */
  handle(machineId: string, msg: { type?: unknown; state?: unknown; url?: unknown; error?: unknown }): boolean {
    if (msg.type !== 'relay_node_status') return false;
    const state = typeof msg.state === 'string' && REPORTED.has(msg.state) ? msg.state as NodeState : null;
    if (!state) return true;
    const url = typeof msg.url === 'string' ? msg.url : undefined;
    const error = typeof msg.error === 'string' ? msg.error.slice(0, 500) : undefined;
    const standby = this.#o.isStandby(machineId);
    if (state === 'ready') {
      if (!standby) { this.#log(`${machineId} 说能跑 relay，但没有标为可接任：不发密钥`); return true; }
      let origin: string;
      try { origin = new URL(url || '').origin; } catch { this.#set(machineId, { state: 'failed', error: `地址不对：${url}` }); return true; }
      this.#o.cluster.addMember(machineId, origin);
      this.#set(machineId, { state: 'joining', url: origin });
      this.#o.send(machineId, { type: 'relay_node_join', config: this.#o.cluster.joinConfig(machineId) });
      this.#log(`把加入集群的配置发给 ${machineId}`);
      return true;
    }
    if (state === 'running' && !standby) { this.#o.cluster.removeMember(machineId); this.#leave(machineId); return true; }
    // 已经在跑（daemon 重连后再次自检时直接这么答）：名单里要有它
    if (state === 'running' && url) {
      try { this.#o.cluster.addMember(machineId, new URL(url).origin); } catch { /* 地址不对就只记状态 */ }
    }
    if (state === 'failed' || state === 'left') this.#o.cluster.removeMember(machineId);
    this.#set(machineId, { state, url, error });
    if (state === 'unavailable' || state === 'failed') this.#log(`${machineId} 跑不了 relay 节点：${error || '（没说原因）'}`);
    return true;
  }

  #prepare(machineId: string): void {
    this.#set(machineId, { state: 'checking' });
    this.#o.send(machineId, { type: 'relay_node_prepare' });
  }

  #leave(machineId: string): void {
    this.#set(machineId, { state: 'leaving' });
    this.#o.send(machineId, { type: 'relay_node_leave' });
  }

  #set(machineId: string, s: Omit<NodeStatus, 'at'>): void {
    this.#states.set(machineId, { ...s, at: this.#now() });
  }
}
