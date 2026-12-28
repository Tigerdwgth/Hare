// packages/server/session-folders.mts
// 项目文件夹：每个 dashboard 用户自己的一棵文件夹树，加上「会话 → 文件夹」的归属。
//
// 文件夹以前存在各开发机上（lib/session-metadata.js，一台机器一棵树），天生装不下别的机器的会话。
// 一个项目的会话常常散在几台机器上（本机写代码、GPU 机跑训练），所以树搬到了 relay：
// 会话用 machineId + sessionId 认，一个文件夹里可以放任意几台开发机的会话。
//
// 归属是**每个人自己的整理方式**，和置顶（session-pins.js）同一种性质：
//   · 按用户隔离 —— 各人只有自己的树，管理员也看不到、动不了别人的；
//   · 不是权限 —— 能不能看到一个会话只由 session-owners 判定。归属记录留着而会话看不见时
//     （共享被撤回、管理员开了「隐藏他人会话」），它不会出现在任何列表里。
//
// 读写模型与置顶一致：同步内存缓存做读（会话列表每 2.5 秒按浏览器投影一次）。
// 写入是「改内存 + 落盘」一体的（commit）：落盘失败就把内存退回改动之前、把异常抛给调用方，
// 内存里永远不会有磁盘上没有的改动 —— 否则用户重试同一个操作会命中「没变化」直接跳过，重启后改动就没了。
// 数据不进 users.db（那边每次写入都是全库导出），单独一个 JSON 文件放在同目录，整文件原子替换。
// 未 init 时（单元测试）只用缓存，不落盘。
//
// 旧数据的导入见 importLegacyFolders / importLegacyAssignments 与 docs/session-folders.md。
import { emptyPanel, validatePanel, editPanel, type FolderPanel, type PanelEdit } from './folder-panel.mts';
import { SyncError } from '../../lib/doc-sync-files.mts';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import atomicFile from '../../lib/atomic-file.js';
import sessionPhase from './session-phase.js';

const { writeFileAtomic } = atomicFile;

/** 一个文件夹在内存与数据文件里的完整记录。 */
interface FolderRecord {
  panel: FolderPanel;
  id: string;
  owner: string;
  name: string;
  parentId: string | null;
  createdAt: number;
  pinnedOrder?: number;
  /** 文件夹内置顶的会话（每个文件夹至多一个），一定是这个文件夹主人归在这里的会话 */
  pinnedSession?: { machineId: string; sessionId: string };
}

/** 发给界面的文件夹：包含可选的置顶顺序（`project_folders` 消息里的一项）。 */
export interface FolderView {
  panel: FolderPanel;
  pinnedOrder?: number;
  id: string;
  name: string;
  parentId: string | null;
}

/** 一条「会话 → 文件夹」的归属在数据文件里的样子。 */
interface AssignmentRow {
  owner: string;
  machineId: string;
  sessionId: string;
  folderId: string;
  order: number;
}

/** 一个人亲手整理过（放进过 / 拿出过文件夹）的会话。 */
interface LaunchRow { owner: string; machineId: string; sessionId: string; folderId: string }

interface OrganizedRow {
  owner: string;
  machineId: string;
  sessionId: string;
  generation: string;
}

/** project-folders.json 的整体结构。 */
interface DataFile {
  version: number;
  folders: (FolderRecord & { order: number })[];
  assignments: AssignmentRow[];
  organized: OrganizedRow[];
  launches: LaunchRow[];
  transferReceipts: string[];
  imported: {
    folders: { machineId: string; folderId: string; to: string }[];
    sessions: { machineId: string; sessionId: string }[];
  };
}

/**
 * 开发机上报的旧文件夹（lib/session-metadata.js 的 folders）里的一项。
 * 线上来的数据：只有 id 在导入前校验过是非空字符串，其余字段按「什么都可能」对待。
 */
interface LegacyFolder {
  id: string;
  name?: unknown;
  parentId?: unknown;
}

/** 开发机上报的会话里，导入旧归属要看的字段（同样是线上数据）。 */
interface ReportedSession {
  sessionId?: unknown;
  id?: unknown;
  folderId?: unknown;
}

// 数据文件名。**不能叫 session-folders.json**：那是开发机 daemon 在 ~/.hare 里存旧文件夹的文件名
// （lib/session-metadata.js，格式完全不同）。relay 和 daemon 跑在同一台机器上、DB_PATH 又指进 ~/.hare 时，
// 两边会读写同一个文件 —— relay 把 daemon 的 assignments 对象当数组遍历直接起不来，
// daemon 则把所有人的树当成本机旧树再报一遍。同目录下那份 daemon 的文件 relay 不读、不碰。
export const FILE_NAME = 'project-folders.json';
const FORMAT_VERSION = 6;
const DEFAULT_NAME = '新文件夹';
const MAX_NAME_LENGTH = 80;
// 每人**手动新建**的上限：已经有这么多个时不能再建。每次改动都整文件重写，页面脚本出了 bug 连发
// create_folder 不该把它撑到几十兆。从开发机导入的旧文件夹不受它限制（存量全部保留），导入后超过上限的人只是不能再新建。
export const MAX_FOLDERS_PER_USER = 500;

let _file: string | null = null;

