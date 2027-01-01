import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { sessionKey } from '../session-key';
import { handleSearchKey, openLayers, SESSION_SEARCH_ATTR, useSessionShortcuts } from '../session-shortcuts';
import type { Half, Ref } from '../split/halves';
import { isTextEntry, isTextField, sideOf, type SideName } from '../split/side';
import { TAP_PX } from '../split/useHalfActivation';
import { FOCUS_TERMINAL_EVENT } from '../terminal-input';
import { useCommittedCallback } from '../useCommittedCallback';
import { ignoreKey, useEscape } from '../useDialogFocus';
import { waitingElsewhere } from './TabletHeader';
import { useTabletMouse } from './tablet-mouse';

// 平板接着键盘（docs/split-view.md 第 7 节）：键盘不在哪个输入框里时，打的字进眼前的会话；会话快捷键；Esc 收起会话列表。
// 网页问不到有没有接着键盘，所以一概等按下了键才动：自己去占着输入框的话，键盘拔掉以后软键盘会自己弹出来。

/** 一个打出来的字。快捷键、按住不放的、输入法正在用的不算；空格也不算：在按钮上它是按下，在文档里是往下翻 */
const isLetter = (e: KeyboardEvent) => e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat && !ignoreKey(e);
/** 这几半里，或者盖着整个屏幕的，有没有开着的菜单、对话框（内容还没拉到的也算）、盖住项目页的一层 */
const covered = (...sides: (SideName | undefined)[]) => openLayers('[role="dialog"], [role="alertdialog"], [role="menu"], dialog[open], [data-dialog-cover]').some(el => { const side = sideOf(el); return !side || sides.includes(side); });
const drawn = (el: Element) => el.getClientRects().length > 0;
/** 正写着字的框 */
const writingIn = () => { const el = document.activeElement!; return isTextField(el) && drawn(el) ? el : null; };
/** 点完以后这么久，光标已经在它该在的地方 */
const TAP_MS = 100;
/** 按住不放时，下一次重复最晚这么久以后来 */
const REPEAT_MS = 1000;
/** 这么久之内又按一下是连按：人还没看见第一下做了什么 */
const DOUBLE_PRESS_MS = 500;

/** 屏幕上的一半（MobileShell.jsx 的 each） */
interface Seen {
  id: Half['id']; side?: SideName; terminal: Ref | null; docs: unknown; project: unknown;
  /** 终端就在眼前，没被盖住 */
  reading: boolean;
  /** 它的会话列表露着，或者只被一页盖着 */
  listShown: boolean;
}

interface TabletKeysProps<S extends Ref> {
  /** 键盘在的那一半；看得见的各半，也有它 */
  current: Seen; seen: Seen[];
  /** 开着的终端。左边没站着会话列表时，按它们的顺序换会话 */
  tabs: Ref[];
  /** 左边站着一列会话列表；放得下，只是收起来了 */
  standing: boolean; fits: boolean;
  sessions: S[]; username: string;
  /** 就在眼前的终端。顶栏的「等你」（TabletHeader.tsx）不管用量、抽屉：它们开着时看不见它 */
  onScreen: (Ref | null)[];
  onOpen: (session: Ref) => void;
  /** 让会话列表露出来：放得下就站在左边，不然在这一半里，盖着终端，或者换下盖着它的那一页 */
  onShowList: (half: Seen) => void;
  /** 有一份会话列表盖着当前的终端时才给 */
  onCloseList?: () => void;
  /** 键盘正在用着：光标放进当前会话的输入框，接着打的字进它 */
  onTypeHere: () => void;
}

