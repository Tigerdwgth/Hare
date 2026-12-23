import { useCallback, useSyncExternalStore } from 'react';
import { timeAgo } from './session-list-utils';
import { useT } from './i18n/react';

// 会话行尾的「3m」。没有新快照也要自己往前走，但只重渲染文字真变了的那一行：
// 全页共用一个定时器，对准最近的一个分 / 时 / 天边界；页面在后台时停下，回来时补一次。

interface Row { at: number; changed: () => void }
const rows = new Set<Row>();
let timer: ReturnType<typeof setTimeout> | undefined;
let dueAt = Infinity;

function nextBoundary(at: number, now: number) {
  const age = Math.max(0, now - at);
  const unit = age < 3_600_000 ? 60_000 : age < 86_400_000 ? 3_600_000 : 86_400_000;
  return at + (Math.floor(age / unit) + 1) * unit;
}

function schedule(at: number, now: number) {
  const next = nextBoundary(at, now);
  if (document.hidden || next >= dueAt) return;
  clearTimeout(timer);
  dueAt = next;
  timer = setTimeout(tick, Math.min(next - now, 2_147_483_647));
}

function stop() {
  clearTimeout(timer);
  dueAt = Infinity;
}

function tick() {
  stop();
  const now = Date.now();
  for (const row of rows) {
    row.changed();
    schedule(row.at, now);
  }
}

const onVisibility = () => { if (document.hidden) stop(); else tick(); };

function follow(row: Row) {
  if (!rows.size) document.addEventListener('visibilitychange', onVisibility);
  rows.add(row);
  schedule(row.at, Date.now());
  return () => {
    rows.delete(row);
    if (rows.size) return;
    stop();
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

export function SessionAge({ mtime }: { mtime?: number | string }) {
  useT();   // 换语言时重新取词
  const subscribe = useCallback((changed: () => void) => (
    mtime ? follow({ at: new Date(mtime).getTime(), changed }) : () => {}
  ), [mtime]);
  return useSyncExternalStore(subscribe, () => timeAgo(mtime));
}