// id → 文件夹记录
const folders = new Map<string, FolderRecord>();
// username → Map<key(machineId, sessionId), folderId>。不变量：folderId 一定指向 owner 是这个人的现存文件夹
const assignments = new Map<string, Map<string, string>>();
// username → 这个人亲手整理过的会话 key（放进过、拿出过）。旧归属的导入以它为准：
// 用户明确「移出文件夹」之后 assignments 里就没有这条了，光看「现在有没有归类」分不出「从没整理过」和「整理成了不归类」
const organized = new Map<string, Map<string, string>>();
// 旧文件夹的导入台账：key(machineId, 旧 folderId) → 新 id。导入后新文件夹被删了也留着，否则下次上线又导一遍
const importedFolders = new Map<string, string>();
// 已经处理过旧归属的会话：key(machineId, sessionId)。用户把它从文件夹里拖出来之后不能被旧数据再塞回去
const importedSessions = new Set<string>();
const launches = new Map<string, LaunchRow>();
// 已随归属原子写入、尚待迁移日志确认的迁移 ID。
const transferReceipts = new Set<string>();

/** 内存状态的一份深拷贝：commit 落盘失败时用它退回改动之前。 */
interface State {
  folders: Map<string, FolderRecord>;
  assignments: Map<string, Map<string, string>>;
  organized: Map<string, Map<string, string>>;
  importedFolders: Map<string, string>;
  importedSessions: Set<string>;
  launches: Map<string, LaunchRow>;
  transferReceipts: Set<string>;
}

// 本次改动之前的状态（第一次改内存之前由 touch() 拍下，commit 之后清掉）
let undo: State | null = null;

/** 只在内存与文件里用的键。用 \0 分隔：机器名、会话名、文件夹 id 里都不可能出现它。 */
function key(machineId: string, id: string): string {
  return `${machineId}\0${id}`;
}

function splitKey(k: string): [machineId: string, id: string] {
  const idx = k.indexOf('\0');
  return [k.slice(0, idx), k.slice(idx + 1)];
}

/** 名字来自浏览器或开发机的消息，类型没有保证：先转成字符串再清理。 */
function cleanName(name: unknown): string {
  const trimmed = String(name ?? '').trim();
  return Array.from(trimmed || DEFAULT_NAME).slice(0, MAX_NAME_LENGTH).join('');
}

function cloneState(): State {
  return {
    folders: new Map([...folders].map(([id, f]) => [id, structuredClone(f)])),
    assignments: new Map([...assignments].map(([u, mine]) => [u, new Map(mine)])),
    organized: new Map([...organized].map(([u, keys]) => [u, new Map(keys)])),
    importedFolders: new Map(importedFolders),
    importedSessions: new Set(importedSessions),
    transferReceipts: new Set(transferReceipts),
    launches: new Map([...launches].map(([k, v]) => [k, { ...v }])),
  };
}

function install(state: State): void {
  clear();
  for (const [id, f] of state.folders) folders.set(id, f);
  for (const [u, mine] of state.assignments) assignments.set(u, mine);
  for (const [u, keys] of state.organized) organized.set(u, keys);
  for (const [k, to] of state.importedFolders) importedFolders.set(k, to);
  for (const k of state.importedSessions) importedSessions.add(k);
  for (const [k, v] of state.launches) launches.set(k, v);
  for (const id of state.transferReceipts) transferReceipts.add(id);
}

/** 马上要改内存了：先拍下改之前的样子（同一次改动只拍一次）。 */
function touch(): void {
  if (!undo) undo = cloneState();
}

/**
 * 把这次改动落盘。没改过（没 touch）什么都不做；落盘失败时内存退回改动之前，异常照抛 ——
 * 浏览器发起的改动由 relay 回一条 folder_error，开发机上报触发的导入下一轮上报时原样重来。
 */
function commit(): void {
  const before = undo;
  undo = null;
  if (!before) return;
  // 会话离开文件夹（挪走、拿出、停掉、文件夹被删时提到上一层）的同一次改动里，它在原文件夹的置顶一起取消
  for (const f of folders.values()) {
    if (f.pinnedSession && folderOf(f.owner, f.pinnedSession.machineId, f.pinnedSession.sessionId) !== f.id) delete f.pinnedSession;
  }
  if (!_file) return;
  try {
    writeFileAtomic(_file, JSON.stringify(snapshot(), null, 2));
  } catch (e) {
    install(before);
    throw e;
  }
}

function snapshot(): DataFile {
  const rows: AssignmentRow[] = [];
  for (const [owner, mine] of assignments) {
    let order = 0;
    for (const [k, folderId] of mine) {
      const [machineId, sessionId] = splitKey(k);
      rows.push({ owner, machineId, sessionId, folderId, order: order++ });
    }
  }
  const touched: OrganizedRow[] = [];
  for (const [owner, keys] of organized) {
    for (const [k, generation] of keys) {
      const [machineId, sessionId] = splitKey(k);
      touched.push({ owner, machineId, sessionId, generation });
    }
  }
  return {
    version: FORMAT_VERSION,
    folders: [...folders.values()].map((f, order) => ({ ...f, order })),
    assignments: rows,
    organized: touched,
    launches: [...launches.values()],
    transferReceipts: [...transferReceipts],
    imported: {
      folders: [...importedFolders].map(([k, to]) => {
        const [machineId, folderId] = splitKey(k);
        return { machineId, folderId, to };
      }),
      sessions: [...importedSessions].map((k) => {
        const [machineId, sessionId] = splitKey(k);
        return { machineId, sessionId };
      }),
    },
  };
}

function clear(): void {
  folders.clear();
  assignments.clear();
  organized.clear();
  importedFolders.clear();
  importedSessions.clear();
  launches.clear();
  transferReceipts.clear();
}

