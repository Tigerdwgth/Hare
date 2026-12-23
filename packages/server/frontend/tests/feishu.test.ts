import { expect, test } from 'vitest';
import { diffLines } from '../src/feishu-client';
test('Feishu conflict diff preserves both texts while aligning additions and removals', () => {
  for (const [local, remote] of [['a\nb\nc', 'a\nnew\nb\nc'], ['a\nold\nc', 'a\nc'], ['# Title\n\nLocal', '# Title\n\nRemote'], ['', 'new']]) {
    const rows = diffLines(local, remote);
    expect(rows.filter(r => r.local !== null).map(r => r.local).join('\n')).toBe(local);
    expect(rows.filter(r => r.remote !== null).map(r => r.remote).join('\n')).toBe(remote);
    expect(rows.some(r => r.changed)).toBe(true);
    for (const row of rows.filter(r => !r.changed)) expect(row.local).toBe(row.remote);
  }
  expect(diffLines('same\ntext', 'same\ntext').every(r => !r.changed)).toBe(true);
});
test('Feishu conflict diff aligns long unrelated documents without scanning every suffix', () => {
  const lines = 24000;
  const local = Array.from({ length: lines }, (_, i) => `local line ${i}`).join('\n');
  const remote = local.replaceAll('local', 'remote');
  const start = performance.now();
  const result = diffLines(local, remote);
  const elapsed = performance.now() - start;
  expect(result).toHaveLength(lines);
  expect(result.every(row => row.changed)).toBe(true);
  expect(elapsed).toBeLessThan(1500);
});
