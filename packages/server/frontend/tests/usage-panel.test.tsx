import { beforeAll, afterAll, beforeEach, afterEach, test, expect } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import UsagePanel, { localDaysAgo } from '../src/UsagePanel.jsx';
import { UsageTrend, usageColor } from '../src/UsageTrend';
import { ThemeContext, DARK } from '../src/theme.js';
import { chooseLocale } from '../src/i18n';
import { requireServer } from './support/server-source';
const { startTaskRelay } = requireServer('tests/helpers/task-relay.js');
let h: Awaited<ReturnType<typeof startTaskRelay>>;
const realFetch = globalThis.fetch;
let host: HTMLDivElement, root: Root;
const urls: string[] = [];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
beforeAll(async () => {
  h = await startTaskRelay({ users: [['alice','password','admin'],['bob','password']], machines: ['workbox','laptop-a'] });
  // The reporting machine is already on the next calendar day.
  const date = localDaysAgo(0);
  const records = [
    { username:'alice',machineId:'workbox',agent:'claude',model:'opus',date,totalTokens:2e9,costUSD:12.5 },
    { username:'bob',machineId:'laptop-a',agent:'codex',model:'gpt-5',date,totalTokens:3e9,costUSD:30 },
  ];
  for (const record of records) {
    const res = await realFetch(`http://127.0.0.1:${h.port}/api/usage/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-machine-token': h.tokens[record.machineId] },
      body: JSON.stringify({ records: [record] }),
    });
    expect(res.status).toBe(200);
  }
  // Resolve jsdom's relative URLs; authentication, HTTP and storage remain real.
  globalThis.fetch = (url, init) => { urls.push(String(url)); return realFetch(new URL(String(url), `http://127.0.0.1:${h.port}`),init); };
});
afterAll(async () => { globalThis.fetch=realFetch; await h.stop(); });
beforeEach(() => { chooseLocale('en'); host=document.createElement('div');document.body.append(host);root=createRoot(host); });
afterEach(async () => { await act(async()=>root.unmount());host.remove();chooseLocale('zh-CN'); });
async function waitFor(fn:()=>boolean) {
  const end=Date.now()+4000;
  while(!fn()) { if(Date.now()>end) throw new Error(host.textContent || 'UI did not update'); await act(async()=>{await new Promise(r=>setTimeout(r,10));}); }
}
const button=(text:string)=>[...host.querySelectorAll('button')].find(b=>b.textContent===text)!;

test('sparse trend draws only visible daily segments in legend order', async () => {
  const rows = [
    { date: '2026-01-01', key: 'third', costUSD: 3 },
    { date: '2026-01-01', key: 'first', costUSD: 1 },
    { date: '2026-01-03', key: 'second', costUSD: 2 },
    { date: '2026-01-03', key: 'third', costUSD: 0 },
  ];
  await act(async () => root.render(<UsageTrend rows={rows} keys={['first', 'second', 'third']}
    label={key => key} since="2026-01-01" until="2026-01-03" />));
  const bars = [...host.querySelectorAll('rect')];
  expect(host.querySelector('[tabindex]')).toBeNull();   // a month of bars must not be a month of Tab presses
  expect(bars.map(r => r.getAttribute('fill'))).toEqual([usageColor(0), usageColor(2), usageColor(1)]);
  expect(host.querySelectorAll('svg g')).toHaveLength(3);
  expect(host.querySelectorAll('.usage-legend span')).toHaveLength(3);
});
async function click(el:HTMLElement) { expect(el).toBeTruthy();await act(async()=>el.click()); }
async function ready() { await waitFor(()=>!!host.querySelector('.usage-results[aria-busy=false]')); }
async function render(admin=true, token=h.jwts.alice) {
  await act(async()=>root.render(<ThemeContext.Provider value={DARK}><UsagePanel token={token} isAdmin={admin} selfUsername={admin?'alice':'bob'} onlineMachines={[{machineId:'workbox'}]} /></ThemeContext.Provider>));await ready();
}
test('real API: English overview, expanded machine detail, all groupings and multiselect',async()=>{
  await render();
  expect(host.textContent).toContain('USD 42.50');expect(host.textContent).toContain('5.00B tokens');
  expect(host.textContent).toContain('Online');expect(host.textContent).toContain('Offline');expect(host.textContent).not.toMatch(/[一-鿿]/);
  await click(host.querySelector<HTMLButtonElement>('.usage-expand[title="workbox"]')!);
  expect(host.querySelector('.usage-detail')!.textContent).toContain('opus');
  expect(host.querySelector('.usage-detail')!.textContent).toContain('Claude Code');
  expect(host.querySelectorAll('.usage-trend svg').length).toBe(2);
  for(const name of ['By user','By harness','By model','By machine']) { await click(button(name));await ready();expect(button(name).getAttribute('aria-pressed')).toBe('true'); }
  await click(host.querySelector<HTMLInputElement>('.usage-filter input')!);await ready();
  expect(host.querySelectorAll('.usage-row').length).toBe(1);expect(new URL(urls.at(-1)!, 'http://localhost').searchParams.getAll('machineId')).toHaveLength(1);
  await click(host.querySelectorAll<HTMLInputElement>('.usage-filter input')[1]);await ready();expect(host.querySelectorAll('.usage-row').length).toBe(2);
  await click(button('Everyone'));await ready();expect(host.textContent).toContain('USD 12.50');expect(host.textContent).not.toContain('USD 42.50');
  await act(async()=>chooseLocale('zh-CN'));expect(host.textContent).toContain('按开发机');expect(host.textContent).toContain('仅我');
});
test('a filter change keeps the previous result, its labels and the machine list until the new one arrives', async () => {
  await render();
  const answer = globalThis.fetch;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = async (url, init) => { await held; return answer(url, init); };
  try {
    const first = host.querySelector<HTMLInputElement>('.usage-filter input')!;
    first.focus();
    await click(first);
    expect(host.querySelector('.usage-results')!.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(first);
    expect(first.checked).toBe(true);
    await click(host.querySelectorAll<HTMLInputElement>('.usage-filter input')[1]);
    await click(button('By harness'));
    expect(button('By harness').getAttribute('aria-pressed')).toBe('true');
    const rows = () => [...host.querySelectorAll('.usage-row-name')].map(row => row.textContent);
    expect(rows()).toEqual([expect.stringContaining('laptop-a'), expect.stringContaining('workbox')]);
    release();
    await ready();
    expect(rows()).toEqual(['Codex', 'Claude Code']);
    expect(document.activeElement).not.toBe(document.body);
  } finally { globalThis.fetch = answer; }
});
test('ordinary-user scope, date presets/custom, empty state and visible real authentication error',async()=>{
  await render(false,h.jwts.bob);expect(button('Everyone')).toBeUndefined();expect(host.textContent).toContain('USD 30.00');expect(host.textContent).not.toContain('workbox');
  for (const [name, days] of [['Today', 1], ['Last 7 days', 7], ['Last 30 days', 30]] as const) {
    await click(button(name)); await ready();
    expect(host.querySelector('.usage-chart rect')?.getAttribute('aria-label')).toContain(localDaysAgo(0));
    expect(host.querySelectorAll('.usage-chart svg g')).toHaveLength(days);
    await click(host.querySelector<HTMLButtonElement>('.usage-expand')!);
    expect(host.querySelectorAll('.usage-detail svg g')).toHaveLength(days);
    await click(host.querySelector<HTMLButtonElement>('.usage-expand')!);
  }
  await click(button('All time'));await ready();
  const allTime = new URL(urls.at(-1)!, 'http://localhost').searchParams; expect(allTime.has('since')).toBe(false); expect(allTime.has('until')).toBe(false);
  await click(button('Custom'));await ready();
  const dates=host.querySelectorAll<HTMLInputElement>('input[type=date]');
  await act(async()=>{for(const el of dates){Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(el,'2020-01-01');el.dispatchEvent(new Event('input',{bubbles:true}));}});
  await ready();expect(host.querySelector('code')!.textContent).toBe('hare --usage-report');
  await act(async()=>root.render(<UsagePanel token="invalid" isAdmin={false} selfUsername="bob" />));
  await waitFor(()=>!!host.querySelector('.form-error[role=alert]'));expect(host.textContent).toContain('Could not load usage');expect(host.querySelector('.usage-overview')).toBeNull();
});
