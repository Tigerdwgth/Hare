// 一台平板（或手机）上的 /m：真的 MobileShell，手指点按、转屏、刷新都按浏览器的次序派发。替身只有 dashboard-harness.js 里那几样宿主 API。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { closeTop } from '../../src/back-stack';
import MobileShell from '../../src/mobile/MobileShell.jsx';
import { DARK, ThemeContext } from '../../src/theme.js';
import { FakeWebSocket, installDashboardHost } from './dashboard-harness.js';
import { resetScreen, setScreen } from './device-screen';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// jsdom 没有指针捕获：分隔条按住之后，手指滑到哪儿都还是它的
const captured = new WeakMap();
Object.assign(Element.prototype, {
  setPointerCapture(id) { captured.set(this, id); }, releasePointerCapture() { captured.delete(this); }, hasPointerCapture(id) { return captured.get(this) === id; },
});

export const SIDEWAYS = [960, 640, 960, 'landscape-primary'], UPRIGHT = [640, 960, 640, 'portrait-primary'], PHONE = [412, 915, 412, 'portrait-primary'];
/** 左边放得下一列会话列表的：11、13 英寸 iPad。iPad 的 screen.width 横竖都是短边 */
export const IPAD_11 = [834, 1210, 1210, 'landscape-primary'], IPAD_11_UPRIGHT = [834, 1210, 834, 'portrait-primary'], IPAD_13 = [1032, 1376, 1376, 'landscape-primary'];
const FOLDERS = [{ id: 'site', name: 'Site', parentId: null, panel: { todos: [], documents: [{ id: 'plan', kind: 'web', url: 'https://example.com/plan', name: 'Plan' }] } }];
const session = (sessionId, i) => ({ sessionId, cwd: `/work/${sessionId}`, folderId: 'site', tool: 'claude', agent: 'claude', canStop: true, canShare: true, owner: 'alice', mtime: new Date(Date.now() - i * 1000).toISOString(), ...phases[sessionId] });   // 刚用过：太久没动的，项目页会折起来
const ref = sessionId => sessionId && { machineId: 'workbox', sessionId };

let host, root, restoreHost, names, role, phases = {};
export const ws = () => FakeWebSocket.instances.at(-1);
export const settle = (ms = 5) => act(() => new Promise(resolve => setTimeout(resolve, ms)));
/** 没画出来，或者被整页盖着不接触摸 */
const away = el => !!el.closest('[style*="display: none"], [inert]');
/** side 这一半里看得见的；不分屏时 side 不给 */
export const all = (selector, side) => [...document.querySelectorAll(selector)].filter(el => !away(el) && (!side || el.closest('[data-side]')?.dataset.side === side));
export const one = (selector, side) => all(selector, side)[0];
const labelOf = el => el.getAttribute('aria-label') ?? el.textContent;
export const button = (label, side) => all('button', side).find(el => labelOf(el) === label) ?? all('button', side).find(el => labelOf(el).startsWith(label));

export async function until(find, what) {
  for (let i = 0; i < 200; i++) { const hit = find(); if (hit) return hit; await settle(10); }
  throw new Error(`等不到${what}。屏幕上是 ${seen()}`);
}

const pointer = (type, extra) => new window.PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, clientX: 5, clientY: 5, ...extra });
export const finger = (el, type) => act(async () => { el.dispatchEvent(pointer(type)); });
/** 手指点一下 */
export async function tap(el) {
  if (!el) throw new Error(`没有东西可点。屏幕上是 ${seen()}`);
  await finger(el, 'pointerdown');
  await finger(el, 'pointerup');
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle(0);
}
export const type = (el, text) => act(async () => {
  el.focus();
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, text);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
});
export async function back() { let handled; await act(async () => { handled = closeTop(); }); await settle(); return handled; }
export async function turn(screen) { await act(async () => { setScreen(...screen); window.dispatchEvent(new Event('resize')); }); await settle(); }
/** 从通知点进来 */
export async function openFromOutside(sessionId) {
  await act(async () => { location.hash = '#open=' + encodeURIComponent(`workbox::${sessionId}`); window.dispatchEvent(new HashChangeEvent('hashchange')); });
  await settle(30);
}

// ── relay 那一边 ──
export const emit = async (...messages) => { await act(async () => { for (const message of messages) ws().emit(message); }); await settle(); };
const report = () => ({ type: 'active_sessions', machineId: 'workbox', sessions: names.map(session) });
/** 会话报来的状态：{ alpha: 'question' }；不写的闲着，done 是做完了还没看过。写在后面的等得久 */
export async function say(states) {
  phases = Object.fromEntries(Object.entries(states).map(([name, statusPhase], i) => [name, { statusPhase, statusAt: 1000 - i, completionUnread: statusPhase === 'done' }]));
  await emit(report());
}
/** 点了「在这里启动」的会话在开发机上起来了；返回它叫什么 */
export async function launched() {
  const { sessionId } = ws().sent.findLast(({ type, create }) => type === 'open_terminal' && create);
  names = [...names, sessionId];
  await emit(report());
  await settle(10);
  return sessionId;
}
/** 在别处停掉 */
export async function stop(sessionId) { names = names.filter(name => name !== sessionId); await emit({ type: 'session_stopped', machineId: 'workbox', sessionId }, report()); }
export async function rename(from, to) { names = names.map(name => name === from ? to : name); await emit({ type: 'session_renamed', machineId: 'workbox', oldSessionId: from, newSessionId: to }, report()); }