// ── 载入与校验 ──────────────────────────────────────────────

/** 数据文件不对劲：带上是哪一处，启动日志里一眼能看出来。 */
function corrupt(file: string, what: string): Error {
  return new Error(`项目文件夹数据文件 ${file} 损坏：${what}。没有载入，也不会覆盖它；修好或挪走之后再启动 relay`);
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const arrayAt = (file: string, v: unknown, what: string): unknown[] => {
  if (!Array.isArray(v)) throw corrupt(file, `${what} 不是数组`);
  return v;
};

/**
 * 把磁盘上的内容校验成一份完整的状态。能解析的 JSON 也可能是坏的（手改过、别的程序写过、写一半的旧版本）：
 * 版本不认识、id 重复、归属指向不存在或别人的文件夹、父级成环 —— 这些照单全收的话，
 * 重复 id 会静默顶掉前一个、下次保存就把丢失固化，跨主人的归属会被原样投影给别人。所以先全部查完，一处不对就整份拒绝。
 */
function parseState(file: string, raw: string): State {
  const data: unknown = JSON.parse(raw);
  if (!isRecord(data)) throw corrupt(file, '顶层不是对象');
  if (data.version !== 1 && data.version !== 2 && data.version !== 3 && data.version !== 4 && data.version !== 5 && data.version !== FORMAT_VERSION) throw corrupt(file, `不认识的版本 ${JSON.stringify(data.version)}`);
  const state: State = {
    folders: new Map(), assignments: new Map(), organized: new Map(), importedFolders: new Map(), importedSessions: new Set(), launches: new Map(), transferReceipts: new Set(),
  };
  if (data.version === FORMAT_VERSION) {
    for (const id of arrayAt(file, data.transferReceipts, 'transferReceipts')) {
      if (!isText(id)) throw corrupt(file, '迁移回执 ID 无效');
      state.transferReceipts.add(id);
    }
  }
  const ordered = (value: unknown, label: string): unknown[] => {
    const rows = arrayAt(file, value, label);
    if (data.version === 1) return rows;
    const seen = new Set<string>();
    for (const row of rows) {
      if (!isRecord(row) || !Number.isSafeInteger(row.order) || Number(row.order) < 0) throw corrupt(file, `${label} 的 order 无效`);
      const k = `${label === 'assignments' ? row.owner : ''}:${row.order}`;
      if (seen.has(k)) throw corrupt(file, `${label} 的 order 重复`);
      seen.add(k);
    }
    return rows.sort((a, b) => Number((a as Record<string, unknown>).order) - Number((b as Record<string, unknown>).order));
  };
  const pinOrders = new Set<string>();
  for (const f of ordered(data.folders, 'folders')) {
    if (!isRecord(f) || !isText(f.id) || !isText(f.owner) || typeof f.name !== 'string'
      || !(f.parentId === null || isText(f.parentId)) || typeof f.createdAt !== 'number') {
      throw corrupt(file, `文件夹记录格式不对：${JSON.stringify(f)}`);
    }
    if (state.folders.has(f.id)) throw corrupt(file, `文件夹 id 重复：${f.id}`);
    if (Number(data.version) >= 3 && f.pinnedOrder !== undefined) {
      if (!Number.isSafeInteger(f.pinnedOrder) || Number(f.pinnedOrder) < 0) throw corrupt(file, '文件夹置顶顺序无效');
      const pinKey = `${f.owner}:${f.pinnedOrder}`;
      if (pinOrders.has(pinKey)) throw corrupt(file, '文件夹置顶顺序重复');
      pinOrders.add(pinKey);
    }
    if (data.version === 4 && isRecord(f.panel) && Array.isArray(f.panel.documents)) {
      f.panel.documents = f.panel.documents.map((row: unknown) => isRecord(row) ? { ...row, kind: 'feishu' } : row);
    }
    if (Number(data.version) >= 4) {
      try { validatePanel(f.panel, data.version === 4 || data.version === 5); } catch (error) { throw corrupt(file, String(error)); }
    }
    if (f.pinnedSession !== undefined && (data.version !== FORMAT_VERSION || !isRecord(f.pinnedSession)
      || !isText(f.pinnedSession.machineId) || !isText(f.pinnedSession.sessionId))) throw corrupt(file, '文件夹内置顶的会话无效');
    state.folders.set(f.id, { panel: Number(data.version) >= 4 ? f.panel as FolderPanel : emptyPanel(), id: f.id, owner: f.owner, name: f.name, parentId: f.parentId, createdAt: f.createdAt,
      ...(Number(data.version) >= 3 && f.pinnedOrder !== undefined ? { pinnedOrder: Number(f.pinnedOrder) } : {}),
      ...(isRecord(f.pinnedSession) ? { pinnedSession: { machineId: String(f.pinnedSession.machineId), sessionId: String(f.pinnedSession.sessionId) } } : {}) });
  }
  for (const f of state.folders.values()) {
    const seen = new Set<string>([f.id]);
    for (let cur = f; cur.parentId != null;) {
      const parent = state.folders.get(cur.parentId);
      if (!parent || parent.owner !== f.owner) throw corrupt(file, `文件夹 ${f.id} 的父级 ${cur.parentId} 不存在或不是同一个人的`);
      if (seen.has(parent.id)) throw corrupt(file, `文件夹 ${f.id} 的父级链成环`);
      seen.add(parent.id);
      cur = parent;
    }
  }
  for (const a of ordered(data.assignments, 'assignments')) {
    if (!isRecord(a) || !isText(a.owner) || !isText(a.machineId) || !isText(a.sessionId) || !isText(a.folderId)) {
      throw corrupt(file, `归属记录格式不对：${JSON.stringify(a)}`);
    }
    if (state.folders.get(a.folderId)?.owner !== a.owner) {
      throw corrupt(file, `${a.owner} 的归属指向不存在或别人的文件夹 ${a.folderId}`);
    }
    const mine = state.assignments.get(a.owner) ?? new Map<string, string>();
    const k = key(a.machineId, a.sessionId);
    if (mine.has(k)) throw corrupt(file, `${a.owner} 对 ${a.machineId}/${a.sessionId} 的归属重复`);
    mine.set(k, a.folderId);
    state.assignments.set(a.owner, mine);
  }
  if (data.version !== 1) for (const row of arrayAt(file, data.launches, 'launches')) {
    if (!isRecord(row) || !isText(row.owner) || !isText(row.machineId) || !isText(row.sessionId) || !isText(row.folderId)
      || state.folders.get(row.folderId)?.owner !== row.owner) throw corrupt(file, '启动归属无效');
    const k = key(row.machineId, row.sessionId);
    if (state.launches.has(k)) throw corrupt(file, '启动归属重复');
    state.launches.set(k, { owner: row.owner, machineId: row.machineId, sessionId: row.sessionId, folderId: row.folderId });
  }
  for (const f of state.folders.values()) {
    if (f.pinnedSession && state.assignments.get(f.owner)?.get(key(f.pinnedSession.machineId, f.pinnedSession.sessionId)) !== f.id) {
      throw corrupt(file, `文件夹 ${f.id} 置顶的会话不在这个文件夹里`);
    }
  }
  for (const o of arrayAt(file, data.organized, 'organized')) {
    if (!isRecord(o) || !isText(o.owner) || !isText(o.machineId) || !isText(o.sessionId)) {
      throw corrupt(file, `整理记录格式不对：${JSON.stringify(o)}`);
    }
    if (o.generation !== undefined && !isText(o.generation)) throw corrupt(file, '整理记录代次无效');
    const keys = state.organized.get(o.owner) ?? new Map<string, string>();
    keys.set(key(o.machineId, o.sessionId), o.generation === undefined ? 'initial' : o.generation);
    state.organized.set(o.owner, keys);
  }
  if (!isRecord(data.imported)) throw corrupt(file, 'imported 不是对象');
  for (const r of arrayAt(file, data.imported.folders, 'imported.folders')) {
    if (!isRecord(r) || !isText(r.machineId) || !isText(r.folderId) || !isText(r.to)) {
      throw corrupt(file, `导入台账格式不对：${JSON.stringify(r)}`);
    }
    const k = key(r.machineId, r.folderId);
    if (state.importedFolders.has(k)) throw corrupt(file, `导入台账重复：${r.machineId}/${r.folderId}`);
    state.importedFolders.set(k, r.to);
  }
  for (const r of arrayAt(file, data.imported.sessions, 'imported.sessions')) {
    if (!isRecord(r) || !isText(r.machineId) || !isText(r.sessionId)) {
      throw corrupt(file, `已导入会话的记录格式不对：${JSON.stringify(r)}`);
    }
    state.importedSessions.add(key(r.machineId, r.sessionId));
  }
  if (data.version === 1) {
    state.folders = new Map([...state.folders].sort(([, a], [, b]) => a.name.localeCompare(b.name)));
    for (const [owner, mine] of state.assignments) {
      state.assignments.set(owner, new Map([...mine].sort(([a], [b]) => splitKey(a)[0].localeCompare(splitKey(b)[0]))));
    }
  }
  return state;
}

/**
 * 载入数据文件（与 users.db 同目录的 project-folders.json）。启动链里在开始监听之前调用一次。
 * 文件不存在视为空；文件坏了（解析不了、或校验不过，见 parseState）直接抛 ——
 * 当成空的继续跑，下一次写入就把所有人的文件夹覆盖没了。
 * @returns 载入了多少个文件夹、多少条归属
 */
export function init(dataDir: string): { folders: number; assignments: number } {
  const file = path.join(dataDir, FILE_NAME);
  _file = null;
  undo = null;
  clear();
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    _file = file;
    return { folders: 0, assignments: 0 };
  }
  let state: State;
  try {
    state = parseState(file, raw);
  } catch (e) {
    if (e instanceof SyntaxError) throw corrupt(file, `不是合法的 JSON（${e.message}）`);
    throw e;
  }
  if (JSON.parse(raw).version !== FORMAT_VERSION) {
    // Validate the whole file before migration; persist before exposing the new state.
    install(state);
    try { writeFileAtomic(file, JSON.stringify(snapshot(), null, 2)); } catch (error) { clear(); throw error; }
  } else install(state);
  _file = file;
  let count = 0;
  for (const mine of assignments.values()) count += mine.size;
  return { folders: folders.size, assignments: count };
}

