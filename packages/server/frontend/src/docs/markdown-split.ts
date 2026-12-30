import { OpenElements } from './markdown-html';

// 把一篇 markdown 按「肯定是新的顶层块开头」的地方切成几段，各段单独解析的结果拼起来和整篇一起解析完全一样。
//
// 为什么切：解析占了打开、刷新长文的大半时间（5000 行约 0.4 秒，页面卡住不动）。切开之后 agent 改了哪一段就只重新解析那一段。
// 只在「空行后面、行首就是标题」的地方切（一段太长时也在行首的普通段落前切）：行首的标题必然结束前面的列表、引用和表格。
// 代码块和多行 HTML 块里的 # 不是标题，要跟着它们的开合走；<details>、<div> 这类还没合上时也不切，不然标题会落到它外面。拿不准开合的写法、跨段的写法（脚注、折行的链接定义）
// 就从那里起不再切：最多是慢一点，不会画错。tests/markdown-split.test.ts 用真实文档和随机拼接的样本对照整篇解析。

/** 一段超过这么多字符还没遇到标题，就在下一个行首段落前切开。 */
const LONG_PART = 6000;

const HEADING = /^#{1,6}(?:[ \t]|$)/;
const PARAGRAPH = /^[\p{L}"(\u201c\uff08]/u;
const FENCE = /^( {0,3})(`{3,}(?!.*`)|~{3,})/;
const HTML_BLOCKS: [open: RegExp, close: RegExp][] = [
  [/^( {0,3})<(?:script|pre|style|textarea)(?:[ \t>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^( {0,3})<!--/, /-->/],
  [/^( {0,3})<\?/, /\?>/],
  [/^( {0,3})<!\[CDATA\[/, /\]\]>/],
  [/^( {0,3})<![a-z]/i, />/],
];
/** 单独一行的链接定义：`[名字]: 地址 "标题"`。 */
const DEFINITION = /^ {0,3}\[(?!\^)[^[\]\\]+\]:[ \t]*(?:<[^<>\\]*>|[^\s<\\]+)(?:[ \t]+(?:"[^"\\]*"|'[^'\\]*'|\([^()\\]*\)))?[ \t]*$/;
/** 像定义、但不是上面那种（脚注、写在列表或引用里的、名字或标题折了行的）。 */
const OTHER_DEFINITION = /^[\s>*+\-\d.)]*\[[^\]]*\]:|^[^[\]]*\]:/;

export interface MarkdownParts {
  parts: string[];
  /** 全文的链接定义，解析每一段之前都要放在它前面。 */
  definitions: string;
}

export function splitMarkdown(source: string): MarkdownParts {
  const text = source.replace(/\r\n?/g, '\n');
  const whole: MarkdownParts = { parts: [text], definitions: '' };
  const parts: string[] = [], definitions: string[] = [];
  let begin = 0;             // 这一段从哪个字符开始
  let at = 0;                // 当前行从哪个字符开始
  let afterBlank = true;
  let afterDefinition = false;
  let htmlRun = false;       // 从上一个空行到这里出现过以 < 开头的行：可能还在 HTML 块里
  const elements = new OpenElements();
  let open: { close: RegExp; indent: number; html?: boolean } | null = null;   // 还没合上的代码块 / HTML 块

  for (const line of text.split('\n')) {
    const start = at;
    at += line.length + 1;
    if (open) {
      if (open.html) elements.add(line);
      if (open.close.test(line)) open = null;
      // 缩进的开头可能写在列表里，行首的内容会把列表连同它一起结束掉
      else if (open.indent && /^\S/.test(line)) break;
      afterBlank = afterDefinition = htmlRun = false;
      continue;
    }
    if (!line.trim()) {
      afterBlank = true;
      afterDefinition = htmlRun = false;
      elements.end();
      continue;
    }
    if (afterBlank && start > begin && !elements.any && (HEADING.test(line) || (start - begin > LONG_PART && PARAGRAPH.test(line)))) {
      parts.push(text.slice(begin, start));
      begin = start;
    }
    const fence = FENCE.exec(line);
    const html = fence ? undefined : HTML_BLOCKS.find(([opening]) => opening.test(line));
    if (fence || html) {
      if (htmlRun) break;
      if (fence) elements.end(); else elements.add(line);
      if (fence) open = { close: new RegExp(`^ {0,3}${fence[2][0]}{${fence[2].length},}[ \\t]*$`), indent: fence[1].length };
      else if (!html![1].test(line)) open = { close: html![1], indent: html![0].exec(line)![1].length, html: true };
    } else if (DEFINITION.test(line) && (afterBlank || afterDefinition)) {
      definitions.push(line);
      afterBlank = false;
      afterDefinition = true;
      continue;
    } else if (OTHER_DEFINITION.test(line) || (afterDefinition && /^\s*["'(]/.test(line))) {
      return whole;
    }
    if (!html) elements.add(line);
    if (/^ {0,3}</.test(line)) htmlRun = true;
    afterBlank = afterDefinition = false;
  }
  // 提前停下时，后面没扫到的部分里也可能有定义
  if (at <= text.length && text.slice(at).split('\n').some(line => DEFINITION.test(line) || OTHER_DEFINITION.test(line))) return whole;
  parts.push(text.slice(begin));
  return { parts, definitions: definitions.join('\n') };
}
