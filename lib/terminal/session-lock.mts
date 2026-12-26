// One change to a session at a time. Creating, opening, renaming and stopping a session each take several steps and wait for
// zmx in between. A second change to the same session starts when the first is done and sees what it left.
import protocol from '../messaging/protocol.js';

/** Public session id → when the last change queued so far is over. */
const last = new Map<string, Promise<unknown>>();

/**
 * names: session names or ids. `foo` and `cc-foo` are the same session to the relay, so they wait for each other.
 * Do not ask for a session again inside `change`: it would wait for itself.
 */
export async function changeSession<T>(names: readonly string[], change: () => Promise<T>): Promise<T> {
  const ids = [...new Set(names.map(protocol.tmuxNameToSessionId))];
  const before = Promise.allSettled(ids.map(id => last.get(id)));
  const mine = before.then(change);
  const over = mine.then(() => {}, () => {}).then(() => {
    for (const id of ids) if (last.get(id) === over) last.delete(id);
  });
  for (const id of ids) last.set(id, over);
  return mine;
}
