import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { depth, subscribe } from '../back-stack';
import { isSameSession } from '../session-key';

interface Ref { machineId: string; sessionId: string }
interface Question { id: string; from: Ref }
const NONE: ReadonlySet<string> = new Set();

/** The first line of a question can be read: it is not behind another page, not beyond the edge of the area, and the phone is in use. */
function inSight(text: Element) {
  const { left, top, width } = text.getBoundingClientRect();
  return document.visibilityState !== 'hidden' && text.contains(document.elementFromPoint(left + width / 2, top + 8));
}

/**
 * Which questions of agents lie open at the top of the phone page. Over a terminal only those of its own session open by
 * themselves: another one would take half the screen away from what is being read or typed. It waits folded behind the number
 * in the header, which is red until it has been in sight. On the list page (`current` is null) a new question opens as it comes.
 */
export function useQuestionDock<Q extends Question>(questions: Q[], current: Ref | null) {
  const area = useRef<HTMLElement>(null);
  /** Every question so far, and whether it came over the terminal of another session. */
  const [quiet, setQuiet] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [folded, setFolded] = useState(NONE);
  /** Opened with the number, in that order. */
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
  const isNew = (q: Q) => !seen.has(q.id);

  function look() {
    const texts = area.current!.querySelectorAll('[data-question]');
    const read = shown.filter((q, i) => isNew(q) && inSight(texts[i]));
    if (read.length) setSeen(before => new Set([...before, ...read.map(q => q.id)]));
  }
  useSyncExternalStore(subscribe, depth);   // a page over the area has gone: look again
  // After every render: the page renders too when it comes back to the foreground (useSessionShow)
  useEffect(() => {
    if (!shown.some(isNew)) return undefined;
    look();
    // Told once more when the area goes with its last question, before the clean-up below
    const size = new ResizeObserver(() => { if (area.current) look(); });
    size.observe(area.current!);
    return () => size.disconnect();
  });

  /** The number leads to what is new: that stands first, the newest at the top. */
  function open() {
    const newest = [...questions].reverse();
    setOpened([...newest.filter(isNew), ...newest.filter(q => !isNew(q))].map(q => q.id));
  }
  useLayoutEffect(() => { if (opened.length) area.current!.scrollTop = 0; }, [opened]);
  function fold() { setFolded(new Set([...folded, ...shown.map(q => q.id)])); setOpened([]); }
  function toggle() {
    if (shown.length && questions.every(q => !isNew(q) || opened.includes(q.id))) fold();
    else open();
  }
  return { area, look, shown, unseen: questions.some(isNew), open, fold, toggle };
}
