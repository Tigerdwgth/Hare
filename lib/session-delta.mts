export const SESSION_DELTA_CAPABILITY = 'session-delta/1';

type Row = { sessionId?: string; id?: string };
type Snapshot = { type: 'active_sessions'; sessions: Row[] };
type Delta = { type: 'active_sessions_delta'; length: number; changes: [number, Row][] };

// Each connection starts with a snapshot. Ordered WebSocket messages make the last
// sent rows an exact base, including when two users see different subsets.
export class SessionListSender {
  private previous: string[] | undefined;

  update(rows: Row[], deltas: boolean, force: boolean): Snapshot | Delta | null {
    const previous = this.previous;
    const encoded = rows.map(row => JSON.stringify(row));
    this.previous = encoded;
    if (!force && previous) {
      const changes: [number, Row][] = [];
      for (let i = 0; i < rows.length; ++i) {
        if (encoded[i] !== previous[i]) changes.push([i, rows[i]]);
      }
      if (!changes.length && previous.length === rows.length) return null;
      if (deltas && changes.length < rows.length) {
        return { type: 'active_sessions_delta', length: rows.length, changes };
      }
    }
    return { type: 'active_sessions', sessions: rows };
  }
}

/** Boundary check and application of one wire delta. Reject gaps, duplicates
 * and invalid rows before exposing a new base to the next message. */
export function applySessionDelta(
  previous: Row[], message: { length?: unknown; changes?: unknown },
): Row[] | null {
  const { length, changes } = message;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || !Array.isArray(changes)
      || length > previous.length + changes.length) return null;
  const next = previous.slice(0, length);
  let last = -1;
  for (const change of changes) {
    if (!Array.isArray(change) || change.length !== 2) return null;
    const [index, row] = change;
    if (!Number.isSafeInteger(index) || index <= last || index >= length || index > next.length
        || !row || typeof (row.sessionId ?? row.id) !== 'string') return null;
    next[index] = row;
    last = index;
  }
  return next.length === length ? next : null;
}
