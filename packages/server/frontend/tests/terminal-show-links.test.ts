import { Terminal } from '@xterm/xterm';
import { expect, it } from 'vitest';
import { documentCandidates } from '../src/terminal-show-links';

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
