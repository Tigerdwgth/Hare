import { Terminal } from '@xterm/xterm';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LatestDocs } from '../src/docs/latest-docs';
import { documentCandidates, useTerminalDocuments } from '../src/terminal-show-links';
import { CELL_HEIGHT, CELL_WIDTH, stubTerminalLayout, write } from './setup-jsdom';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('maps a wrapped relative document and line number to real xterm cells after wide characters', async () => {
  const term = new Terminal({ cols: 12, rows: 5, allowProposedApi: true });
  await new Promise<void>(done => term.write('查看 board/week/report.html:37', done));
  const [link] = documentCandidates(term, 2);
  expect(link.target).toBe('board/week/report.html');
  expect(link.range.start).toEqual({ x: 6, y: 1 });
  expect(link.range.end).toEqual({ x: 6, y: 3 });
  term.dispose();
});

it('keeps quoted spaces and does not interpret ordinary web addresses as files', async () => {
  const term = new Terminal({ cols: 80, rows: 6 });
  await new Promise<void>(done => term.write('open "reports/weekly report.md":7 and https://example.com/demo.html', done));
  expect(documentCandidates(term, 1).map(c => c.target)).toEqual(['reports/weekly report.md']);
  term.dispose();
});

it.each([60, 80])('maps both parts of an ANSI Claude Code hard wrap at %i columns', async cols => {
  const term = new Terminal({ cols, rows: 5 });
  const file = 'reports/training/checkpoints/weekly-validation/comparisons/latest-evaluation/details/summary.html';
  const label = '⏺ Report: ';
  const border = cols === 80 ? ' │' : '';
  const indent = cols === 80 ? '│ >  ' : '  ';
  const split = cols - label.length - border.length;
  const bytes = '\x1b[32m⏺\x1b[0m \x1b[1mReport:\x1b[0m ' + file.slice(0, split) + border
    + '\r\n' + indent + file.slice(split) + ':27';
  await new Promise<void>(done => term.write(new TextEncoder().encode(bytes), done));
  expect(term.buffer.active.getLine(1)!.isWrapped).toBe(false);
  const part = (row: number) => documentCandidates(term, row).find(c => c.target === file);
  expect(part(1)?.range).toEqual({ start: { x: label.length + 1, y: 1 }, end: { x: cols - border.length, y: 1 } });
  expect(part(2)?.range).toEqual({ start: { x: indent.length + 1, y: 2 }, end: { x: indent.length + file.length - split + 3, y: 2 } });
  term.dispose();
});

describe('开发机过一会儿才说这个文件在不在', () => {
  let term: Terminal, root: Root, restoreLayout: () => void, lit: string | null, asked: string[], answer: (path: string | null) => void;
  const client = { probeShow: (_: unknown, target: string) => new Promise(resolve => { asked.push(target); answer = resolve; }) };
  const docs = () => ({ features: ['show/1'], machines: [{ machineId: 'workbox', capabilities: ['show/1'] }], client });
  function Links() {
    const links = useTerminalDocuments({ machineId: 'workbox', sessionId: 'notes' }, () => {});
    useEffect(() => {
      const provider = links.install(term, { hover: (_, text) => { lit = text; }, leave: () => { lit = null; } }, () => true);
      return () => provider.dispose();
    }, []);   // eslint-disable-line react-hooks/exhaustive-deps
    return null;
  }
  const screen = () => term.element!.querySelector('.xterm-screen')!;
  const move = (col: number, row: number) => screen().dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: (col - .5) * CELL_WIDTH, clientY: (row - .5) * CELL_HEIGHT }));
  const say = (path: string | null) => act(async () => { answer(path); });

  beforeEach(async () => {
    lit = null;   // 现在亮着的
    asked = [];
    const host = document.body.appendChild(document.createElement('div'));
    term = new Terminal({ cols: 40, rows: 5 });
    term.open(host);
    restoreLayout = stubTerminalLayout(term, { cols: 40, rows: 5 });
    // jsdom 量不出字有多大，xterm 就不认鼠标在哪一格
    Object.assign((term as unknown as { _core: { _charSizeService: object } })._core._charSizeService, { width: CELL_WIDTH, height: CELL_HEIGHT });
    await write(term, 'read README.md first\r\nand nothing here');
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(LatestDocs.Provider, { value: docs as never }, createElement(Links))));
    move(2, 1);   // 进了这一行，还没到文件名
    expect(asked).toEqual(['README.md']);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    restoreLayout();
    term.dispose();
  });

  it('鼠标已经停在文件名上：说了在就亮，不用再动一下', async () => {
    move(8, 1);
    expect(lit).toBeNull();
    await say('/work/README.md');
    expect(lit).toBe('README.md');
  });
  it('鼠标还停在别的字上：不亮，挪到文件名上才亮', async () => {
    await say('/work/README.md');
    expect(lit).toBeNull();
    move(8, 1);
    expect(lit).toBe('README.md');
  });
  it('没有这个文件：不亮', async () => {
    move(8, 1);
    await say(null);
    expect(lit).toBeNull();
  });
  it('回答到的时候鼠标已经去了别的行：不亮，回来才亮，离开终端就灭', async () => {
    move(8, 1);
    move(8, 2);
    await say('/work/README.md');
    expect(lit).toBeNull();
    move(8, 1);
    expect(lit).toBe('README.md');
    screen().dispatchEvent(new MouseEvent('mouseleave'));
    expect(lit).toBeNull();
  });
  it('回答到的时候鼠标已经离开终端：不亮，回来才亮', async () => {
    move(8, 1);
    screen().dispatchEvent(new MouseEvent('mouseleave'));
    await say('/work/README.md');
    expect(lit).toBeNull();
    move(8, 2);
    move(8, 1);
    expect(lit).toBe('README.md');   // 刚问过的不再问
    expect(asked).toEqual(['README.md']);
  });
  it('同一行还有网址，鼠标从网址上离开以后回答才到：网址不会自己亮起来', async () => {
    const lights: (string | null)[] = [];
    // 网址当场就认得出来，不用问开发机
    term.registerLinkProvider({ provideLinks: (row, done) => done(row === 1 ? [{
      text: 'first', range: { start: { x: 16, y: row }, end: { x: 20, y: row } }, activate() {},
      hover: (_, text) => { lights.push(text); }, leave: () => { lights.push(null); },
    }] : undefined) });
    move(2, 2);
    move(17, 1);
    expect(lights).toEqual(['first']);
    screen().dispatchEvent(new MouseEvent('mouseleave'));
    await say('/work/README.md');
    expect(lights).toEqual(['first', null]);
  });
  it('回答到的时候终端已经关了：什么都不做', async () => {
    move(8, 1);
    term.dispose();
    await say('/work/README.md');
    expect(lit).toBeNull();
  });
});
