/// <reference lib="dom" />
import { createTextAnchors, type TextQuote } from './annotation-dom.mts';

/** Serialized by the relay (native TS stripping); everything it needs is passed explicitly. */
function connectFrame(anchors: ReturnType<typeof createTextAnchors>) {
  if (window === parent) return;
  const script = document.currentScript as HTMLScriptElement;
  const channel = new MessageChannel();
  const port = channel.port1;
  const ranges = new Map<string, Range>();
  let threads: { id: string; quote: TextQuote }[] = [];
  function paint() {
    if (!threads.length && !ranges.size) return;   // a page that draws all the time has nothing to look for
    const missing: string[] = [];
    ranges.clear();
    anchors.quoteRanges(document.body, threads.map((thread) => thread.quote)).forEach((range, i) => {
      if (range) ranges.set(threads[i]!.id, range);
      else missing.push(threads[i]!.id);
    });
    CSS.highlights.set('hare-annotations', new Highlight(...ranges.values()));
    port.postMessage({ type: 'located', missing });
  }
  const style = document.createElement('style');
  style.textContent = '::highlight(hare-annotations){background:#ffd86b99;color:inherit}';
  document.head.appendChild(style);
  // 拖着选字时一帧里会来好几次，只报最后的样子
  let reporting = 0;
  document.addEventListener('selectionchange', () => {
    cancelAnimationFrame(reporting);
    reporting = requestAnimationFrame(() => port.postMessage({ type: 'selection', quote: anchors.quoteSelection(document.body) }));
  });
  document.addEventListener('click', (e) => {
    for (const [id, range] of ranges) {
      if (
        Array.from(range.getClientRects()).some(
          (r) => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom,
        )
      ) {
        port.postMessage({ type: 'focus', id });
        break;
      }
    }
  });
  // The page tells its title and headings, for the table of contents beside it, and where the reader is. When the file has
  // changed it is loaded anew and scrolled back: to the same distance from the same heading, else to the same pixel.
  const textOf = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  let headings: HTMLElement[] = [], told = '', describing: ReturnType<typeof setTimeout> | undefined;
  function describe() {
    describing = undefined;
    headings = [...document.querySelectorAll<HTMLElement>('h1, h2, h3, h4')].filter((h) => h.getClientRects().length && textOf(h)).slice(0, 300);
    const page = { type: 'page', title: document.title.slice(0, 200), headings: headings.map((h) => ({ text: textOf(h), level: Number(h.tagName[1]) })) };
    const text = JSON.stringify(page);
    if (text !== told) port.postMessage(page);
    told = text;
  }
  const changed = () => { describing ??= setTimeout(describe, 400); };
  const isPage = (el: Element) => el === document.scrollingElement || el === document.documentElement || el === document.body;
  let scrolled: Element | null = null, scrolling: ReturnType<typeof setTimeout> | undefined, release: (() => void) | null = null;
  function report() {
    scrolling = undefined;
    if (!scrolled || release) return;
    const path: number[] = [], whole = isPage(scrolled);
    if (!whole) for (let el = scrolled; el !== document.body; el = el.parentElement) {
      if (!el.parentElement) return;   // taken out of the page meanwhile
      path.unshift([...el.parentElement.children].indexOf(el));
    }
    const above = whole ? headings.filter((h) => h.isConnected && h.getBoundingClientRect().top <= 1).at(-1) : undefined;
    port.postMessage({ type: 'scroll', y: whole ? window.scrollY : scrolled.scrollTop, path, heading: above ? { text: textOf(above), nth: headings.filter((h) => textOf(h) === textOf(above)).indexOf(above), offset: above.getBoundingClientRect().top } : null });
  }
  document.addEventListener('scroll', (e) => {
    scrolled = e.target instanceof Element ? e.target : document.documentElement;
    scrolling ??= setTimeout(report, 150);
  }, { capture: true, passive: true });
  function restore({ y, path, heading }: { y: number; path: number[]; heading: { text: string; nth: number; offset: number } | null }) {
    release?.();
    const apply = () => {
      let box: Element | undefined = document.body;
      for (const i of path) box = box?.children[i];
      if (path.length) { if (box) box.scrollTop = y; return; }
      describe();
      // "Results" may stand in every part of a report. One of them gone: the one nearest to where it was
      const alike = heading ? headings.filter((h) => textOf(h) === heading.text) : [];
      const away = (h: Element) => Math.abs(window.scrollY + h.getBoundingClientRect().top - heading!.offset - y);
      const same = alike[heading?.nth ?? 0] ?? alike.sort((a, b) => away(a) - away(b))[0];
      window.scrollTo({ top: same ? window.scrollY + same.getBoundingClientRect().top - heading!.offset : y, behavior: 'instant' });
    };
    // Pictures and charts come later and push the place away: hold it for a moment, until the reader does something
    const observer = new ResizeObserver(apply), inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      for (const input of inputs) document.removeEventListener(input, stop, true);
      release = null;
    };
    const timer = setTimeout(stop, 3000);
    release = stop;
    for (const input of inputs) document.addEventListener(input, stop, { capture: true, passive: true });
    observer.observe(document.body);
    apply();
  }
  port.onmessage = ({ data }) => {
    if (data.type === 'restore') restore(data.place);
    if (data.type === 'heading') {
      release?.();
      headings[data.index]?.scrollIntoView();
    }
    if (data.type === 'threads') {
      threads = data.threads;
      paint();
    }
    if (data.type === 'focus') ranges.get(data.id)?.startContainer.parentElement?.scrollIntoView({ block: 'center' });
  };
  new MutationObserver(() => { paint(); changed(); }).observe(document.body, { childList: true, subtree: true, characterData: true });
  parent.postMessage({ source: 'hare-annotations', document: script.dataset.document || location.pathname }, '*', [
    channel.port2,
  ]);
  describe();
  window.addEventListener('load', changed);
}
export const bridgeJavascript = `(${connectFrame.toString()})((${createTextAnchors.toString()})());`;
export const bridgeScript = '<script src="/api/doc-annotation-bridge.js"></script>';
