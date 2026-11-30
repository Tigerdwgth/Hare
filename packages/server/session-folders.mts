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
// 读写模型与置顶一致：同步内存缓存做读（会话列表每 2.5 秒按浏览器投影一次），写入时同步改缓存并落盘。
// 数据不进 users.db（那边每次写入都是全库导出），单独一个 JSON 文件放在同目录，整文件原子替换。
// 未 init 时（单元测试）只用缓存，不落盘。
//
// 旧数据的导入见 importLegacyFolders / importLegacyAssignments 与 docs/session-folders.md。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import atomicFile from '../../lib/atomic-file.js';

const { writeFileAtomic } = atomicFile;

/** 一个文件夹在内存与数据文件里的完整记录。 */
interface FolderRecord {
  id: string;
  owner: string;
  name: string;
  parentId: string | null;
  createdAt: number;
}

/** 发给界面的文件夹：只有这三个字段（`project_folders` 消息里的一项）。 */
export interface FolderView {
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
}

/** session-folders.json 的整体结构（FORMAT_VERSION = 1）。 */
interface DataFile {
  version: number;
  folders: FolderRecord[];
  assignments: AssignmentRow[];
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

export const FILE_NAME = 'session-folders.json';
const FORMAT_VERSION = 1;
const DEFAULT_NAME = '新文件夹';
const MAX_NAME_LENGTH = 80;
// 每人的文件夹上限。每次改动都整文件重写，页面脚本出了 bug 连发 create_folder 不该把它撑到几十兆。
export const MAX_FOLDERS_PER_USER = 500;

let _file: string | null = null;

// id → 文件夹记录
const folders = new Map<string, FolderRecord>();
// username → Map<key(machineId, sessionId), folderId>。不变量：folderId 一定指向 owner 是这个人的现存文件夹
const assignments = new Map<string, Map<string, string>>();
// 旧文件夹的导入台账：key(machineId, 旧 folderId) → 新 id。导入后新文件夹被删了也留着，否则下次上线又导一遍
const importedFolders = new Map<string, string>();
// 已经处理过旧归属的会话：key(machineId, sessionId)。用户把它从文件夹里拖出来之后不能被旧数据再塞回去
const importedSessions = new Set<string>();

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

function snapshot(): DataFile {
  const rows: AssignmentRow[] = [];
  for (const [owner, mine] of assignments) {
    for (const [k, folderId] of mine) {
      const [machineId, sessionId] = splitKey(k);
      rows.push({ owner, machineId, sessionId, folderId });
    }
  }
  return {
    version: FORMAT_VERSION,
    folders: [...folders.values()],
    assignments: rows,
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

function save(): void {
  if (_file) writeFileAtomic(_file, JSON.stringify(snapshot(), null, 2));
}

function clear(): void {
  folders.clear();
  assignments.clear();
  importedFolders.clear();
  importedSessions.clear();
}

/**
 * 载入数据文件（与 users.db 同目录）。启动链里在开始监听之前调用一次。
 * 文件不存在视为空；文件坏了直接抛 —— 当成空的继续跑，下一次写入就把所有人的文件夹覆盖没了。
 * @returns 载入了多少个文件夹、多少条归属
 */
export function init(dataDir: string): { folders: number; assignments: number } {
  _file = path.join(dataDir, FILE_NAME);
  clear();
  let raw: string;
  try {
    raw = fs.readFileSync(_file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return { folders: 0, assignments: 0 };
  }
  // 这个文件只有本模块自己写（snapshot），结构不对时下面的遍历会直接抛，正是上面说的「文件坏了直接抛」
  const data = JSON.parse(raw) as DataFile;
  for (const f of data.folders) folders.set(f.id, f);
  let count = 0;
  for (const a of data.assignments) {
    mineOf(a.owner).set(key(a.machineId, a.sessionId), a.folderId);
    count++;
  }
  for (const r of data.imported.folders) importedFolders.set(key(r.machineId, r.folderId), r.to);
  for (const r of data.imported.sessions) importedSessions.add(key(r.machineId, r.sessionId));
  return { folders: folders.size, assignments: count };
}

function mineOf(username: string): Map<string, string> {
  let mine = assignments.get(username);
  if (!mine) {
    mine = new Map();
    assignments.set(username, mine);
  }
  return mine;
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

/** 这个人的整棵树，按创建先后。只给界面要的三个字段。 */
export function listFolders(username: string): FolderView[] {
  const out: FolderView[] = [];
  for (const f of folders.values()) {
    if (f.owner === username) out.push({ id: f.id, name: f.name, parentId: f.parentId });
  }
  return out;
}

/** 这个人把某个会话放在了哪个文件夹；没归类返回 null。 */
export function folderOf(username: string, machineId: string, sessionId: string): string | null {
  return assignments.get(username)?.get(key(machineId, sessionId)) ?? null;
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

/**
 * 新建文件夹。父级必须是自己的文件夹（调用方已鉴权），不给就是根级。
 * @returns null = 这个人的文件夹数已到上限
 */
export function createFolder(username: string, name: unknown, parentId: string | null = null): FolderView | null {
  if (!username || countOwned(username) >= MAX_FOLDERS_PER_USER) return null;
  const folder: FolderRecord = {
    id: randomUUID(), owner: username, name: cleanName(name),
    parentId: ownsFolder(username, parentId) ? parentId : null, createdAt: Date.now(),
  };
  folders.set(folder.id, folder);
  save();
  return { id: folder.id, name: folder.name, parentId: folder.parentId };
}

/** 改名。空名字不改。@returns 是否真的变了 */
export function renameFolder(username: string, folderId: string, name: unknown): boolean {
  const folder = ownedFolder(username, folderId);
  if (!folder) return false;
  const trimmed = String(name ?? '').trim();
  if (!trimmed || cleanName(trimmed) === folder.name) return false;
  folder.name = cleanName(trimmed);
  save();
  return true;
}

/**
 * 改父级（null = 挪到根级）。不能挪到自己下面，也不能挪进自己的子树。
 * @returns 是否真的变了
 */
export function moveFolder(username: string, folderId: string, parentId: string | null = null): boolean {
  const folder = ownedFolder(username, folderId);
  if (!folder) return false;
  const target = parentId || null;
  if (target && (!ownsFolder(username, target) || target === folderId || isDescendant(target, folderId))) return false;
  if (folder.parentId === target) return false;
  folder.parentId = target;
  save();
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
  folders.delete(folderId);
  save();
  return [...machines];
}

/**
 * 把会话放进自己的某个文件夹；folderId 为空 = 从文件夹里拿出来。
 * 能不能动这个会话、文件夹是不是自己的，由调用方（relay 的鉴权）先判。
 * @returns 是否真的变了
 */
export function assignSession(username: string, machineId: string, sessionId: string, folderId: string | null): boolean {
  if (!username || !machineId || !sessionId) return false;
  const k = key(machineId, sessionId);
  if (!folderId) {
    if (!assignments.get(username)?.delete(k)) return false;
  } else {
    if (!ownsFolder(username, folderId) || folderOf(username, machineId, sessionId) === folderId) return false;
    mineOf(username).set(k, folderId);
  }
  save();
  return true;
}

/**
 * 会话改名（真改 tmux 名 → sessionId 变化）：所有人对它的归属一起迁到新 id。
 * 开发机上的旧归属也会跟着改名，所以「已处理过」的标记同样要迁，否则新名字会被当成没导入过的再导一遍。
 * @returns 受影响的用户名
 */
export function renameSession(machineId: string, oldId: string, newId: string): string[] {
  if (!oldId || !newId || oldId === newId) return [];
  const from = key(machineId, oldId);
  const to = key(machineId, newId);
  const affected: string[] = [];
  for (const [username, mine] of assignments) {
    const folderId = mine.get(from);
    if (folderId == null) continue;
    mine.delete(from);
    mine.set(to, folderId);
    affected.push(username);
  }
  const marked = importedSessions.delete(from);
  if (marked) importedSessions.add(to);
  if (affected.length || marked) save();
  return affected;
}

/**
 * 会话被停掉 / 删除：清掉所有人对它的归属。
 * 不清的话，以后这台机器上再建一个同名 tmux 会话，会一出现就躺在别的项目的文件夹里。
 * @returns 受影响的用户名
 */
export function removeSession(machineId: string, sessionId: string): string[] {
  const k = key(machineId, sessionId);
  const affected: string[] = [];
  for (const [username, mine] of assignments) {
    if (mine.delete(k)) affected.push(username);
  }
  if (affected.length) save();
  return affected;
}

/** 机器名的短形式（去掉 DNS 域），同名文件夹加后缀区分时用。与前端 machine-name.js 同一规则。 */
function shortMachineId(machineId: string): string {
  return String(machineId).split('.')[0] || String(machineId);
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
 *    一批导入只落一次盘，中途崩了就是整批没发生，下次原样重来。
 *  · 主人由 ownerOf 给（relay 传的是：文件夹归属台账 → 这台机器的默认主人）。判不出主人的先不导，
 *    留在开发机上，之后每次这台机器上报 folders 都会再试。
 *  · 父子关系照搬；父级不在同一个人的树里（没导入、主人不同、导入后被删）就落在根级。
 *  · **同名不合并**：两台机器上各有一个「AI」，导进来是两个文件夹。落在根级、且与此人已有的根级文件夹重名的，
 *    名字后面加上机器短名（`AI（laptop-a）`）；不重名的原样导入。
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

  const now = Date.now();
  const created = fresh.map(({ legacy, owner }) => {
    const folder: FolderRecord = { id: randomUUID(), owner, name: cleanName(legacy.name), parentId: null, createdAt: now };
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
      folder.name = cleanName(`${folder.name}（${shortMachineId(machineId)}）`);
    }
  }
  save();
  return [...new Set(created.map(c => c.folder.owner))];
}

/**
 * 把会话在开发机上的旧归属（active_sessions 里每个会话带的 folderId）导进新文件夹。
 *
 * 按会话逐个处理、各处理一次：旧文件夹已经导入的会话，归到对应的新文件夹里（记在**文件夹主人**名下），
 * 然后打上「处理过」的标记。导入那一刻没在跑、之后才重新出现的会话（崩溃恢复）因此也能回到原来的文件夹；
 * 而用户已经自己挪过的，不会被旧数据改回去。旧文件夹还没导入（无主）的会话先不动。
 *
 * @param sessions 这台机器刚上报的会话，原样传进来（机器还没报过时是 undefined）
 * @returns 归属发生变化的用户名
 */
export function importLegacyAssignments(machineId: string, sessions: unknown): string[] {
  const reported: (ReportedSession | null | undefined)[] = Array.isArray(sessions) ? sessions : [];
  const affected = new Set<string>();
  let marked = false;
  for (const s of reported) {
    const sessionId = s?.sessionId || s?.id;
    if (!s || !sessionId || typeof s.folderId !== 'string' || !s.folderId) continue;
    const k = key(machineId, String(sessionId));
    if (importedSessions.has(k)) continue;
    const to = importedFolders.get(key(machineId, s.folderId));
    if (!to) continue;
    importedSessions.add(k);
    marked = true;
    const folder = folders.get(to);
    if (!folder) continue;                      // 导入之后这个文件夹被主人删了
    const mine = mineOf(folder.owner);
    if (mine.has(k)) continue;                  // 主人已经自己归过类，以他的为准
    mine.set(k, to);
    affected.add(folder.owner);
  }
  if (marked) save();
  return [...affected];
}

/** 测试用：清空内存并解绑数据文件（不动磁盘上的数据）。 */
export function _resetForTest(): void {
  clear();
  _file = null;
}
