// 桌面版「会话认得准」的端到端回归：App → Dashboard → SessionTabs / FileBrowser / TerminalPanel
// 全是真组件，事件真派发。替身只有宿主 API：WebSocket 构造器（jsdom 的会真去连网）、
// fetch、window.confirm，以及 getComputedStyle 的百分比尺寸（jsdom 没有布局，见下）。
//
// 锁住 2026-11-06 复现的几类错配：
//  · sessionId 就是会话名，两台机器上重名很常见 —— 只按 sessionId 认会话，输入会发去另一台机器；
//  · 改名后标签不跟着换，重连时按旧名 open_terminal，开发机会新建一个同名幽灵会话；
//  · file_content / dir_entries 不核对是不是本页请求的那台机器、那个路径；
//  · 机器下线后它的会话一直挂在列表里；

import { describe, test, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { sessionLightTitle } from '../src/session-light.js';
import { FakeWebSocket, installDashboardHost, confirmDialogButton } from './support/dashboard-harness.js';
import { openSettings } from './support/settings';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const decode = (data) => new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0)));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let host;
let root;
let restoreHost;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok');
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);

async function boot() {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
}

/** 两台机器，各有一个名叫 main 的终端会话。 */
async function feedTwoMachines() {
  await act(async () => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }] });
    ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'main', cwd: '/a', tool: 'bash' }] });
    ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'main', cwd: '/b', tool: 'bash' }] });
  });
}

const click = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await act(() => vi.dynamicImportSettled());
};
/** 会话列表里 cwd 为 cwd 的那一行 */
const item = (cwd) => {
  const el = Array.from(host.querySelectorAll('.sess-item')).find(d => d.textContent.includes(cwd));
  if (!el) throw new Error(`找不到 cwd 为「${cwd}」的会话行`);
  return el;
};
const tabBtn = (label) => Array.from(host.querySelectorAll('.tab-btn')).find(b => b.textContent.startsWith(label));
const sent = (type) => ws().sent.filter(m => m.type === type);
/** 没有被 display:none 藏起来的那个终端输入框 */
function visibleComposer() {
  return Array.from(host.querySelectorAll('textarea[aria-label="终端输入框"]')).find((ta) => {
    for (let el = ta; el; el = el.parentElement) if (el.style?.display === 'none') return false;
    return true;
  });
}
async function typeAndEnter(text) {
  const input = visibleComposer();
  input.value = text;
  await act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
}

describe('两台机器上的同名会话', () => {
  test('先开 A 的 main 再开 B 的 main：两个终端各自挂着，输入发给 B', async () => {
    await boot();
    await feedTwoMachines();
    await click(item('/a'));
    await click(item('/b'));

    expect(host.querySelectorAll('textarea[aria-label="终端输入框"]')).toHaveLength(2);
    await act(async () => { await sleep(150); });
    const opens = sent('open_terminal').map(m => `${m.machineId}:${m.sessionId}`);
    expect(opens).toEqual(expect.arrayContaining(['mA:main', 'mB:main']));

    await typeAndEnter('whoami');
    const inputs = sent('terminal_input');
    expect(inputs.map(m => [m.machineId, m.sessionId, decode(m.data)])).toEqual([
      ['mB', 'main', 'whoami'],
      ['mB', 'main', '\r'],
    ]);
  });

  test('停止 B 的 main 失败时保留标签和列表，重试确认后只关 B', async () => {
    await boot();
    await feedTwoMachines();
    await click(item('/a'));
    await click(item('/b'));
    await click(item('/b').querySelector('button[title="停止此会话"]'));
    await click(confirmDialogButton('confirm'));

    expect(sent('stop_terminal')).toEqual([{ type: 'stop_terminal', machineId: 'mB', sessionId: 'main' }]);
    await act(async () => ws().emit({ type: 'pty_error', action: 'stop_terminal', machineId: 'mB',
      sessionId: 'main', code: 'stop_failed', params: { detail: 'Permission denied' } }));
    expect(host.textContent).toContain('停止失败：Permission denied');
    expect(JSON.parse(localStorage.getItem('openTerminals'))).toHaveLength(2);
    await click(item('/b').querySelector('button[title="停止此会话"]'));
    await click(confirmDialogButton('confirm'));
    await act(async () => {
      ws().emit({ type: 'session_stopped', machineId: 'mB', sessionId: 'main' });
      ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [] });
    });
    const open = JSON.parse(localStorage.getItem('openTerminals'));
    expect(open.map(t => `${t.machineId}:${t.sessionId}`)).toEqual(['mA:main']);
    expect(item('/a')).toBeTruthy();
    expect(() => item('/b')).toThrow();
  });

  test('B 的状态更新只点亮 B 的状态灯', async () => {
    await boot();
    await feedTwoMachines();
    await act(async () => {
      ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'main', cwd: '/b', statusPhase: 'working' }] });
    });
    const light = (cwd) => item(cwd).querySelector('span[title]').getAttribute('title');
    expect(light('/b')).toBe(sessionLightTitle('working'));
    expect(light('/a')).toBe(sessionLightTitle('idle'));
  });
});

