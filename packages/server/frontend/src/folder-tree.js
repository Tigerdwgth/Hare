import { compareSessionActivity } from './session-list-utils';
import { effectiveSessionPhase, phasesByAttention, rosterRank } from './pixel-office/sessionPhase';

// folder-tree.js
// 纯函数：把 relay 下发的平铺 folders + sessions 构建成多级文件夹树，供桌面侧栏、手机列表、像素小镇渲染。
// 无 React 依赖，可单测（见 tests/folder-tree.test.js）。
//
// 文件夹是**跨开发机的项目文件夹**（docs/session-folders.md）：一棵树属于一个登录用户，不挂在哪台机器下面，
// 一个文件夹里可以放任意几台机器的会话。
//
// folders:  [{ id, name, parentId }]，parentId === null 为根级
// sessions: [{ machineId, ..., folderId }]，folderId 指向某个 folder.id，或 null/无效 → 没归类

// node 沿 parentId 链向上能否走到 ancestorCandidate（防环用，带 seen 兜底脏数据）
function _hasAncestor(byId, startParentId, ancestorCandidate) {
  let cur = startParentId != null ? byId.get(startParentId) : null;
  const seen = new Set();
  while (cur) {
    if (seen.has(cur.id)) return true; // 已成环
    seen.add(cur.id);
    if (cur.id === ancestorCandidate) return true;
    cur = cur.parentId != null ? byId.get(cur.parentId) : null;
  }
  return false;
}

export function buildSessionTree(folders, sessions) {
  const safeFolders = Array.isArray(folders) ? folders : [];
  const safeSessions = Array.isArray(sessions) ? sessions : [];

  const byId = new Map();
  for (const f of safeFolders) {
    byId.set(f.id, { id: f.id, name: f.name, ...(f.panel ? { panel: f.panel } : {}), parentId: f.parentId ?? null, children: [], sessions: [] });
  }

  const rootFolders = [];
  for (const f of safeFolders) {
    const node = byId.get(f.id);
    const parent = node.parentId != null ? byId.get(node.parentId) : null;
    // 父级存在、不是自己、且不会因此成环 → 挂到父级；否则降级为根级
    if (parent && parent.id !== node.id && !_hasAncestor(byId, parent.id, node.id)) {
      parent.children.push(node);
    } else {
      rootFolders.push(node);
    }
  }

  const rootSessions = [];
  for (const s of safeSessions) {
    const fid = s.folderId;
    if (fid != null && byId.has(fid)) byId.get(fid).sessions.push(s);
    else rootSessions.push(s); // folderId 指向已删/不存在的文件夹 → 降级到根，不丢失
  }

  // Folder array order and folderOrder are authoritative relay ordering; the folder's pinned session leads.
  for (const node of byId.values()) node.sessions.sort((a, b) => Number(Boolean(b.folderPinned)) - Number(Boolean(a.folderPinned)) || a.folderOrder - b.folderOrder);

  return { rootFolders, rootSessions };
}

export function sessionsInFolders(nodes) {
  return nodes.flatMap(node => [...node.sessions, ...sessionsInFolders(node.children)]);
}

/**
 * 「需要你处理」只放自己的会话：管理员视图里每行带 owner，别人名下的不进来；共享给我的、无主的照放。
 * 普通用户收不到 owner 字段，relay 下发的本来就只有自己的和共享给自己的。
 */
function isMine(session, selfUsername) {
  return !session.owner || session.owner === selfUsername || Boolean(session.sharedBy);
}

export function needsYouSessions(sessions, selfUsername) {
  return sessions.filter(s => {
    if (s.hideFromNeedsYou || !isMine(s, selfUsername)) return false;
    const phase = effectiveSessionPhase(s);
    return phase === 'permission' || phase === 'question' || (phase === 'done' && s.completionUnread);
  }).sort((a, b) => rosterRank(effectiveSessionPhase(a), false) - rosterRank(effectiveSessionPhase(b), false)
    || b.statusAt - a.statusAt || a.machineId.localeCompare(b.machineId) || a.sessionId.localeCompare(b.sessionId));
}

