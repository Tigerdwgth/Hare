import type { IBufferRange, ILink, Terminal } from '@xterm/xterm';
import { readRow } from './terminal-command-copy';

// 终端里的网址：程序自带的超链接（OSC 8，Claude Code / Codex 都用），和直接印出来的 https://…。
// 直接印的网址比一行长时会被折开，要把几行接起来认，否则点开的是截断的地址。

export interface WebLink { text: string; range: IBufferRange }
interface Cell { x: number; y: number }

/** 一行的文字，以及每个 UTF-16 字符对应的格子：宽字符、组合字符让「第几个字」对不上「第几列」。 */
export function readCells(term: Terminal, y: number) {
  const line = term.buffer.active.getLine(y)!;
  const used = line.translateToString(true).length;
  let text = '';
  const starts: Cell[] = [], ends: Cell[] = [];
  for (let x = 0; x < term.cols && text.length < used; x++) {
    const cell = line.getCell(x)!, width = cell.getWidth();
    if (!width) continue;
    const chars = cell.getChars() || ' ';
    text += chars;
    for (let i = 0; i < chars.length; i++) {
      starts.push({ x: x + 1, y: y + 1 });
      ends.push({ x: x + width, y: y + 1 });
    }
  }
  return { text, starts, ends };
}

// i18n-allow: 中文标点不属于网址
const URLS = /https?:\/\/[^\s<>"'`│┃║，。；：、！？（）【】「」《》“”]+/giu;
/** 到行尾还没结束的网址。 */
const URL_TAIL = new RegExp(`${URLS.source}$`, 'iu');
const URL_PART = /^\s*[\w\-./?=&%#~+:@$,;*!]+/;
/** 网址最多跨这么多行。 */
const MAX_ROWS = 20;

/** 句末标点、markdown 的 ** 和多出来的右括号不算网址。 */
function trimUrl(url: string): string {
  for (;;) {
    const last = url.at(-1)!, open = { ')': '(', ']': '[', '}': '{' }[last];
    if (/[.,;:!?*]/.test(last) || (open && url.split(last).length > url.split(open).length)) url = url.slice(0, -1);
    else return url;
  }
}

/** 第 y 行写满、下一行接着是同一个网址。程序自己折行时续行带缩进，而且只有整行放不下的词才会从中间切开。 */
function continues(term: Terminal, y: number, inUrl: boolean): boolean {
  const buffer = term.buffer.active, next = buffer.getLine(y + 1);
  if (!next) return false;
  if (next.isWrapped) return true;
  if (!inUrl) return false;
  const prev = readRow(buffer, y), cur = readRow(buffer, y + 1);
  if (prev.end !== term.cols || !URL_PART.test(cur.text)) return false;
  const indent = cur.text.length - cur.text.trimStart().length;
  return !indent || prev.tail! + cur.head! > term.cols - indent;
}

/** 第 row 行（从 1 起）上印着的网址。 */
export function printedLinks(term: Terminal, row: number): WebLink[] {
  const buffer = term.buffer.active;
  let top = row - 1;
  if (!buffer.getLine(top)) return [];
  while (top > 0 && row - top < MAX_ROWS && (buffer.getLine(top)!.isWrapped || readRow(buffer, top - 1).end === term.cols)) top--;
  let text = '';
  const starts: Cell[] = [], ends: Cell[] = [];
  const links: WebLink[] = [];
  const flush = () => {
    for (const m of text.matchAll(URLS)) {
      const url = trimUrl(m[0]);
      if (!URL.canParse(url)) continue;
      const range = { start: starts[m.index], end: ends[m.index + url.length - 1] };
      if (range.start.y <= row && row <= range.end.y) links.push({ text: url, range });
    }
    text = '';
    starts.length = ends.length = 0;
  };
  for (let y = top; y < buffer.length; y++) {
    const line = readCells(term, y);
    const skip = text && !buffer.getLine(y)!.isWrapped ? line.text.length - line.text.trimStart().length : 0;
    text += line.text.slice(skip);
    starts.push(...line.starts.slice(skip));
    ends.push(...line.ends.slice(skip));
    if (continues(term, y, URL_TAIL.test(text)) && y - top < MAX_ROWS * 2) continue;
    flush();
    if (y >= row - 1) break;
  }
  return links;
}

/** 程序自带的超链接。xterm 没有公开接口，直接问它自己的 provider（总是第一个，而且当场就回）。 */
function embeddedLinks(term: Terminal, row: number): WebLink[] {
  const core = (term as unknown as { _core: { _linkProviderService?: { linkProviders: { provideLinks(y: number, done: (links?: ILink[]) => void): void }[] } } })._core;
  let found: ILink[] = [];
  core._linkProviderService?.linkProviders[0]?.provideLinks(row, (links) => { found = links ?? []; });
  return found;
}

/** (col, row) 这一格上的网址；row 是缓冲区里的行，都从 1 起。 */
export function webLinkAt(term: Terminal, col: number, row: number): string | null {
  const here = ({ range: { start, end } }: WebLink) =>
    (row > start.y || col >= start.x) && (row < end.y || col <= end.x);
  return (embeddedLinks(term, row).find(here) ?? printedLinks(term, row).find(here))?.text ?? null;
}
