// Where the session list stands. The drawer builds it anew each time it opens, and the form for a new session or the load of
// the machines takes its top for a while. A pixel count would not lead back: rows outside the screen have an estimated height
// until they are drawn. So the place is the first row in sight and how far it reaches above the edge.

export interface Spot { row: string; above: number }
interface LastPlace {
  query: string;
  /** Where the results stood, and where the whole list stands without the search */
  results?: Spot; list?: Spot;
  /** The sessions that needed the user when the list went away */
  needed: string[];
}

/** What is kept while the list is not on the page. */
export function createListPlace() {
  let last: LastPlace = { query: '', needed: [] };
  let opened = false, tell: (() => void) | undefined;
  return {
    /**
     * What the list comes up with. The search stays only until a session is opened, here or from anywhere else: the list must not
     * hide the others. Once another session needs the user it starts at the top.
     */
    start(needed: string[]): { query: string; spot?: Spot; list?: Spot } {
      if (needed.some(session => !last.needed.includes(session))) return { query: '' };
      return last.query && !opened ? { query: last.query, spot: last.results, list: last.list } : { query: '', spot: last.list };
    },
    /** onOpened: told when a session is opened, here or from anywhere else */
    shown(onOpened: () => void) { opened = false; tell = onOpened; },
    sessionOpened() { opened = true; tell?.(); },
    leave(place: LastPlace) { last = place; },
  };
}

const rowsOf = (box: HTMLElement) => [...box.querySelectorAll<HTMLElement>('[data-row]')];

export function spotOf(box: HTMLElement): Spot | undefined {
  const top = box.getBoundingClientRect().top;
  if (!box.scrollTop) return undefined;
  const first = rowsOf(box).find(row => row.getBoundingClientRect().bottom > top);
  return first && { row: first.dataset.row!, above: top - first.getBoundingClientRect().top };
}

/** Without a spot, or when its row is gone, the top. */
function goTo(box: HTMLElement, spot?: Spot) {
  const row = spot && rowsOf(box).find(other => other.dataset.row === spot.row);
  box.scrollTop = row ? box.scrollTop + row.getBoundingClientRect().top - box.getBoundingClientRect().top + spot.above : 0;
}

/**
 * The same for a list that has just been built: rows near the place get their real height only with the first frame. The
 * observer is told in that same frame, before it is painted, so nothing is seen to move.
 */
export function comeBackTo(box: HTMLElement, spot?: Spot) {
  goTo(box, spot);
  const sizes = new ResizeObserver(() => goTo(box, spot));
  rowsOf(box).forEach(row => sizes.observe(row));
  requestAnimationFrame(() => requestAnimationFrame(() => sizes.disconnect()));
}