export const reportFolders = () => emit({ type: 'project_folders', folders: FOLDERS });
async function show({ foldersLate = false } = {}) {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => { root.render(<ThemeContext.Provider value={DARK}><MobileShell token="tok" onAuthFailed={async () => null} onLogout={() => {}} onTokenRenewed={() => {}} isDark onToggleTheme={() => {}} /></ThemeContext.Provider>); });
  await act(async () => { ws().open(); });
  await emit({ type: 'whoami', role, username: 'alice', features: ['show/1', 'project-page/1'] },
    { type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }] }, report());
  if (!foldersLate) await reportFolders();
  await until(() => one('.mobile-terminal .xterm') ?? one('.mobile-session-list'), '终端或列表');
}
/** 打开 /m。halves：左右各是哪个会话（null 是空着的）；不给就是没分屏，看 tabs 里第一个 */
export async function open({ screen = SIDEWAYS, sessions = ['alpha', 'beta', 'gamma'], tabs = sessions, halves, active = 'a', admin = false } = {}) {
  setScreen(...screen);
  names = sessions;
  role = admin ? 'admin' : 'user';
  localStorage.setItem('mobileOpenTerminals', JSON.stringify(tabs.map(sessionId => ({ ...ref(sessionId), cwd: `/work/${sessionId}`, command: ['claude'] }))));
  if (halves) {
    localStorage.setItem('splitHalves', JSON.stringify({ shown: halves.map((sessionId, i) => ({ id: 'ab'[i], session: ref(sessionId), docs: null })), active }));
    localStorage.setItem('mobileActiveMachine', 'workbox');
    localStorage.setItem('mobileActiveSession', halves['ab'.indexOf(active)]);
  }
  await show();
}
/** 刷新：React 来不及收尾，两份存储和 history.state 都还在。foldersLate：项目要等 reportFolders() */
export async function reload(options) {
  const kept = [{ ...localStorage }, { ...sessionStorage }], state = structuredClone(history.state);
  act(() => root.unmount());
  host.remove();
  [localStorage, sessionStorage].forEach((storage, i) => { storage.clear(); for (const [name, value] of Object.entries(kept[i])) storage.setItem(name, value); });
  history.replaceState(state, '');
  await show(options);
}
export function setUp() {
  phases = {};
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/m');
  restoreHost = installDashboardHost();
}
export function tearDown() {
  act(() => root.unmount());
  host.remove();
  restoreHost();
  resetScreen();
}

// ── 屏幕上是什么 ──
/** 「左 | 右」，每一半最上面的：终端是会话名，盖着它的写在前面，如「抽屉/alpha」；当前那一半加星号 */
export const seen = () => all('.mobile-header').map(header => {
  const { side } = header.dataset, name = header.querySelector('strong'), below = name.textContent === 'Hare' ? '' : name.textContent;
  const cover = one('[data-session-show]', side) ? '文档' : one('[data-project-page]', side) ? '项目页' : !below ? '' : one('.mobile-side .mobile-session-list', side) ? '抽屉' : '';
  return (cover ? `${cover}/${below}` : below || '列表') + (name.style.color ? '' : '*');
}).join(' | ');

// ── 人会做的几件事 ──
export const row = (sessionId, side) => all('.mobile-session-row', side).find(el => el.dataset.row.endsWith(`::${sessionId}`));
export const pick = async (sessionId, side) => { await tap(row(sessionId, side).querySelector('.sess-name')); await settle(10); };
export const openList = side => tap(button('会话列表', side));
export async function openMenu(side) { await tap(button('更多', side)); return until(() => one('[role="dialog"]', side), '菜单'); }
export async function openProject(side) {
  await tap(all('[data-folder-id="site"] button', side)[1]);
  await until(() => one('[data-project-page] .project-page', side), '项目页');
}
/** 项目页上的会话 */
export const pickOnPage = async (name, side) => { await tap(await until(() => all('[data-project-page] button', side).find(el => el.textContent.startsWith(name)), name)); await settle(10); };
export async function openPlan(side) {
  await tap(await until(() => all('[data-project-page] a', side).find(el => el.textContent.includes('Plan')), '项目页上的文档'));
  await until(() => one('[data-project-page] .folder-document-header', side), '文档');
}
/** 会话的 ⋯ 里的一项 */
export async function openItem(label, sessionId, side) {
  await tap(row(sessionId, side).querySelector('[aria-label="会话操作"]'));
  await tap(await until(() => button(label, side), '会话的 ⋯'));
}
export async function openDocs(sessionId, side) {
  await openItem('项目文档', sessionId, side);
  await until(() => one('[data-session-show]'), '文档页');
}
/** 从这个会话的文档清单里打开它的 README.md，开发机给回 content */
export async function openReadme(sessionId, content, side) {
  await openDocs(sessionId, side);
  const cwd = `/work/${sessionId}`, asked = (type, wanted) => until(() => ws().sent.findLast(message => message.type === type && Object.entries(wanted).every(([name, value]) => message[name] === value)), type);
  const { requestId } = await asked('list_project_docs', { cwd });
  await emit({ type: 'project_docs', machineId: 'workbox', requestId, cwd, root: cwd, git: true, capsHit: [], limits: {},
    docs: [{ path: 'README.md', kind: 'md', group: 'core', pinned: true, size: 10, mtime: 1_700_000_000_000, git: null }] });
  await tap(await until(() => one('[data-doc-path="README.md"]'), '清单里的文档'));
  const shown = await asked('show_open', {});
  await emit({ type: 'show_result', requestId: shown.requestId, presentationId: null, item: { target: shown.target, title: 'README.md', kind: 'md', at: 1, pinned: false } });
  const read = await asked('read_file', { path: `${cwd}/README.md` });
  await emit({ ...read, type: 'file_content', content, mtime: 1, size: content.length });
  await until(() => one('.md-body'), '正文');
}
