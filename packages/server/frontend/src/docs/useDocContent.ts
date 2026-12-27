import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isRefusal, justRead, peekDoc, readAsset, readDoc, type DocClient, type ReadDoc } from './doc-store';

// 一篇文档的正文：打开时先给浏览器里留着的那份，同时去核对；之后隔几秒问一次变了没有。

const REFRESH_INTERVAL_MS = 3000;   // 隔多久问一次「这篇文档变了没有」
const UPDATED_HINT_MS = 5000;       // 「已更新」提示留多久
const BUSY_MS = 400;                // 手动刷新的进度条至少留这么久：回得太快的话像没点上

interface Options {
  client: DocClient; machineId: string; path: string; sessionId?: string; assetCwd: string;
  includeProjectRoot: boolean;
  /** 直接浏览的 HTML 不经这里读正文 */
  skip: boolean;
  visible: boolean;
  /** 每次手动刷新加一 */
  reloadSeq: number;
}

/** 正文加上 version：内容换一次加一（图片等资源跟着重读）。 */
type Doc = ReadDoc & { version: number };

export default function useDocContent({ client, machineId, path, sessionId, assetCwd, includeProjectRoot, skip, visible, reloadSeq }: Options) {
  const [doc, setDoc] = useState<Doc | null>(() => {
    const kept = skip ? undefined : peekDoc(client, machineId, path);
    return kept ? { ...kept, version: 1 } : null;
  });
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [updated, setUpdated] = useState(false);
  const [busy, setBusy] = useState(false);
  const docRef = useRef(doc);
  const confirmed = useRef(false);   // 开发机这次答过了；没答过时手里那份只是上次留下的
  const [verified, setVerified] = useState(false);   // 同上，给界面用
  const handledReload = useRef(reloadSeq);

  useEffect(() => {
    if (!updated) return undefined;
    const timer = setTimeout(() => setUpdated(false), UPDATED_HINT_MS);
    return () => clearTimeout(timer);
  }, [updated]);

  const put = useCallback((next: Doc | null) => { docRef.current = next; setDoc(next); }, []);
  /**
   * 换上新读到的正文。内容变了才算「已更新」；只是修改时间变了就只记下时间。
   * reloadAssets：手动点的「刷新」—— 正文没变也换一版，让图片 / 样式 / 脚本重读（它们变了不会自动发现）。
   */
  const apply = useCallback((read: ReadDoc, reloadAssets = false) => {
    const prev = docRef.current;
    confirmed.current = true;
    setVerified(true);
    setError(null);
    setRefreshError(null);
    const changed = prev !== null && read.content !== prev.content;
    const projectRoot = read.projectRoot ?? prev?.projectRoot;
    const reload = changed || reloadAssets || prev?.realPath !== read.realPath;
    if (!prev || reload || read.mtime !== prev.mtime || projectRoot !== prev.projectRoot) {
      put({ ...read, projectRoot, version: prev ? prev.version + Number(reload) : 1 });
    }
    if (changed) setUpdated(true);
  }, [put]);
  /** 看着的时候读失败：正文留着，只提示。但这次还没核对过的旧内容、收回了权限的，被拒绝就撤下。 */
  const fail = useCallback((err: Error & { code?: string }) => {
    const denied = err.code === 'session_forbidden' || err.code === 'access_denied';
    if (docRef.current && !(isRefusal(err) && (denied || !confirmed.current))) { setRefreshError(err.message); return; }
    put(null);
    setError(err.message);
  }, [put]);

  // 打开 / 手动刷新 / 重连后
  useEffect(() => {
    if (skip) { setError(null); setRefreshError(null); setUpdated(false); return undefined; }
    let cancelled = false;
    const manual = reloadSeq !== handledReload.current;
    handledReload.current = reloadSeq;
    const held = docRef.current;
    if (held && !confirmed.current && !manual && justRead(held) && (held.projectRoot || !includeProjectRoot)) {
      confirmed.current = true;
      setVerified(true);
      return undefined;
    }
    setBusy(true);
    let idle: ReturnType<typeof setTimeout> | undefined;
    const started = performance.now();
    readDoc(client, machineId, path, { sessionId, includeProjectRoot, fresh: manual, held }).then(
      read => { if (!cancelled) apply(read, manual); },
      err => { if (!cancelled) fail(err); },
    ).finally(() => {
      if (!cancelled) idle = setTimeout(() => setBusy(false), manual ? Math.max(0, started + BUSY_MS - performance.now()) : 0);
    });
    return () => { cancelled = true; clearTimeout(idle); };
  }, [client, machineId, path, sessionId, includeProjectRoot, reloadSeq, skip, apply, fail]);

  // 自动刷新：面板看得见、标签页在前台时，隔几秒带着手里的修改时间去问一次，变了才拿回正文
  const ready = doc !== null;
  useEffect(() => {
    if (!visible || !ready || skip) return undefined;
    let cancelled = false, asking = false;
    const tick = () => {
      if (asking || document.visibilityState !== 'visible') return;
      asking = true;
      readDoc(client, machineId, path, { sessionId, held: docRef.current }).then(
        read => { if (!cancelled) apply(read); },
        err => { if (!cancelled) fail(err); },
      ).finally(() => { asking = false; });
    };
    const timer = setInterval(tick, REFRESH_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [client, machineId, path, sessionId, visible, ready, skip, apply, fail]);

  // 文档引用的图片 / 样式 / 脚本：同一版正文里同一个文件只问一次；正文一变就再问一遍
  const version = doc?.version;
  const loadAsset = useMemo(() => {
    const asked = new Map<string, Promise<string>>();
    return (file: string) => {
      if (!asked.has(file)) asked.set(file, readAsset(client, machineId, assetCwd, file, sessionId));
      return asked.get(file)!;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version / path 不在函数体里用，但它们一变就要再问一遍
  }, [client, machineId, assetCwd, path, version, sessionId]);

  return { doc, verified, error, refreshError, setRefreshError, updated, setUpdated, busy, loadAsset };
}
