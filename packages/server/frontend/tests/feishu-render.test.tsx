/// <reference types="node" />
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { blocksToMarkdown } from '../../feishu-blocks.mts';
import type { Block } from '../../feishu-api.mts';
const text = (content: string, style = {}) => blocksToMarkdown([
  { block_id: 'doc', block_type: 1, children: ['t'] },
  { block_id: 't', block_type: 2, text: { elements: [{ text_run: { content, text_element_style: style } }] } },
], 'doc', new Map());
const renderer = (markdown: string) => { const container = document.createElement('div'); container.innerHTML = renderToStaticMarkup(<ReactMarkdown remarkPlugins={[remarkGfm]}>{markdown}</ReactMarkdown>); return container; };
describe('Feishu export uses the document viewer Markdown semantics', () => {
  it.each(['A & B', 'x < y', '"quoted"', "'quotes' &amp; &#34;", '# title *bold* [link](url)', 'a\\b | c ~d~', 'URL?a=1&b=2', '<tag>中文</tag>', 'line\nnext', '    indent', 'trailing  ', 'a\n\nb'])('preserves visible text: %s', input => {
    expect(renderer(text(input)).querySelector('p')!.textContent).toBe(input);
  });
  it.each(['https://example.com/a)b', 'https://example.com/(a)', 'https://example.com/a?x=1&b=2', 'https://example.com/a%20b', 'https://example.com/a#frag'])('preserves link href: %s', url => {
    const node = renderer(text('target', { link: { url: encodeURIComponent(url) } })).querySelector('a')!;
    expect(node.getAttribute('href')).toBe(url); expect(node.textContent).toBe('target');
  });
  it('renders ordinary and flattened merged tables as GFM without raw HTML', () => {
    const blocks: Block[] = [
      { block_id: 'doc', block_type: 1, children: ['table'] },
      { block_id: 'table', block_type: 31, children: ['a', 'b'], table: { property: { row_size: 2, column_size: 1 } } },
      { block_id: 'a', block_type: 32, children: ['at'] }, { block_id: 'b', block_type: 32, children: ['bt'] },
      { block_id: 'at', block_type: 2, text: { elements: [{ text_run: { content: 'head | &' } }] } },
      { block_id: 'bt', block_type: 2, text: { elements: [{ text_run: { content: 'body < >' } }] } },
    ];
    const root = renderer(blocksToMarkdown(blocks, 'doc', new Map()));
    expect(root.querySelector('table')).not.toBeNull();
    expect(root.querySelector('th')!.textContent).toBe('head | &');
    expect(root.querySelector('td')!.textContent).toBe('body < >');
    expect(root.textContent).not.toContain('<table>');
  });
});