export default function TabletKeys<S extends Ref>({ current, seen, tabs, standing, fits, sessions, username, onScreen, onOpen, onShowList, onCloseList, onTypeHere }: TabletKeysProps<S>) {
  useTabletMouse();
  const { side } = current;
  /** 打的字进哪一半的会话：当前这一半的。它是文档、项目页，下面没有会话时，是旁边看得见的那个。正挑着会话时哪个都不进 */
  const into = current.terminal ? (current.reading ? current : undefined) : current.docs || current.project ? seen.find(half => half.reading && half.terminal) : undefined;
  const from = current.terminal ?? into?.terminal ?? null;
  /**
   * 打的字不转到别的会话去：上一回写着字的框要是不在 into 里，接着打的字哪儿都不进，等人点一下别处、用一次快捷键。
   * 正往里打字的会话在别处停掉了、新建的会话起来占了它的位置、项目页上的待办存好收起来了，都是这样；
   * 不等的话，剩下的半句连同回车会发给另一个 agent。
   */
  const lastField = useRef<Element | null>(null);
  const typeHere = () => { lastField.current = null; onTypeHere(); };
  /**
   * 打开会话、收起列表的那个键：松开之前重复的、紧接着又按的都不算，不然就发给了程序。Android 的 Chrome 不说哪个是重复的，
   * 「松开」也可能因为键盘换了地方没告诉这里：过了 until 又来的、没写着是重复的，算重新按的。
   */
  const held = useRef<{ key: string; until: number; again: number } | null>(null);
  const hold = (key: string, doublePress = DOUBLE_PRESS_MS) => { const now = performance.now(); held.current = { key, until: now + REPEAT_MS, again: now + doublePress }; };
  /** 人往里写过字的框 */
  const written = useRef(new WeakSet<EventTarget>());
  /** 盖着这一半的那一页、它的列表上新建会话的表单里，有没有写了一半的字：收起来就没了。就地改的待办一离开就存好，光标在里面时才算 */
  const halfWritten = ({ side }: Seen) => [...document.querySelectorAll<HTMLInputElement>('[data-page] :is(input, textarea), .mobile-session-list form :is(input, textarea)')].some(el =>
    written.current.has(el) && el.value && isTextField(el) && drawn(el) && sideOf(el) === side && !el.matches('.mobile-column *, [type=search], .project-todo-edit:not(:focus)'));
  /** 打开这个会话会收起写了一半的字。在哪一半打开：split/halves.ts 的 open() */
  const inTheWay = (key: string) => halfWritten(seen.find(({ terminal }) => terminal && sessionKey(terminal.machineId, terminal.sessionId) === key)
    ?? seen.find(({ terminal, docs, project }) => !terminal && !docs && !project) ?? current);

  function step(by: number) {
    // 「需要你」那一组里的是重复的，它们的 data-row 以「! 」开头（MobileSessionList.jsx）
    const rows = standing ? [...document.querySelectorAll<HTMLElement>('.mobile-column .mobile-session-row')].filter(row => !row.dataset.row!.startsWith('! ')) : null;
    const keys = rows ? rows.map(row => row.dataset.row!) : tabs.map(tab => sessionKey(tab.machineId, tab.sessionId));
    const at = from ? keys.indexOf(sessionKey(from.machineId, from.sessionId)) : -1, next = at < 0 && by < 0 ? keys.length - 1 : at + by;
    if (!keys[next] || inTheWay(keys[next])) return;
    if (rows) {
      rows[next].scrollIntoView({ block: 'nearest' });
      rows[next].click();
    } else onOpen(tabs[next]);
    typeHere();
  }
  useSessionShortcuts({
    search() {
      const half = [current, ...seen].find(({ terminal, listShown }) => terminal || listShown) ?? current;
      if (!standing) {
        if (!fits && (half.docs || half.project) && halfWritten(half)) return;
        flushSync(() => onShowList(half));
      }
      const at = standing || fits ? undefined : half.side;
      const field = [...document.querySelectorAll<HTMLInputElement>(`[${SESSION_SEARCH_ATTR}]`)].find(el => drawn(el) && sideOf(el) === at);
      field?.focus();
      field?.select();
    },
    previous: () => step(-1),
    next: () => step(1),
    'next-waiting'() {
      const { next } = waitingElsewhere(sessions, username, from, onScreen);
      if (!next || inTheWay(sessionKey(next.machineId, next.sessionId))) return;
      onOpen(next);
      typeHere();
    },
  }, { busy: () => covered(side), altGraph: true });

  useEscape(onCloseList && (() => {
    const focused = document.activeElement as HTMLElement;
    // 正填着新建会话的表单，或者填了一半去搜索：先只离开这一格，填的还在
    if ((isTextField(focused) || focused.closest('form') || focused instanceof HTMLSelectElement) && (!focused.hasAttribute(SESSION_SEARCH_ATTR) || halfWritten(current))) { hold('Escape', 0); focused.blur(); return; }
    hold('Escape');
    onCloseList();
    typeHere();
  }));
  // 列表盖住了终端：键盘不留在下面的输入框里，不然 Esc 停下的是 agent
  const listOver = !!onCloseList;
  useEffect(() => {
    const focused = document.activeElement as HTMLElement;
    if (listOver && focused.closest('.mobile-terminal')) focused.blur();
  }, [listOver]);

  const onKeyDown = useCommittedCallback((e: KeyboardEvent) => {
    const focused = document.activeElement!;
    // 软键盘开着时（keyboard-focus.ts）回车照旧只收起它，不打开第一条结果
    const list = !document.documentElement.hasAttribute('data-keyboard') && focused.closest('.mobile-session-list');
    if (list) {
      const opened = handleSearchKey(e, list);
      if (e.key === 'Enter' && e.defaultPrevented) hold('Enter');   // 打开了会话，或者文件夹
      if (opened) { typeHere(); return; }
    }
    if (!into || !isLetter(e) || isTextEntry(focused) || focused instanceof HTMLSelectElement || covered(side, into.side)) return;
    const last = lastField.current;
    if (last && !(last.closest('.mobile-terminal') && drawn(last) && sideOf(last) === into.side)) return;
    e.preventDefault();   // 字由输入框自己放进去：换了焦点以后浏览器还补不补这个字，各家不一样
    window.dispatchEvent(new CustomEvent(FOCUS_TERMINAL_EVENT, { detail: { ...into.terminal, key: e.key } }));
  });
  /**
   * 点终端：键盘回到它。xterm 拦下了按下去那一下，光标不会自己离开会话搜索、页上的格子、点过的按钮。
   * 鼠标点的，光标直接进输入框；手指点的只放开，不然 Android 会把收着的软键盘带出来。软键盘正开着时不动它。
   */
  const onTerminal = useCommittedCallback((e: MouseEvent, byMouse: boolean) => {
    const focused = document.activeElement as HTMLElement;
    if (!(e.target as Element).closest('.xterm') || focused.closest('.mobile-terminal') || document.documentElement.hasAttribute('data-keyboard')) return;
    if (byMouse && isTextField(focused)) typeHere(); else focused.blur();
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>, down = { clientX: 0, clientY: 0 };
    const remember = () => { lastField.current = writingIn() ?? lastField.current; };
    /** 手指、鼠标点过：光标还留在原来的框里（挪了挪光标、滑了滑终端、按了底下那排键），就还是在写它 */
    const onPointer = () => { clearTimeout(timer); timer = setTimeout(remember, TAP_MS); };
    const listeners: [keyof WindowEventMap, (e: any) => void, boolean?][] = [
      ['keydown', onKeyDown],
      // 手指点开了会话，那一行不占着焦点：不然方向键从它走起
      ['click', (e: MouseEvent) => { if ((e.target as Element).closest('.mobile-session-row')) (document.activeElement as HTMLElement).blur(); }],
      ['input', (e: Event) => { written.current.add(e.target!); }],
      ['focusin', remember],
      ['pointerdown', (e: PointerEvent) => { lastField.current = null; down = e; onPointer(); }, true],
      ['mousedown', (e: MouseEvent) => { if (e.button === 0) onTerminal(e, true); }, true],
      ['pointerup', (e: PointerEvent) => {
        if (e.pointerType !== 'mouse' && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) <= TAP_PX) onTerminal(e, false);
        onPointer();
      }, true],
      ['pointercancel', onPointer, true],
      ['click', onPointer, true],
      ['keydown', (e: KeyboardEvent) => {
        const press = held.current, now = performance.now();
        if (!press) return;
        if (e.key !== press.key || (!e.repeat && now > press.until)) { held.current = null; return; }
        press.until = now + REPEAT_MS;
        e.preventDefault();
        e.stopImmediatePropagation();
      }, true],
      ['keyup', (e: KeyboardEvent) => { const press = held.current; if (e.key === press?.key) press.until = press.again; }, true],
    ];
    for (const [type, listener, capture] of listeners) window.addEventListener(type, listener, capture);
    return () => { clearTimeout(timer); for (const [type, listener, capture] of listeners) window.removeEventListener(type, listener, capture); };
  }, [onKeyDown, onTerminal]);

  return null;
}
