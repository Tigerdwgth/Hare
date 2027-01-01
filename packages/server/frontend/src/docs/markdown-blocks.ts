import { createContext, createElement, useContext, useEffect, useMemo, useState, type ComponentProps, type ReactElement } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSlug from 'rehype-slug';
import rehypeHighlight from 'rehype-highlight';
import { documentHtml } from './markdown-html';
import { splitMarkdown, type MarkdownParts } from './markdown-split';

// 长文的分段渲染：每段（markdown-split.ts）各自解析、各自 memo。
//   - 解析过的段按原文留着：刷新时只有改过的段重新解析、重新画，其余的 DOM 原样不动 —— 滚动位置、选中的字、画好的图都还在；
//   - 第一次打开长文时先画开头，其余的分批解析，页面一直能滚能点；已经显示着的文档更新时等全部解析完再换上，不会忽长忽短；
//   - 看不见的段由浏览器跳过排版（content-visibility，见 MarkdownDoc 的样式），这里给它一个估计高度。

// 标题 id 的前缀。不加的话，文档里一个叫「root」的标题就和页面自己的 #root 撞了
export const HEADING_ID_PREFIX = 'doc-';

/** 一次就地解析这么多字符（一般文档整篇、长文改动的那几段）；更多的分批，每批 SLICE_MS。 */
const FIRST_CHARS = 16_000;
const SLICE_MS = 10;
/** 留着多少字符的解析结果（几篇长文来回切不用重新解析）。 */
const KEPT_CHARS = 2_000_000;

type Components = ComponentProps<typeof Markdown>['components'];
interface HastNode { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[] }
interface BlockHeading { id?: string; slugText: string; text: string; level: number }
interface Block { source: string; element: ReactElement; headings: BlockHeading[]; height: number }
export interface Item { key: number; block: Block; ids: string[] }
interface View { parts: MarkdownParts; blocks: Block[]; items: Item[]; complete: boolean }
export interface TocEntry { id: string; text: string; level: number }

/** hast 节点里的全部文字；raw：连同原样显示出来的标签（markdown-html.ts）。 */
export function hastText(node: HastNode, raw = true): string {
  if (node.type === 'text') return node.value!;
  if (!raw && node.properties?.dataRaw !== undefined) return '';
  return (node.children ?? []).map(child => hastText(child, raw)).join('');
}

function collectHeadings(node: HastNode, headings: BlockHeading[]) {
  const level = /^h([1-6])$/.exec(node.tagName ?? '')?.[1];
  if (level) {
    const id = node.properties!.id as string | undefined;   // 脚注那一节的标题自带 id
    if (!id) node.properties!.dataHeading = headings.length;
    // A heading written as HTML often has its words on lines of their own
    const words = (raw: boolean) => hastText(node, raw).replace(/^\s*\n\s*|\s*\n\s*$/g, '').replace(/\s*\n\s*/g, ' ');
    headings.push({ id, slugText: words(false), text: words(true).trim(), level: Number(level) });
  }
  for (const child of node.children ?? []) collectHeadings(child, headings);
}

/** Text of a node, with where its links and pictures lead. `own`: without the lists inside, whose items count for themselves. */
function contentOf(node: HastNode, own: boolean): string {
  if (node.type === 'text') return node.value!;
  if (own && (node.tagName === 'ul' || node.tagName === 'ol')) return '';
  const { href, src, checked } = node.properties ?? {};
  return [href, src, checked].filter(Boolean).join() + (node.children ?? []).map(child => contentOf(child, own)).join('');
}
/** Short and stable; two different paragraphs of one document that share it are next to impossible. */
function hash(text: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  return ((a ^ (b >>> 13)) >>> 0).toString(36) + ((b ^ (a >>> 16)) >>> 24).toString(36);
}
/** What can be new by itself (doc-seen.ts): a paragraph, a heading, an item, a row, a code block. */
function stampUnits(node: HastNode) {
  for (const child of node.children ?? []) {
    if (child.type !== 'element') continue;
    if (['ul', 'ol', 'table', 'thead', 'tbody'].includes(child.tagName!)) stampUnits(child);
    else {
      const item = child.tagName === 'li';
      (child.properties ??= {}).dataP = hash(child.tagName + contentOf(child, item).trim());
      if (item) child.children!.filter(inner => inner.tagName === 'ul' || inner.tagName === 'ol').forEach(list => stampUnits(list));
    }
  }
}

