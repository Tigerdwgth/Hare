// 从终端里复制多行代码 / 命令：把因为屏幕窄被折开的行拼回去，去掉程序加的缩进，粘贴即可执行。
//
// 屏幕上的换行有三种来源，只有第三种该留：
//  1. 终端自己折的（isWrapped）。zmx 恢复历史时（刷新页面、重连）会把它变成真换行，标记就丢了，
//     特征是上一行写满到最后一列、下一行顶格；
//  2. Claude Code、Codex 自己按屏宽折的：在空格处断开（那个空格没了），续行回到左边距；
//     比一整行还长的词从中间硬切，不丢字符。xterm 看到的是真换行；
//  3. 原文里的换行。
// 2 和 3 靠一条区分：下一行的第一个词放得进上一行剩下的位置，那就不是折出来的。
// 顶格的行（ls、日志这类程序直接打印的）不按 2 处理。
//
// selectionText   普通复制（拖选、⌘C / Ctrl+C、复制按钮）：只还原上面这些，别的换行一律保留。
// selectionAsCommand  「复制命令」：另外把 && / | / \ / 引号跨行的几行并成一行，并从选中处向外扩到整条命令。

/** 向选区上下最多扩展多少行（防止一整屏都被当成一条命令）。 */
export const MAX_EXPAND_ROWS = 40;
/** 引号没闭合时，最多往后看几行找闭合处；找不到就不拼（散文里的撇号不该把整页拼起来）。 */
const MAX_QUOTE_SPAN_ROWS = 6;

// 一行以这些结尾，shell 语法上必然还没完：续行符、管道、&&、||、重定向。
// 管道/重定向要求前面是空白，免得把 `<div>` 之类当成重定向。
const TAIL_OPERATOR = /(?:\\|(?:^|\s)(?:\|\||\||&&|>>|>|<))$/;
// 一行以这些开头，必然是上一行的延续。单个 `|` 另判（见 startsWithOperator）。
const HEAD_OPERATOR = /^(?:&&|\|\||>>)(?:\s|$)/;
const HEAD_PIPE = /^\|(?!\|)\s/;

/**
 * @typedef {object} RowInfo
 * @property {string}  text    这一行的原文：只去掉「从没写过」的空单元格，**写过的空格保留**
 *                          （软换行拼接要保留恰好落在行尾的那个空格）
 * @property {boolean} wrapped xterm 的 isWrapped：终端确认这一行是上一行的软换行续行
 * @property {number} [end]   最后一个非空字符之后的列（宽字符占两列）；没给就不判断是不是折出来的
 * @property {number} [head]  第一个词占几列
 * @property {number} [tail]  最后一个词占几列
 * @property {boolean} [wideHead] 第一个字是宽字符
 */

const isBlank = (s) => s.trim() === '';
const indentOf = (s) => s.length - s.trimStart().length;

/**
 * 扫描 text，返回扫完时仍未闭合的引号（`'` / `"`），没有则 null。
 * shell 规则：单引号内没有转义；双引号内与引号外 `\` 转义下一个字符。
 */
function openQuoteAfter(text, quote = null) {
  let q = quote;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q === "'") {
      if (ch === "'") q = null;
    } else if (ch === '\\') {
      i++;
    } else if (q === '"') {
      if (ch === '"') q = null;
    } else if (ch === "'" || ch === '"') {
      q = ch;
    }
  }
  return q;
}

/** 行 prev 之后接 cur，在语法上是否「必然未完」：尾部运算符 / 头部运算符。 */
function operatorBridges(prev, cur) {
  if (isBlank(cur.text)) return false;
  const prevText = prev.text.trimEnd();
  const curText = cur.text.trimStart();
  // markdown 表格行（`| a | b |`）首尾都是 `|`，但不是管道命令
  const isTableRow = prevText.trimStart().startsWith('|');
  if (!isTableRow && TAIL_OPERATOR.test(prevText)) return true;
  if (HEAD_OPERATOR.test(curText)) return true;
  return HEAD_PIPE.test(curText) && !isTableRow;
}