// ── 读 ──────────────────────────────────────────────────────

function mineOf(username: string): Map<string, string> {
  let mine = assignments.get(username);
  if (!mine) {
    mine = new Map();
    assignments.set(username, mine);
  }
  return mine;
}

function organizedOf(username: string): Map<string, string> {
  let keys = organized.get(username);
  if (!keys) {
    keys = new Map();
    organized.set(username, keys);
  }
  return keys;
}

/** 这个人名下的这个文件夹；不存在或不是他的返回 undefined。 */
function ownedFolder(username: string, folderId: string | null | undefined): FolderRecord | undefined {
  if (!username || folderId == null) return undefined;
  const folder = folders.get(folderId);
  return folder?.owner === username ? folder : undefined;
}

/** 这个文件夹是不是这个人的（鉴权的单一判据）。 */
export function ownsFolder(username: string, folderId: string | null | undefined): boolean {
  return ownedFolder(username, folderId) !== undefined;
}

/** 这个人的整棵树，数组顺序就是保存的顺序。只给界面要的字段。 */
export function listFolders(username: string): FolderView[] {
  const out: FolderView[] = [];
  for (const f of folders.values()) {
    if (f.owner === username) out.push({ panel: structuredClone(f.panel), id: f.id, name: f.name, parentId: f.parentId, ...(f.pinnedOrder === undefined ? {} : { pinnedOrder: f.pinnedOrder }) });
  }
  return out;
}

