// 手机、平板上点文档里的图放大看（src/docs/Enlarged.tsx）：多大、哪些图不接、返回键和 Esc 只关它自己。
// 手指底下的那一处不挪、四个边都滚得到，要真的排版，在 tests/docs-enlarge-browser.test.mts。
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeTop, depth, leavePreviews } from '../src/back-stack';
import Enlarged from '../src/docs/Enlarged';
import { pictureAt, widthsFor } from '../src/docs/enlarge';
import { DARK, ThemeContext } from '../src/theme.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const picture = (from: [number, number], natural: number, vector = false) => ({ from: new DOMRect(0, 0, ...from), natural, ratio: from[0] / from[1], vector });
const room = { width: 936, height: 616 };

Object.defineProperty(SVGSVGElement.prototype, 'viewBox', { value: { baseVal: { width: 300 } } });   // jsdom 没有

describe('放大看多大', () => {
  test('大图：开头整张放进窗口，也不能比这更小', () => {
    expect(widthsFor(picture([400, 250], 1600), room)).toEqual({ opening: 936, least: 936, most: 4000 });
    expect(widthsFor(picture([300, 400], 3000), room)).toMatchObject({ opening: 462, least: 462 });
  });
  test('手机截图在横着的窗口里：宁可比文档里小一点，也先看到整张', () => {
    expect(widthsFor(picture([440, 950], 1170), room).opening).toBeCloseTo(285.3, 1);
  });
  test('长截图：整张放进去只剩细细一条，就撑满宽度往下滑，捏一下才看整张', () => {
    expect(widthsFor(picture([440, 4400], 1170), room)).toEqual({ opening: 936, least: 61.6, most: 2925 });
  });
  test('小图：开头不撑得比它自己大，再点两下才放大', () => {
    expect(widthsFor(picture([200, 100], 200), room)).toEqual({ opening: 200, least: 200, most: 500 });
    expect(widthsFor(picture([300, 150], 200), room)).toMatchObject({ opening: 300 });   // 文档里写明了要画这么宽
  });
  test('流程图是矢量的，开头可以到一倍半', () => {
    expect(widthsFor(picture([300, 200], 300, true), room)).toEqual({ opening: 450, least: 450, most: 1125 });
  });
  test('又高又窄、横着很长的流程图：字总比文档里大，不缩成整张', () => {
    expect(widthsFor(picture([400, 2000], 400, true), room)).toEqual({ opening: 600, least: 123.2, most: 1500 });
    expect(widthsFor(picture([1730, 62], 2472, true), room)).toMatchObject({ opening: 3708, least: 936 });
  });
  test('最大多大只看图自己：转屏以后已经放大的不会被压回去', () => {
    const map = picture([400, 250], 1600);
    expect(widthsFor(map, { width: 616, height: 936 }).most).toBe(widthsFor(map, room).most);
  });
});

