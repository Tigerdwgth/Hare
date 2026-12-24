// 桌面版的会话快捷键。终端里的程序也要用键盘，所以只占几个终端里没人用、浏览器也不占的组合：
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
import { isMacPlatform } from './terminal-clipboard-keys';

export type SessionShortcut = 'search' | 'previous' | 'next' | 'next-waiting';

/** 会话搜索框（SessionSearch.tsx）上的标记 */
export const SESSION_SEARCH_ATTR = 'data-session-search';

function isTerminalTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('.xterm, [data-terminal-composer]') !== null;
}

function isOtherEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement) || isTerminalTarget(target) || target.hasAttribute(SESSION_SEARCH_ATTR)) return false;
  return target.isContentEditable || target instanceof HTMLTextAreaElement
    || (target instanceof HTMLInputElement && !['button', 'checkbox', 'radio', 'range', 'submit', 'reset'].includes(target.type))
    || target instanceof HTMLSelectElement;
}

export function matchSessionShortcut(e: KeyboardEvent, isMac = isMacPlatform(navigator.platform)): SessionShortcut | null {
  if (e.type !== 'keydown' || e.isComposing || e.keyCode === 229) return null;
  if (e.code === 'KeyK' && !e.altKey && !e.shiftKey) {
    if (isMac) return e.metaKey && !e.ctrlKey ? 'search' : null;
    return e.ctrlKey && !e.metaKey && !isTerminalTarget(e.target) ? 'search' : null;
  }
  if (!e.altKey || e.ctrlKey || e.metaKey || isOtherEditable(e.target)) return null;
  if (e.shiftKey && e.key === 'ArrowUp') return 'previous';
  if (e.shiftKey && e.key === 'ArrowDown') return 'next';
  if (!e.shiftKey && e.code === 'KeyJ') return 'next-waiting';
  return null;
}

/** 开着模态框（确认框、设置、迁移…）或右键菜单时快捷键不动作 */
function blockedByOverlay(): boolean {
  return document.querySelector('[aria-modal="true"], [role="menu"]') !== null;
}

/** 在 window 捕获阶段接住会话快捷键：抢在终端和输入框之前，命中就不再往下传 */
export function useSessionShortcuts(handlers: Record<SessionShortcut, () => void>): void {
  const latest = useRef(handlers);
  useLayoutEffect(() => { latest.current = handlers; });
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const action = matchSessionShortcut(e);
      if (!action || blockedByOverlay()) return;
      e.preventDefault();
      e.stopPropagation();
      latest.current[action]();
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);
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
 * 侧栏（SessionTabs 根节点）上的键：搜索框里回车打开第一条结果；搜索框和结果上 ↑↓ 在结果间走
 * （结果是按钮，回车 / 空格打开）。没在搜的时候「结果」就是列表里的全部会话。
 * 回车要 preventDefault：焦点会同步跳进终端，不拦的话这次回车随后的默认动作会落进终端，变成一个 \r。
 */
export function handleSearchKey(e: KeyboardEvent, sidebar: HTMLElement): void {
  if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const input = sidebar.querySelector<HTMLInputElement>(`[${SESSION_SEARCH_ATTR}]`);
  if (!input) return;
  const results = [...sidebar.querySelectorAll<HTMLElement>('.folder-search-hit, .sess-item .sess-name')];
  const index = results.indexOf(e.target as HTMLElement);
  if (e.target !== input && index < 0) return;
  if (e.key === 'Enter' && e.target === input) {
    if (!results.length) return;
    e.preventDefault();
    results[0].click();
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!results.length) return;
    e.preventDefault();
    if (e.key === 'ArrowDown') results[Math.min(index + 1, results.length - 1)].focus();
    else if (index <= 0) input.focus();
    else results[index - 1].focus();
  }
}
