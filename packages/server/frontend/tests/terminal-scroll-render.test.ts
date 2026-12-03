import { expect, test } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { openTerminal } from '../src/terminal-io';

async function painted() {
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

test('empty selection refresh retains rendered cells, while selecting and clearing update the viewport', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const term = new Terminal({ cols: 40, rows: 5 });
  try {
    openTerminal(term, host);
    await new Promise<void>(resolve => term.write('review 已完成', resolve));
    await painted();
    const row = host.querySelector('.xterm-rows > div')!;
    expect(row.textContent).toContain('review 已完成');
    const cells = row.firstChild;
    term.clearSelection();
    await painted();
    expect(row.firstChild === cells).toBe(true);
    term.select(0, 0, 6);
    await painted();
    expect(term.getSelection()).toBe('review');
    expect(host.querySelector('.xterm-selection div')).toBeTruthy();
    term.select(7, 0, 6);
    await painted();
    expect(term.getSelection()).toBe('已完成');
    term.clearSelection();
    await painted();
    expect(host.querySelector('.xterm-selection div')).toBeNull();
    expect(row.textContent).toContain('review 已完成');
    term.resize(41, 6);
    expect(host.querySelector('.xterm-selection div')).toBeNull();
    await new Promise<void>(resolve => term.write('\r\n'.repeat(12), resolve));
    term.scrollToTop();
    await painted();
    expect(term.hasSelection()).toBe(false);
    expect(host.querySelector('.xterm-selection div')).toBeNull();
  } finally {
    term.dispose();
    host.remove();
  }
});