describe('关掉眼前的会话之后切到哪个', () => {
  const SESSIONS = ['one', 'two', 'three', 'four'].map(id => ({ sessionId: id, cwd: `/w/${id}`, tool: 'bash' }));
  const selected = () => host.querySelector('[data-terminal-heading]')?.textContent;
  async function stop(sessionId) {
    await act(async () => { ws().emit({ type: 'session_stopped', machineId: 'mA', sessionId }); });
  }

  test('切到最近看过、还在跑的那个（改过名的也算）；剩下的都不在了就回到空页', async () => {
    // 上次留下的标签排在最前，会话早就结束了
    localStorage.setItem('openTerminals', JSON.stringify([{ machineId: 'mA', sessionId: 'ended', cwd: '/w/ended', command: ['bash'] }]));
    await boot();
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: SESSIONS });
    });
    for (const id of ['one', 'two', 'three', 'one', 'four']) await click(item(`/w/${id}`));
    await act(async () => {
      ws().emit({ type: 'session_renamed', machineId: 'mA', oldSessionId: 'one', newSessionId: 'uno' });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: SESSIONS.map(s => (s.sessionId === 'one' ? { ...s, sessionId: 'uno' } : s)) });
    });
    await stop('four');
    expect(selected()).toContain('uno');
    await stop('uno');
    expect(selected()).toContain('three');
    await stop('three');
    expect(selected()).toContain('two');
    await stop('two');
    expect(selected()).toBeUndefined();
    expect(host.textContent).toContain('选择或新建会话');
  });
});

describe('刷新页面', () => {
  beforeEach(() => { sessionStorage.clear(); });
  afterEach(() => { sessionStorage.clear(); window.history.replaceState(null, '', '/'); });
  const heading = () => host.querySelector('[data-terminal-heading] strong')?.textContent;
  const terminals = () => host.querySelectorAll('textarea[aria-label="终端输入框"]').length;
  const list = (...names) => act(async () => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA' }] });
    ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: names.map(sessionId => ({ sessionId, cwd: `/${sessionId}`, tool: 'bash' })) });
  });
  async function reload() {
    await act(async () => root.unmount());
    root = createRoot(host);
    await boot();
    await act(() => vi.dynamicImportSettled());
  }
  async function openBoth() {
    await boot();
    await list('one', 'two');
    await click(item('/one'));
    await click(item('/two'));
    expect(heading()).toBe('two');
  }

  test('回到刚才的会话，别的标签不挂载', async () => {
    await openBoth();
    await reload();
    await list('one', 'two');
    expect(heading()).toBe('two');
    expect(terminals()).toBe(1);
  });

  test('改过名的会话按新名回来', async () => {
    await openBoth();
    await act(async () => { ws().emit({ type: 'session_renamed', machineId: 'mA', oldSessionId: 'two', newSessionId: 'zwei' }); });
    await reload();
    await list('one', 'zwei');
    expect(heading()).toBe('zwei');
  });

  test('机器还没报上来时等着；报来的清单里已经没有它，就回到空页', async () => {
    await openBoth();
    await reload();
    expect(heading()).toBe('two');
    await list('one');
    expect(heading()).toBeUndefined();
    // 后来再有同名的会话，也不会自己打开
    await list('one', 'two');
    expect(heading()).toBeUndefined();
  });

  test('回来之后才结束的会话照旧留在眼前', async () => {
    await openBoth();
    await reload();
    await list('one', 'two');
    await list('one');
    expect(heading()).toBe('two');
    const header = host.querySelector('[data-terminal-heading]');
    expect(header.textContent).toContain('已结束');
    expect(header.textContent).not.toContain('正在连接');
    const keys = host.querySelector('.terminal-toolbar');
    expect([keys.disabled, keys.style.opacity, keys.querySelector('button').style.cursor]).toEqual([true, '0.45', 'default']);
  });

  test('地址里点名了另一个会话：打开那一个', async () => {
    await openBoth();
    window.history.replaceState(null, '', '/?open=mA%3A%3Aone');
    await reload();
    expect(heading()).toBeUndefined();
    await list('one', 'two');
    expect(heading()).toBe('one');
  });

  test('新开的窗口、关掉了标签、退出登录之后都从空页开始', async () => {
    await openBoth();
    const saved = { ...sessionStorage };
    sessionStorage.clear();   // 新窗口有自己的 sessionStorage，localStorage 是同一份
    await reload();
    expect(heading()).toBeUndefined();

    for (const [key, value] of Object.entries(saved)) sessionStorage.setItem(key, value);
    localStorage.setItem('openTerminals', JSON.stringify([{ machineId: 'mA', sessionId: 'one' }]));   // 在另一个窗口里关掉了
    await reload();
    expect(heading()).toBeUndefined();

    await list('one', 'two');
    await click(item('/one'));
    await click(host.querySelector('button[aria-label="分屏"]'));
    await click(item('/two'));
    expect([...host.querySelectorAll('[data-terminal-heading][data-side] strong')].map(title => title.textContent)).toEqual(['one', 'two']);
    expect(JSON.parse(sessionStorage.getItem('splitHalves')).shown).toHaveLength(2);
    await openSettings(host);
    await click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === '退出登录'));
    await click(confirmDialogButton('confirm'));
    await vi.waitFor(() => expect(host.querySelector('input[type="password"]')).not.toBeNull());
    expect([sessionStorage.getItem('activeSession'), sessionStorage.getItem('splitHalves')]).toEqual([null, null]);
  });
});

