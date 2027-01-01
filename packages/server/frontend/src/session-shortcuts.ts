// 会话快捷键：桌面版，和接着键盘的平板（mobile/TabletKeys.tsx）。终端里的程序也要用键盘，所以只占几个终端里没人用、浏览器也不占的组合：
//
//   ⌘K（Mac）/ Ctrl+K（其他系统）  聚焦会话搜索。Ctrl+K 在终端里是「删到行尾」：焦点在终端或输入框里时让给终端，
//                                  Mac 上 ⌘ 不进终端，任何地方都生效。
//   Alt+Shift+↑ / Alt+Shift+↓      按侧栏的显示顺序切到上一个 / 下一个会话（「需要你处理」那一组不算，它是重复的）；
//                                  标签放在顶部时按标签的顺序（docs/appearance.md）。
//                                  不用 Alt+↑/↓：Codex 默认拿它们编辑排队中的消息、在提示栈里往回走。
//   Alt+J                          跳到下一个「需要你处理」的会话。用 e.code 判定：Mac 上 Option+J 打出来的是 ∆，
//                                  key 不是 j。没用 Alt+N：Mac 上 Option+N 是输入波浪符的死键，readline 也占着 M-n。
//
// 不碰的情况：输入法组字中（isComposing / 229）；开着模态框或菜单；Alt 组合键的焦点在别的可编辑框里
// （改名、文档编辑、任务表单）—— 那里 Option+Shift+↑/↓ 是选中文字。终端、终端输入框、会话搜索框照常生效。
// 判定是纯函数，window 捕获阶段的监听和 xterm 的 attachCustomKeyEventHandler 用同一个。

import { useEffect, useLayoutEffect, useRef } from 'react';
import { isTextEntry } from './split/side';
import { isMacPlatform } from './terminal-clipboard-keys';

export type SessionShortcut = 'search' | 'previous' | 'next' | 'next-waiting';

/** 会话搜索框（SessionSearch.tsx）上的标记 */
export const SESSION_SEARCH_ATTR = 'data-session-search';

function isTerminalTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('.xterm, [data-terminal-composer]') !== null;
}

function isOtherEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement) || isTerminalTarget(target) || target.hasAttribute(SESSION_SEARCH_ATTR)) return false;
  return isTextEntry(target) || target instanceof HTMLSelectElement;
}

/** altGraph：AltGraph 也算 Alt。Android 上的 Chrome（149 起）把右边的 Alt 报成它；电脑上它是用来打字的 */
export function matchSessionShortcut(e: KeyboardEvent, isMac = isMacPlatform(navigator.platform), altGraph = false): SessionShortcut | null {
  if (e.type !== 'keydown' || e.isComposing || e.keyCode === 229) return null;
  if (e.code === 'KeyK' && !e.altKey && !e.shiftKey) {
    if (isMac) return e.metaKey && !e.ctrlKey ? 'search' : null;
    return e.ctrlKey && !e.metaKey && !isTerminalTarget(e.target) ? 'search' : null;
  }
  if (!(e.altKey || (altGraph && e.getModifierState('AltGraph'))) || e.ctrlKey || e.metaKey || isOtherEditable(e.target)) return null;
  if (e.shiftKey && e.key === 'ArrowUp') return 'previous';
  if (e.shiftKey && e.key === 'ArrowDown') return 'next';
  if (!e.shiftKey && e.code === 'KeyJ') return 'next-waiting';
  return null;
}

/** 画出来的对话框、菜单。平板竖过来时没画出来的那一半（行内写着 display: none）、被文档盖住的项目页（data-hidden）里开着的不算 */
export const openLayers = (selector: string) => [...document.querySelectorAll(selector)].filter(el => !el.closest('[style*="display: none"], [data-hidden="true"]'));
/** 开着模态框（确认框、设置、迁移…）或右键菜单：快捷键不动作 */
const overlayOpen = () => openLayers('[aria-modal="true"], [role="menu"]').length > 0;

/** 在 window 捕获阶段接住会话快捷键：抢在终端和输入框之前，命中就不再往下传。busy：这时候不动作 */
export function useSessionShortcuts(handlers: Record<SessionShortcut, () => void>, { busy = overlayOpen, altGraph = false } = {}): void {
  const latest = useRef({ ...handlers, busy });
  useLayoutEffect(() => { latest.current = { ...handlers, busy }; });
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const action = matchSessionShortcut(e, undefined, altGraph);
      if (!action || latest.current.busy()) return;
      e.preventDefault();
      e.stopPropagation();
      latest.current[action]();
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [altGraph]);
}

/**
 * 侧栏里看得见的会话行，按显示顺序（「需要你处理」那一组除外，同一会话只算一次）。
 * 行上有 data-session-key（SessionTabs.jsx），点它的名字就是打开。
 */
export function visibleSessionRows(root: ParentNode = document): HTMLElement[] {
  const seen = new Set<string>();
  const rows: HTMLElement[] = [];
  for (const row of root.querySelectorAll<HTMLElement>('.sess-item[data-session-key]')) {
    const key = row.dataset.sessionKey!;
    if (row.closest('.needs-you') || seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  return rows;
}

/**
 * 会话列表（桌面版是 SessionTabs 根节点）上的键：搜索框里回车打开第一条结果；搜索框和结果上 ↑↓ 在结果间走，回车打开。
 * 没在搜的时候「结果」就是列表里的全部会话。
 * 回车要 preventDefault：焦点会同步跳进终端，不拦的话这次回车随后的默认动作会落进终端，变成一个 \r。
 * 返回 true：回车打开了一个会话，不是文件夹。
 */
export function handleSearchKey(e: KeyboardEvent, list: Element): boolean {
  if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
  const input = list.querySelector<HTMLInputElement>(`[${SESSION_SEARCH_ATTR}]`);
  if (!input) return false;
  const results = [...list.querySelectorAll<HTMLElement>('.folder-search-hit, .sess-item .sess-name, .sess-open')];
  const index = results.indexOf(e.target as HTMLElement);
  if (e.target !== input && index < 0) return false;
  if (e.key === 'Enter') {
    const hit = results[Math.max(index, 0)];
    if (!hit) return false;
    e.preventDefault();
    hit.click();
    return !hit.matches('.folder-search-hit');
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!results.length) return false;
    e.preventDefault();
    if (e.key === 'ArrowDown') results[Math.min(index + 1, results.length - 1)].focus();
    else if (index <= 0) input.focus();
    else results[index - 1].focus();
  }
  return false;
}
