// src/icons 的线性图标：<Icon> 本身、图标数据的几何、旧表情对照表、右键菜单 / 手机底部面板的图标栏，
// 以及守护：整个 src/（代码与两种语言的词条）里登记过的旧表情清零，留下的每一处都在白名单里写了理由。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import { Icon, ICON_PATHS, ICON_NAMES, LEGACY_EMOJI_ICONS, LEGACY_EMOJI_EXCEPTIONS, findLegacyEmoji } from '../src/icons';
import type { IconName, LegacyEmoji } from '../src/icons';
import ContextMenu from '../src/ContextMenu.jsx';
import { MobileActionSheet } from '../src/mobile/MobileSheet.jsx';
import { $, $$ } from './support/dom';
import { filesUnder, readText } from './support/repo-files.js';
import { collectLiterals } from '../scripts/i18n-scan';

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
    const menu = $(document, '[role="menu"]');
    const items = $$(menu, '[role="menuitem"]');
    expect(items.map(i => i.textContent)).toEqual(['重命名', '删除']);
    expect(menu.querySelector('svg')).toBeNull();
    expect(menu.querySelector('[data-menu-icon]')).toBeNull();
  });

  test('有一项带图标：每一项都留出图标格，文字对齐同一列；点了照常触发', () => {
    const onPin = vi.fn();
    render(<ContextMenu x={0} y={0} onClose={onClose} items={[
      { label: '置顶', icon: 'pin', onClick: onPin },
      { label: '共享窗口…', onClick: () => {} },
      null,
      { label: '删除文件夹', icon: 'trash', danger: true, onClick: () => {} },
    ]} />);
    const items = $$(document, '[role="menu"] [role="menuitem"]');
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

// 第一批换成线性图标的入口：这些文件连注释里都不该再出现对应的表情字符（改回去或新加一个都会被拦下）。
// 全 src/ 的字面量扫描在文件末尾。
const REPLACED: Record<string, string[]> = {
  'src/Dashboard.jsx': ['🔑', '👤', '⚙', '🖥', '⏻', '⌨', '🎮', '📊', '📋', '📄', '📁', '🔔', '🔕', '☀', '🌙'],
  'src/ViewSwitcher.tsx': ['📚', '⌨', '🎮', '📊', '📋', '📄'],
  'src/RailButton.tsx': ['📚', '⌨', '🎮', '📊', '📋', '🖥', '📁', '✉'],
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
    const names: IconName[] = ['key', 'user-plus', 'settings', 'monitor', 'power', 'book', 'terminal', 'gamepad', 'chart', 'board', 'file-text', 'sessions', 'folder', 'mail', 'menu', 'sun', 'moon', 'bell', 'bell-off'];
    for (const n of names) expect(ICON_NAMES).toContain(n);
  });
});

// ── 守护：src/ 全量 ─────────────────────────────────────────────
// 扫 src/ 下所有代码与词条的字面量（字符串、模板、JSX 文字；注释与 console 输出不算，判据与 i18n:check 一致），
// LEGACY_EMOJI_ICONS 里登记过的表情 / 符号一个都不该出现。确实要留字符的几处在下面登记：文件（或目录前缀）→ 允许的字符 + 理由。

interface KeptGlyphs { chars: readonly string[] | '*'; reason: string }

const KEY_CAPS = '键帽：画的就是键盘上那颗键（方向键、回车、Tab、回到最新），保留字符；按钮上设了 font-variant-emoji: text，系统不会换成彩色表情';
const PROSE_ARROW = '句子里的排版箭头，读作「从 A 到 B」/「设置 → 群机器人」这样的操作路径，不是图标';

