// src/icons 的线性图标：<Icon> 本身、图标数据的几何、旧表情对照表、右键菜单 / 手机底部面板的图标栏，
// 以及「这次已经换掉的入口里不再出现表情字符」的守护。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import { Icon, ICON_PATHS, ICON_NAMES, LEGACY_EMOJI_ICONS, LEGACY_EMOJI_EXCEPTIONS, findLegacyEmoji } from '../src/icons';
import type { IconName } from '../src/icons';
import ContextMenu from '../src/ContextMenu.jsx';
import { MobileActionSheet } from '../src/mobile/MobileSheet.jsx';
import { $, $$ } from './support/dom';
import { readText } from './support/repo-files.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const render = (node: ReactNode) => act(() => { root.render(node); });
const click = (el: Element) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });

/** path 的 d 里每一段的落点与控制点（绝对坐标）。只为检查「画没画出 24 画板」，弧只取端点。 */
function pathPoints(d: string): [number, number][] {
  const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)/g) ?? [];
  const pts: [number, number][] = [];
  let x = 0, y = 0, sx = 0, sy = 0, cmd = '';
  let i = 0;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    if (C === 'Z') { x = sx; y = sy; continue; }
    if (C === 'H') { x = ox + num(); pts.push([x, y]); continue; }
    if (C === 'V') { y = oy + num(); pts.push([x, y]); continue; }
    if (C === 'A') {
      i += 5;                                   // rx ry 旋转 大弧 方向
      x = ox + num(); y = oy + num(); pts.push([x, y]); continue;
    }
    const pairs = { M: 1, L: 1, T: 1, S: 2, Q: 2, C: 3 }[C];
    if (!pairs) throw new Error(`不认识的命令 ${cmd}`);
    for (let k = 0; k < pairs; k++) {
      const px = ox + num(), py = oy + num();
      pts.push([px, py]);
      if (k === pairs - 1) { x = px; y = py; }
    }
    if (C === 'M') { sx = x; sy = y; cmd = rel ? 'l' : 'L'; }
  }
  return pts;
}

describe('<Icon>', () => {
  test('画成 24 画板的描边 SVG：颜色跟文字、线宽统一、圆头圆角、对读屏隐藏', () => {
    render(<Icon name="settings" size={20} />);
    const svg = $(host, 'svg', SVGSVGElement);
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg.getAttribute('width')).toBe('20');
    expect(svg.getAttribute('fill')).toBe('none');
    expect(svg.getAttribute('stroke')).toBe('currentColor');
    expect(svg.getAttribute('stroke-width')).toBe('1.75');
    expect(svg.getAttribute('stroke-linecap')).toBe('round');
    expect(svg.getAttribute('stroke-linejoin')).toBe('round');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('data-icon')).toBe('settings');
    expect($$(svg, 'path').map(p => p.getAttribute('d'))).toEqual([...ICON_PATHS.settings]);
    expect(svg.textContent).toBe('');
  });

  test('默认 16 像素', () => {
    render(<Icon name="key" />);
    expect($(host, 'svg', SVGSVGElement).getAttribute('height')).toBe('16');
  });

  test.each(ICON_NAMES)('%s：每条路径都画在 24 画板里（落点与控制点在 1–23 之间）', (name) => {
    const paths = ICON_PATHS[name];
    expect(paths.length).toBeGreaterThan(0);
    for (const d of paths) {
      const pts = pathPoints(d);
      expect(pts.length).toBeGreaterThan(0);
      for (const [px, py] of pts) {
        expect(px, `${name}: ${d}`).toBeGreaterThanOrEqual(1);
        expect(px, `${name}: ${d}`).toBeLessThanOrEqual(23);
        expect(py, `${name}: ${d}`).toBeGreaterThanOrEqual(1);
        expect(py, `${name}: ${d}`).toBeLessThanOrEqual(23);
      }
    }
  });
});

describe('旧表情 → 图标对照表', () => {
  test('每一项都指向存在的图标', () => {
    for (const icon of [...Object.values(LEGACY_EMOJI_ICONS), ...LEGACY_EMOJI_EXCEPTIONS.map(e => e.icon)]) {
      expect(ICON_NAMES).toContain(icon);
    }
  });

  test('findLegacyEmoji 找出一段文字里登记过的表情', () => {
    expect(findLegacyEmoji("{ label: '📌 置顶' }")).toEqual(['📌']);
    expect(findLegacyEmoji('只有文字')).toEqual([]);
  });

  test('例外清单里登记的原文在对应文件里真的存在（换掉之后要把那一行删掉）', () => {
    for (const { file, text } of LEGACY_EMOJI_EXCEPTIONS) {
      expect(readText(`packages/server/frontend/${file}`), `${file} 里的「${text}」`).toContain(text);
    }
  });
});

