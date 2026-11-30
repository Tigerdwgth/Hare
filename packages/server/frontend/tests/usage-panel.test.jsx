// 用量面板的时间范围。只替换宿主 API：fetch（jsdom 里会真去连网）和时钟。
//
// 2026-11-19 审查发现：「近 N 天」的起始日用 toISOString() 取，那是 UTC 日期；
// 而用量里的 date 是开发机本地的自然日。东八区 0–8 点之间 UTC 还停在前一天，
// 「近 7 天」实际查了 8 天。

import process from 'node:process';
import { test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import UsagePanel from '../src/UsagePanel.jsx';
import { ThemeContext, DARK } from '../src/theme.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let origTz;
let origFetch;
let host;
let root;
let urls;

beforeAll(() => {
  // 东八区：bug 只在本地时区比 UTC 快的地方、且是凌晨时才出现
  origTz = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
});
afterAll(() => {
  if (origTz === undefined) delete process.env.TZ;
  else process.env.TZ = origTz;
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  urls = [];
  origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ totals: {}, byUser: [], byDate: [], byModel: [] }) };
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  globalThis.fetch = origFetch;
  vi.useRealTimers();
});

test('东八区凌晨 1:30：近 30 天 / 近 7 天按本地日期往回数，含今天正好 N 天', async () => {
  vi.setSystemTime(new Date(2026, 10, 19, 1, 30));     // 本地 2026-11-19 01:30（UTC 还是 11-18）
  expect(new Date().getTimezoneOffset()).toBe(-480);  // 时区确实生效了，否则这条测不出东西

  await act(async () => {
    root.render(<ThemeContext.Provider value={DARK}><UsagePanel token="t" isAdmin={false} selfUsername="alice" /></ThemeContext.Provider>);
  });
  const since = () => new URL(urls.at(-1), 'http://x').searchParams.get('since');
  expect(since()).toBe('2026-10-21');                  // 默认近 30 天

  const btn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '近 7 天');
  await act(async () => { btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  expect(since()).toBe('2026-11-13');
});
