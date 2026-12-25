// tests/helpers/zmx-processes.mts
// The processes that really run in a session of a private zmx directory. A test that writes an agent's own files needs their pids.
import { ancestorsOf, parentTable } from '../../lib/terminal/proc.mts';
import { listRecords, parseListLine } from '../../lib/terminal/zmx-backend.mts';
import type { IsolatedZmx } from './isolated-zmx.mts';

/** The first process of the session, then those it started, oldest pid first. Waits until there is one. */
export function processesIn(zmx: IsolatedZmx, session: string): number[] {
  const root = listRecords(zmx.zmx(['list']).stdout).map(parseListLine).find(entry => entry?.real === session)?.pid;
  if (!root) throw new Error(`No zmx session ${session}`);
  for (;;) {
    const parents = parentTable();
    const started = [...parents.keys()].filter(pid => pid !== root && ancestorsOf(pid, parents).includes(root)).sort((a, b) => a - b);
    if (!parents.has(root)) throw new Error(`zmx session ${session} ended`);
    if (started.length) return [root, ...started];
  }
}
