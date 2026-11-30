// markdown 开头的 frontmatter（--- 包起来的那段 YAML）。markdown 解析器不认识它，会把它渲染成一条横线加一行挤在一起的大字；
// 这里把它从正文里摘出来，显示成一小块元数据。只为显示服务：按顶层的「键: 值」切行，不是完整的 YAML 解析。

const OPEN = /^---[ \t]*\r?\n/;
const CLOSE = /\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const TOP_LEVEL_KEY = /^([A-Za-z0-9_][\w .-]*?):(?:[ \t]+(.*))?$/;

function unquote(value) {
  const v = value.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) return v.slice(1, -1);
  return v;
}

/**
 * @param {string} text 整篇 markdown
 * @returns {{ entries: Array<{ key: string, value: string }>, body: string }}
 *   没有 frontmatter 时 entries 为空、body 就是原文。嵌套 / 多行的值原样并进上一个键的 value（带换行）。
 */
export function splitFrontmatter(text) {
  const open = OPEN.exec(text);
  if (!open) return { entries: [], body: text };
  const rest = text.slice(open[0].length);
  // 紧跟着就是结束线（空的 frontmatter）时，结束线前面没有换行可匹配，单独判
  const emptyClose = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(rest);
  const close = emptyClose || CLOSE.exec(rest);
  if (!close) return { entries: [], body: text };
  const block = emptyClose ? '' : rest.slice(0, close.index);
  const body = rest.slice(close.index + close[0].length);

  const entries = [];
  for (const line of block.split(/\r?\n/)) {
    const m = TOP_LEVEL_KEY.exec(line);
    if (m) {
      entries.push({ key: m[1], value: unquote(m[2] || '') });
    } else if (line.trim() && entries.length) {
      const last = entries[entries.length - 1];
      last.value = last.value ? `${last.value}\n${line}` : line;
    } else if (line.trim()) {
      // 第一行就不是「键: 值」：这不是一张键值表，按普通正文处理
      return { entries: [], body: text };
    }
  }
  return { entries, body };
}