/** 这个人的文件夹里挂着的、这台机器上的本地文档（开发机解析过的绝对路径）。文档批注据此判权限（local-docs.mts）。 */
export function localDocumentPaths(username: string, machineId: string): string[] {
  const out: string[] = [];
  for (const f of folders.values()) {
    if (f.owner !== username) continue;
    for (const d of f.panel.documents) if (d.kind === 'local' && d.machineId === machineId) out.push(d.path);
  }
  return out;
}

/** 这个人把某个会话放在了哪个文件夹；没归类返回 null。 */
export function folderOf(username: string, machineId: string, sessionId: string): string | null {
  return assignments.get(username)?.get(key(machineId, sessionId)) ?? null;
}

/** 这个会话是不是它所在文件夹里置顶的那一个（按这个人的归属）。 */
export function pinnedInFolder(username: string, machineId: string, sessionId: string): boolean {
  const pinned = ownedFolder(username, folderOf(username, machineId, sessionId))?.pinnedSession;
  return pinned?.machineId === machineId && pinned.sessionId === sessionId;
}

/** Everything this person put into the folder, on one machine or on all of them; a session may have ended since. */
export function folderSessions(username: string, folderId: string, machineId?: string): { machineId: string; sessionId: string }[] {
  const refs = [];
  for (const [k, id] of assignments.get(username) ?? []) {
    if (id !== folderId) continue;
    const [machine, sessionId] = splitKey(k);
    if (machineId === undefined || machine === machineId) refs.push({ machineId: machine, sessionId });
  }
  return refs;
}

export function hasSessionAssignment(machineId: string, sessionId: string): boolean {
  const session = key(machineId, sessionId);
  return [...assignments.values()].some(mine => mine.has(session));
}

function countOwned(username: string): number {
  let n = 0;
  for (const f of folders.values()) if (f.owner === username) n++;
  return n;
}

/** candidateId 是否在 ancestorId 的子树里（沿 parentId 向上能走到它）。 */
function isDescendant(candidateId: string, ancestorId: string): boolean {
  const seen = new Set<string>();
  let cur = folders.get(candidateId);
  while (cur && cur.parentId != null && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.parentId === ancestorId) return true;
    cur = folders.get(cur.parentId);
  }
  return false;
}

/** Insert among siblings; all other groups retain their relative order. */
function insertAt<V>(map: Map<string, V>, id: string, value: V, siblings: string[], position = siblings.length): void {
  const before = siblings[position];
  const entries = [...map].filter(([k]) => k !== id);
  const index = before === undefined ? entries.length : entries.findIndex(([k]) => k === before);
  entries.splice(index, 0, [id, value]);
  map.clear();
  for (const [k, v] of entries) map.set(k, v);
}

export function orderOf(username: string, machineId: string, sessionId: string): number | null {
  const mine = assignments.get(username);
  if (!mine) return null;
  const index = [...mine.keys()].indexOf(key(machineId, sessionId));
  return index < 0 ? null : index;
}

// ── 浏览器发起的改动 ────────────────────────────────────────
// 每个函数都是「先判能不能改 → touch() → 改内存 → commit()」：落盘失败时 commit 退回内存并抛出。

/**
 * 新建文件夹。父级必须是自己的文件夹（调用方已鉴权），不给就是根级。
 * @returns null = 这个人的文件夹数已到手动新建的上限
 */
export function createFolder(username: string, name: unknown, parentId: string | null = null): FolderView | null {
  if (!username || countOwned(username) >= MAX_FOLDERS_PER_USER) return null;
  const folder: FolderRecord = {
    panel: emptyPanel(), id: randomUUID(), owner: username, name: cleanName(name),
    parentId: ownsFolder(username, parentId) ? parentId : null, createdAt: Date.now(),
  };
  touch();
  folders.set(folder.id, folder);
  commit();
  return { panel: structuredClone(folder.panel), id: folder.id, name: folder.name, parentId: folder.parentId };
}

/** 改名。空名字不改。@returns 是否真的变了 */
export function renameFolder(username: string, folderId: string, name: unknown): boolean {
  const folder = ownedFolder(username, folderId);
  if (!folder) return false;
  const trimmed = String(name ?? '').trim();
  if (!trimmed || cleanName(trimmed) === folder.name) return false;
  touch();
  folder.name = cleanName(trimmed);
  commit();
  return true;
}