/** 边框和表格行：这种行的换行是版式的一部分。行尾单独一个 | 是管道，不算。 */
const FRAME = /^\s*[\u2500-\u257f\u23bf|]|[\u2500-\u257f]\s*$/;
/** 写了续行符、here-doc 开头的行，后面必然是原文里的换行。 */
const ENDS_LINE = /\\$|<<-?\s*(["']?)\w+\1$/;
/** 后面还没完：开括号、逗号、运算符、语法上还差东西的词、一串赋值（A=1 B=2 …、train.py lr=1 …）。 */
const OPEN_END = /(?:[([{,=+]|\||&&|\s-|(?:^|\s)(?:for|in|do|then|else|and|or|env|nohup|sudo|exec)|\s-{0,2}[\w.]+=\S+)$/;
/** 选项后面跟着的 A=1 是它的值（docker run -e A=1），不是新的赋值语句。 */
const OPTION_END = /\s--?[\w-]+$/, ASSIGNMENT = /^[A-Za-z_]\w*=/;
/** Codex 还会在这些字符后面断开，不丢字符：路径、网址、连字符、中文。 */
const BREAKS_INSIDE = /[^\s]\/$|\w-$|\w:$|[\u2e80-\u9fff\uff00-\uffef]$/;
/** 一看就是另起一句：注释、赋值、常见语句和命令的开头。 */
const NEW_STATEMENT = new RegExp(String.raw`^(?:#|//|\$ |<\w|[)\]}]+[;,]?$|[A-Za-z_]\w*=|\$\w+ ?=|[A-Z][a-z]+-[A-Z]\w+\s|(?:${[
  'import from export const let var def class return if elif else for while do done fi case esac function async await print try except with raise',
  'cd ls ssh scp rsync sudo git gh npm npx node pnpm yarn uv pip pip3 conda python python3 bash sh zsh source eval exec echo printf cat tee sed awk grep find',
  'mkdir rm cp mv ln chmod chown touch curl wget tar unzip docker kubectl systemctl journalctl launchctl brew apt apt-get make cmake cargo go tmux zmx kill sleep test set unset',
].join(' ').replaceAll(' ', '|')})(?=[\s;(:{]|$))`);

/**
 * 相邻两行是不是同一行被屏宽折开的（见文件头 1、2）。
 * @param {RowInfo} start 这条逻辑行的第一行
 * @param {number} margin 这一段的左边距：折出来的续行都回到这里
 * @returns {null|'soft'|'space'|'glue'}
 */
function wrapEdge(prev, cur, start, margin, { cols, codex }) {
  if (isBlank(cur.text) || isBlank(prev.text)) return null;
  if (cur.wrapped) return 'soft';
  if (cur.end === undefined || FRAME.test(prev.text) || FRAME.test(cur.text)) return null;
  const room = cols - prev.end, indent = indentOf(cur.text);
  // 宽字符放不进最后一列，会空出一格
  const atEdge = room <= 0 || (room === 1 && cur.wideHead);
  if (!indent) return atEdge || (room === 1 && prev.text.endsWith(' ')) ? 'soft' : null;
  if (indent !== (codex ? indentOf(start.text) : margin) || cur.head < room) return null;
  if (atEdge && prev.tail + cur.head > cols - indent) return 'glue';
  const before = prev.text.trim(), after = cur.text.trim();
  if (ENDS_LINE.test(before)) return null;
  // 刚好写到边上的整句和折出来的行长得一样，只能看下一行像不像另起一句
  if (!OPEN_END.test(before) && !(OPTION_END.test(before) && ASSIGNMENT.test(after)) && !openQuoteAfter(start.logical)
    && (NEW_STATEMENT.test(after) || after.split(/\s/, 1)[0] === start.text.trim().split(/\s/, 1)[0])) return null;
  return codex && BREAKS_INSIDE.test(before) ? 'glue' : 'space';
}

/** @typedef {{ cols?: number, codex?: boolean }} Screen 终端宽度；是不是 Codex 的画面（它的续行保留原来的缩进） */

/** 逐对判断哪些换行是屏宽折出来的。 */
export function wrapEdges(rows, screen = {}) {
  const edges = [];
  // 空行隔开的每一段，左边距是段里最小的缩进
  const margins = [];
  for (let a = 0, b; a < rows.length; a = b + 1) {
    for (b = a; b < rows.length && !isBlank(rows[b].text); b++);
    const margin = Math.min(...rows.slice(a, b).map((row) => indentOf(row.text)));
    for (let i = a; i < b; i++) margins[i] = margin;
  }
  let start = { text: rows[0].text, logical: rows[0].text };
  for (let i = 0; i + 1 < rows.length; i++) {
    const { text } = rows[i + 1];
    edges[i] = wrapEdge(rows[i], rows[i + 1], start, margins[i], screen);
    if (edges[i]) start.logical += text;
    else start = { text, logical: text };
  }
  return edges;
}

/**
 * 逐对判断相邻两行之间是否应当拼接。
 * @param {RowInfo[]} rows
 * @param {Screen} [screen]
 * @returns {Array<null|'soft'|'space'|'glue'>} edges[i] 描述 rows[i] → rows[i+1]：
 *   'soft'  软换行，原样首尾相接（折行处本来没有字符）；
 *   'space' 硬换行，折行吃掉了一个空格，拼回时补一个空格；
 *   'glue'  一个词从中间被切开，去掉缩进直接相接；
 *   null    不拼，保留换行。
 */
export function continuationEdges(rows, screen) {
  const edges = wrapEdges(rows, screen);
  edges.forEach((edge, i) => { if (!edge && !isBlank(rows[i].text) && operatorBridges(rows[i], rows[i + 1])) edges[i] = 'space'; });

  // 引号没闭合的行：ink 在词边界折行，把一个空格换成了换行。只有往后几行内能把引号闭合才拼。
  for (let i = 0; i + 1 < rows.length; i++) {
    let q = openQuoteAfter(rows[i].text);
    if (!q) continue;
    let closedAt = -1;
    for (let j = i + 1; j < rows.length && j <= i + MAX_QUOTE_SPAN_ROWS; j++) {
      if (isBlank(rows[j].text)) break;
      q = openQuoteAfter(rows[j].text, q);
      if (!q) { closedAt = j; break; }
    }
    for (let k = i; k < closedAt; k++) edges[k] ||= 'space';
  }
  return edges;
}

/** 'space' 拼接：去掉续行符，上一行去尾空白，下一行去缩进，中间一个空格。 */
function spaceJoin(prevText, curText) {
  const head = prevText.replace(/\s+$/, '').replace(/\\$/, '').replace(/\s+$/, '');
  return `${head} ${curText.trimStart()}`;
}

/**
 * 把若干行拼成可直接执行的文本：折行拼回一行，去掉公共缩进，其余换行保留。
 * 空行是分隔：不会跨空行拼接，也会去掉首尾空行。
 * @param {RowInfo[]} rows
 * @param {Screen} [screen]
 * @param {Array<null|'soft'|'space'|'glue'>} [edges] 每两行之间怎么接
 * @returns {string}
 */
export function joinCommandRows(rows, screen, edges = continuationEdges(rows, screen)) {
  /** @type {{indent:number, text:string}[]} */
  const lines = [];
  rows.forEach((row, i) => {
    if (i > 0 && edges[i - 1]) {
      const last = lines[lines.length - 1];
      last.text = edges[i - 1] === 'soft'
        ? last.text + row.text
        : edges[i - 1] === 'glue' ? last.text.trimEnd() + row.text.trimStart() : spaceJoin(last.text, row.text);
    } else {
      lines.push({ indent: indentOf(row.text), text: row.text.trimStart() });
    }
  });

  while (lines.length && isBlank(lines[0].text)) lines.shift();
  while (lines.length && isBlank(lines[lines.length - 1].text)) lines.pop();
  const common = Math.min(...lines.filter((l) => !isBlank(l.text)).map((l) => l.indent));
  return lines
    .map((l) => (isBlank(l.text) ? '' : ' '.repeat(l.indent - common) + l.text.trimEnd()))
    .join('\n');
}

/**
 * 把 [a, b] 这段行向上下扩到完整的逻辑命令。
 * @param {RowInfo[]} rows 一个窗口内的全部行
 * @param {number} a 起始行（窗口内下标）
 * @param {number} b 结束行
 * @param {{up:boolean, down:boolean}} can 选区边界行是否允许向外扩
 * @returns {[number, number]}
 */
export function expandToCommand(rows, a, b, can = { up: true, down: true }, screen) {
  const edges = continuationEdges(rows, screen);
  let top = a;
  let bottom = b;
  // 选区内部不管有没有边，都算在内；只看选区外沿能不能继续往外连
  while (can.up && top > 0 && top > a - MAX_EXPAND_ROWS && edges[top - 1]) top--;
  while (can.down && bottom < rows.length - 1 && bottom < b + MAX_EXPAND_ROWS && edges[bottom]) bottom++;
  return [top, bottom];
}

// ── xterm 适配层 ──

const screenOf = (term, harness) => ({ cols: term.cols, codex: harness === 'codex' });

/**
 * 读 buffer 第 y 行 [from, to) 列的行描述。
 * @param {import('@xterm/xterm').IBuffer} buffer
 * @param {number} y
 * @param {number} [from]
 * @param {number} [to]
 * @returns {RowInfo}
 */
export function readRow(buffer, y, from = 0, to = undefined) {
  const line = buffer.getLine(y);
  const text = line.translateToString(true, from, to);
  const row = { text, wrapped: line.isWrapped };
  if (isBlank(text)) return row;
  // 逐格量：宽字符占两列，不能拿字符数当列数
  const blank = (x) => { const cell = line.getCell(x); return cell.getWidth() > 0 && !cell.getChars().trim(); };
  let first = from, end = to ?? line.length;
  while (blank(first)) first++;
  while (blank(end - 1)) end--;
  let head = first, tail = end;
  while (head < end && !blank(head)) head++;
  while (tail > first && !blank(tail - 1)) tail--;
  return Object.assign(row, { end, head: head - first, tail: end - tail, wideHead: line.getCell(first).getWidth() === 2 });
}

/** 按「列」（不是字符下标，宽字符占两列）截取第 y 行。 */
const sliceRow = (buffer, y, from, to) => buffer.getLine(y).translateToString(true, from, to);

/** 按住 Option / Alt 拖出来的矩形选区：每行只取中间几列，没有折行可言。 */
const isColumnSelection = (term) => term._core?._selectionService?._activeSelectionMode === 3;

/**
 * 当前选区的文本，被屏宽折开的行拼回去、去掉公共缩进；没有选区返回空串。
 * @param {import('@xterm/xterm').Terminal} term
 * @param {string} [harness] 会话里跑的工具
 * @returns {string}
 */
export function selectionText(term, harness) {
  const pos = term.getSelectionPosition();
  if (!pos) return '';
  if (pos.start.y === pos.end.y || isColumnSelection(term)) return term.getSelection();
  const buffer = term.buffer.active;
  const rows = [];
  for (let y = pos.start.y; y <= pos.end.y; y++) {
    // 从缩进之后开始拖的（多半是这样），首行按整行算，才知道它原来缩进多少
    const from = y === pos.start.y && !isBlank(sliceRow(buffer, y, 0, pos.start.x)) ? pos.start.x : 0;
    rows.push(readRow(buffer, y, from, y === pos.end.y ? pos.end.x : undefined));
  }
  return joinCommandRows(rows, null, wrapEdges(rows, screenOf(term, harness)));
}

/**
 * 以当前 xterm 选区为种子，取出「完整命令」文本；没有选区返回空串。
 * 选区的首/尾行如果被切掉的部分只有空白（缩进、行尾填充），视为整行选中，允许向外扩；
 * 切掉了实质内容就按用户划的范围来，不扩。
 * @param {import('@xterm/xterm').Terminal} term
 * @param {string} [harness] 会话里跑的工具
 * @returns {string}
 */
export function selectionAsCommand(term, harness) {
  const pos = term.getSelectionPosition();
  if (!pos) return '';
  const buffer = term.buffer.active;
  const cols = term.cols;
  const screen = screenOf(term, harness);
  const y1 = pos.start.y;
  const y2 = pos.end.y;
  const x1 = pos.start.x;
  // end.x 是独占的列；选区在行尾时它等于 cols
  const x2 = pos.end.x;

  const w0 = Math.max(0, y1 - MAX_EXPAND_ROWS);
  const w1 = Math.min(buffer.length - 1, y2 + MAX_EXPAND_ROWS);
  const rows = [];
  for (let y = w0; y <= w1; y++) rows.push(readRow(buffer, y));

  const a = y1 - w0;
  const b = y2 - w0;
  const topBlankBefore = isBlank(sliceRow(buffer, y1, 0, x1));
  const bottomBlankAfter = isBlank(sliceRow(buffer, y2, x2, cols));

  const [top, bottom] = expandToCommand(rows, a, b, { up: topBlankBefore, down: bottomBlankAfter }, screen);
  const picked = rows.slice(top, bottom + 1);
  // 选区边界行：切掉的只是空白就取整行（上面已允许向外扩），切掉了实质内容就只取用户划的那一段
  const from = topBlankBefore ? 0 : x1;
  const to = bottomBlankAfter ? undefined : x2;
  if (a === b) {
    picked[a - top] = readRow(buffer, y1, from, to);
  } else {
    picked[a - top] = readRow(buffer, y1, from);
    picked[b - top] = readRow(buffer, y2, 0, to);
  }
  return joinCommandRows(picked, screen);
}
