import { useContext, useRef } from 'react';
import type { IBufferRange, ILink, Terminal } from '@xterm/xterm';
import { Docs } from './docs/FolderDocsProvider';

interface Candidate { text: string; target: string; range: IBufferRange; otherPart?: IBufferRange; singleTargets?: string[] }
interface Cell { x: number; y: number }
interface Session { machineId: string; sessionId: string }
type Hover = Pick<ILink, 'hover' | 'leave'>;

// Index UTF-16 matches back to terminal cells. Both wide glyphs and combining
// marks break a direct string-offset to column conversion.
function readLine(term: Terminal, row: number, joinSoftWraps: boolean) {
  const buffer = term.buffer.active;
  let start = row - 1;
  while (joinSoftWraps && start > 0 && buffer.getLine(start)!.isWrapped) start--;
  let text = '';
  const starts: Cell[] = [], ends: Cell[] = [];
  for (let y = start; y < buffer.length; y++) {
    const line = buffer.getLine(y)!;
    if (y > start && (!joinSoftWraps || !line.isWrapped)) break;
    const used = line.translateToString(true).length;
    let offset = 0;
    for (let x = 0; x < term.cols && offset < used; x++) {
      const cell = line.getCell(x)!;
      const width = cell.getWidth();
      if (!width) continue;
      const chars = cell.getChars() || ' ';
      text += chars;
      offset += chars.length;
      for (let i = 0; i < chars.length; i++) {
        starts.push({ x: x + 1, y: y + 1 });
        ends.push({ x: x + width, y: y + 1 });
      }
    }
  }
  return { text, starts, ends };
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

function isFeishuDocument(uri: string) {
  const url = new URL(uri);
  return /(^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname) && /^\/(?:drive\/)?(?:docs?|docx|wiki|sheets?|base|bitable|slides?|mindnotes?|file)\//i.test(url.pathname);
}

export function useTerminalDocuments(session: Session, reportError: (message: string) => void) {
  const docs = useContext(Docs);
  const current = useRef(docs);
  current.current = docs;
  function supported() {
    const ctx = current.current;
    return ctx && Array.isArray(ctx.features) && ctx.features.includes('show/1') &&
      ctx.machines.find(m => m.machineId === session.machineId)?.capabilities?.includes('show/1');
  }
  function open(target: string) {
    window.dispatchEvent(new CustomEvent('hare-open-show', { detail: { ...session, target } }));
  }
  function openDocumentTab(target: string, href: string) {
    window.open(href, '_blank', 'noopener,noreferrer');
    void current.current!.client.showRequest({ type: 'show_open', ...session, target })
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
    return current.current!.client.probeShow(session, target) as Promise<string | null>;
  }
  function openFile(path: string, event?: MouseEvent) {
    if (event?.ctrlKey || event?.metaKey) {
      const query = new URLSearchParams({ machine: session.machineId, session: session.sessionId, document: path });
      openDocumentTab(path, '/?' + query);
    } else open(path);
  }
  return {
    openWeb,
    install(term: Terminal, hover: Hover) {
      return term.registerLinkProvider({
        provideLinks(row, callback) {
          void resolveCandidates(documentCandidates(term, row), probe).then(links => callback(links.map(c =>
            fileLink(term, c, hover, event => openFile(c.path, event)))));
        },
      });
    },
    tap(term: Terminal, col: number, row: number, onMiss: () => void) {
      const y = row + term.buffer.active.viewportY;
      const candidates = lineTargets(term, y).filter(({ range: r }) =>
        (y > r.start.y || col >= r.start.x) && (y < r.end.y || col <= r.end.x));
      const url = candidates.find(c => /^https?:/i.test(c.target));
      if (url) { openWeb(url.text); return; }
      if (!candidates.length) { onMiss(); return; }
      void resolveCandidates(candidates, probe).then(([link]) => link ? openFile(link.path) : onMiss());
    },
  };
}