const KEPT: Readonly<Record<string, KeptGlyphs>> = {
  'src/icons/legacy-emoji.ts': { chars: '*', reason: '对照表本身：按原文匹配旧表情的数据' },
  'src/TerminalToolbar.tsx': { chars: ['↑', '↓', '←', '→', '⏎', '⇥'], reason: KEY_CAPS },
  'src/mobile/MobileKeyBar.jsx': { chars: ['⇥', '↑', '↓', '←', '→', '⤓', '⏎'], reason: KEY_CAPS },
  'src/i18n/locales/zh-CN/terminal.ts': { chars: ['⤓', '→'], reason: `「⤓ 最新」是${KEY_CAPS}；诊断文字里的「→已取消」「旧→新」是${PROSE_ARROW}` },
  'src/i18n/locales/en/terminal.ts': { chars: ['⤓', '→'], reason: `「⤓ Latest」是${KEY_CAPS}；诊断文字里的「→cancelled」「oldest→newest」是${PROSE_ARROW}` },
  'src/i18n/locales/zh-CN/migrate.ts': { chars: ['→', '←'], reason: `迁移标记「迁移中 → 目标」「迁入中 ← 来源」：${PROSE_ARROW}；标记前面已有卡车图标` },
  'src/i18n/locales/en/migrate.ts': { chars: ['→', '←'], reason: `迁移标记「Migrating → target」「Arriving ← source」：${PROSE_ARROW}；标记前面已有卡车图标` },
  'src/i18n/locales/zh-CN/notify.ts': { chars: ['→'], reason: `飞书 / iPhone 的设置步骤：${PROSE_ARROW}` },
  'src/i18n/locales/en/notify.ts': { chars: ['→'], reason: `Feishu / iPhone setup steps: ${PROSE_ARROW}` },
  'src/i18n/locales/zh-CN/tasks.ts': { chars: ['→'], reason: `「会话右键 → 接活」：${PROSE_ARROW}` },
  'src/i18n/locales/en/tasks.ts': { chars: ['→'], reason: `"right-click a session → Worker": ${PROSE_ARROW}` },
  'src/useDocumentTitle.ts': { chars: ['●'], reason: '浏览器 document.title 是纯文本，待处理标记不能渲染 SVG 图标。' },
  'src/MigrateDialog.jsx': { chars: ['→'], reason: `计划里的「源仓库 → 目标仓库」两段路径：${PROSE_ARROW}` },
  'src/mobile/MobileMessages.jsx': { chars: ['→'], reason: `线程页标题「发起方 → 接收方」是一整串纯文字标题（也是读屏念的页面名）：${PROSE_ARROW}` },
  'src/pixel-components/': { chars: ['✓', '✕'], reason: '像素小镇的头顶标签、名册、调试视图：跟像素角色一起保持像素风字符，不在这次线性图标的范围里（docs/roadmap.md「像素小镇」）' },
};

const keptFor = (file: string): KeptGlyphs | undefined =>
  KEPT[file] ?? Object.entries(KEPT).find(([k]) => k.endsWith('/') && file.startsWith(k))?.[1];

const SOURCES = filesUnder('packages/server/frontend/src')
  .filter(f => /\.(jsx?|tsx?)$/.test(f))
  .map(f => f.slice('packages/server/frontend/'.length));

/** 每个文件里命中的旧表情：文件 → [行号: 字符] */
function legacyHits(): Map<string, { line: number; emoji: LegacyEmoji }[]> {
  const hits = new Map<string, { line: number; emoji: LegacyEmoji }[]>();
  for (const file of SOURCES) {
    for (const { line, text } of collectLiterals(file, readText(`packages/server/frontend/${file}`))) {
      for (const emoji of findLegacyEmoji(text)) {
        hits.set(file, [...(hits.get(file) ?? []), { line, emoji }]);
      }
    }
  }
  return hits;
}

describe('守护：src/ 里登记过的旧表情清零', () => {
  const hits = legacyHits();

  test('代码与词条的字面量里没有旧表情（白名单里的字符除外）', () => {
    const left: string[] = [];
    for (const [file, list] of hits) {
      const kept = keptFor(file);
      for (const { line, emoji } of list) {
        if (kept && (kept.chars === '*' || kept.chars.includes(emoji))) continue;
        left.push(`${file}:${line} ${emoji} → 换成 <Icon name="${LEGACY_EMOJI_ICONS[emoji]}">`);
      }
    }
    expect(left).toEqual([]);
  });

  test('白名单每一项都写了理由，而且确实还在用（不用了就删掉那一行）', () => {
    for (const [key, { chars, reason }] of Object.entries(KEPT)) {
      expect(reason.length, key).toBeGreaterThan(10);
      const used = [...hits].filter(([file]) => (key.endsWith('/') ? file.startsWith(key) : file === key)).flatMap(([, l]) => l.map(h => h.emoji));
      expect(used.length, `${key} 已经没有要留的字符了`).toBeGreaterThan(0);
      if (chars !== '*') for (const c of chars) expect(used, `${key} 里已经不用「${c}」了`).toContain(c);
    }
  });

  test('词条里两种语言留的字符一致（中文留了箭头，英文也该是同一处留着）', () => {
    for (const key of Object.keys(KEPT).filter(k => k.includes('/locales/zh-CN/'))) {
      expect(KEPT[key.replace('/zh-CN/', '/en/')]?.chars, key).toEqual(KEPT[key].chars);
    }
  });

  test('键帽按文字画（font-variant-emoji: text）', () => {
    for (const file of ['src/TerminalToolbar.tsx', 'src/mobile/terminal-controls.css']) {
      expect(readText(`packages/server/frontend/${file}`), file).toMatch(/fontVariantEmoji: 'text'|font-variant-emoji: text/);
    }
  });
});