describe('点中的是哪张图', () => {
  const body = document.createElement('div');
  /** 点这一样东西；图都排在 (100, 50)，默认 400 × 200；正文宽 500。文件里的图是 800 × 400，没下载好的是 0 × 0 */
  const tapOn = (html: string, selector: string, { width = 400, height = 200, natural = [800, 400] } = {}) => {
    body.innerHTML = `<div class="md-body">${html}</div>`;
    const target = body.querySelector(selector)!;
    Object.defineProperty(body.firstElementChild, 'clientWidth', { value: 500 });
    for (const shown of body.querySelectorAll('img, svg')) shown.getBoundingClientRect = () => new DOMRect(100, 50, width, height);
    for (const image of body.querySelectorAll('img')) Object.defineProperties(image, { naturalWidth: { value: natural[0] }, naturalHeight: { value: natural[1] } });
    return pictureAt({ target, clientX: 200, clientY: 100 } as unknown as MouseEvent);
  };
  const diagram = (inside: string) => `<div class="md-mermaid" data-mermaid="ok"><svg viewBox="0 0 300 150"><g>${inside}</g></svg></div>`, DIAGRAM = diagram('<rect></rect>');

  test('图：手指点在它的哪一处，和它替换文字', () => {
    expect(tapOn('<p><img alt="一张图" src="a.png"></p>', 'img')).toMatchObject({ spot: { x: 0.25, y: 0.25 }, at: { x: 200, y: 100 }, natural: 800, ratio: 2, vector: false, label: '一张图' });
  });
  test('写着的宽高和图自己的不一样，在文档里画扁了：放大时照图自己的样子', () => {
    expect(tapOn('<img src="a.png" width="400" height="567">', 'img', { height: 567 })?.ratio).toBe(2);
  });
  test('流程图：点在里面哪一块上都算，插在节点里的小图也是它的一部分', () => {
    expect(tapOn(DIAGRAM, 'rect')).toMatchObject({ vector: true, natural: 300, label: '' });
    expect(tapOn(diagram('<foreignObject><img src="icon.png"></foreignObject>'), 'img')?.copy.tagName).toBe('svg');
  });
  test('没写地址的 a 不是链接：里面的图照样放大', () => {
    expect(tapOn('<a id="doc-fig1"><img src="a.png"></a>', 'img')).not.toBeNull();
    expect(tapOn(diagram('<a><rect></rect></a>'), 'rect')).not.toBeNull();
  });
  test('又扁又长的图在手机上缩得很矮，它占满一行：接', () => {
    expect(tapOn('<p><img src="a.png"></p>', 'img', { width: 480, height: 34, natural: [1600, 113] })).not.toBeNull();
  });
  test.each([['data:image/svg+xml;base64,AAAA', true], ['https://example.com/a.SVG?x=1', true], ['data:image/png;base64,AAAA', false]])('%s 是不是矢量图', (src, vector) => {
    expect(tapOn(`<img src="${src}">`, 'img')?.vector).toBe(vector);
  });
  test('不接：链接里的、折叠块标题里的、跟着文字走的小图、没下载好的、没画出来的流程图、别的字', () => {
    expect(tapOn('<a href="https://example.com"><img src="a.png"></a>', 'img')).toBeNull();
    expect(tapOn(diagram('<a xlink:href="notes.md"><a><rect></rect></a></a>'), 'rect')).toBeNull();
    expect(tapOn('<details><summary><img src="a.png"> 截图</summary></details>', 'img')).toBeNull();
    expect(tapOn('<p>构建 <img src="badge.png"></p>', 'img', { width: 90, height: 20 })).toBeNull();
    expect(tapOn('<img src="a.png" width="400" height="200">', 'img', { natural: [0, 0] })).toBeNull();
    expect(tapOn('<div class="md-mermaid" data-mermaid="error"><pre><code>flowchart</code></pre></div>', 'code')).toBeNull();
    expect(tapOn('<p>只有字</p>', 'p')).toBeNull();
  });
});