/** Pin order is independent of the original parent and sibling order. */
export function pinFolder(username: string, folderId: string, pinned: boolean, position?: number): boolean {
  const folder = ownedFolder(username, folderId);
  if (!folder) return false;
  if ((folder.pinnedOrder !== undefined) === pinned && position === undefined) return false;
  const pins = [...folders.values()].filter(f => f.owner === username && f.pinnedOrder !== undefined && f.id !== folderId)
    .sort((a, b) => a.pinnedOrder! - b.pinnedOrder!);
  touch();
  if (pinned) pins.splice(position === undefined ? pins.length : position, 0, folder);
  else delete folder.pinnedOrder;
  pins.forEach((f, i) => { f.pinnedOrder = i; });
  commit();
  return true;
}

/**
 * 改父级（null = 挪到根级）。不能挪到自己下面，也不能挪进自己的子树。
 * @returns 是否真的变了
 */
export function moveFolder(username: string, folderId: string, parentId: string | null = null, position?: number): boolean {
  const folder = ownedFolder(username, folderId);
  if (!folder) return false;
  const target = parentId || null;
  if (target && (!ownsFolder(username, target) || target === folderId || isDescendant(target, folderId))) return false;
  if (folder.parentId === target && position === undefined) return false;
  touch();
  folder.parentId = target;
  insertAt(folders, folderId, folder, [...folders.values()].filter(f => f.owner === username && f.parentId === target && f.id !== folderId).map(f => f.id), position);
  commit();
  return true;
}

/**
 * 删除文件夹：直属子文件夹与直属会话提到上一层（上一层是根级时，会话变回没归类），内容不丢。
 * @returns 有会话因此换了位置的开发机；null = 不是这个人的文件夹
 */
export function deleteFolder(username: string, folderId: string): string[] | null {
  const doomed = ownedFolder(username, folderId);
  if (!doomed) return null;
  const parentId = doomed.parentId;
  touch();
  for (const f of folders.values()) if (f.parentId === folderId) f.parentId = parentId;
  const machines = new Set<string>();
  const mine = assignments.get(username);
  if (mine) {
    for (const [k, fid] of [...mine]) {
      if (fid !== folderId) continue;
      if (parentId) mine.set(k, parentId);
      else mine.delete(k);
      machines.add(splitKey(k)[0]);
    }
  }
  for (const [k, launch] of launches) if (launch.folderId === folderId) {
    if (parentId) launch.folderId = parentId;
    else launches.delete(k);
  }
  folders.delete(folderId);
  commit();
  return [...machines];
}

/**
 * 把会话放进自己的某个文件夹；folderId 为空 = 从文件夹里拿出来。
 * 能不能动这个会话、文件夹是不是自己的，由调用方（relay 的鉴权）先判。
 * 真的变了时记下「这个人亲手整理过它」：之后开发机上的旧归属不再替他做主（importLegacyAssignments）。
 * @returns 是否真的变了
 */
export function assignSession(username: string, machineId: string, sessionId: string, folderId: string | null, position?: number): boolean {
  if (!username || !machineId || !sessionId) return false;
  const k = key(machineId, sessionId);
  const current = folderOf(username, machineId, sessionId);
  if (folderId ? (!ownsFolder(username, folderId) || (current === folderId && position === undefined)) : current === null) return false;
  touch();
  if (folderId) {
    const mine = mineOf(username);
    insertAt(mine, k, folderId, [...mine.keys()].filter(id => id !== k), position);
  }
  else mineOf(username).delete(k);
  organizedOf(username).set(k, randomUUID());
  commit();
  return true;
}

/**
 * 在会话所在的文件夹里置顶 / 取消置顶。每个文件夹只置顶一个：置顶另一个会话就换成它。
 * 没归类的会话没有文件夹可置顶。@returns 是否真的变了
 */
export function pinInFolder(username: string, machineId: string, sessionId: string, pinned: boolean): boolean {
  const folder = ownedFolder(username, folderOf(username, machineId, sessionId));
  if (!folder || pinnedInFolder(username, machineId, sessionId) === pinned) return false;
  touch();
  if (pinned) folder.pinnedSession = { machineId, sessionId };
  else delete folder.pinnedSession;
  commit();
  return true;
}

/** Persist the launch destination before sending pty_open. */
export function reserveLaunch(owner: string, machineId: string, sessionId: string, folderId: string): void {
  touch();
  launches.set(key(machineId, sessionId), { owner, machineId, sessionId, folderId });
  commit();
}

export function pendingLaunch(machineId: string, sessionId: string): LaunchRow | undefined {
  return launches.get(key(machineId, sessionId));
}

/** Confirmation and assignment are one atomic write; failure leaves the pending launch intact. */
export function confirmLaunch(machineId: string, sessionId: string): void {
  const k = key(machineId, sessionId);
  const launch = launches.get(k);
  if (!launch) return;
  touch();
  mineOf(launch.owner).set(k, launch.folderId);
  organizedOf(launch.owner).set(k, randomUUID());
  launches.delete(k);
  commit();
}

export function cancelLaunch(machineId: string, sessionId: string): void {
  const k = key(machineId, sessionId);
  if (!launches.has(k)) return;
  touch(); launches.delete(k); commit();
}

// ── 开发机上报触发的改动 ────────────────────────────────────

/** 把 from 上的值整个搬到 to：from 没有就清掉 to 上残留的（同名会话以前留下的记录不能被新会话继承）。 */
function moveEntry<V>(map: Map<string, V>, from: string, to: string): void {
  const entries = [...map].filter(([k]) => k !== to).map(([k, value]): [string, V] => [k === from ? to : k, value]);
  map.clear();
  for (const [k, value] of entries) map.set(k, value);
}

