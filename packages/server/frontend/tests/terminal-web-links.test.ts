import { Terminal } from '@xterm/xterm';
import { expect, it } from 'vitest';
import { printedLinks, webLinkAt } from '../src/terminal-web-links';

async function screen(rows: string[], cols = 60) {
  const term = new Terminal({ cols, rows: 24, allowProposedApi: true });
  term.open(document.createElement('div'));
  await new Promise<void>(done => term.write(rows.join('\r\n'), done));
  return term;
}
const LONG = 'https://example.com/reports/2026/12/weekly-validation/comparisons/latest/summary?run=42&view=full';

it('程序把长网址切成两行：两行点开的都是完整地址', async () => {
  const term = await screen(['  ' + LONG.slice(0, 58), '  ' + LONG.slice(58) + ' 看这里']);
  expect(webLinkAt(term, 10, 1)).toBe(LONG);
  expect(webLinkAt(term, 5, 2)).toBe(LONG);
  expect(webLinkAt(term, 58, 2)).toBe(null);
});

it('终端自己折的、恢复历史后丢了标记的，也接得起来', async () => {
  expect(webLinkAt(await screen([LONG]), 3, 2)).toBe(LONG);
  expect(webLinkAt(await screen([LONG.slice(0, 60), LONG.slice(60)]), 3, 2)).toBe(LONG);
});

it('跨三行', async () => {
  const url = LONG + '&trace=' + 'a1b2c3d4'.repeat(8);
  const term = await screen(['  ' + url.slice(0, 58), '  ' + url.slice(58, 116), '  ' + url.slice(116)]);
  for (const row of [1, 2, 3]) expect(webLinkAt(term, 4, row)).toBe(url);
});

it('网址没写到边上、下一行是另一句话：不接', async () => {
  const url = 'https://example.com/' + 'a'.repeat(37);
  const term = await screen(['  ' + url, '  Then run the tests']);
  expect(webLinkAt(term, 5, 1)).toBe(url);
  expect(webLinkAt(term, 5, 2)).toBe(null);
});

it('中文标点、句号、markdown 星号和多出来的括号不算网址', async () => {
  const term = await screen(['见 https://example.com/a，或 (https://example.com/b_(1)). **https://example.com/c**'], 100);
  expect(printedLinks(term, 1).map(l => l.text)).toEqual(['https://example.com/a', 'https://example.com/b_(1)', 'https://example.com/c']);
});

it('程序自带的超链接：文字不是网址也认，手机上点按用的是同一个判断', async () => {
  const term = await screen(['看 \x1b]8;;https://example.com/r\x1b\\报告\x1b]8;;\x1b\\ 吧']);
  expect(webLinkAt(term, 4, 1)).toBe('https://example.com/r');
  expect(webLinkAt(term, 1, 1)).toBe(null);
});
