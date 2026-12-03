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
