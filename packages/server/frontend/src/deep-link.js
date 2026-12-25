// 深链接：`/?open=<encodeURIComponent(machineId::sessionId)>` —— 进页后直接打开（或切到）那个会话的终端。
// 菜单栏状态灯（packages/menubar-macos 的 MenuBarConfig.swift）和通知（packages/server/notify-delivery.js）用它打开 Dashboard；
// 桌面版与手机版（/m?open=…）共用。
//
// 键与 session-key.js 的 sessionKey 一致。machineId 不含 `::`，第一个分隔符后面是完整的 sessionId。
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
// 会话多半一两百毫秒就到，过了这么久还没到才说「正在找」，免得一闪而过
export const DEEP_LINK_NOTICE_MS = 600;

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

/** hash 里的 open 搬到查询参数里，盖过原来的；hash 里没有就返回 null */
export function urlWithOpenParamInSearch(href) {
  const raw = new URLSearchParams(new URL(href).hash.replace(/^#/, '')).get(OPEN_PARAM);
  if (raw === null) return null;
  const url = new URL(urlWithoutOpenParam(href), href);
  url.searchParams.set(OPEN_PARAM, raw);
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * 登录页、注册页先替面板收下菜单栏改的 hash：搬到查询参数里，登录后面板照 `?open=…` 打开。
 * 地址里不再挂着 `#open=…`，菜单栏就知道页面接住了，不会重新载入、冲掉正在填的用户名密码。
 */
export function useKeepOpenTarget() {
  useEffect(() => {
    const keep = () => {
      const next = urlWithOpenParamInSearch(window.location.href);
      if (next !== null) window.history.replaceState(window.history.state, '', next);
    };
    keep();
    window.addEventListener('hashchange', keep);
    return () => window.removeEventListener('hashchange', keep);
  }, []);
}

/** 等不到会话时的提示语：机器不在线和会话不在是两件事，分开说 */
export function deepLinkFailureMessage(target, onlineMachines) {
  const online = (onlineMachines || []).some(m => m.machineId === target.machineId);
  return online
    ? t('dashboard.deepLinkNoSession', { session: target.sessionId })
    : t('dashboard.deepLinkOffline', { machine: target.machineId, session: target.sessionId });
}

/**
 * 深链接的接线：读一次 location.search，等会话出现就 onOpen(会话)，超时就 notify(提示语)。等的时候挂一条「正在找」。
 * @param {object} opts
 * @param {object[]} opts.activeSessions 合并后的会话列表（relay 已按归属过滤）
 * @param {object[]} opts.onlineMachines machine_list 里的在线机器
 * @param {boolean} opts.ready 已连上 relay：超时从这一刻算，断线 / 还在登录时不计时
 * @param {(session: object) => void} opts.onOpen
 * @param {(message: string, kind?: string, options?: object) => string | null} opts.notify
 * @param {(id: string) => void} opts.dismiss
 * @param {number} [opts.timeoutMs]
 */
export function useDeepLinkOpen({ activeSessions, onlineMachines, ready, onOpen, notify, dismiss, timeoutMs = DEEP_LINK_TIMEOUT_MS }) {
  const [target, setTarget] = useState(() => parseOpenTarget(window.location.search, window.location.hash));
  const [expiredTarget, setExpiredTarget] = useState(null);
  const pending = useRef(target);
  const callbacks = useRef({ onOpen, notify, dismiss });
  useEffect(() => { callbacks.current = { onOpen, notify, dismiss }; });

  // 页面开着时菜单栏改 hash：换成新目标，重新等它出现、重新计时
  useEffect(() => {
    const request = search => {
      const next = parseOpenParam(search);
      if (!next) return;
      pending.current = next;
      setTarget(next);
    };
    const onHashChange = () => {
      request(window.location.hash.replace(/^#/, ''));
    };
    window.addEventListener('hashchange', onHashChange);
    // 点了手机 / 浏览器的系统通知、而这个页面已经开着：Service Worker（public/sw.js）把它切到前台并发来
    // { type: 'hare-open', search: '?open=…' }，同样走 hash 这条路
    const sw = navigator.serviceWorker;
    const onSwMessage = (e) => {
      if (e.data?.type !== 'hare-open') return;
      request(e.data.search);
    };
    sw?.addEventListener('message', onSwMessage);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      sw?.removeEventListener('message', onSwMessage);
    };
  }, []);

  useEffect(() => {
    if (!target || pending.current !== target || !ready) return undefined;
    const timer = setTimeout(() => setExpiredTarget(target), timeoutMs);
    return () => clearTimeout(timer);
  }, [ready, timeoutMs, target]);

  useEffect(() => {
    if (!target || pending.current !== target) return;
    const found = activeSessions.find(s => isSameSession(s, target.machineId, target.sessionId));
    if (!found && expiredTarget !== target) return;
    pending.current = null;
    setTarget(null);
    window.history.replaceState(window.history.state, '', urlWithoutOpenParam(window.location.href));
    if (found) callbacks.current.onOpen(found);
    else callbacks.current.notify(deepLinkFailureMessage(target, onlineMachines), 'error');
  }, [activeSessions, onlineMachines, expiredTarget, target]);

  useEffect(() => {
    if (!target) return undefined;
    let id;
    const timer = setTimeout(() => {
      id = callbacks.current.notify(t('dashboard.deepLinkSearching', { machine: target.machineId, session: target.sessionId }), 'info', { sticky: true });
    }, DEEP_LINK_NOTICE_MS);
    return () => { clearTimeout(timer); if (id) callbacks.current.dismiss(id); };
  }, [target]);
}
