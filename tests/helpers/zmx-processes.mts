// tests/helpers/zmx-processes.mts
// The processes that really run in a session of a private zmx directory. A test that writes an agent's own files needs their pids.
import { ancestorsOf, processRows } from '../../lib/terminal/proc.mts';
import { listRecords, parseListLine } from '../../lib/terminal/zmx-backend.mts';
import type { IsolatedZmx } from './isolated-zmx.mts';

/** The first process of the session, then those it started, oldest pid first. Waits until there is one. */
export async function processesIn(zmx: IsolatedZmx, session: string): Promise<number[]> {
  const root = listRecords(zmx.zmx(['list']).stdout).map(parseListLine).find(entry => entry?.real === session)?.pid;
  if (!root) throw new Error(`No zmx session ${session}`);
  for (;;) {
    const rows = await processRows();
    const pids = rows.map(row => row.pid);
    const started = pids.filter(pid => pid !== root && ancestorsOf(pid, rows).includes(root)).sort((a, b) => a - b);
    if (!pids.includes(root)) throw new Error(`zmx session ${session} ended`);
    if (started.length) return [root, ...started];
  }
}
