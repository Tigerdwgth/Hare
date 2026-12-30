import { createContext } from 'react';

// What a page shown in a frame says of itself through its bridge (packages/server/annotation-bridge.mts). The page is not
// trusted: everything is checked here before it is used.

export interface PageOutline { title: string; headings: { text: string; level: number }[] }
/** `page` is null until the page has spoken, and stays so on a relay whose bridge does not say it. */
export const FramePage = createContext<{ page: PageOutline | null; goTo: (heading: number) => void } | null>(null);

const MAX_HEADINGS = 300, MAX_TEXT = 200, MAX_DEPTH = 100;
const isText = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_TEXT;

export function outlineFrom(data: Record<string, unknown>): PageOutline | null {
  const { title, headings } = data;
  if (!isText(title) || !Array.isArray(headings) || headings.length > MAX_HEADINGS) return null;
  if (!headings.every(h => h && typeof h === 'object' && isText(h.text) && h.text.trim() && Number.isInteger(h.level) && h.level >= 1 && h.level <= 6)) return null;
  return { title: title.trim(), headings: headings.map(({ text, level }) => ({ text, level })) };
}

/** Where the reader is: below which heading, and in pixels for pages without one. `path` leads to the box that scrolls, empty for the page itself. */
export interface PagePlace { y: number; path: number[]; heading: { text: string; /** Which of those that read the same */ nth: number; offset: number } | null }
export function placeFrom(data: Record<string, unknown>): PagePlace | null {
  const { y, path, heading } = data as { y: unknown; path: unknown; heading: { text?: unknown; nth?: unknown; offset?: unknown } | null };
  if (!Number.isFinite(y) || !Array.isArray(path) || path.length > MAX_DEPTH || !path.every(Number.isSafeInteger)) return null;
  const known = heading && isText(heading.text) && Number.isSafeInteger(heading.nth) && (heading.nth as number) >= 0 && Number.isFinite(heading.offset);
  return { y: y as number, path, heading: known ? { text: heading.text as string, nth: heading.nth as number, offset: heading.offset as number } : null };
}
