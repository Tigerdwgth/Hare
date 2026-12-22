// 懒加载面板的分块拉不到时不能整页白屏。
//
// 线上复现（2026-11-19 走查 d33）：rsync 一份新 dist（--delete）后，旧页面点「用量」，
// 旧文件名的分块 404，React.lazy 把失败当渲染错误抛出，没人接 → 根节点被清空。
// 这里的失败是真的：import() 一个不存在的模块，由 vitest 的模块加载器真实拒绝，没有替身。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { lazyPanel, prefetchChunk } from '../src/lazy-chunk.js';
import { LazyPanel } from '../src/LazyPanel.jsx';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let seq = 0;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  // React 会把边界接住的错误打到 console.error，属预期，别刷屏
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

/** 一个真实拉不到的分块（每次换名，避免模块缓存）。 */
const missingChunk = () => {
  const url = `./__deleted-by-deploy-${++seq}.js`;
  return () => import(/* @vite-ignore */ url);
};

/** 等 lazy 的 import() 被拒绝、React 重新渲染出边界的结果。 */
async function settle() {
  for (let i = 0; i < 20 && !host.querySelector('[role="alert"]'); i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, 10)); });
  }
}

describe('懒加载分块拉不到', () => {
  test('面板原位置显示「页面已更新，点此刷新」，页面其余部分照常（不白屏）', async () => {
    const Usage = lazyPanel(missingChunk());
    const reloads = [];
    await act(async () => {
      root.render(
        <div>
          <aside data-testid="sidebar">会话列表</aside>
          <LazyPanel onReload={() => reloads.push(1)}><Usage /></LazyPanel>
        </div>,
      );
    });
    await settle();

    expect(host.querySelector('[data-testid="sidebar"]')?.textContent).toBe('会话列表');
    const btn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '页面已更新，点此刷新');
    expect(btn).toBeTruthy();
    await act(async () => { btn.click(); });
    expect(reloads).toEqual([1]);
  });

  test('分块加载成功时照常渲染面板', async () => {
    const Ok = lazyPanel(() => Promise.resolve({ default: () => <p>用量图表</p> }));
    await act(async () => { root.render(<LazyPanel><Ok /></LazyPanel>); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(host.textContent).toBe('用量图表');
  });

  test('预取好的分块第一次渲染就是内容，不先画一次「加载中」', async () => {
    const load = () => Promise.resolve({ default: () => <p>用量图表</p> });
    const Ready = lazyPanel(load);
    prefetchChunk(load, true);
    await new Promise(r => setTimeout(r, 0));
    act(() => { root.render(<LazyPanel><Ready /></LazyPanel>); });
    expect(host.textContent).toBe('用量图表');
  });

  test('面板自身渲染出错不冒充「页面已更新」，照旧交给上层', async () => {
    function Broken() { throw new Error('面板 bug'); }
    // 没有更上层的边界时 act 会把它原样抛出 —— 证明边界没把它吞成「页面已更新」
    await expect(act(async () => { root.render(<LazyPanel><Broken /></LazyPanel>); })).rejects.toThrow('面板 bug');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
