// 前端偏好记忆：目录页的开发机、每台机器上次浏览的目录、管理员的「隐藏他人会话」、会话标签放在哪。
// 前端偏好只从这里读写，不在组件里散着裸 localStorage。
// resolveDefaultMachine 是纯函数（不碰 localStorage），可单测。

import { sessionKey } from './session-key.js';

const DIR_KEY = 'lastDir:';
const HIDE_OTHERS_KEY = 'hideOthers';
const TABS_POSITION_KEY = 'sessionTabsPosition';
/** 桌面版开着的终端标签 [{ machineId, sessionId, cwd, command }]（Dashboard 读写） */
export const OPEN_TERMINALS_KEY = 'openTerminals';
// 手机版（/m）自己的打开列表与当前会话，见 mobile/MobileShell.jsx。同一个浏览器两个页面共用 localStorage，
// 所以退出登录时这里一并清掉（clearSignedInState）。
export const MOBILE_OPEN_KEY = 'mobileOpenTerminals';
export const MOBILE_ACTIVE_KEY = 'mobileActiveSession';
export const MOBILE_ACTIVE_MACHINE_KEY = 'mobileActiveMachine';
/** 平板横屏时的左右两半（split/stored-halves.ts）。桌面版的在 sessionStorage 里，名字相同 */
export const HALVES_KEY = 'splitHalves';
/** 平板上配成一对的会话（split/pairs.ts） */
export const PAIRS_KEY = 'splitPairs';
/** 大平板左边那一列会话列表收起来了没有：'off' 是收起（mobile/list-column.ts）。跟着设备，退出登录不清 */
export const LIST_COLUMN_KEY = 'listColumn';
/** 看过的文档（docs/doc-seen.ts）：后面接 `机器\0路径`。 */
export const SEEN_PREFIX = 'docSeen:';
/** 项目页「现状」那一块上次有多高（project/ProjectOverview.tsx）：{ 哪份文档: 像素 }，最多记 50 份。 */
const STATUS_HEIGHTS_KEY = 'statusHeights';
/** 这台设备连不上的直连地址，读写在 direct-terminal.ts */
export const DIRECT_FAILED_KEY = 'directFailed';

// 桌面版眼前的会话，存 sessionStorage：刷新后还在原来的会话，新开的窗口仍从空页开始
const ACTIVE_SESSION_KEY = 'activeSession';

function store() {
  return typeof localStorage === 'undefined' ? null : localStorage;
}

/** 只选在线机器：上次的明确选择，其次列表第一台。旧的「全部」记忆视为未选。 */
export function resolveDefaultMachine(machines, saved) {
  return machines.find(m => m.machineId === saved)?.machineId || (machines.length ? machines[0].machineId : '');
}

export function loadFileMachine() {
  return store()?.getItem('fileBrowserMachine') ?? null;
}

export function saveFileMachine(machineId) {
  store()?.setItem('fileBrowserMachine', machineId);
}

export function loadLastDir(machineId) {
  if (!machineId) return null;
  return store()?.getItem(DIR_KEY + machineId) || null;
}

export function saveLastDir(machineId, dir) {
  if (!machineId || !dir) return;
  store()?.setItem(DIR_KEY + machineId, dir);
}

/** 管理员的「隐藏他人会话」开关，默认开着。 */
export function loadHideOthers() {
  return store()?.getItem(HIDE_OTHERS_KEY) !== 'false';
}

export function saveHideOthers(hide) {
  store()?.setItem(HIDE_OTHERS_KEY, String(hide));
}

/** 会话标签位置：'left'（只在侧栏里，默认）或 'top'（另在终端上方排成一条）。订阅它用 session-tabs-position.ts。 */
export function loadTabsPosition() {
  return store()?.getItem(TABS_POSITION_KEY) === 'top' ? 'top' : 'left';
}

export function saveTabsPosition(position) {
  store()?.setItem(TABS_POSITION_KEY, position);
}

/** 刷新前眼前的会话在 tabs 里的那一项；没有，或标签已经关了，是 undefined */
export function loadActiveSession(tabs) {
  const saved = sessionStorage.getItem(ACTIVE_SESSION_KEY);
  return tabs.find(tab => sessionKey(tab.machineId, tab.sessionId) === saved);
}

/** 上次记下的眼前的会话是不是它（null：眼前没有会话） */
export const wasActiveSession = session => sessionStorage.getItem(ACTIVE_SESSION_KEY) === (session ? sessionKey(session.machineId, session.sessionId) : null);

export function saveActiveSession(session) {
  if (session) sessionStorage.setItem(ACTIVE_SESSION_KEY, sessionKey(session.machineId, session.sessionId));
  else sessionStorage.removeItem(ACTIVE_SESSION_KEY);
}

/**
 * 退出登录时清掉「属于这个人」的那部分本地状态：开着的终端标签、眼前的会话、每台机器上次浏览的目录、连不上的直连地址。
 *
 * 为什么必须清：同一个浏览器下一个登录的人会原样继承它们 —— 标签一挂载就按上一个人的
 * sessionId / cwd / 启动命令发 open_terminal（会话已经没了的话开发机会照着**新建**一个，
 * 归属记到新登录的人名下），目录树也会直接去列上一个人最后看的那个目录。
 * 主题、提示音、侧栏宽度、会话标签位置、目录页开发机这类是「这台设备」的偏好，留着。
 */
export function clearSignedInState() {
  const s = store();
  if (!s) return;
  for (const k of [OPEN_TERMINALS_KEY, MOBILE_OPEN_KEY, MOBILE_ACTIVE_KEY, MOBILE_ACTIVE_MACHINE_KEY, HALVES_KEY, PAIRS_KEY, DIRECT_FAILED_KEY, STATUS_HEIGHTS_KEY]) s.removeItem(k);
  saveActiveSession(null);
  sessionStorage.removeItem(HALVES_KEY);
  const dirKeys = [];   // 看过的目录、看过的文档
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k && (k.startsWith(DIR_KEY) || k.startsWith(SEEN_PREFIX))) dirKeys.push(k);
  }
  for (const k of dirKeys) s.removeItem(k);
}

/** @returns {Record<string, number>} */
function statusHeights() {
  try { return JSON.parse(store()?.getItem(STATUS_HEIGHTS_KEY) || '{}'); } catch { return {}; }
}
/** @param {string} document @returns {number | null} */
export const loadStatusHeight = (document) => statusHeights()[document] ?? null;
/** @param {string} document @param {number} height */
export function saveStatusHeight(document, height) {
  const kept = statusHeights();
  if (kept[document] === height) return;
  delete kept[document];
  const entries = [...Object.entries(kept).slice(-49), [document, height]];
  try { store()?.setItem(STATUS_HEIGHTS_KEY, JSON.stringify(Object.fromEntries(entries))); } catch { /* 存满了：下次按默认高度 */ }
}
