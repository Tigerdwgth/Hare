// Regression: usage days are local calendar days, including before UTC midnight.
import process from 'node:process';
import { test, expect, vi } from 'vitest';
import { localDaysAgo } from '../src/UsagePanel.jsx';
test('East Asian midnight: 30 / 7 day ranges include exactly N local dates', () => {
  const tz = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 10, 19, 1, 30));
    expect(new Date().getTimezoneOffset()).toBe(-480);
    expect(localDaysAgo(30)).toBe('2026-10-21');
    expect(localDaysAgo(7)).toBe('2026-11-13');
  } finally {
    if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
    vi.useRealTimers();
  }
});