/** 会话换了地址（改名、迁移）：文件夹内置顶跟着走。 */
function movePins(fromMachine: string, fromId: string, toMachine: string, toId: string): void {
  for (const f of folders.values()) {
    if (f.pinnedSession?.machineId === fromMachine && f.pinnedSession.sessionId === fromId) f.pinnedSession = { machineId: toMachine, sessionId: toId };
  }
}

function moveMember(set: Set<string>, from: string, to: string): void {
  if (set.delete(from)) set.add(to);
  else set.delete(to);
}

/**
 * 会话改名（真改 zmx 名 → sessionId 变化）：以**旧名上的完整状态替换新名**。
 * zmx 不允许改成已存在的名字，所以新名上如果还有记录，那是以前一个同名会话退出后留下的 ——
 * 旧名没归类、新名上却残留着归属时，必须把残留清掉，否则改名后的会话一出现就躺在别人当年的文件夹里。
 * 开发机上的旧归属也会跟着改名，所以「已处理过」「亲手整理过」的标记同样要迁。
 * @returns 归属发生变化的用户名
 */
export function renameSession(machineId: string, oldId: string, newId: string): string[] {
  if (!oldId || !newId || oldId === newId) return [];
  const from = key(machineId, oldId);
  const to = key(machineId, newId);
  const affected = [...assignments].filter(([, mine]) => mine.has(from) || mine.has(to)).map(([u]) => u);
  const marked = importedSessions.has(from) || importedSessions.has(to)
    || [...organized.values()].some(keys => keys.has(from) || keys.has(to));
  if (!affected.length && !marked) return [];
  touch();
  for (const mine of assignments.values()) moveEntry(mine, from, to);
  for (const keys of organized.values()) moveEntry(keys, from, to);
  moveMember(importedSessions, from, to);
  movePins(machineId, oldId, machineId, newId);
  commit();
  return affected;
}

/** Replace target with source state, including an unfiled source; preserve each user's source position. */
export function transferSession(source: { machineId: string; sessionId: string }, target: { machineId: string; sessionId: string }, migrationId: string): string[] {
  if (transferReceipts.has(migrationId)) return [];
  const from = key(source.machineId, source.sessionId), to = key(target.machineId, target.sessionId);
  const affected = [...assignments].filter(([, mine]) => mine.has(from) || mine.has(to)).map(([owner]) => owner);
  touch();
  for (const owner of affected) {
    moveEntry(mineOf(owner), from, to);
    organizedOf(owner).set(from, randomUUID());
    organizedOf(owner).set(to, randomUUID());
  }
  if (affected.length) importedSessions.add(to);
  movePins(source.machineId, source.sessionId, target.machineId, target.sessionId);
  transferReceipts.add(migrationId);
  commit();
  return affected;
}

/** 迁移日志落盘后，收回已确认的回执；崩溃后启动时同样清理。 */
export function forgetTransferReceipts(confirmed: (id: string) => boolean): void {
  for (const id of transferReceipts) {
    if (confirmed(id)) {
      touch();
      transferReceipts.delete(id);
    }
  }
  commit();
}

/**
 * 会话被停掉 / 删除：清掉所有人对它的归属（连同「亲手整理过」的标记）。
 * 不清的话，以后这台机器上再建一个同名 zmx 会话，会一出现就躺在别的项目的文件夹里。
 * @returns 受影响的用户名
 */
export function sessionFilings(machineId: string, sessionId: string) {
  const k = key(machineId, sessionId);
  return [...new Set([...assignments.keys(), ...organized.keys()])].flatMap(owner => {
    const folderId = folderOf(owner, machineId, sessionId);
    const generation = organized.get(owner)?.get(k) ?? null;
    return folderId !== null || generation !== null ? [{ owner, folderId, generation }] : [];
  });
}

export function removeSession(machineId: string, sessionId: string, expected = sessionFilings(machineId, sessionId)): string[] {
  const k = key(machineId, sessionId);
  const affected: string[] = [];
  for (const { owner, folderId, generation } of expected) {
    if ((organized.get(owner)?.get(k) ?? null) !== generation || folderOf(owner, machineId, sessionId) !== folderId) continue;
    touch();
    if (assignments.get(owner)?.delete(k)) affected.push(owner);
    organized.get(owner)?.delete(k);
  }
  commit();
  return affected;
}

// ── 旧数据导入 ──────────────────────────────────────────────

/** 名字后面加上机器后缀：原名太长时先截原名，给后缀留出位置（否则 80 字的原名会把后缀整个截掉，两个还是重名）。 */
function withMachineSuffix(name: string, machineId: string): string {
  const suffix = Array.from(`（${sessionPhase.shortMachineId(machineId)}）`);
  const room = Math.max(MAX_NAME_LENGTH - suffix.length, 1);
  return cleanName(Array.from(name).slice(0, room).join('') + suffix.join(''));
}

/** 旧文件夹至少要有一个非空的字符串 id，否则没法记进导入台账。 */
function isLegacyFolder(f: unknown): f is LegacyFolder {
  if (!f || typeof f !== 'object' || !('id' in f)) return false;
  return typeof f.id === 'string' && f.id !== '';
}