describe('打开以后', () => {
  let host: HTMLElement, root: Root;
  const shown = () => document.querySelector<HTMLElement>('.enlarged');
  const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
  const press = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
  beforeEach(async () => {
    // jsdom 不排版，也没有这几样
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.stubGlobal('visualViewport', { scale: 1 });
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(600);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 400, 300));
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    const within = createRef<HTMLDivElement>();
    await act(async () => root.render(<ThemeContext.Provider value={DARK}>
      <div ref={within} tabIndex={0}><div className="md-body">
        <img alt="一张图" src="a.png" /><img alt="" src="b.png" />
        <div className="md-mermaid" data-mermaid="ok" dangerouslySetInnerHTML={{ __html: '<svg><rect></rect><image href="icon.png"></image><foreignObject><a href="notes.md">说明</a></foreignObject></svg>' }} />
      </div></div>
      <Enlarged within={within} />
    </ThemeContext.Provider>));
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    expect(depth()).toBe(0);
  });

  test('盖住整个窗口的一层，名字是图的替换文字；没有就说是放大的图', async () => {
    await click(host.querySelector('img')!);
    expect(shown()!.querySelector('img')!.getAttribute('src')).toBe('a.png');
    expect(shown()!.closest('[role=dialog]')!.getAttribute('aria-label')).toBe('一张图');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('关闭');
    await click(document.activeElement!);
    expect(shown()).toBeNull();
    await click(host.querySelectorAll('img')[1]!);
    expect(shown()!.closest('[role=dialog]')!.getAttribute('aria-label')).toBe('放大的图');
  });
  test('返回键、Esc 关掉它，焦点回到打开前的地方', async () => {
    const body = host.querySelector<HTMLElement>('[tabindex]')!;
    for (const close of [closeTop, () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))]) {
      body.focus();
      await click(host.querySelector('img')!);
      expect(depth()).toBe(1);
      await act(async () => { close(); });
      expect(shown()).toBeNull();
      expect(document.activeElement).toBe(body);
    }
  });
  test('看着的时候文档里那张换掉了：看着的不变', async () => {
    await click(host.querySelector('img')!);
    const copy = shown()!.querySelector('img');
    host.querySelector('img')!.src = 'new.png';
    expect(shown()!.querySelector('img')).toBe(copy);
    expect(copy!.getAttribute('src')).toBe('a.png');
  });
  test('流程图在里面只是看：Tab 在 ✕ 和图之间转，链接、插图都不停', async () => {
    await click(host.querySelector('rect')!);
    expect(shown()!.querySelector('svg')!.closest('[inert]')).not.toBeNull();
    const stops = [];
    for (let i = 0; i < 4; i++) { stops.push(document.activeElement!.className); await press('Tab'); }
    expect(stops).toEqual(['enlarged-close', 'enlarged', 'enlarged-close', 'enlarged']);
    await click(host.querySelector('img')!);
    expect(shown()!.querySelector('img')!.closest('[inert]')).toBeNull();   // 照片长按还能存下来
  });
  test('下面的拿不走焦点；后来盖上来的对话框拿得走，它的 Esc 也不关图', async () => {
    await click(host.querySelector('img')!);
    host.querySelector<HTMLElement>('[tabindex]')!.focus();
    expect(document.activeElement?.className).toBe('enlarged-close');
    const above = document.body.appendChild(document.createElement('div'));
    above.setAttribute('role', 'dialog');
    const search = above.appendChild(document.createElement('input'));
    search.focus();
    expect(document.activeElement).toBe(search);
    await press('Escape');
    expect(shown()).not.toBeNull();
    await act(async () => { closeTop(); });
    expect([shown(), document.activeElement]).toEqual([null, search]);   // 关掉图，正在上面打字的不受打扰
    above.remove();
  });
  test('别的会话要到前面来了：让开，焦点不还给文档，不然文档那一半又成了当前的', async () => {
    const body = host.querySelector<HTMLElement>('[tabindex]')!;
    body.focus();
    await click(host.querySelector('img')!);
    await act(async () => { leavePreviews(); });
    expect([shown(), document.activeElement]).toEqual([null, document.body]);
  });

  describe('点两下', () => {
    /** 放大了几倍：占地方的那一格，现在比打开时宽多少 */
    const times = async (taps: () => void) => {
      await click(host.querySelector('img')!);
      const box = shown()!, holder = box.firstElementChild as HTMLElement, opening = parseFloat(holder.style.width);
      expect(opening).toBeGreaterThan(0);
      await act(async () => { taps(); });
      return parseFloat(holder.style.width) / opening;
    };
    const point = (type: string, time: number, { x = 200, y = 150, ...more }: PointerEventInit & { x?: number; y?: number } = {}) => {
      const event = new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, isPrimary: true, ...more });
      Object.defineProperty(event, 'timeStamp', { value: time });
      shown()!.querySelector('img')!.dispatchEvent(event);
    };
    const tap = (time: number, place = {}) => { point('pointerdown', time - 60, place); point('pointerup', time, place); };
    test('放大；再点两下回去', async () => {
      expect(await times(() => { tap(1000); tap(1200); })).toBe(2.5);
      await act(async () => { closeTop(); });
      expect(await times(() => { tap(1000); tap(1200); tap(1400); tap(1600); })).toBe(1);
    });
    test('iOS 只发来一个 click，页面忙的时候还晚到：照样放大', async () => {
      expect(await times(() => { tap(1000); tap(1200); shown()!.querySelector('img')!.click(); })).toBe(2.5);
    });
    test.each<[string, () => void]>([
      ['隔得太久', () => { tap(1000); tap(1400); }],
      ['不在同一处', () => { tap(1000); tap(1200, { x: 240 }); }],
      ['中间拖了一下', () => { tap(1000); point('pointerdown', 1100); point('pointerup', 1200, { x: 215 }); }],
      ['两个手指', () => { for (const at of [1000, 1200]) { point('pointerdown', at - 60); point('pointerdown', at - 50, { isPrimary: false }); point('pointerup', at); point('pointerup', at, { isPrimary: false }); } }],
      ['鼠标右键', () => { tap(1000, { button: 2 }); tap(1200, { button: 2 }); }],
    ])('%s：不算', async (_, taps) => {
      expect(await times(taps)).toBe(1);
    });
  });

  describe('这一下不是要看图', () => {
    const img = () => host.querySelector('img')!, words = () => host.querySelector('.md-body')!;
    const down = () => img().dispatchEvent(new Event('pointerdown', { bubbles: true }));
    afterEach(async () => {
      getSelection()!.removeAllRanges();
      vi.stubGlobal('visualViewport', { scale: 1 });
      down();
      await click(img());
      expect(shown()).not.toBeNull();   // 下一下就是了
    });
    test('刚才选着字，点一下只是取消选择', async () => {
      getSelection()!.selectAllChildren(words());
      down();
      getSelection()!.removeAllRanges();
      await click(img());
      expect(shown()).toBeNull();
    });
    test('鼠标在流程图上拖着选了字，松手也算一下', async () => {
      down();
      getSelection()!.selectAllChildren(words());
      await click(img());
      expect(shown()).toBeNull();
    });
    test('别处已经接了：点的是标着评论的字', async () => {
      window.addEventListener('click', e => e.preventDefault(), { capture: true, once: true });
      await click(img());
      expect(shown()).toBeNull();
    });
    test('浏览器里两指放大着整页', async () => {
      vi.stubGlobal('visualViewport', { scale: 2 });
      await click(img());
      expect(shown()).toBeNull();
    });
  });
});
