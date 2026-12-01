import { useEffect, useReducer } from 'react';

interface Timestamped { mtime?: number | string }

// A quiet machine may keep sending identical snapshots. Refresh relative-time
// labels at the next minute/hour/day boundary for any row, with one list timer.
export function useSessionAgeClock(sessions: Timestamped[]) {
  const [, tick] = useReducer(n => n + 1, 0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      const now = Date.now();
      let next = Infinity;
      for (const session of sessions) {
        if (!session.mtime) continue;
        const at = new Date(session.mtime).getTime();
        const age = Math.max(0, now - at);
        const unit = age < 3_600_000 ? 60_000 : age < 86_400_000 ? 3_600_000 : 86_400_000;
        const boundary = at + (Math.floor(age / unit) + 1) * unit;
        if (boundary < next) next = boundary;
      }
      if (next < Infinity) {
        timer = setTimeout(() => { tick(); schedule(); }, Math.min(next - now, 2_147_483_647));
      }
    }
    schedule();
    return () => clearTimeout(timer);
  }, [sessions]);
}