/** A column of a table is as wide as its longest text, but not made to be wider than this, so that Chinese does not break after every character. */
const COLUMN_EMS = 7;
/** What a cell has around its text (MarkdownDoc.jsx), part of its width */
const CELL_EMS = 1.7;
/** Columns share the width there is and break their lines; only a table with too many of them is scrolled sideways. */
function sizeColumns(node: HastNode) {
  for (const child of node.children ?? []) {
    if (child.tagName !== 'table') { sizeColumns(child); continue; }
    const widths: number[] = [], rows: HastNode[] = [];
    const collect = (part: HastNode) => { for (const row of part.children ?? []) if (row.tagName === 'tr') rows.push(row); else collect(row); };
    collect(child);
    const cells = (row: HastNode) => row.children!.filter(cell => cell.type === 'element');
    // i18n-allow: which characters are as wide as they are high
    const ems = (text: string) => [...text.trim()].reduce((sum, c) => sum + (/[\u2e80-\u9fff\uac00-\ud7af\uff00-\uff60]/.test(c) ? 1 : 0.6), 0);
    for (const row of rows) cells(row).forEach((cell, i) => { widths[i] = Math.max(widths[i] ?? 0, Math.min(COLUMN_EMS, ems(hastText(cell)) + CELL_EMS)); });
    if (rows[0]) cells(rows[0]).forEach((cell, i) => { (cell.properties ??= {}).style = `min-width:${widths[i].toFixed(1)}em`; });
  }
}

const REMARK_PLUGINS = [remarkGfm];
// 语言表只建一次。mermaid 块留给 MermaidBlock 画；text / plain 明说了不要高亮
const highlight = rehypeHighlight({ plainText: ['mermaid', 'text', 'txt', 'plain', 'plaintext'] });

/** 这一段里各个标题的 id，按出现顺序。 */
export const HeadingIds = createContext<string[]>([]);
function heading(Tag: string) {
  return function DocHeading(props: ComponentProps<'h1'> & { node?: unknown; 'data-heading'?: number | string }) {
    const ids = useContext(HeadingIds);
    const { 'data-heading': index, ...rest } = props;
    delete rest.node;
    return createElement(Tag, { ...rest, id: index === undefined ? rest.id : ids[Number(index)] });
  };
}
const HEADINGS = Object.fromEntries(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(tag => [tag, heading(tag)]));

/** 还没画过的段大约多高：文字按每行 80 个字符、代码和表格按行数估。画过一次之后浏览器用真实高度。 */
function estimateHeight(source: string) {
  let height = 0, code = false;
  for (const line of source.split('\n')) {
    if (line.startsWith('```') || line.startsWith('~~~')) { code = !code; height += 20; }
    else if (code) height += 20;
    else if (line.startsWith('|')) height += 38;
    else if (line.trim()) height += Math.ceil(line.length / 80) * 24 + 10;
  }
  return height;
}

const parsed = new Map<string, Block>();   // 最近用过的排在后面
let parsedChars = 0;
const blockKey = (definitions: string, source: string) => `${definitions}\0${source}`;

function parseBlock(definitions: string, source: string, components: Components): Block {
  const key = blockKey(definitions, source);
  let block = parsed.get(key);
  if (block) parsed.delete(key);
  else {
    const headings: BlockHeading[] = [];
    const collect = () => (tree: HastNode) => { stampUnits(tree); collectHeadings(tree, headings); sizeColumns(tree); };
    // react-markdown 的默认导出是同步的纯函数（没有 hook），直接调用就得到元素
    const element = Markdown({
      children: definitions ? `${definitions}\n\n${source}` : source,
      remarkPlugins: REMARK_PLUGINS, rehypePlugins: [documentHtml, () => highlight as never, collect as never],
      components: { ...HEADINGS, ...components },
    });
    block = { source, element, headings, height: estimateHeight(source) };
    parsedChars += key.length;
  }
  parsed.set(key, block);
  for (const old of parsed.keys()) {
    if (parsedChars <= KEPT_CHARS || old === key) break;
    parsed.delete(old);
    parsedChars -= old.length;
  }
  return block;
}

