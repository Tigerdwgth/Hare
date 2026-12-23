import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { readSessionToken } from './session-ticket';
import { FeishuEnabled, returnKey, type FeishuProject, type FeishuState, type Failure } from './feishu';

// 只有飞书设置、项目面板和文档用得到的部分：跟着它们加载，不进首屏（首屏要的在 feishu.ts）。

export async function feishuRequest<T>(route = '', method = 'GET', body?: object, token = readSessionToken()): Promise<T> {
  const response = await fetch(`/api/feishu${route}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw data;
  return data as T;
}
export async function connectFeishu(token: string, project?: FeishuProject) {
  const { url } = await feishuRequest<{ url: string }>('/connect', 'POST', { returnPath: location.pathname }, token);
  if (project) sessionStorage.setItem(returnKey, JSON.stringify(project));
  else sessionStorage.removeItem(returnKey);
  location.href = url;
}
export function failureOf(error: unknown): Failure {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error as Failure;
  return { code: 'sync_failed', params: { detail: error instanceof Error ? error.message : String(error) } };
}
/** 看不见（visible 为假、浏览器标签页在后台）时不再定时刷新，露出来时立刻补一次；手里的状态一直留着。 */
export function useFeishu(token?: string, visible = true) {
  // 登录票会续期：发请求时读最新的，换了票手里的状态照旧
  const shown = useRef(visible), ticket = useRef(token);
  useEffect(() => { ticket.current = token; }, [token]);
  const enabled = useContext(FeishuEnabled);
  const active = useRef(false), latest = useRef(0);
  const [state, setState] = useState<FeishuState | null>(null), [error, setError] = useState<Failure | null>(null);
  const invalidate = useCallback(() => { latest.current++; }, []);
  const reload = useCallback(async () => {
    if (!active.current) return;
    const id = ++latest.current;
    try {
      const next = await feishuRequest<FeishuState>('', 'GET', undefined, ticket.current);
      if (id === latest.current) { setState(next); setError(null); }
    } catch (error) { if (id === latest.current) setError(failureOf(error)); }
  }, []);
  useEffect(() => {
    setState(null); setError(null);
    if (!enabled) return;
    active.current = true;
    void reload();
    const refresh = () => { if (shown.current && document.visibilityState === 'visible') void reload(); };
    const interval = setInterval(refresh, 5000);
    document.addEventListener('visibilitychange', refresh);
    return () => { active.current = false; invalidate(); clearInterval(interval); document.removeEventListener('visibilitychange', refresh); };
  }, [enabled, reload, invalidate]);
  useEffect(() => {
    if (visible && !shown.current) void reload();
    shown.current = visible;
  }, [visible, reload]);
  return { state, error, reload, invalidate };
}
// Reading positions from the end of each list gives the next match in document order.
function indexLines(lines: string[]) {
  const positions = new Map<string, number[]>();
  for (let i = lines.length - 1; i >= 0; i--) {
    const matches = positions.get(lines[i]);
    if (matches) matches.push(i);
    else positions.set(lines[i], [i]);
  }
  return (line: string, after: number) => {
    const matches = positions.get(line);
    if (!matches) return -1;
    while (matches.length && matches[matches.length - 1] <= after) matches.pop();
    return matches.length ? matches[matches.length - 1] : -1;
  };
}
export function diffLines(local: string, remote: string): { local: string | null; remote: string | null; changed: boolean }[] {
  const a = local.split('\n'), b = remote.split('\n'), rows: { local: string | null; remote: string | null; changed: boolean }[] = [];
  const inLocal = indexLines(a), inRemote = indexLines(b);
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { rows.push({ local: a[i++], remote: b[j++], changed: false }); continue; }
    const nextB = i < a.length ? inRemote(a[i], j) : -1;
    const nextA = j < b.length ? inLocal(b[j], i) : -1;
    if (nextB !== -1 && (nextA === -1 || nextB - j <= nextA - i)) {
      while (j < nextB) rows.push({ local: null, remote: b[j++], changed: true });
    } else if (nextA !== -1) {
      while (i < nextA) rows.push({ local: a[i++], remote: null, changed: true });
    } else rows.push({ local: i < a.length ? a[i++] : null, remote: j < b.length ? b[j++] : null, changed: true });
  }
  return rows;
}
