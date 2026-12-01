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
    let best = -1,
      bestContext = -1;
    for (let i = text.indexOf(quote.exact); i >= 0; i = text.indexOf(quote.exact, i + 1)) {
      let before = 0,
        after = 0;
      while (before < quote.prefix.length && text[i - before - 1] === quote.prefix[quote.prefix.length - before - 1])
        before++;
      while (after < quote.suffix.length && text[i + quote.exact.length + after] === quote.suffix[after]) after++;
      const context = before + after;
      if (
        context > bestContext ||
        (context === bestContext && Math.abs(i - quote.start) < Math.abs(best - quote.start))
      ) {
        best = i;
        bestContext = context;
      }
    }
    return best;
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
