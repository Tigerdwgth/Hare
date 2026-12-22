// 会话快捷键的判定（src/session-shortcuts.ts）：哪些组合归页面，哪些留给终端 / 输入框 / 输入法。
import { describe, test, expect, afterEach } from 'vitest';
import { matchSessionShortcut, SESSION_SEARCH_ATTR } from '../src/session-shortcuts';

const made: Element[] = [];
afterEach(() => { for (const el of made.splice(0)) el.remove(); });

function on(tag: string, setup: (el: HTMLElement) => void = () => {}) {
  const el = document.createElement(tag);
  setup(el);
  document.body.append(el);
  made.push(el);
  return el;
}
function key(target: EventTarget, init: KeyboardEventInit & { keyCode?: number }) {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: init.keyCode });
  let seen: KeyboardEvent | null = null;
  target.addEventListener('keydown', e => { seen = e as KeyboardEvent; }, { once: true });
  target.dispatchEvent(ev);
  return seen!;
}

describe('matchSessionShortcut', () => {
  test('⌘K 只在 Mac 上算；Ctrl+K 在其他系统、且焦点不在终端里时才算', () => {
    const body = document.body;
    expect(matchSessionShortcut(key(body, { key: 'k', code: 'KeyK', metaKey: true }), true)).toBe('search');
    expect(matchSessionShortcut(key(body, { key: 'k', code: 'KeyK', ctrlKey: true }), true)).toBeNull();
    expect(matchSessionShortcut(key(body, { key: 'k', code: 'KeyK', ctrlKey: true }), false)).toBe('search');
    const term = on('div', el => { el.className = 'xterm'; });
    expect(matchSessionShortcut(key(term, { key: 'k', code: 'KeyK', ctrlKey: true }), false)).toBeNull();
    const composer = on('textarea', el => el.setAttribute('data-terminal-composer', ''));
    expect(matchSessionShortcut(key(composer, { key: 'k', code: 'KeyK', ctrlKey: true }), false)).toBeNull();
    expect(matchSessionShortcut(key(term, { key: 'k', code: 'KeyK', metaKey: true }), true)).toBe('search');
  });

  test('Alt+Shift+↑/↓ / Alt+J：不带 Shift 的 Alt+↑/↓、多按了 Ctrl / ⌘ 都不算；输入法组字中不算', () => {
    const body = document.body;
    expect(matchSessionShortcut(key(body, { key: 'ArrowUp', altKey: true, shiftKey: true }), false)).toBe('previous');
    expect(matchSessionShortcut(key(body, { key: 'ArrowDown', altKey: true, shiftKey: true }), false)).toBe('next');
    expect(matchSessionShortcut(key(body, { key: '∆', code: 'KeyJ', altKey: true }), true)).toBe('next-waiting');
    // Alt+↑/↓ 留给终端里的程序（Codex 用它编辑排队中的消息）
    expect(matchSessionShortcut(key(body, { key: 'ArrowDown', altKey: true }), false)).toBeNull();
    expect(matchSessionShortcut(key(body, { key: 'ArrowUp', altKey: true }), false)).toBeNull();
    expect(matchSessionShortcut(key(body, { key: 'ArrowDown', altKey: true, shiftKey: true, ctrlKey: true }), false)).toBeNull();
    expect(matchSessionShortcut(key(body, { key: 'ArrowDown', altKey: true, shiftKey: true, isComposing: true }), false)).toBeNull();
    expect(matchSessionShortcut(key(body, { key: 'ArrowDown', altKey: true, shiftKey: true, keyCode: 229 }), false)).toBeNull();
    expect(matchSessionShortcut(key(body, { key: 'ArrowDown' }), false)).toBeNull();
  });

  test('Alt 组合键在别的输入框里让给挪光标；终端、终端输入框、会话搜索框照常', () => {
    const rename = on('input');
    expect(matchSessionShortcut(key(rename, { key: 'ArrowDown', altKey: true, shiftKey: true }), true)).toBeNull();
    const editor = on('textarea');
    expect(matchSessionShortcut(key(editor, { key: 'ArrowUp', altKey: true, shiftKey: true }), true)).toBeNull();
    const searchBox = on('input', el => el.setAttribute(SESSION_SEARCH_ATTR, ''));
    expect(matchSessionShortcut(key(searchBox, { key: 'ArrowDown', altKey: true, shiftKey: true }), true)).toBe('next');
    const composer = on('textarea', el => el.setAttribute('data-terminal-composer', ''));
    expect(matchSessionShortcut(key(composer, { key: 'ArrowDown', altKey: true, shiftKey: true }), true)).toBe('next');
    const checkbox = on('input', el => { (el as HTMLInputElement).type = 'checkbox'; });
    expect(matchSessionShortcut(key(checkbox, { key: 'ArrowDown', altKey: true, shiftKey: true }), true)).toBe('next');
  });
});
