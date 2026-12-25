// 懒加载面板的分块拉不到时不能整页白屏，也不能把人关在提示里。
//
// 线上复现（2026-11-19 走查 d33）：rsync 一份新 dist（--delete）后，旧页面点「用量」，
// 旧文件名的分块 404，React.lazy 把失败当渲染错误抛出，没人接 → 根节点被清空。
// 断网时也一样拉不到（2026-12-25）：那时说「页面已更新」是错的，连回来之后重新打开就该有。
// 这里的失败是真的：import() 一个不存在的模块，由 vitest 的模块加载器真实拒绝；替身只有 fetch（relay 的 /api/build）。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { lazyPanel, prefetchChunk } from '../src/lazy-chunk.js';
import { LazyDialog, LazyPage, LazyPanel } from '../src/LazyPanel.jsx';
import { closeTop } from '../src/back-stack';
import { newBuild } from '../src/useBuildWatch.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let seq = 0;
let build;   // relay 现在给的前端版本；null = 断网

beforeEach(async () => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  build = '100';
  vi.stubGlobal('fetch', async () => { if (!build) throw new TypeError('Failed to fetch'); return Response.json({ buildId: build }); });
  await newBuild();   // 页面打开时记下的版本
  // React 会把边界接住的错误打到 console.error，属预期，别刷屏
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** 一个真实拉不到的分块（每次换名，避免模块缓存）。 */
const missingChunk = () => {
  const url = `./__deleted-by-deploy-${++seq}.js`;
  return () => import(/* @vite-ignore */ url);
};

/** 断网时拉不到、连回来就有的分块；tries 是拉了几次。 */
function chunkBehindNetwork() {
  const missing = missingChunk();
  const chunk = () => { chunk.tries += 1; return build ? Promise.resolve({ default: ({ onClose }) => <button onClick={onClose}>内容</button> }) : missing(); };
  chunk.tries = 0;
  return chunk;
}

const button = (text) => [...host.querySelectorAll('button')].find(b => b.textContent === text);
const press = (text) => act(async () => { button(text).click(); });
const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
const render = (element) => act(async () => { root.render(element); });
/** 等 lazy 的 import() 有结果、React 重新渲染。 */
const until = (shown) => vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).toContain(shown); });

describe('懒加载分块拉不到', () => {
  test('线上换了版本：面板原位置显示「页面已更新，点此刷新」，页面其余部分照常（不白屏）', async () => {
    const Usage = lazyPanel(missingChunk());
    const reloads = [];
    build = '200';
    await render(
      <div>
        <aside data-testid="sidebar">会话列表</aside>
        <LazyPanel onReload={() => reloads.push(1)}><Usage /></LazyPanel>
      </div>,
    );
    await until('页面已更新，点此刷新');
    expect(host.querySelector('[data-testid="sidebar"]')?.textContent).toBe('会话列表');
    await press('页面已更新，点此刷新');
    expect(reloads).toEqual([1]);
  });

  test('没换版本：说「没连上」，不说「页面已更新」；连回来后点「重试」就有', async () => {
    const chunk = chunkBehindNetwork(), Usage = lazyPanel(chunk);
    build = null;
    await render(<LazyPanel><Usage /></LazyPanel>);
    await until('没连上，稍后再试');
    expect(host.textContent).not.toContain('页面已更新');
    expect(button('关闭')).toBeUndefined();   // 不盖住别的东西，没什么可关
    await press('重试');
    await until('没连上，稍后再试');
    build = '100';
    await press('重试');
    await until('内容');
    expect(chunk.tries).toBe(3);   // 一次失败只拉一次，不自己反复拉
  });

  test('弹窗：Esc 或「关闭」离开失败的提示，连回来再打开就有', async () => {
    const chunk = chunkBehindNetwork(), Settings = lazyPanel(chunk);
    for (const leave of [escape, () => press('关闭')]) {
      build = null;
      let closed = 0;
      await render(<LazyDialog dialog={Settings} onClose={() => { closed += 1; }} />);
      await until('没连上，稍后再试');
      await leave();
      expect(closed).toBe(1);
      await render(null);
    }
    build = '100';
    await render(<LazyDialog dialog={Settings} onClose={() => {}} />);
    await until('内容');
    expect(chunk.tries).toBe(3);
  });

  test('还在加载时 Esc、「关闭」、返回键也能离开弹窗和手机整页', async () => {
    const Never = lazyPanel(() => new Promise(() => {}));
    let closed = 0;
    const onClose = () => { closed += 1; };
    for (const cover of [<LazyDialog key="dialog" dialog={Never} onClose={onClose} />, <LazyPage key="page" onBack={onClose}><Never /></LazyPage>]) {
      await render(cover);
      expect(host.textContent).toContain('加载中…');
      await escape();
      await press('关闭');
    }
    expect(closed).toBe(4);
    act(() => { closeTop(); });
    expect(closed).toBe(5);
  });

  test('没拉到的样式表，下次打开时补上再显示（Vite 只拉一次）', async () => {
    const broken = document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/assets/usage.css' }));
    broken.dispatchEvent(new Event('error'));
    const Usage = lazyPanel(() => Promise.resolve({ default: () => <p>用量图表</p> }));
    await render(<LazyPanel><Usage /></LazyPanel>);
    const again = [...document.head.querySelectorAll('link[href="/assets/usage.css"]')].filter(link => link !== broken);
    expect(again).toHaveLength(1);
    expect(host.textContent).toBe('加载中…');
    again[0].dispatchEvent(new Event('load'));
    await until('用量图表');
    broken.remove(); again[0].remove();
  });
});

describe('分块拉得到', () => {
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
