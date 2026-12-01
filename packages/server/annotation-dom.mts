/// <reference lib="dom" />
export interface TextQuote {
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
}
export function createTextAnchors() {
  function locateQuote(text: string, quote: TextQuote): number {
    if (!quote.exact) return -1;
    const candidates: number[] = [];
    for (let i = text.indexOf(quote.exact); i >= 0; i = text.indexOf(quote.exact, i + 1)) candidates.push(i);
    if (!candidates.length) return -1;
    const contextual = candidates.filter(
      (i) =>
        text.slice(Math.max(0, i - quote.prefix.length), i) === quote.prefix &&
        text.slice(i + quote.exact.length, i + quote.exact.length + quote.suffix.length) === quote.suffix,
    );
    const choices = contextual.length ? contextual : candidates;
    return choices.reduce((a, b) => (Math.abs(a - quote.start) <= Math.abs(b - quote.start) ? a : b));
  }
  function textNodes(root: Element): Text[] {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        n.parentElement && n.parentElement.closest('script,style,noscript')
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    const nodes: Text[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
    return nodes;
  }
  function quoteSelection(root: Element): TextQuote | null {
    const selection = root.ownerDocument.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
    const nodes = textNodes(root),
      text = nodes.map((n) => n.data).join('');
    let start = 0,
      exact = '';
    for (const node of nodes) {
      if (!range.intersectsNode(node)) {
        if (range.comparePoint(node, 0) < 0) start += node.length;
        continue;
      }
      const from = node === range.startContainer ? range.startOffset : 0;
      const to = node === range.endContainer ? range.endOffset : node.length;
      start += from;
      exact += node.data.slice(from, to);
    }
    return exact.trim()
      ? {
          exact,
          start,
          prefix: text.slice(Math.max(0, start - 32), start),
          suffix: text.slice(start + exact.length, start + exact.length + 32),
        }
      : null;
  }
  function quoteRange(root: Element, quote: TextQuote): Range | null {
    const nodes = textNodes(root),
      start = locateQuote(nodes.map((n) => n.data).join(''), quote);
    if (start < 0) return null;
    const range = root.ownerDocument.createRange();
    let offset = 0,
      begun = false;
    for (const node of nodes) {
      const end = offset + node.length;
      if (!begun && start < end) {
        range.setStart(node, start - offset);
        begun = true;
      }
      if (begun && start + quote.exact.length <= end) {
        range.setEnd(node, start + quote.exact.length - offset);
        return range;
      }
      offset = end;
    }
    return null;
  }

  return { locateQuote, quoteRange, quoteSelection };
}
export const { locateQuote, quoteSelection, quoteRange } = createTextAnchors();