/** 每段的标题 id。整篇一起编号（重名的加序号），与 rehype-slug 处理整篇的结果相同。 */
function headingIds(blocks: Block[]): string[][] {
  const nodes = blocks.map(block => block.headings.map(({ id, slugText, level }) => ({
    type: 'element' as const, tagName: `h${level}`, properties: id ? { id } : {} as Record<string, string>, children: [{ type: 'text' as const, value: slugText }],
  })));
  rehypeSlug({ prefix: HEADING_ID_PREFIX })({ type: 'root', children: nodes.flat() });
  return nodes.map(headings => headings.map(node => node.properties.id));
}

let nextKey = 0;
const firstLine = (block: Block) => block.source.split('\n', 1)[0];
/** 新的一版各段接着用谁的 key：原文没变的段沿用自己的；改过的段先按标题、再按先后接替旧版里没人认领的，原位更新。 */
function arrange(previous: Item[], blocks: Block[]): Item[] {
  const limit = Math.min(previous.length, blocks.length);
  let head = 0, tail = 0;
  while (head < limit && previous[head].block.source === blocks[head].source) head++;
  while (tail < limit - head && previous[previous.length - 1 - tail].block.source === blocks[blocks.length - 1 - tail].source) tail++;
  const from: (Item | undefined)[] = blocks.map((_, i) => (i < head ? previous[i] : i >= blocks.length - tail ? previous[previous.length - blocks.length + i] : undefined));
  const spare = new Set(previous.slice(head, previous.length - tail));
  const claim = (nameOf: (block: Block) => string) => {
    const named = new Map<string, Item[]>();
    for (const item of spare) {
      const name = nameOf(item.block), same = named.get(name);
      if (same) same.push(item);
      else named.set(name, [item]);
    }
    for (let i = head; i < blocks.length - tail; i++) {
      if (from[i]) continue;
      from[i] = named.get(nameOf(blocks[i]))?.shift();
      if (from[i]) spare.delete(from[i]!);
    }
  };
  claim(block => block.source);
  claim(firstLine);
  claim(() => '');
  return headingIds(blocks).map((ids, i) => {
    const old = from[i];
    const kept = old && old.ids.length === ids.length && old.ids.every((id, n) => id === ids[n]) ? old.ids : ids;
    return { key: old?.key ?? ++nextKey, block: blocks[i], ids: kept };
  });
}

/** 接着往下解析，直到 enough 说停或者全部解析完。 */
function advance(view: View | null, parts: MarkdownParts, components: Components, enough: (chars: number) => boolean): View {
  const { definitions } = parts;
  const blocks = view?.parts === parts ? [...view.blocks] : [];
  let chars = 0;
  while (blocks.length < parts.parts.length) {
    const source = parts.parts[blocks.length];
    if (!parsed.has(blockKey(definitions, source))) {
      if (chars && enough(chars + source.length)) break;
      chars += source.length;
    }
    blocks.push(parseBlock(definitions, source, components));
  }
  const complete = blocks.length === parts.parts.length;
  // 已经有一版显示着：新的一版没齐之前先不动它。第一次打开：解析到哪显示到哪
  const hold = view && !complete && (view.complete || blocks.length < view.items.length);
  return { parts, blocks, complete, items: hold ? view.items : arrange(view?.items ?? [], blocks) };
}

/** 正文现在该显示的各段，和（全部解析完之后的）标题目录。 */
export function useMarkdownBlocks(source: string, components: Components) {
  const parts = useMemo(() => splitMarkdown(source), [source]);
  const first = (chars: number) => chars > FIRST_CHARS;
  const [view, setView] = useState(() => advance(null, parts, components, first));
  let current = view;
  if (view.parts !== parts) {
    current = advance(view, parts, components, first);
    setView(current);
  }
  useEffect(() => {
    if (current.complete) return undefined;
    const timer = setTimeout(() => {
      const until = performance.now() + SLICE_MS;
      setView(advance(current, parts, components, () => performance.now() > until));
    });
    return () => clearTimeout(timer);
  }, [current, parts, components]);
  const { items, complete } = current;
  const toc = useMemo(() => (complete ? items.flatMap(({ block, ids }) =>
    block.headings.map(({ text, level }, i): TocEntry => ({ id: ids[i], text, level })).filter(entry => entry.level <= 4)) : null), [items, complete]);
  return { items, toc };
}