describe('会话改名（session_renamed）', () => {
  test('新的会话列表还没到时点那一行：按新名打开，不会照旧名新建一个空会话', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA' }, { machineId: 'mB' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'old', cwd: '/a', tool: 'bash' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'old', cwd: '/b', tool: 'bash' }] });
    });
    await act(async () => { ws().emit({ type: 'session_renamed', machineId: 'mA', oldSessionId: 'old', newSessionId: 'new' }); });
    await click(item('/a'));
    expect(JSON.parse(localStorage.getItem('openTerminals')).map(t => `${t.machineId}:${t.sessionId}`)).toEqual(['mA:new']);
    expect(item('/b').textContent).toContain('old');
  });

  test('开着的标签换成新名；别的机器上的同名标签不动；重连后按新名开 PTY', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA' }, { machineId: 'mB' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'old', cwd: '/a', tool: 'bash' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'old', cwd: '/b', tool: 'bash' }] });
    });
    await click(item('/b'));
    await click(item('/a'));                       // 当前是 A 的 old
    await act(async () => {
      ws().emit({ type: 'session_renamed', machineId: 'mA', oldSessionId: 'old', newSessionId: 'new' });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'new', cwd: '/a', tool: 'bash' }] });
    });

    const open = JSON.parse(localStorage.getItem('openTerminals'));
    expect(open.map(t => `${t.machineId}:${t.sessionId}`)).toEqual(['mB:old', 'mA:new']);
    await typeAndEnter('ls');                      // 当前标签跟着换了名，输入发往新名
    expect(sent('terminal_input').map(m => `${m.machineId}:${m.sessionId}`)).toEqual(['mA:new', 'mA:new']);

    // 断线重连：新连接上只能按新名开，旧名一开开发机就会新建一个同名会话
    const first = ws();
    await act(async () => { first.close(); });
    await act(async () => { await sleep(1100); });
    expect(ws()).not.toBe(first);
    await act(async () => { ws().open(); });
    await act(async () => { await sleep(150); });
    const reopened = sent('open_terminal').map(m => `${m.machineId}:${m.sessionId}`);
    expect(reopened).toContain('mA:new');
    expect(reopened).not.toContain('mA:old');
  });

  test('没发出去的字和附件跟着改名走，没传完的附件按新名重传；关掉标签再打开是空的', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'old', cwd: '/a', tool: 'bash' }] });
    });
    await click(item('/a'));
    const uploads = () => sent('upload_file').map(m => `${m.sessionId}:${m.name}`);
    const files = [new File(['one'], 'one.bin'), new File(['two'], 'two.bin')];
    await act(async () => {
      const input = visibleComposer();
      input.value = '写到一半的话';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      const paste = new window.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: { files, items: [], types: ['Files'] } });
      input.dispatchEvent(paste);
      await vi.waitFor(() => expect(uploads()).toEqual(['old:one.bin', 'old:two.bin']));
    });
    await act(async () => {   // 第一个传完了，第二个还在等回执
      ws().emit({ type: 'file_uploaded', machineId: 'mA', uploadId: sent('upload_file')[0].uploadId, path: '/up/one.bin' });
    });

    await act(async () => {
      ws().emit({ type: 'session_renamed', machineId: 'mA', oldSessionId: 'old', newSessionId: 'new' });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'new', cwd: '/a', tool: 'bash' }] });
    });
    expect(visibleComposer().value).toBe('写到一半的话');
    await act(async () => { await vi.waitFor(() => expect(uploads()).toEqual(['old:one.bin', 'old:two.bin', 'new:two.bin'])); });
    await act(async () => {
      ws().emit({ type: 'file_uploaded', machineId: 'mA', uploadId: sent('upload_file')[2].uploadId, path: '/up/two.bin' });
    });
    await act(async () => {
      visibleComposer().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(sent('terminal_input').map(m => decode(m.data)).join('')).toBe('/up/one.bin /up/two.bin 写到一半的话\r');

    await act(async () => {
      visibleComposer().value = '不要了';
      visibleComposer().dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await click(item('/a').querySelector('button[title^="关闭此标签页"]'));
    await click(item('/a'));
    expect(visibleComposer().value).toBe('');
  });
});

