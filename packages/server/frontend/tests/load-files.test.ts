// 分块要的文件怎么拉（src/load-files.ts）：真的 <link> 元素，浏览器的拉取结果由测试派发 load / error。
// 真浏览器里的样子见 tests/lazy-pages-browser.test.mts（Chrome）和 tests/lazy-pages-webkit.test.mts（Safari 与 iPhone app 的引擎）。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

let loadFiles: typeof import('../src/load-files')['loadFiles'];
beforeEach(async () => {
  vi.resetModules();   // 新的页面
  ({ loadFiles } = await import('../src/load-files'));
});
afterEach(() => { document.head.replaceChildren(); vi.unstubAllGlobals(); });

const links = (path: string) => [...document.head.querySelectorAll<HTMLLinkElement>(`link[href="/${path}"]`)];
async function answer(path: string, type: 'load' | 'error') {
  links(path).at(-1)!.dispatchEvent(new Event(type));
  await new Promise(done => setTimeout(done));
}

describe('loadFiles', () => {
  test('文件没到齐不 import()：Safari 会一直记着失败过的 import()', async () => {
    const load = vi.fn(async () => 'module');
    const loading = loadFiles(load, ['assets/usage.js', 'assets/chart.js', 'assets/usage.css']);
    expect(links('assets/usage.css')[0].rel).toBe('stylesheet');
    await answer('assets/usage.css', 'load');
    await answer('assets/usage.js', 'load');
    expect(load).not.toHaveBeenCalled();
    await answer('assets/chart.js', 'load');
    expect(await loading).toBe('module');
  });

  test.each(['assets/usage.js', 'assets/chart.js', 'assets/usage.css'])('%s 没拉到：不 import()；下次只重新拉它，先用 fetch 要到（Safari 连失败的预加载也记着）', async missing => {
    const load = vi.fn(async () => 'module'), paths = ['assets/usage.js', 'assets/chart.js', 'assets/usage.css'];
    const first = expect(loadFiles(load, paths)).rejects.toThrow(missing);
    for (const path of paths) await answer(path, path === missing ? 'error' : 'load');
    await first;
    expect(load).not.toHaveBeenCalled();
    expect(paths.filter(path => !links(path).length)).toEqual([missing]);
    vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
    await expect(loadFiles(load, paths)).rejects.toThrow('Failed to fetch');
    expect(links(missing)).toHaveLength(0);
    vi.stubGlobal('fetch', async (url: string) => { expect(url).toBe('/' + missing); return new Response(''); });
    const second = loadFiles(load, paths);
    await vi.waitFor(() => expect(paths.map(path => links(path).length)).toEqual([1, 1, 1]));
    expect(load).not.toHaveBeenCalled();
    await answer(missing, 'load');
    expect(await second).toBe('module');
  });

  test('另一个分块还在拉的文件：不再拉一遍，但等它', async () => {
    const load = vi.fn(async () => 'module');
    void loadFiles(async () => 'other', ['assets/chart.js']);
    const loading = loadFiles(load, ['assets/chart.js']);
    await new Promise(done => setTimeout(done));
    expect(load).not.toHaveBeenCalled();
    expect(links('assets/chart.js')).toHaveLength(1);
    await answer('assets/chart.js', 'load');
    expect(await loading).toBe('module');
  });

  test('入口页自己带的文件不再拉', async () => {
    document.head.append(Object.assign(document.createElement('link'), { rel: 'modulepreload', href: '/assets/vendor.js' }));
    expect(await loadFiles(async () => 'module', ['assets/vendor.js'])).toBe('module');
    expect(links('assets/vendor.js')).toHaveLength(1);
  });
});
