// 会话列表长时，滚出屏幕的行不排版、不绘制（content-visibility: auto），并按记住的高度占位。
// jsdom 不实现 content-visibility 的效果：桌面核对样式表里的规则、以及真实渲染出来的行确实挂上了规则用的类；
// 手机行是行内样式，直接看渲染出来的 style。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createListPlace } from '../src/mobile/list-place';
import SessionTabs from '../src/SessionTabs.jsx';
import MobileSessionList from '../src/mobile/MobileSessionList.jsx';
import { ThemeContext, DARK } from '../src/theme.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const css = (file) => readFileSync(path.resolve(import.meta.dirname, '../src', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
function declarations(file, selector) {
  const rule = new RegExp(`(^|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css(file));
  return rule ? rule[2] : '';
}

const sessions = Array.from({ length: 3 }, (_, i) => ({ machineId: 'workbox', sessionId: `s${i}`, cwd: `/w/${i}`, isRunning: false }));
let host, root;
beforeEach(() => {
  localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

test('桌面：会话行（列表与搜索结果里）都在 .session-scroller 下，规则带 content-visibility 与占位高度', () => {
  const rule = declarations('sidebar.css', '.session-scroller .sess-item');
  expect(rule).toMatch(/content-visibility:\s*auto/);
  expect(rule).toMatch(/contain-intrinsic-block-size:\s*auto\s+\S+/);
  act(() => root.render(<ThemeContext.Provider value={DARK}><SessionTabs selfUsername="kai" activeSessions={sessions} openTerminals={[]} active={null} /></ThemeContext.Provider>));
  expect(host.querySelectorAll('.session-scroller .sess-item')).toHaveLength(3);
  const search = host.querySelector('input[type=search]');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, '/w');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.querySelectorAll('.session-scroller .sess-item')).toHaveLength(3);
});

test('手机：会话行带 content-visibility 与占位高度', () => {
  act(() => root.render(<ThemeContext.Provider value={DARK}>
    <MobileSessionList place={createListPlace()} onBusy={() => {}} sessions={sessions} machines={[{ machineId: 'workbox' }]} openSessionKeys={new Set()} onOpen={() => {}} onCloseTab={() => {}} onStop={() => {}} onCreate={() => {}} token="t" />
  </ThemeContext.Provider>));
  const rows = [...host.querySelectorAll('.mobile-session-row')];
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    expect(row.style.contentVisibility).toBe('auto');
    expect(row.style.containIntrinsicBlockSize).toMatch(/^auto \S+$/);
  }
});
