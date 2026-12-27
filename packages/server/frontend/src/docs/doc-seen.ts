import { useCallback, useRef, useState, type RefObject } from 'react';
import { SEEN_PREFIX } from '../machine-prefs';
import { useCommittedCallback } from '../useCommittedCallback';

// Which paragraphs of a document are new since this device showed it last (docs/project-docs.md). The browser keeps a short
// hash of every paragraph of the last 100 documents, never their text. markdown-blocks.ts puts the hash on each paragraph,
// list item, table row and code block (data-p); here the ones that were not there last time get data-changed, and
// MarkdownDoc draws a bar beside those.

const KEPT = 100, LONGEST = 2000;
interface Seen { mtime: number; units: string[] }
const keyOf = (machineId: string, path: string) => `${SEEN_PREFIX}${machineId}\0${path}`;

export function readSeen(machineId: string, path: string): Seen | null {
  const kept = localStorage.getItem(keyOf(machineId, path));
  if (!kept) return null;
  const [, mtime, units] = kept.split('|');
  return { mtime: Number(mtime), units: units ? units.split(' ') : [] };
}

export function writeSeen(machineId: string, path: string, mtime: number, units: string[]) {
  const key = keyOf(machineId, path), isNew = localStorage.getItem(key) === null;
  // Too long to compare every time: remember only when it was seen
  try { localStorage.setItem(key, `${Date.now()}|${mtime}|${units.length > LONGEST ? '' : units.join(' ')}`); }
  catch { return; }   // the storage of the browser is full: the document can be read as before, next time without bars
  if (!isNew) return;
  const all = Object.keys(localStorage).filter(k => k.startsWith(SEEN_PREFIX));
  if (all.length <= KEPT) return;
  const oldest = all.sort((a, b) => parseInt(localStorage.getItem(a)!) - parseInt(localStorage.getItem(b)!));
  for (const k of oldest.slice(0, all.length - KEPT)) localStorage.removeItem(k);
}

/** The document was open here before and has been written since. */
export function hasNews(machineId: string, path: string, mtime: number): boolean {
  const kept = localStorage.getItem(keyOf(machineId, path));   // asked for every row of a list: only the head of it
  return !!kept && mtime > Number(kept.slice(kept.indexOf('|') + 1, kept.indexOf('|', kept.indexOf('|') + 1)));
}

/** Index of every unit that was not there before. One that has only moved is not new; of two equal ones where there was one, the second is. */
export function newUnits(before: string[], now: string[]): number[] {
  const left = new Map<string, number>();
  for (const unit of before) left.set(unit, (left.get(unit) ?? 0) + 1);
  return now.flatMap((unit, i) => {
    const count = left.get(unit) ?? 0;
    if (count) left.set(unit, count - 1);
    return count ? [] : [i];
  });
}

interface Options {
  machineId: string; path: string; mtime: number | undefined;
  /** The machine has confirmed this text; what was kept from last time is not compared. */
  confirmed: boolean;
  visible: boolean;
}
/**
 * `mark` is to be called whenever the whole text is drawn, or one of the options has changed. What it compares with stays
 * the same while the document is being read; when it was out of sight in between, that is what was seen before that.
 */
export function useDocChanges(box: RefObject<HTMLElement | null>, { machineId, path, mtime, confirmed, visible }: Options) {
  const baseline = useRef<string[] | null | undefined>(undefined), shown = useRef(''), away = useRef(false);
  const places = useRef<HTMLElement[]>([]);
  const [count, setCount] = useState(0);
  const mark = useCommittedCallback(() => {
    if (!visible) { away.current = true; return; }
    if (!box.current || !confirmed || mtime === undefined) return;
    const elements = [...box.current.querySelectorAll<HTMLElement>('[data-p]')], units = elements.map(el => el.dataset.p!);
    const text = units.join(' ');
    if (baseline.current === undefined) {
      const seen = readSeen(machineId, path);
      baseline.current = seen?.units.length ? seen.units : null;
    } else if (away.current && text !== shown.current) {
      baseline.current = shown.current.split(' ');
      away.current = false;
    }
    shown.current = text;
    const changed = new Set(baseline.current && units.length <= LONGEST ? newUnits(baseline.current, units) : []);
    elements.forEach((el, i) => el.toggleAttribute('data-changed', changed.has(i)));
    places.current = elements.filter((_, i) => changed.has(i) && !changed.has(i - 1));
    setCount(places.current.length);
    writeSeen(machineId, path, mtime, units);
  });
  /** Scrolls to the next one below what is at a third of the height, from the last one back to the first. */
  const next = useCallback(() => {
    const area = box.current!, line = area.getBoundingClientRect().top + area.clientHeight / 3;
    const target = places.current.find(el => el.getBoundingClientRect().top > line + 4) ?? places.current[0];
    const go = () => { area.scrollTop += target.getBoundingClientRect().top - line; };
    go();
    requestAnimationFrame(go);   // what lies between has its real height only now
  }, [box]);
  return { count, mark, next };
}
