import { useContext, useRef } from 'react';
import type { IBufferRange, ILink, Terminal } from '@xterm/xterm';
import { LatestDocs } from './docs/latest-docs';
import { readCells, webLinkAt } from './terminal-web-links';

interface Candidate { text: string; target: string; range: IBufferRange; otherPart?: IBufferRange; singleTargets?: string[] }
interface Session { machineId: string; sessionId: string }
type Hover = Pick<ILink, 'hover' | 'leave'>;
type IsClick = (event: MouseEvent) => boolean;

// Join the rows xterm soft-wrapped and index matches back to terminal cells.
function readLine(term: Terminal, row: number, joinSoftWraps: boolean) {
  const buffer = term.buffer.active;
  let y = row - 1;
  while (joinSoftWraps && y > 0 && buffer.getLine(y)!.isWrapped) y--;
  const line = readCells(term, y);
  while (joinSoftWraps && buffer.getLine(++y)?.isWrapped) {
    const next = readCells(term, y);
    line.text += next.text;
    line.starts.push(...next.starts);
    line.ends.push(...next.ends);
  }
  return line;
}

// URI alternatives consume the entire URL before the filename alternative.
// i18n-allow: Chinese sentence punctuation delimits paths in terminal output.
const tokens = /https?:\/\/[^\s<>"'`]+|(["'`])([^\n"'`]+?\.(?:html?|md|markdown))\1(?::\d+)?|[^\s<>()\[\]{}"'\x60,;|│┃║，。；：（）【】]+?\.(?:html?|markdown|md)(?::\d+)?(?=$|[\s<>()\[\]{}"',;`|│┃║，。；：（）【】!?]|\.(?:\s|$))/giu;

function matches(text: string) {
  return Array.from(text.matchAll(tokens), m => {
    // i18n-allow: Exclude trailing sentence punctuation from printed URLs.
    const token = /^https?:/i.test(m[0]) ? m[0].replace(/[),.;，。；）]+$/, '') : m[0];
    return { text: token, target: m[2] ?? token.replace(/:\d+$/, ''), start: m.index!, end: m.index! + token.length };
  });
}

// A TUI can print a newline and an indent inside a path. Only join the two
// fragments touching this break. Borders and padding keep their normal mouse behavior.
function hardWrap(term: Terminal, top: number, row: number): Candidate[] {
  const buffer = term.buffer.active;
  if (top < 1 || top >= buffer.length || buffer.getLine(top)!.isWrapped) return [];
  const first = readLine(term, top, false), second = readLine(term, top + 1, false);
  const head = first.text.replace(/[\s│┃║|]+$/u, '');
  const tail = second.text.replace(/^[\s│┃║|>]+/u, '');
  const indent = second.text.length - tail.length;
  if (!head || !tail || (!indent && first.ends.at(-1)!.x !== term.cols)) return [];
  const joined = matches(head + tail).find(m => m.start < head.length && m.end > head.length);
  if (!joined || /^https?:/i.test(joined.target)) return [];
  const end = joined.end - head.length;
  const singleTargets = [
    ...matches(head).filter(m => m.end > joined.start),
    ...matches(tail).filter(m => m.start < end),
  ].map(m => m.target);
  const upper = { start: first.starts[joined.start], end: first.ends[head.length - 1] };
  const lower = { start: second.starts[indent], end: second.ends[indent + end - 1] };
  return [{ text: joined.text, target: joined.target, range: row === top ? upper : lower,
    otherPart: row === top ? lower : upper, singleTargets }];
}

function lineTargets(term: Terminal, row: number): Candidate[] {
  const { text, starts, ends } = readLine(term, row, true);
  const singles = matches(text).map(m => ({
    text: m.text, target: m.target, range: { start: starts[m.start], end: ends[m.end - 1] },
  })).filter(c => c.range.start.y <= row && row <= c.range.end.y);
  return [...singles, ...hardWrap(term, row - 1, row), ...hardWrap(term, row, row)];
}

export function documentCandidates(term: Terminal, row: number): Candidate[] {
  return lineTargets(term, row).filter(c => !/^https?:/i.test(c.target));
}

// Share probes for this lookup only. A valid single-line path on either side
// wins on both rows, even when the pointer is over the other fragment.
export async function resolveCandidates(candidates: Candidate[], probe: (target: string) => Promise<string | null>) {
  const probes = new Map<string, Promise<string | null>>();
  function lookup(target: string) {
    const pending = probes.get(target) ?? probe(target);
    probes.set(target, pending);
    return pending;
  }
  const results = await Promise.all(candidates.map(async c => {
    if (c.singleTargets && (await Promise.all(c.singleTargets.map(lookup))).some(Boolean)) return null;
    const path = await lookup(c.target);
    return path === null ? null : { ...c, path };
  }));
  return results.filter(c => c !== null);
}

function fileLink(term: Terminal, c: Candidate, events: Hover, activate: ILink['activate']): ILink {
  const link = { text: c.text, range: c.range, activate, ...events };
  const part = c.otherPart;
  if (!part) return link;
  // xterm underlines the hovered range. Underline its partner without turning
  // the intervening indent or border into an input target.
  const mark = document.createElement('span');
  return { ...link, hover(event, text) {
    events.hover?.(event, text);
    const row = part.start.y - term.buffer.active.viewportY;
    if (row < 1 || row > term.rows) return;
    Object.assign(mark.style, {
      position: 'absolute', pointerEvents: 'none', zIndex: '6',
      left: (part.start.x - 1) / term.cols * 100 + '%', top: `calc(${row / term.rows * 100}% - 2px)`,
      width: (part.end.x - part.start.x + 1) / term.cols * 100 + '%',
      borderBottom: '1px solid', color: term.options.theme?.foreground,
    });
    term.element!.querySelector('.xterm-screen')!.append(mark);
  }, leave(event, text) {
    mark.remove();
    events.leave?.(event, text);
  }, dispose() { mark.remove(); } };
}

