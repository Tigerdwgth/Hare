// packages/server/cluster-members.mts
// 多入口 relay（docs/multi-relay.md 第 8 节）：管理员标为「可接任」的开发机加入集群后的成员名单。
//
// cluster.json 里写死的几台是「固定节点」；开发机加入是动态的：主把成员写进数据目录的 cluster-members.json，
// 它跟别的数据文件一样同步到每台（cluster-sync.mts 的 SYNCED_FILES），每台每一轮把它并进自己的节点表 ——
// 验签（谁是集群里的节点）和排名（谁先接任）都看并好的这张表，所以加一台不用去改任何一台的 cluster.json。
// 排名：固定节点在前（按 cluster.json 的顺序），成员在后（按加入的先后）。
import fs from 'node:fs';
import path from 'node:path';
import type { ClusterNode } from './cluster-config.mts';

export const MEMBERS_FILE = 'cluster-members.json';

export interface Member {
  /** 节点 id：m-<机器名>，不会和固定节点撞名 */
  id: string;
  /** 这台的 relay 地址 http://<tailnet IP>:<端口> */
  url: string;
  machineId: string;
  joinedAt: number;
}

/** 机器名 → 节点 id（cluster-config.mts 的 id 规则：字母数字 . _ -，最长 63）。 */
export function memberId(machineId: string): string {
  return `m-${machineId.replace(/[^a-z0-9._-]/gi, '-')}`.slice(0, 63);
}

function validMember(m: unknown): m is Member {
  if (!m || typeof m !== 'object') return false;
  const r = m as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.machineId !== 'string' || typeof r.url !== 'string' || typeof r.joinedAt !== 'number') return false;
  try {
    const u = new URL(r.url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.pathname === '/' && r.id === memberId(r.machineId);
  } catch { return false; }
}

/** 读成员名单；文件不在或内容不对返回空表（坏掉的条目跳过）。 */
export function readMembers(dataDir: string): Member[] {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(path.join(dataDir, MEMBERS_FILE), 'utf8')); } catch { return []; }
  const list = (raw as { members?: unknown })?.members;
  return Array.isArray(list) ? list.filter(validMember) : [];
}

/** 写成员名单（只有主写）：先写临时文件再改名，0600。 */
export function writeMembers(dataDir: string, members: Member[]): void {
  const file = path.join(dataDir, MEMBERS_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ members }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 固定节点在前，成员按加入先后在后；和固定节点同 id 的成员不要。 */
export function mergeNodes(fixed: readonly ClusterNode[], members: readonly Member[]): ClusterNode[] {
  const out = fixed.map((n) => ({ ...n }));
  const seen = new Set(out.map((n) => n.id));
  for (const m of [...members].sort((a, b) => a.joinedAt - b.joinedAt)) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({ id: m.id, url: new URL(m.url).origin });
  }
  return out;
}