function emptyCounts() {
  return { permission: 0, question: 0, done: 0, working: 0, idle: 0 };
}

export function countSessionPhases(sessions) {
  const counts = emptyCounts();
  for (const s of sessions) counts[effectiveSessionPhase(s)]++;
  return counts;
}

/** Sidebar projection: pinned nodes leave their original display position, not their stored parent. */
export function splitPinnedFolders(rootFolders, folders, pinnedSessions) {
  const pinnedFolders = [];
  const byId = new Map(folders.map(f => [f.id, f]));
  const pinnedCounts = new Map();
  for (const s of pinnedSessions) {
    if (!byId.has(s.folderId)) continue;
    if (!pinnedCounts.has(s.folderId)) pinnedCounts.set(s.folderId, emptyCounts());
    pinnedCounts.get(s.folderId)[effectiveSessionPhase(s)]++;
  }
  const visit = node => {
    const folder = byId.get(node.id);
    const pinnedOrder = folder.pinnedOrder;
    const counts = pinnedCounts.get(node.id) ?? emptyCounts();
    for (const s of node.sessions) counts[effectiveSessionPhase(s)]++;
    const children = node.children.map(visit);
    // Count by stored membership before lifting pinned descendants into the pinned section.
    for (const child of children) {
      for (const phase of phasesByAttention) counts[phase] += child.counts[phase];
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const result = { ...node, folder, children: children.filter(c => c.pinnedOrder === undefined), pinnedOrder, counts, total };
    if (pinnedOrder !== undefined) pinnedFolders.push(result);
    return result;
  };
  const roots = rootFolders.map(visit).filter(node => node.pinnedOrder === undefined);
  pinnedFolders.sort((a, b) => a.pinnedOrder - b.pinnedOrder);
  return { rootFolders: roots, pinnedFolders };
}

// 拍平为前序遍历列表 [{ id, name, depth, label:'a / b / c' }]，
// 供「移动到文件夹…」菜单展示带层级路径的目标。
export function flattenFolderPaths(folders) {
  const { rootFolders } = buildSessionTree(folders, []);
  const out = [];
  const walk = (nodes, prefix, depth) => {
    for (const n of nodes) {
      const label = prefix ? `${prefix} / ${n.name}` : n.name;
      out.push({ id: n.id, name: n.name, depth, label });
      walk(n.children, label, depth + 1);
    }
  };
  walk(rootFolders, '', 0);
  return out;
}

/** 文件夹 id → 完整路径（「父 / 子」）。会话搜索要按所在文件夹的路径匹配。 */
export function folderPathMap(folders) {
  return new Map(flattenFolderPaths(folders || []).map(f => [f.id, f.label]));
}

/** 搜索时比较用的形式：小写，「/」两边的空白去掉。完整路径拼成「父 / 子」，用户常打成「父/子」。 */
export function searchKey(text) {
  return text.toLowerCase().replace(/\s*\/\s*/g, '/');
}

/** 从根到这个文件夹的 id 链（含它自己）。在树里定位一个文件夹时，这一串都要展开。 */
export function folderAncestry(folders, id) {
  return ancestry(new Map((folders || []).map(f => [f.id, f])), id);
}

function ancestry(byId, id) {
  const chain = [];
  const seen = new Set();
  for (let cur = byId.get(id); cur && !seen.has(cur.id); cur = byId.get(cur.parentId)) {
    seen.add(cur.id);
    chain.unshift(cur.id);
  }
  return chain;
}

/**
 * 侧栏搜索里的文件夹结果：名字包含关键词的文件夹（关键词里带「/」时按完整路径匹配，「机械臂/训练」与「机械臂 / 训练」都行），
 * 按树的顺序；count 是它整棵子树里的会话数。
 * @returns {{ id: string, label: string, count: number }[]}
 */
export function searchFolders(folders, sessions, query) {
  const term = searchKey(query.trim());
  if (!folders || !term) return [];
  const byPath = term.includes('/');
  const hits = flattenFolderPaths(folders).filter(f => searchKey(byPath ? f.label : f.name).includes(term));
  if (!hits.length) return [];
  const byId = new Map(folders.map(f => [f.id, f]));
  const counts = new Map();
  for (const s of sessions) {
    for (const id of s.folderId ? ancestry(byId, s.folderId) : []) counts.set(id, (counts.get(id) || 0) + 1);
  }
  return hits.map(f => ({ id: f.id, label: f.label, count: counts.get(f.id) || 0 }));
}

/**
 * 新建会话默认归入的文件夹：当前选中的会话在哪个文件夹里就归到哪个（对话框里可以取消）。
 * 没有选中会话、它没归类、它的文件夹已经删了、或 relay 不支持项目文件夹（folders 为 null）时返回 null。
 * @returns {{ id: string, label: string } | null} label 是带层级的完整路径
 */
export function launchDefaultFolder(folders, session) {
  if (!folders || !session?.folderId) return null;
  const path = flattenFolderPaths(folders).find(f => f.id === session.folderId);
  return path ? { id: path.id, label: path.label } : null;
}

// childId 是否是 ancestorId 的后代（拖拽防环：禁止把文件夹拖进自己的子树）
export function isDescendant(folders, childId, ancestorId) {
  if (!childId || !ancestorId || childId === ancestorId) return false;
  const byId = new Map((folders || []).map(f => [f.id, f]));
  let cur = byId.get(childId);
  const seen = new Set();
  while (cur && cur.parentId != null) {
    if (seen.has(cur.id)) break;
    seen.add(cur.id);
    if (cur.parentId === ancestorId) return true;
    cur = byId.get(cur.parentId);
  }
  return false;
}

// ── 项目文件夹这一层 ────────────────────────────────────────

/** Project folders always contain sessions from every machine. */
export function buildProjectTree(folders, sessions) {
  const { rootFolders, rootSessions } = buildSessionTree(folders, sessions);
  const shown = [];
  const visit = nodes => { for (const n of nodes) { shown.push(...n.sessions); visit(n.children); } };
  visit(rootFolders);
  return { rootFolders, unfiled: rootSessions.sort(compareSessionActivity), shown };
}

/** Choose the row under the pointer, not its enclosing list/group rectangle. */
export function projectCollision({ pointerCoordinates, droppableContainers, droppableRects }) {
  if (!pointerCoordinates) return [];
  const { x, y } = pointerCoordinates;
  return droppableContainers.filter(c => {
    const r = droppableRects.get(c.id);
    return r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }).sort((a, b) => {
    const ra = droppableRects.get(a.id), rb = droppableRects.get(b.id);
    return ra.width * ra.height - rb.width * rb.height;
  }).slice(0, 1).map(c => ({ id: c.id }));
}

/**
 * 指针落在放置目标的哪一段：文件夹上 25% / 下 25% 是排到它前 / 后，中间是放进去；会话行上下各半是排到它前 / 后。
 * @param {'folder'|'session'|string} kind 放置目标的种类
 * @param {number} pointerY 指针纵坐标
 * @param {{ top: number, height: number }} rect 放置目标在屏幕上的位置
 * @returns {'before'|'after'|'inside'}
 */
export function placementAt(kind, pointerY, rect) {
  const fraction = (pointerY - rect.top) / rect.height;
  if (kind === 'folder') return fraction < 0.25 ? 'before' : fraction > 0.75 ? 'after' : 'inside';
  return fraction < 0.5 ? 'before' : 'after';
}

/**
 * 拖动途中放置目标上该画什么：'before' / 'after' 是一条插入线，'inside' 是整块高亮，null 是松手什么都不会发生、什么都不画。
 * 跟 resolveDrop 同一套判定 —— 画出来的就是松手后会做的。会话拖到文件夹上不管落在哪一段都是放进去。
 */
export function dropHint(drag, drop, folders, placement) {
  if (!resolveDrop(drag, drop, folders, placement)) return null;
  if (drop.kind === 'session' || (drop.kind === 'folder' && drag.kind === 'folder' && placement !== 'inside')) return placement;
  return 'inside';
}

/**
 * 一次拖放该做什么（SessionTabs 的 onDragEnd 调它）。
 *
 * 拖的东西 drag：会话 `{ kind:'session', machineId, id, folderId }` 或文件夹 `{ kind:'folder', id }`。
 * 放的位置 drop：
 *   · `{ kind:'folder', folderId }` 某个文件夹上 —— 会话放进去；文件夹嵌进去（不能进自己的子树）
 *   · `{ kind:'root' }` 拖动嵌套的文件夹时出现的「移到最外层」条 —— 文件夹挪到根级；会话不处理
 *   · `{ kind:'unfile' }` 未归类列表及其标题、或拖动时出现的「移出文件夹」条 —— 把会话从文件夹里拿出来
 * 任何开发机上的会话都能放进任何文件夹：文件夹不属于哪台机器。
 *
 * @returns {{ type:'move_session', machineId, sessionId, folderId } | { type:'move_folder', folderId, parentId } | null}
 *   null = 这次拖放什么都不做（原地放下、会成环、放错了地方）
 */
export function resolveDrop(drag, drop, folders, placement = 'inside') {
  if (!drag || !drop) return null;
  if (drop.kind === 'session' && drag.kind === 'session') {
    if (drag.machineId === drop.machineId && drag.id === drop.id) return null;
    let position = drop.index + (placement === 'after' ? 1 : 0);
    if (drag.index != null && drag.index < position) position--;
    return { type: 'move_session', machineId: drag.machineId, sessionId: drag.id, folderId: drop.folderId, position };
  }
  if (drag.kind === 'folder' && drop.kind === 'folder' && drop.pinned && drag.pinned && placement !== 'inside') {
    if (drag.id === drop.folderId) return null;
    const pins = folders.filter(f => f.pinnedOrder !== undefined && f.id !== drag.id).sort((a, b) => a.pinnedOrder - b.pinnedOrder);
    return { type: 'pin_folder', folderId: drag.id, pinned: true,
      position: pins.findIndex(f => f.id === drop.folderId) + (placement === 'after' ? 1 : 0) };
  }
  if (drag.kind === 'folder' && drop.kind === 'folder' && placement !== 'inside') {
    const target = folders.find(f => f.id === drop.folderId);
    if (target.id === drag.id || target.parentId === drag.id || isDescendant(folders, target.parentId, drag.id)) return null;
    const siblings = folders.filter(f => f.parentId === target.parentId && f.id !== drag.id);
    return { type: 'move_folder', folderId: drag.id, parentId: target.parentId,
      position: siblings.findIndex(f => f.id === target.id) + (placement === 'after' ? 1 : 0) };
  }
  if (drag.kind === 'session') {
    const current = drag.folderId ?? null;
    if (drop.kind === 'folder') {
      if (drop.folderId === current && !drag.pinned) return null;
      return { type: 'move_session', machineId: drag.machineId, sessionId: drag.id, folderId: drop.folderId };
    }
    if (drop.kind === 'unfile' && (current != null || drag.pinned)) {
      return { type: 'move_session', machineId: drag.machineId, sessionId: drag.id, folderId: null };
    }
    return null;
  }
  if (drag.kind !== 'folder') return null;
  const currentParent = (folders || []).find(f => f.id === drag.id)?.parentId ?? null;
  if (drop.kind === 'folder') {
    const target = drop.folderId;
    if (target === drag.id || target === currentParent || isDescendant(folders, target, drag.id)) return null;
    return { type: 'move_folder', folderId: drag.id, parentId: target };
  }
  if (drop.kind === 'root' && currentParent != null) return { type: 'move_folder', folderId: drag.id, parentId: null };
  return null;
}

/**
 * 像素小镇按开发机画房间（一台机器一栋楼，一个文件夹一间房）：从全局的文件夹树里，
 * 给每台机器取出「装着它的会话的文件夹」连同祖先链。没有这台机器会话的文件夹不给它开房间 ——
 * 否则每栋楼里都是一排别的机器的空房。
 * @returns {{ [machineId: string]: object[] }} 各机器的文件夹保持原顺序
 */
export function foldersByMachine(folders, sessions) {
  const list = Array.isArray(folders) ? folders : [];
  const byId = new Map(list.map(f => [f.id, f]));
  const keep = new Map();   // machineId → Set<folderId>
  for (const s of (Array.isArray(sessions) ? sessions : [])) {
    let cur = s.folderId != null ? byId.get(s.folderId) : null;
    if (!cur) continue;
    const mid = s.machineId || 'local';
    if (!keep.has(mid)) keep.set(mid, new Set());
    const ids = keep.get(mid);
    while (cur && !ids.has(cur.id)) {
      ids.add(cur.id);
      cur = cur.parentId != null ? byId.get(cur.parentId) : null;
    }
  }
  const out = {};
  for (const [mid, ids] of keep) out[mid] = list.filter(f => ids.has(f.id));
  return out;
}

// ── 按归属人分组（管理员「全部会话」视图）──────────────────────
// 服务端只对管理员给会话带 owner 字段（null = 无主）。
// 分组顺序：自己 → 其他人按用户名 → 无主。
// 这里分的只是**没归进文件夹的**会话：文件夹是每个人自己的（管理员也只有自己的那棵树），
// 归进去的会话在上面的项目文件夹里，行上带归属徽章。

export const UNOWNED_OWNER_KEY = '__unowned__';

const ownerKeyOf = (item) => item.owner || UNOWNED_OWNER_KEY;

/**
 * 会话按归属人切开。
 * @returns Map<ownerKey, sessions[]>，各组内保持原顺序
 */
export function partitionByOwner(sessions) {
  const groups = new Map();
  for (const s of (Array.isArray(sessions) ? sessions : [])) {
    const k = ownerKeyOf(s);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  return groups;
}

/** 自己在前，其他人按用户名，无主垫底。 */
export function sortOwnerKeys(keys, selfUsername) {
  const rank = (k) => (k === selfUsername ? 0 : k === UNOWNED_OWNER_KEY ? 2 : 1);
  return [...keys].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/**
 * 会话带了归属信息（管理员视图），且出现了自己以外的人或无主会话时才分组；
 * 普通用户、或管理员只看到自己的会话时直接平铺。
 */
export function shouldGroupByOwner(ownerKeys, sessions, selfUsername) {
  if (!(Array.isArray(sessions) && sessions.some(s => 'owner' in s))) return false;
  return [...ownerKeys].some(k => k !== selfUsername);
}

/**
 * 运行中列表只按归属人分组，组内按最近活动时间平铺。不需要分组时返回 null。
 * @param sessions [{ machineId, owner, ... }]（已经去掉置顶的和归进文件夹的）
 * @returns [{ owner: ownerKey, sessions }] | null
 */
export function groupRunningByOwner(sessions, selfUsername) {
  const byOwner = partitionByOwner(sessions);
  if (!shouldGroupByOwner(byOwner.keys(), sessions, selfUsername)) return null;
  return sortOwnerKeys(byOwner.keys(), selfUsername).map(owner => ({
    owner, sessions: byOwner.get(owner).sort(compareSessionActivity),
  }));
}