describe('ContextMenu 的图标栏', () => {
  const onClose = () => {};

  test('一项都没带图标：和原来一样只有文字', () => {
    render(<ContextMenu x={0} y={0} onClose={onClose} items={[{ label: '重命名', onClick: () => {} }, null, { label: '删除', danger: true, onClick: () => {} }]} />);
    const items = $$(host, '[role="menuitem"]');
    expect(items.map(i => i.textContent)).toEqual(['重命名', '删除']);
    expect(host.querySelector('svg')).toBeNull();
    expect(host.querySelector('[data-menu-icon]')).toBeNull();
  });

  test('有一项带图标：每一项都留出图标格，文字对齐同一列；点了照常触发', () => {
    const onPin = vi.fn();
    render(<ContextMenu x={0} y={0} onClose={onClose} items={[
      { label: '置顶', icon: 'pin', onClick: onPin },
      { label: '共享窗口…', onClick: () => {} },
      null,
      { label: '删除文件夹', icon: 'trash', danger: true, onClick: () => {} },
    ]} />);
    const items = $$(host, '[role="menuitem"]');
    expect(items.map(i => i.textContent)).toEqual(['置顶', '共享窗口…', '删除文件夹']);
    expect(items.map(i => i.querySelectorAll('[data-menu-icon]').length)).toEqual([1, 1, 1]);
    expect(items.map(i => i.querySelector('svg')?.getAttribute('data-icon') ?? null)).toEqual(['pin', null, 'trash']);
    // 图标格在文字前面、宽度一致 —— 文字从同一列开始
    expect(items.map(i => (i.firstElementChild as HTMLElement).style.width)).toEqual(['15px', '15px', '15px']);
    click(items[0]);
    expect(onPin).toHaveBeenCalledTimes(1);
  });
});

describe('MobileActionSheet 的图标栏', () => {
  test('没有图标时没有图标格；有图标时每行都有，文字对齐', () => {
    const onSelect = vi.fn();
    render(<MobileActionSheet title="会话" items={[{ key: 'a', label: '重命名', onSelect }]} onClose={() => {}} />);
    expect(host.querySelector('[data-menu-icon]')).toBeNull();

    render(<MobileActionSheet title="会话" onClose={() => {}} items={[
      { key: 'a', label: '重命名', icon: 'pencil', onSelect },
      { key: 'b', label: '共享窗口…', onSelect: () => {} },
    ]} />);
    const rows = $$(host, 'button').filter(b => ['重命名', '共享窗口…'].includes(b.textContent ?? ''));
    expect(rows.map(r => r.querySelectorAll('[data-menu-icon]').length)).toEqual([1, 1]);
    expect(rows.map(r => r.querySelector('svg')?.getAttribute('data-icon') ?? null)).toEqual(['pencil', null]);
    click(rows[0]);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

// 这次已经换成线性图标的入口：这些文件里不该再出现对应的表情字符（改回去或新加一个都会被拦下）。
// 还没换的（和文字写在同一个字符串里的）在 docs/roadmap.md「界面图标」一节，换完再把文件加进来。
const REPLACED: Record<string, string[]> = {
  'src/Dashboard.jsx': ['🔑', '👤', '⚙', '🖥', '⏻', '⌨', '🎮', '📊', '📋', '📄', '🕘', '📁', '🔔', '🔕', '☀', '🌙'],
  'src/ViewSwitcher.tsx': ['📚', '⌨', '🎮', '📊', '📋', '📄'],
  'src/RailButton.tsx': ['📚', '⌨', '🎮', '📊', '📋', '🖥', '🕘', '📁', '✉'],
  'src/mobile/MobileShell.jsx': ['☰', '✉', '📋', '☀', '🌙'],
  'src/Login.jsx': ['☀', '🌙'],
};

describe('守护：已换成图标的入口里没有表情字符', () => {
  test.each(Object.entries(REPLACED))('%s', (file, emoji) => {
    const source = readText(`packages/server/frontend/${file}`);
    expect(emoji.filter(e => source.includes(e))).toEqual([]);
    for (const e of emoji) expect(Object.keys(LEGACY_EMOJI_ICONS)).toContain(e);
  });

  test('图标名都是登记过的', () => {
    const names: IconName[] = ['key', 'user-plus', 'settings', 'monitor', 'power', 'book', 'terminal', 'gamepad', 'chart', 'board', 'file-text', 'sessions', 'history', 'folder', 'mail', 'menu', 'sun', 'moon', 'bell', 'bell-off'];
    for (const n of names) expect(ICON_NAMES).toContain(n);
  });
});
