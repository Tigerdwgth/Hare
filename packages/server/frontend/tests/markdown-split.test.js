// 分段解析与整篇解析对照：HTML 必须逐字相同（标题序号由整篇统一编，这里不比 id）。
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { documentHtml } from '../src/docs/markdown-html';
import { splitMarkdown } from '../src/docs/markdown-split';

const html = (source) => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm], rehypePlugins: [documentHtml] }, source)).replace(/<link rel="preload"[^>]*>/g, '').replace(/[\r\n]+/g, '\n').trim();
function same(source) {
  const { parts, definitions } = splitMarkdown(source);
  expect(parts.join('')).toBe(source.replace(/\r\n?/g, '\n'));
  const joined = parts.map(part => html(definitions ? `${definitions}\n\n${part}` : part)).filter(Boolean).join('\n');
  if (joined !== html(source)) expect({ source, joined }).toEqual({ source, joined: html(source) });
  return parts.length;
}

test('仓库里的文档分段解析与整篇解析一样，而且确实分开了', () => {
  const root = resolve(import.meta.dirname, '../../../..');
  const files = [root, resolve(root, 'docs')].flatMap(dir => readdirSync(dir)
    .filter(name => name.endsWith('.md') && (dir !== root || name.startsWith('README')))
    .map(name => readFileSync(resolve(dir, name), 'utf8')));
  expect(files.length).toBeGreaterThan(10);
  expect(files.filter(source => same(source) > 3).length).toBeGreaterThan(files.length * 0.8);
}, 120_000);

test.each([
  ['代码块里的 # 不是标题', '# A\n\n```sh\n\n# comment\n\n# more\n```\n\n# B\n'],
  ['长围栏里套短围栏', '# A\n\n````md\n```\n\n# x\n\n```\n\n# y\n````\n\n# B\n'],
  ['波浪线围栏、带说明的不算收尾', '~~~\n\n# a\n\n~~~ js\n\n# b\n\n~~~\n\n# C\n'],
  ['没合上的围栏一直到文末', '# A\n\n```\n\n# x\n\n# y\n'],
  ['列表里没合上的围栏被标题结束', '- a\n\n  ```\n  x\n\n# B\n\n```\n\n# c\n\n```\n\n# D\n'],
  ['列表里的围栏收尾缩进更少', '1. foo\n    ```\n    code\n   ```\n\n# B\n\n```\n\n# c\n```\n\n# D\n'],
  ['HTML 注释里的标题', '# A\n\n<!--\n\n# hidden\n\n-->\n\n# B\n'],
  ['pre 与 script', '<pre>\n\n# a\n\n</pre>\n\n# B\n\n<script>\n\n# c\n\n</script>\n\n# D\n'],
  ['details 里夹着围栏', '<details>\n```js\n\n# foo\n```\n\n# bar\n\n```\n\n# baz\n'],
  ['引用和表格后面的标题', '> q\n\n# A\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n# B\n'],
  ['跨段的链接定义', '# A\n\n[one][x] ![i][y]\n\n# B\n\n[x]: /u "t"\n[y]: <img.png>\n\n# C\n\n[two][X]\n'],
  ['重复的定义以先出现的为准', '# A\n\n[x]: /first\n\n# B\n\n[x]\n\n[x]: /second\n\n# C\n\n[x]\n'],
  ['标题折行的定义、多行名字', '# A\n\n[x]\n\n# B\n\n[x]: /u\n"title"\n\n# C\n\n[a\nb]: /z\n\n# D\n\n[a b]\n'],
  ['段落里长得像定义的一行', '# A\n\ntext\n[x]: /u\n\n# B\n\n[x]\n'],
  ['写在引用和列表里的定义', '# A\n\n[x] [y]\n\n# B\n\n> [x]: /u\n\n- [y]: /v\n'],
  ['脚注', '# A\n\nnote[^1]\n\n# B\n\n[^1]: text\n\n# C\n\nagain[^1]\n'],
  ['缩进代码、下划线式标题', '# A\n\n    # code\n\n    # more\n\nTitle\n===\n\n# B\n'],
  ['停止切分之后才出现的定义', '# A\n\n[x]\n\n# B\n\n- a\n\n  ```\n  x\n\n# C\n\n[x]: /u\n'],
  ['details 里有标题', '# A\n\n<details>\n<summary>more</summary>\n\n# inside\n\ntext\n\n</details>\n\n# B\n'],
  ['居中的一段、行内标签、图', '<p align="center">\n  <img src="a.png"\n  width="3">\n</p>\n\n# A\n\na <kbd>b</kbd> `<div>` c<br>\n\n# B\n'],
  ['没合上的 div、多出来的结束标签', '</div>\n\n# A\n\n<div>\n\n# B\n\n# C\n'],
  ['标签写了一半', '# A\n\n<div\n\n# B\n\n>\n\n# C\n'],
  ['CRLF', '# A\r\n\r\n```\r\n\r\n# x\r\n```\r\n\r\n# B\r\n'],
  ['空文档', ''],
])('%s', (_, source) => { same(source); });

test('很长又没有标题的正文也会切开，有序列表不会被切断', () => {
  const list = Array.from({ length: 300 }, (_, i) => `${i + 1}. item ${i}\n`).join('\n');
  expect(same(list + '\n' + 'A plain paragraph that goes on for a while.\n\n'.repeat(400))).toBeGreaterThan(2);
});

test('随机拼接的片段分段与整篇一致', () => {
  const lines = ['# H', '## H2', '', '', '', '```', '```js', '~~~', '   ```', '  ```', '    ```', '- item', '- ```', '1. one', '  indented', '    code', '> quote', '> ```',
    '<div>', '</div>', '<details>', '</details>', '<b>x', 'x</b>', '`<div>`', 'List<Row> x', '<p align="center">', '</p>', '<!-- open', '-->', '  <!-- x', '<pre>', '</pre>', '[x]: /u', '  [y]: /v', '[x] and [y]', 'text', 'Text `a', '===', '---', '| a | b |', '|---|---|', '#not', '"title"', '<?php', '?>'];
  let seed = 42;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 6000; i++) same(Array.from({ length: 3 + random(16) }, () => lines[random(lines.length)]).join('\n'));
}, 120_000);
