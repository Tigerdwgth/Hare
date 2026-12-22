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
  /** 选区里的原文与前后各 32 个字。文字节点按文档顺序排，起止两端用二分找，长文里拖着选字时不逐个比较。 */
  function quoteOf(root: Element, range: Range): TextQuote | null {
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
    const nodes = textNodes(root);
    /** 第一个满足 reached 的节点（reached 随文档顺序由假变真）。 */
    const first = (reached: (node: Text) => boolean) => {
      let low = 0,
        high = nodes.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (reached(nodes[middle]!)) high = middle;
        else low = middle + 1;
      }
      return low;
    };
    const from = first((node) => range.comparePoint(node, node.length) >= 0);
    const to = first((node) => range.comparePoint(node, 0) > 0);
    const text = nodes.map((n) => n.data).join('');
    let start = 0,
      exact = '';
    for (const node of nodes.slice(0, from)) start += node.length;
    nodes.slice(from, to).forEach((node, i) => {
      const begin = node === range.startContainer ? range.startOffset : 0;
      if (!i) start += begin;
      exact += node.data.slice(begin, node === range.endContainer ? range.endOffset : node.length);
    });
    return exact.trim()
      ? {
          exact,
          start,
          prefix: text.slice(Math.max(0, start - 32), start),
          suffix: text.slice(start + exact.length, start + exact.length + 32),
        }
      : null;
  }
  function quoteSelection(root: Element): TextQuote | null {
    const selection = root.ownerDocument.getSelection();
    return selection && !selection.isCollapsed && selection.rangeCount ? quoteOf(root, selection.getRangeAt(0)) : null;
  }
  /** 每条原文现在在哪（找不到为 null）。文字只收集一遍，批注再多也不重复走整篇。 */
  function quoteRanges(root: Element, quotes: TextQuote[]): (Range | null)[] {
    if (!quotes.length) return [];
    const nodes = textNodes(root),
      text = nodes.map((n) => n.data).join('');
    return quotes.map((quote) => {
      const start = locateQuote(text, quote);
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
    });
  }
  const quoteRange = (root: Element, quote: TextQuote) => quoteRanges(root, [quote])[0]!;

  return { locateQuote, quoteOf, quoteRange, quoteRanges, quoteSelection };
}
export const { locateQuote, quoteOf, quoteSelection, quoteRange, quoteRanges } = createTextAnchors();
