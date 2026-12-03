import { useContext, useRef } from 'react';
import type { IBufferRange, ILink, Terminal } from '@xterm/xterm';
import { Docs } from './docs/FolderDocsProvider';

interface Candidate { text: string; target: string; range: IBufferRange }
interface Cell { x: number; y: number }
interface Session { machineId: string; sessionId: string }
type Hover = Pick<ILink, 'hover' | 'leave'>;

// Index UTF-16 matches back to terminal cells. Both wide glyphs and combining
// marks break a direct string-offset to column conversion.
function logicalLine(term: Terminal, row: number) {
  const buffer = term.buffer.active;
  let start = row - 1;
  while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
  let text = '';
  const starts: Cell[] = [], ends: Cell[] = [];
  for (let y = start; y < buffer.length; y++) {
    const line = buffer.getLine(y)!;
    if (y > start && !line.isWrapped) break;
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
const tokens = /https?:\/\/[^\s<>"'`]+|(["'`])([^\n"'`]+?\.(?:html?|md|markdown))\1(?::\d+)?|[^\s<>()\[\]{}"'\x60,;，。；：（）【】]+?\.(?:html?|markdown|md)(?::\d+)?(?=$|[\s<>()\[\]{}"',;`，。；：（）【】!?]|\.(?:\s|$))/giu;

function lineTargets(term: Terminal, row: number): Candidate[] {
  const { text, starts, ends } = logicalLine(term, row);
  return Array.from(text.matchAll(tokens), m => {
    // i18n-allow: Exclude trailing sentence punctuation from printed URLs.
    const token = /^https?:/i.test(m[0]) ? m[0].replace(/[),.;，。；）]+$/, '') : m[0];
    return { text: token, target: m[2] ?? token.replace(/:\d+$/, ''), range: {
      start: starts[m.index!], end: ends[m.index! + token.length - 1],
    } };
  }).filter(c => c.range.start.y <= row && row <= c.range.end.y);
}

export function documentCandidates(term: Terminal, row: number): Candidate[] {
  return lineTargets(term, row).filter(c => !/^https?:/i.test(c.target));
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
  async function validated(c: Candidate) {
    if (!supported()) return null;
    const client = current.current!.client;
    try {
      const { item } = await client.showRequest({ type: 'show_probe', ...session, target: c.target });
      return item.target as string;
    } catch (err) {
      const failure = err as Error & { code?: string };
      // Names in terminal output are candidates; a missing file is an expected negative lookup.
      if (failure.code !== 'file_not_found') reportError(failure.message);
      return null;
    }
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
          const links = documentCandidates(term, row).map(async (c): Promise<ILink | null> => {
            const path = await validated(c);
            return path === null ? null : { text: c.text, range: c.range, ...hover, activate: event => openFile(path, event) };
          });
          void Promise.all(links).then(result => callback(result.filter(link => link !== null)));
        },
      });
    },
    tap(term: Terminal, col: number, row: number, onMiss: () => void) {
      const y = row + term.buffer.active.viewportY;
      const c = lineTargets(term, y).find(({ range: r }) =>
        (y > r.start.y || col >= r.start.x) && (y < r.end.y || col <= r.end.x));
      if (!c) { onMiss(); return; }
      if (/^https?:/i.test(c.target)) { openWeb(c.text); return; }
      void validated(c).then(path => path ? openFile(path) : onMiss());
    },
  };
}
