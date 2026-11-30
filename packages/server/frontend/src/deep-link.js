// 深链接：`/?open=<encodeURIComponent(machineId::sessionId)>` —— 进页后直接打开（或切到）那个会话的终端。
// 菜单栏状态灯（packages/menubar-macos）点会话时用它打开 Dashboard；桌面版与手机版（/m?open=…）共用。
//
// 键的写法与 session-key.js 的 sessionKey 一致（machineId::sessionId）。sessionId 是 tmux 名，tmux 不允许名字里
// 有冒号，所以按**第一个** `::` 切开即可；machineId 来自台账，同样不含 `::`。
//
// 什么时候算「打开不了」：relay 不回放缓存的会话列表，而是让各开发机重扫（relay.js _addBrowser → scan_active），
// 所以连上之后列表是一台机器一台机器陆续到的。会话出现就打开；连上后 DEEP_LINK_TIMEOUT_MS 还没出现，
// 才提示「不存在或无权访问」（没权限的会话 relay 根本不下发，与不存在分不出来，也不该分得出来）。
// 处理完（打开或放弃）用 history.replaceState 把参数清掉，刷新页面不会再打开一次。
//
// 已经开着的页面：菜单栏找到现有的 Dashboard 标签页后，只改它的 hash（系统通知则由 Service Worker 发 hare-open 消息）（`#open=<同样编码>`）。改 hash 不刷新页面，
// 页面在 hashchange 里接着按同一流程打开；处理完同样把 hash 里的 open 清掉，下次点同一个会话还能再触发。

import { useEffect, useRef, useState } from 'react';
import { isSameSession } from './session-key.js';
import { t } from './i18n';

export const OPEN_PARAM = 'open';
export const DEEP_LINK_TIMEOUT_MS = 10_000;

/**
 * @param {string} search location.search
 * @returns {{machineId: string, sessionId: string} | null}
 */
export function parseOpenParam(search) {
  const raw = new URLSearchParams(search || '').get(OPEN_PARAM);
  if (!raw) return null;
  const i = raw.indexOf('::');
  if (i <= 0 || i + 2 >= raw.length) return null;
  return { machineId: raw.slice(0, i), sessionId: raw.slice(i + 2) };
}

/** 先看查询参数（新开的页面），再看 hash（菜单栏改的已开页面）。 */
export function parseOpenTarget(search, hash) {
  return parseOpenParam(search) || parseOpenParam((hash || '').replace(/^#/, ''));
}

/** 生成深链接（菜单栏的 Swift 实现与它同一格式，见 packages/menubar-macos/Sources/HareMenuCore/MenuBarConfig.swift）。 */
export function buildOpenUrl(base, machineId, sessionId) {
  const url = new URL(base);
  url.searchParams.set(OPEN_PARAM, `${machineId}::${sessionId}`);
  return url.toString();
}

/** 去掉查询参数和 hash 里的 open 后的地址（路径 + 其余参数 + 其余 hash），给 history.replaceState 用 */
export function urlWithoutOpenParam(href) {
  const url = new URL(href);
  url.searchParams.delete(OPEN_PARAM);
  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
  if (hashParams.has(OPEN_PARAM)) {
    hashParams.delete(OPEN_PARAM);
    const rest = hashParams.toString();
    url.hash = rest ? `#${rest}` : '';
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

/** 等不到会话时的提示语：机器不在线和会话不在是两件事，分开说 */
export function deepLinkFailureMessage(target, onlineMachines) {
  const online = (onlineMachines || []).some(m => m.machineId === target.machineId);
  return online
    ? t('dashboard.deepLinkNoSession', { session: target.sessionId })
    : t('dashboard.deepLinkOffline', { machine: target.machineId, session: target.sessionId });
}

/**
 * 深链接的接线：读一次 location.search，等会话出现就 onOpen(会话)，超时就 onFail(提示语)。
 * @param {object} opts
 * @param {object[]} opts.activeSessions 合并后的会话列表（relay 已按归属过滤）
 * @param {object[]} opts.onlineMachines machine_list 里的在线机器
 * @param {boolean} opts.ready 已连上 relay：超时从这一刻算，断线 / 还在登录时不计时
 * @param {(session: object) => void} opts.onOpen
 * @param {(message: string) => void} opts.onFail
 * @param {number} [opts.timeoutMs]
 */
export function useDeepLinkOpen({ activeSessions, onlineMachines, ready, onOpen, onFail, timeoutMs = DEEP_LINK_TIMEOUT_MS }) {
  const [target, setTarget] = useState(() => parseOpenTarget(window.location.search, window.location.hash));
  const [timedOut, setTimedOut] = useState(false);
  const doneRef = useRef(!target);
  const callbacks = useRef({ onOpen, onFail });
  useEffect(() => { callbacks.current = { onOpen, onFail }; });

  // 页面开着时菜单栏改 hash：换成新目标，重新等它出现、重新计时
  useEffect(() => {
    const onHashChange = () => {
      const next = parseOpenParam(window.location.hash.replace(/^#/, ''));
      if (!next) return;
      doneRef.current = false;
      setTimedOut(false);
      setTarget(next);
    };
    window.addEventListener('hashchange', onHashChange);
    // 点了手机 / 浏览器的系统通知、而这个页面已经开着：Service Worker（public/sw.js）把它切到前台并发来
    // { type: 'hare-open', search: '?open=…' }，同样走 hash 这条路
    const sw = navigator.serviceWorker;
    const onSwMessage = (e) => {
      if (e.data?.type !== 'hare-open') return;
      const next = parseOpenParam(e.data.search);
      if (!next) return;
      doneRef.current = false;
      setTimedOut(false);
      setTarget(next);
    };
    sw?.addEventListener('message', onSwMessage);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      sw?.removeEventListener('message', onSwMessage);
    };
  }, []);

  useEffect(() => {
    if (doneRef.current || !ready) return undefined;
    const timer = setTimeout(() => setTimedOut(true), timeoutMs);
    return () => clearTimeout(timer);
  }, [ready, timeoutMs, target]);

  useEffect(() => {
    if (doneRef.current) return;
    // 乐观占位（恢复历史会话时前端自己塞的）不是真会话，不能拿来开终端
    const found = activeSessions.find(s => !s._optimistic && isSameSession(s, target.machineId, target.sessionId));
    if (!found && !timedOut) return;
    doneRef.current = true;
    window.history.replaceState(window.history.state, '', urlWithoutOpenParam(window.location.href));
    if (found) callbacks.current.onOpen(found);
    else callbacks.current.onFail(deepLinkFailureMessage(target, onlineMachines));
  }, [activeSessions, onlineMachines, timedOut, target]);
}
