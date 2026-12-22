// 首个终端不该等到点开会话才开始下载终端分块（xterm 在里面，下载 + 解析是首个终端的大头）。
// 主界面模块一加载：上次有开着的终端就立刻拉终端分块，没有就等浏览器空闲时再拉。
// 被测的是真实的 Dashboard / MobileShell 模块；vi.doMock 只给终端模块套一层，记下它什么时候被加载。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

let loaded;
let idle;
beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  loaded = [];
  idle = [];
  // 宿主 API：把「浏览器空闲」交给用例决定什么时候到
  window.requestIdleCallback = (cb) => { idle.push(cb); return idle.length; };
  for (const [path, name] of [['../src/TerminalPanel.jsx', 'desktop'], ['../src/mobile/MobileTerminal.jsx', 'mobile']]) {
    vi.doMock(path, async (load) => { loaded.push(name); return load(); });
  }
});
afterEach(async () => {
  await vi.dynamicImportSettled();
  delete window.requestIdleCallback;
  vi.doUnmock('../src/TerminalPanel.jsx');
  vi.doUnmock('../src/mobile/MobileTerminal.jsx');
});

const tab = JSON.stringify([{ machineId: 'workbox', sessionId: 'main', cwd: '/w', command: ['bash'] }]);

describe.each([
  ['desktop', '../src/Dashboard.jsx', 'openTerminals'],
  ['mobile', '../src/mobile/MobileShell.jsx', 'mobileOpenTerminals'],
])('%s', (name, entry, key) => {
  test('上次有开着的终端：模块一加载就拉终端分块，不等渲染', async () => {
    localStorage.setItem(key, tab);
    await import(/* @vite-ignore */ entry);
    await vi.waitFor(() => expect(loaded).toEqual([name]));
    expect(idle).toEqual([]);
  });

  test('没有开着的终端：等浏览器空闲再拉', async () => {
    await import(/* @vite-ignore */ entry);
    await vi.dynamicImportSettled();
    expect(loaded).toEqual([]);
    expect(idle).toHaveLength(1);
    idle[0]();
    await vi.waitFor(() => expect(loaded).toEqual([name]));
  });
});