interface Cell { x: number; y: number }
interface Linkifier { _isMouseOut: boolean; _lastBufferCell?: Cell; _handleHover(cell: Cell): void }

/** 让 xterm 再认一次鼠标下面是不是链接。晚到的回答它按问的那一刻鼠标的位置认，鼠标早已停在文件名上时就一直不亮。终端关了就没有 linkifier */
function lookAgain(term: Terminal) {
  const { linkifier } = (term as unknown as { _core: { linkifier?: Linkifier } })._core, cell = linkifier?._lastBufferCell;
  if (cell && !linkifier!._isMouseOut) linkifier!._handleHover(cell);
}

function isFeishuDocument(uri: string) {
  const url = new URL(uri);
  return /(^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname) && /^\/(?:drive\/)?(?:docs?|docx|wiki|sheets?|base|bitable|slides?|mindnotes?|file)\//i.test(url.pathname);
}

/** 查到的 / 没查到的文件多久内不再问。没查到的多半是还没写完，很快再看一次。 */
const FOUND_MS = 30_000, MISSING_MS = 2000;

export function useTerminalDocuments(session: Session, reportError: (message: string) => void) {
  const docs = useContext(LatestDocs);
  const probed = useRef(new Map<string, { path: string | null; at: number }>());
  function supported() {
    const ctx = docs();
    return ctx && Array.isArray(ctx.features) && ctx.features.includes('show/1') &&
      ctx.machines.find(m => m.machineId === session.machineId)?.capabilities?.includes('show/1');
  }
  function open(target: string) {
    window.dispatchEvent(new CustomEvent('hare-open-show', { detail: { ...session, target } }));
  }
  function openDocumentTab(target: string, href: string) {
    window.open(href, '_blank', 'noopener,noreferrer');
    void docs()!.client.request({ type: 'show_open', ...session, target })
      .catch((err: Error) => reportError(err.message));
  }
  function openWeb(uri: string, event?: MouseEvent) {
    if (supported() && URL.canParse(uri) && isFeishuDocument(uri)) {
      if (event?.ctrlKey || event?.metaKey) openDocumentTab(uri, uri);
      else open(uri);
    } else if (URL.canParse(uri)) window.open(uri, '_blank', 'noopener,noreferrer');
  }
  async function probe(target: string) {
    if (!supported()) return null;
    const path = await (docs()!.client.probeShow(session, target) as Promise<string | null>);
    probed.current.set(target, { path, at: performance.now() });
    return path;
  }
  /** 刚查过的直接用：输出一刷新 xterm 就把整行的链接重问一遍，每次都等开发机的话鼠标下的链接会一闪一闪。 */
  function recent(candidates: Candidate[]) {
    const targets = candidates.flatMap(c => [c.target, ...c.singleTargets ?? []]);
    const fresh = (target: string) => {
      const hit = probed.current.get(target);
      return hit && performance.now() - hit.at < (hit.path ? FOUND_MS : MISSING_MS) ? hit : undefined;
    };
    if (!targets.every(fresh)) return null;
    return candidates.flatMap(c => {
      const { path } = fresh(c.target)!;
      return path === null || c.singleTargets?.some(target => fresh(target)!.path) ? [] : [{ ...c, path }];
    });
  }
  function openFile(path: string, event?: MouseEvent) {
    if (event?.ctrlKey || event?.metaKey) {
      const query = new URLSearchParams({ machine: session.machineId, session: session.sessionId, document: path });
      openDocumentTab(path, '/?' + query);
    } else open(path);
  }
  return {
    openWeb,
    install(term: Terminal, hover: Hover, isClick: IsClick) {
      let asked = 0;
      return term.registerLinkProvider({
        provideLinks(row, callback) {
          const question = ++asked;
          const candidates = documentCandidates(term, row);
          const reply = (links: (Candidate & { path: string })[]) => callback(links.map(c =>
            fileLink(term, c, hover, event => { if (isClick(event)) openFile(c.path, event); })));
          const known = recent(candidates);
          if (known) { reply(known); return; }
          // xterm 等所有 provider 都回了才认链接：先回「没有」，同一行的网址马上能点；文件查到了再补一次。
          // 这时鼠标已经去了别的行就不补，否则会盖掉那一行的结果
          callback(undefined);
          void resolveCandidates(candidates, probe).then(links => { if (question === asked && links.length) { reply(links); lookAgain(term); } });
        },
      });
    },
    /**
     * 点了 (col, row) 那一格：上面有网址、文件就打开，没有就交给 onMiss。像文件名的要问过开发机才知道。
     * event：鼠标点的那一下。双击的第二下不再打开一次；按着 Ctrl / ⌘ 在新标签页打开
     */
    tap(term: Terminal, col: number, row: number, onMiss: () => void, event?: MouseEvent) {
      const y = row + term.buffer.active.viewportY, again = event && event.detail > 1;
      const url = webLinkAt(term, col, y);
      if (url) { if (!again) openWeb(url, event); return; }
      const candidates = documentCandidates(term, y).filter(({ range: r }) =>
        (y > r.start.y || col >= r.start.x) && (y < r.end.y || col <= r.end.x));
      if (!candidates.length) { onMiss(); return; }
      void resolveCandidates(candidates, probe).then(([link]) => { if (!link) onMiss(); else if (!again) openFile(link.path, event); });
    },
  };
}
