// 前端偏好记忆：默认开发机、每台机器上次浏览的目录、管理员的「隐藏他人会话」。
// 前端偏好只从这里读写，不在组件里散着裸 localStorage。
// resolveDefaultMachine 是纯函数（不碰 localStorage），可单测。

const MACHINE_KEY = 'preferredMachine';
const DIR_KEY = 'lastDir:';
const HIDE_OTHERS_KEY = 'hideOthers';
/** 桌面版开着的终端标签 [{ machineId, sessionId, cwd, command }]（Dashboard 读写） */
export const OPEN_TERMINALS_KEY = 'openTerminals';
// 手机版（/m）自己的打开列表与当前会话，见 mobile/MobileShell.jsx。同一个浏览器两个页面共用 localStorage，
// 所以退出登录时这里一并清掉（clearSignedInState）。
export const MOBILE_OPEN_KEY = 'mobileOpenTerminals';
export const MOBILE_ACTIVE_KEY = 'mobileActiveSession';
export const MOBILE_ACTIVE_MACHINE_KEY = 'mobileActiveMachine';

function store() {
  return typeof localStorage === 'undefined' ? null : localStorage;
}

/**
 * 选出当前该用哪台开发机。
 * 优先级：用户上次的明确选择（含「所有开发机」= 空串）→ 调用方给的首选机器（在线才算）→ 第一台在线机器。
 * 没有任何记忆时也要落在某一台上，不停在「所有开发机」：那样侧边栏会话与目录树混着几台机器的内容。
 * 记住的机器已离线时不能硬留：列表和目录树都会空着且没有任何提示。
 * 这里不认任何写死的机器名 —— 哪台算首选是部署的事，由调用方给（例如 relay 推荐的机器）。
 *
 * @param {{machineId:string}[]} machines 在线机器列表
 * @param {string|null} saved localStorage 里的选择；null = 从没选过，'' = 明确选了「所有」
 * @param {string|null} [preferredId] 没有可用的记忆时的首选机器；不给或不在线就取列表第一台
 */
export function resolveDefaultMachine(machines, saved, preferredId = null) {
  if (saved === '') return '';
  const ids = (machines || []).map(m => m.machineId).filter(Boolean);
  if (!ids.length) return saved || '';       // 机器列表还没到，先不改动选择
  if (saved && ids.includes(saved)) return saved;
  if (preferredId && ids.includes(preferredId)) return preferredId;
  return ids[0];
}

export function loadPreferredMachine() {
  return store()?.getItem(MACHINE_KEY) ?? null;
}

export function savePreferredMachine(machineId) {
  store()?.setItem(MACHINE_KEY, machineId || '');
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

/**
 * 退出登录时清掉「属于这个人」的那部分本地状态：开着的终端标签、每台机器上次浏览的目录。
 *
 * 为什么必须清：同一个浏览器下一个登录的人会原样继承它们 —— 标签一挂载就按上一个人的
 * sessionId / cwd / 启动命令发 open_terminal（会话已经没了的话开发机会照着**新建**一个，
 * 归属记到新登录的人名下），目录树也会直接去列上一个人最后看的那个目录。
 * 主题、提示音、侧栏宽度、默认开发机这类是「这台设备」的偏好，留着。
 */
export function clearSignedInState() {
  const s = store();
  if (!s) return;
  for (const k of [OPEN_TERMINALS_KEY, MOBILE_OPEN_KEY, MOBILE_ACTIVE_KEY, MOBILE_ACTIVE_MACHINE_KEY]) s.removeItem(k);
  const dirKeys = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k && k.startsWith(DIR_KEY)) dirKeys.push(k);
  }
  for (const k of dirKeys) s.removeItem(k);
}
