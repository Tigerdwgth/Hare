// 首个终端不该等到点开会话才开始下载终端分块（xterm 在里面，下载 + 解析是首个终端的大头）。
// 主界面模块一加载：上次有开着的终端就立刻拉终端分块，没有就等会话列表到了、浏览器空闲时再拉。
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

const listArrives = async () => (await import('../src/lazy-chunk.js')).sessionListArrived();
const tab = JSON.stringify([{ machineId: 'workbox', sessionId: 'main', cwd: '/w', command: ['bash'] }]);

// resting：除了终端，还有几块也等空闲（桌面的右键菜单、设置、新建对话框、分隔条和拖会话的落点，手机的底部面板、开发机负载、新建对话框和新建面板）
describe.each([
  ['desktop', '../src/Dashboard.jsx', 'openTerminals', 4],
  ['mobile', '../src/mobile/MobileShell.jsx', 'mobileOpenTerminals', 4],
])('%s', (name, entry, key, resting) => {
  test('上次有开着的终端：模块一加载就拉终端分块，不等渲染', async () => {
    localStorage.setItem(key, tab);
    await import(/* @vite-ignore */ entry);
    await vi.waitFor(() => expect(loaded).toEqual([name]));
    expect(idle.length).toBe(0);
    await listArrives();
    expect(idle.length).toBe(resting);
  });

  test('没有开着的终端：等会话列表到了、浏览器空闲再拉', async () => {
    await import(/* @vite-ignore */ entry);
    await vi.dynamicImportSettled();
    expect(idle.length).toBe(0);
    await listArrives();
    expect(loaded).toEqual([]);
    expect(idle.length).toBe(resting + 1);
    idle.forEach(run => run());
    await vi.waitFor(() => expect(loaded).toEqual([name]));
  });
});