describe('文件预览与目录树只认本页的请求', () => {
  async function openFilesTab() {
    await boot();
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
    });
    await click(tabBtn('目录'));
    expect(sent('list_dir')).toEqual([{ type: 'list_dir', machineId: 'mA', path: '/w', requestId: expect.any(String) }]);
  }
  const ENTRIES = [{ name: 'README.md', path: '/w/README.md', type: 'file' }];
  const previewShown = () => Array.from(host.querySelectorAll('[role="tab"]')).some(b => b.textContent === 'README.md');

  test('别的机器列同一路径的 dir_entries 不进本机的目录树', async () => {
    await openFilesTab();
    await act(async () => {
      ws().emit({ type: 'dir_entries', machineId: 'mOther', path: '/w', entries: [{ name: 'other.md', path: '/w/other.md', type: 'file' }] });
    });
    expect(host.textContent).not.toContain('other.md');
    await act(async () => { ws().emit({ type: 'dir_entries', machineId: 'mA', path: '/w', entries: ENTRIES }); });
    expect(host.textContent).toContain('README.md');
  });

  test('没请求过的 file_content 不切走界面；点开的文件只显示本页向那台机器要来的那一份', async () => {
    await openFilesTab();
    await act(async () => {
      ws().emit({ type: 'file_content', machineId: 'mOther', path: '/x/secret.md', content: '# 别人的' });
    });
    expect(previewShown()).toBe(false);
    expect(host.textContent).not.toContain('别人的');

    await act(async () => { ws().emit({ type: 'dir_entries', machineId: 'mA', path: '/w', entries: ENTRIES }); });
    const md = Array.from(host.querySelectorAll('button')).find(s => s.textContent === 'README.md');
    await click(md);
    // 在右侧开一个标签（懒加载的分块，挂上之后自己去读正文）
    for (let i = 0; i < 100 && !sent('read_file').length; i++) await act(async () => { await sleep(20); });
    expect(previewShown()).toBe(true);
    expect(sent('read_file')).toEqual([{ type: 'read_file', machineId: 'mA', path: '/w/README.md', requestId: expect.any(String) }]);
    expect(host.textContent).toContain('加载中…');

    // 同一路径但来自别的机器：不是本页要的那份
    await act(async () => { ws().emit({ type: 'file_content', machineId: 'mOther', path: '/w/README.md', requestId: 'other-request', content: '# 错的' }); });
    expect(host.textContent).not.toContain('错的');
    expect(host.textContent).toContain('加载中…');

    await act(async () => { ws().emit({ ...sent('read_file')[0], type: 'file_content', content: '# 对的', mtime: 1, size: 6 }); });
    expect(host.querySelector('.md-body h1').textContent).toBe('对的');
  });
});

