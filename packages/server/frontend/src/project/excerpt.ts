import { splitFrontmatter } from '../docs/frontmatter';

// What the page shows of the project document: the section that says where the project stands (现状), or the beginning
// when there is no such section. Pure; the document itself is read and drawn elsewhere.

/** `markdown` is to be drawn as Markdown, `text` is what an HTML page says, line by line. */
export interface Excerpt { kind: 'markdown' | 'text'; text: string; /** false: there is no section, this is the beginning */ section: boolean }
interface Line { text: string; heading?: { level: number; title: string } }

const FIRST_LINES = 12, MAX_TEXT = 4000;
// i18n-allow: the words people use for this heading in their own documents
const STATUS = /^(?:(?:项目|当前|目前|最新)的?)?(?:现状|状态|进度|进展)$|^(?:current |project )?(?:status|state|progress)$|^where (?:it|we|things) stands?$/i;
/** Without numbers, marks and what is in brackets: 「## 2. **现状**（12 月 28 日）」 is 现状. */
// i18n-allow: numbering and brackets as they are written in documents
const plain = (title: string) => title.replace(/\\|\*\*|__/g, '').replace(/[（(][^）)]*[）)]/g, '').replace(/^[\d一二三四五六七八九十]+[.、．]\s*/, '').replace(/^第.{1,3}[节章部分]+[：:、\s]*/, '')
  .replace(/[^\p{L}\p{N}\s]/gu, '').trim();

function markdownLines(content: string): Line[] {
  let fence: string | undefined;
  return splitFrontmatter(content).body.split(/\r?\n/).map(text => {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence) { if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = undefined; return { text }; }
    if (mark) { fence = mark[1]; return { text }; }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(text);
    return heading ? { text, heading: { level: heading[1].length, title: heading[2] } } : { text };
  });
}

const SKIPPED = 'script, style, template, noscript, svg, nav, head';
const LINE = 'p, div, li, tr, dt, dd, pre, blockquote, section, article, header, footer, main, table, ul, ol, figure, details, summary, br, hr';
/** The text a reader of the page would see. Nothing of it runs or is loaded: a document of DOMParser has no window. */
function pageLines(content: string): Line[] {
  const lines: Line[] = [{ text: '' }];
  const next = () => { if (lines.at(-1)!.text.trim()) lines.push({ text: '' }); };
  const walk = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) lines.at(-1)!.text += child.textContent!.replace(/\s+/g, ' ');
      if (child.nodeType !== Node.ELEMENT_NODE || (child as Element).matches(SKIPPED)) continue;
      const element = child as Element, level = /^H([1-6])$/.exec(element.tagName)?.[1];
      if (level) {
        const title = element.textContent!.replace(/\s+/g, ' ').trim();
        next();
        lines[lines.length - 1] = { text: title, heading: { level: Number(level), title } };
        lines.push({ text: '' });
      } else if (element.matches(LINE)) { next(); walk(element); next(); } else {
        if (element.matches('td, th') && lines.at(-1)!.text.trim()) lines.at(-1)!.text += ' · ';
        walk(element);
      }
    }
  };
  walk(new DOMParser().parseFromString(content, 'text/html').body);
  return lines.map(line => ({ ...line, text: line.text.trim() })).filter(line => line.text);
}

export function excerptOf(content: string, kind: 'md' | 'html'): Excerpt {
  const lines = kind === 'md' ? markdownLines(content) : pageLines(content);
  const start = lines.findIndex(line => line.heading && STATUS.test(plain(line.heading.title)));
  let shown: Line[];
  if (start >= 0) {
    const { level } = lines[start].heading!, end = lines.findIndex((line, i) => i > start && line.heading && line.heading.level <= level);
    shown = lines.slice(start + 1, end < 0 ? undefined : end);
  } else {
    // The title is above it already
    const title = lines.findIndex(line => line.text.trim()), first = lines[title]?.heading?.level === 1 ? title + 1 : Math.max(title, 0);
    let count = 0;
    shown = lines.slice(first).filter(line => count < FIRST_LINES && (count += line.text.trim() ? 1 : 0, true));
  }
  let text = shown.map(line => line.text).join('\n').trim();
  if (text.length > MAX_TEXT) text = text.slice(0, Math.max(text.lastIndexOf('\n', MAX_TEXT), MAX_TEXT / 2));
  return { kind: kind === 'md' ? 'markdown' : 'text', text, section: start >= 0 };
}
