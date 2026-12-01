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
    const missing: string[] = [];
    ranges.clear();
    for (const thread of threads) {
      const range = anchors.quoteRange(document.body, thread.quote);
      if (range) ranges.set(thread.id, range);
      else missing.push(thread.id);
    }
    CSS.highlights.set('hare-annotations', new Highlight(...ranges.values()));
    port.postMessage({ type: 'located', missing });
  }
  const style = document.createElement('style');
  style.textContent = '::highlight(hare-annotations){background:#ffd86b99;color:inherit}';
  document.head.appendChild(style);
  document.addEventListener('selectionchange', () => {
    port.postMessage({ type: 'selection', quote: anchors.quoteSelection(document.body) });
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
  port.onmessage = ({ data }) => {
    if (data.type === 'threads') {
      threads = data.threads;
      paint();
    }
    if (data.type === 'focus') ranges.get(data.id)?.startContainer.parentElement?.scrollIntoView({ block: 'center' });
  };
  new MutationObserver(paint).observe(document.body, { childList: true, subtree: true, characterData: true });
  parent.postMessage({ source: 'hare-annotations', document: script.dataset.document || location.pathname }, '*', [
    channel.port2,
  ]);
}
export const bridgeJavascript = `(${connectFrame.toString()})((${createTextAnchors.toString()})());`;
export const bridgeScript = '<script src="/api/doc-annotation-bridge.js"></script>';
