// 「线上换了前端产物」的发现机制。
//
// 本项目部署前端只 rsync 一份新 dist（express.static 直接生效、不重启服务），
// 所以开着的标签页手里是旧 index.html、跑着旧 bundle，而这个页面是开一整天甚至几天的。
// 这里断言的就是那条链路：relay 现在给的页面和自己不是同一个主文件 → 只提示一次 →
// 断网、回来的不是我们的页面时安静跳过。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import useBuildWatch from '../src/useBuildWatch.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let seen;        // onNewBuild 被调的次数
let fetchCalls;

const page = (main) => `<!doctype html><script type="module" crossorigin src="/assets/${main}.js"></script><div id="root"></div>`;

/** 按脚本依次回页面的 fetch 替身；'fail' = 网络错误，其余是主文件的名字或整页的内容。 */
function scriptedFetch(sequence) {
  fetchCalls = 0;
  return async (url) => {
    expect(url).toBe(location.pathname);
    const step = sequence[Math.min(fetchCalls, sequence.length - 1)];
    fetchCalls += 1;
    if (step === 'fail') throw new Error('offline');
    return new Response(step.startsWith('<') ? step : page(step));
  };
}

function Harness({ fetchImpl, pollMs, onReady }) {
  useBuildWatch(() => { seen += 1; }, { fetchImpl, pollMs });
  useEffect(() => { onReady?.(); });
  return null;
}

const mount = (fetchImpl, pollMs = 1000) => act(() => {
  root.render(<Harness fetchImpl={fetchImpl} pollMs={pollMs} />);
});

/** 推进定时器并把 fetch 的 microtask 跑完。 */
const advance = async (ms) => {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  seen = 0;
  document.head.append(Object.assign(document.createElement('script'), { type: 'module', src: '/assets/main-Old_1-x.js' }));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.head.replaceChildren();
  vi.useRealTimers();
});

describe('发现新版本', () => {
  test('relay 给的还是这一版：一直不提示', async () => {
    mount(scriptedFetch(['main-Old_1-x']));
    await advance(0);
    await advance(3000);
    expect(fetchCalls).toBe(4);
    expect(seen).toBe(0);
  });

  test('换了一版 → 提示一次，之后每轮轮询不再刷屏', async () => {
    mount(scriptedFetch(['main-Old_1-x', 'main-New', 'main-Newer']));
    await advance(0);
    expect(seen).toBe(0);
    await advance(1000);
    expect(seen).toBe(1);
    await advance(2000);
    expect(seen).toBe(1);
  });

  test('页面是从浏览器缓存里出来的，第一次问到的就已经是新版：当场提示', async () => {
    mount(scriptedFetch(['main-New']));
    await advance(0);
    expect(seen).toBe(1);
  });
});

describe('不该添乱的情形', () => {
  test('断网 / 服务端重启中 → 安静跳过，下一轮再查', async () => {
    mount(scriptedFetch(['fail', 'main-New']));
    await advance(0);
    expect(seen).toBe(0);
    await advance(1000);
    expect(seen).toBe(1);
  });

  test('回来的不是我们的页面（公共 Wi-Fi 的登录页、502）→ 不当成换了版本', async () => {
    mount(scriptedFetch(['<title>Sign in to Wi-Fi</title>', '<h1>502 Bad Gateway</h1>']));
    await advance(0);
    await advance(2000);
    expect(seen).toBe(0);
  });

  test('卸载后不再轮询（切走视图/退出登录都会卸载）', async () => {
    mount(scriptedFetch(['main-Old_1-x', 'main-New']));
    await advance(0);
    const before = fetchCalls;
    act(() => root.unmount());
    await advance(5000);
    expect(fetchCalls).toBe(before);
    expect(seen).toBe(0);
  });
});

describe('页面重新可见时立刻查一次', () => {
  test('切回这个标签页 = 人正要开始用，这一刻比定时器更该查', async () => {
    mount(scriptedFetch(['main-Old_1-x', 'main-New']), 60_000);   // 轮询间隔故意调得很长
    await advance(0);
    expect(seen).toBe(0);

    await act(async () => {
      document.dispatchEvent(new window.Event('visibilitychange'));
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(seen).toBe(1);
  });
});
