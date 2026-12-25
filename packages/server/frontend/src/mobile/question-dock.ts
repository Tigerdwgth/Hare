import { useState } from 'react';
import { isSameSession } from '../session-key';

interface Ref { machineId: string; sessionId: string }
interface Question { id: string; from: Ref }
const NONE: ReadonlySet<string> = new Set();

/**
 * Which questions of agents lie open at the top of the phone page. Over a terminal only those of its own session open by
 * themselves: another one would take half the screen away from what is being read or typed. It waits folded behind the number
 * in the header, which is red until it has been seen. On the list page (`current` is null) a new question opens as it comes.
 */
export function useQuestionDock<Q extends Question>(questions: Q[], current: Ref | null) {
  /** Every question so far, and whether it came over the terminal of another session. */
  const [quiet, setQuiet] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [folded, setFolded] = useState(NONE);
  /** Opened with the number, the newest first. */
  const [opened, setOpened] = useState<string[]>([]);
  const [seen, setSeen] = useState(NONE);

  const own = (q: Q) => isSameSession(current, q.from.machineId, q.from.sessionId);
  const added = questions.filter(q => !quiet.has(q.id));
  if (added.length) setQuiet(new Map([...quiet, ...added.map(q => [q.id, !!current && !own(q)] as const)]));

  const opensItself = (q: Q) => !folded.has(q.id) && (current ? own(q) : !quiet.get(q.id));
  // What was opened stays where it is; what comes later stands below it
  const shown = [
    ...opened.flatMap(id => questions.filter(q => q.id === id)),
    ...questions.filter(q => !opened.includes(q.id) && opensItself(q)),
  ];
  if (shown.some(q => !seen.has(q.id))) setSeen(new Set([...seen, ...shown.map(q => q.id)]));
  const unseen = questions.some(q => !seen.has(q.id));

  function fold() { setFolded(new Set([...folded, ...shown.map(q => q.id)])); setOpened([]); }
  function toggle() {
    if (shown.length && !unseen) fold();
    else setOpened(questions.map(q => q.id).reverse());
  }
  return { shown, unseen, fold, toggle };
}