/**
 * 把一台开发机上的旧文件夹（lib/session-metadata.js 的 folders）导进各自主人的树。
 *
 *  · 一次性、幂等：导过的记在 importedFolders 里，同一个旧文件夹再报多少次都不会再导；
 *    一批导入只落一次盘，落盘失败就是整批没发生（内存一起退回），下次上报原样重来。
 *  · 主人由 ownerOf 给（relay 传的是：文件夹归属台账 → 这台机器的默认主人）。判不出主人的先不导，
 *    留在开发机上，之后每次这台机器上报 folders 都会再试。
 *  · 存量全部保留：不受手动新建的上限（MAX_FOLDERS_PER_USER）限制，导入后超过上限的人只是不能再新建。
 *  · 父子关系照搬；父级不在同一个人的树里（没导入、主人不同、导入后被删）就落在根级。
 *  · **同名不合并**：两台机器上各有一个「AI」，导进来是两个文件夹。落在根级、且与此人已有的根级文件夹重名的，
 *    名字后面加上机器短名（`AI（laptop-a）`，原名太长时先截原名给后缀留位置）；不重名的原样导入。
 *
 * @param legacyFolders 开发机报上来的 folders，原样传进来（不是数组、里面混了别的东西都在这里挡掉）
 * @param ownerOf 旧文件夹 id → 它的主人；判不出返回 null
 * @returns 树发生变化的用户名
 */
export function importLegacyFolders(
  machineId: string,
  legacyFolders: unknown,
  ownerOf: (legacyFolderId: string) => string | null,
): string[] {
  const reported: unknown[] = Array.isArray(legacyFolders) ? legacyFolders : [];
  const fresh: { legacy: LegacyFolder; owner: string }[] = [];
  for (const f of reported) {
    if (!isLegacyFolder(f) || importedFolders.has(key(machineId, f.id))) continue;
    const owner = ownerOf(f.id);
    if (owner) fresh.push({ legacy: f, owner });
  }
  if (!fresh.length) return [];

  const takenRootNames = new Map<string, Set<string>>();   // owner → 导入前已有的根级文件夹名
  for (const f of folders.values()) {
    if (f.parentId != null) continue;
    let names = takenRootNames.get(f.owner);
    if (!names) {
      names = new Set();
      takenRootNames.set(f.owner, names);
    }
    names.add(f.name);
  }

  touch();
  const now = Date.now();
  const created = fresh.map(({ legacy, owner }) => {
    const folder: FolderRecord = { panel: emptyPanel(), id: randomUUID(), owner, name: cleanName(legacy.name), parentId: null, createdAt: now };
    folders.set(folder.id, folder);
    importedFolders.set(key(machineId, legacy.id), folder.id);
    return { legacy, folder };
  });
  // 映射登记齐了再接父子：旧列表里父级可能排在子级后面。旧数据里出现过父子互指，接之前查一次环。
  for (const { legacy, folder } of created) {
    const parentNewId = legacy.parentId != null ? importedFolders.get(key(machineId, String(legacy.parentId))) : undefined;
    const parent = parentNewId !== undefined ? folders.get(parentNewId) : undefined;
    if (parent && parent.owner === folder.owner && parent.id !== folder.id && !isDescendant(parent.id, folder.id)) {
      folder.parentId = parent.id;
    }
  }
  for (const { folder } of created) {
    if (folder.parentId == null && takenRootNames.get(folder.owner)?.has(folder.name)) {
      folder.name = withMachineSuffix(folder.name, machineId);
    }
  }
  commit();
  return [...new Set(created.map(c => c.folder.owner))];
}

/**
 * 把会话在开发机上的旧归属（active_sessions 里每个会话带的 folderId）导进新文件夹。
 *
 * 按会话逐个处理、各处理一次：旧文件夹已经导入的会话，归到对应的新文件夹里（记在**文件夹主人**名下），
 * 然后打上「处理过」的标记。导入那一刻没在跑、之后才重新出现的会话（崩溃恢复）因此也能回到原来的文件夹；
 * 而文件夹主人已经亲手整理过的（放进了别的文件夹、或者明确移出了文件夹），不会被旧数据改回去。
 * 旧文件夹还没导入（无主）的会话先不动。
 *
 * @param sessions 这台机器刚上报的会话，原样传进来（机器还没报过时是 undefined）
 * @returns 归属发生变化的用户名
 */
export function importLegacyAssignments(machineId: string, sessions: unknown): string[] {
  const reported: (ReportedSession | null | undefined)[] = Array.isArray(sessions) ? sessions : [];
  const affected = new Set<string>();
  for (const s of reported) {
    const sessionId = s?.sessionId || s?.id;
    if (!s || !sessionId || typeof s.folderId !== 'string' || !s.folderId) continue;
    const k = key(machineId, String(sessionId));
    if (importedSessions.has(k)) continue;
    const to = importedFolders.get(key(machineId, s.folderId));
    if (!to) continue;
    touch();
    importedSessions.add(k);
    const folder = folders.get(to);
    if (!folder) continue;                      // 导入之后这个文件夹被主人删了
    const mine = mineOf(folder.owner);
    if (mine.has(k) || organized.get(folder.owner)?.has(k)) continue;   // 主人已经亲手整理过，以他的为准
    mine.set(k, to);
    affected.add(folder.owner);
  }
  commit();
  return [...affected];
}

/** 测试用：清空内存并解绑数据文件（不动磁盘上的数据）。 */
export function _resetForTest(): void {
  clear();
  undo = null;
  _file = null;
}

/** Ownership is checked again after external document requests, which may outlive a folder. */
export function updatePanel(username: string, folderId: string, edit: PanelEdit, resolved?: { name: string; documentId: string | null }): void {
  const folder = ownedFolder(username, folderId);
  if (!folder) throw new SyncError('folder_not_found');
  const panel = editPanel(folder.panel, edit, resolved);
  touch();
  folder.panel = panel;
  commit();
}