describe('机器下线', () => {
  test('machine_list 里没有了的机器，等了五秒它的会话从列表摘掉', async () => {
    await boot();
    await feedTwoMachines();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
    });
    expect(item('/b')).toBeTruthy();
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(item('/a')).toBeTruthy();
    expect(() => item('/b')).toThrow();
  });
});

describe('置顶', () => {
  const pinnedRows = () => {
    const toggle = host.querySelector('button.pinned-toggle');
    if (!toggle) return [];
    return Array.from(document.getElementById(toggle.getAttribute('aria-controls')).querySelectorAll('.sess-item'));
  };
  const rightClick = async (el) => {
    await act(async () => {
      el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
  };
  const menuItem = (text) => Array.from(document.querySelectorAll('.hare-pop > div')).find(d => d.textContent.includes(text));

  test('不上浮保留原行和状态灯，恢复后重新出现，其他机器同名会话不变', async () => {
    await boot();
    await feedTwoMachines();
    await act(async () => {
      for (const [machineId, cwd] of [['mA', '/a'], ['mB', '/b']]) {
        ws().emit({ type: 'active_sessions', machineId, sessions: [{ sessionId: 'main', cwd, statusPhase: 'permission' }] });
      }
    });
    const attention = () => host.querySelectorAll('.needs-you .sess-item');
    expect(attention()).toHaveLength(2);
    await rightClick(item('/b'));
    await click(menuItem('不上浮'));
    expect(sent('set_needs_you_hidden')).toEqual([{ type: 'set_needs_you_hidden', machineId: 'mB', sessionId: 'main', hidden: true }]);
    expect(attention()).toHaveLength(1);
    expect(attention()[0].dataset.sessionKey).toBe('mA::main');   // 只剩一行名字：机器和目录在悬停提示里
    expect(item('/b').querySelector('[role=img]')).toBeTruthy();
    await rightClick(item('/b'));
    await click(menuItem('恢复上浮'));
    expect(attention()).toHaveLength(2);
  });

  test('右键 →「置顶」：发 pin_session，这一行立刻进置顶组（不等 relay 回推）', async () => {
    await boot();
    await feedTwoMachines();
    await rightClick(item('/b'));
    await click(menuItem('置顶'));

    expect(sent('pin_session')).toEqual([{ type: 'pin_session', machineId: 'mB', sessionId: 'main', pinned: true }]);
    expect(pinnedRows().map(r => r.textContent.includes('/b'))).toEqual([true]);
    // 另一台机器上同名的 main 没被连带置顶
    expect(host.querySelectorAll('.sess-item')).toHaveLength(2);
  });

  test('relay 推来的列表带 pinnedAt（别处置顶的，比如手机上）：两台机器的会话聚进同一个置顶组', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'main', cwd: '/a', tool: 'bash', pinnedAt: 2000 }, { sessionId: 'other', cwd: '/a2', tool: 'bash' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'main', cwd: '/b', tool: 'bash', pinnedAt: 1000 }] });
    });
    expect(pinnedRows().map(r => r.querySelector('.sess-machine').textContent)).toEqual(['mB', 'mA']);
    expect(host.querySelectorAll('.sess-item')).toHaveLength(3);
  });

  test('点 📌 取消置顶：发 pinned:false，回到所在开发机的分组里；relay 回推不带 pinnedAt 后保持', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'main', cwd: '/a', tool: 'bash', pinnedAt: 2000 }] });
    });
    await click(item('/a').querySelector('button[title="取消置顶"]'));

    expect(sent('pin_session')).toEqual([{ type: 'pin_session', machineId: 'mA', sessionId: 'main', pinned: false }]);
    expect(host.querySelector('button.pinned-toggle')).toBeNull();
    expect(item('/a')).toBeTruthy();
    await act(async () => {
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'main', cwd: '/a', tool: 'bash' }] });
    });
    expect(host.querySelector('button.pinned-toggle')).toBeNull();
  });

  test('从置顶组打开会话：终端开在它自己的那台机器上', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'main', cwd: '/a', tool: 'bash' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'main', cwd: '/b', tool: 'bash', pinnedAt: 1000 }] });
    });
    await click(pinnedRows()[0]);
    await act(async () => { await sleep(150); });
    expect(sent('open_terminal').map(m => `${m.machineId}:${m.sessionId}`)).toEqual(['mB:main']);
  });
});
