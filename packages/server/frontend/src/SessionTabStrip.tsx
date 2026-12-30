import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { DndContext, MouseSensor, TouchSensor, useDraggable, useSensor, useSensors } from '@dnd-kit/core';
import ContextMenu from './LazyMenu';
import SessionHarnessBadge from './SessionHarnessBadge';
import { EditableText } from './SessionTabs';
import { SessionLight } from './SessionListParts';
import { LazyDialog } from './LazyPanel';
import { composerSession } from './composer-session';
import { DRAGGABLE_TOUCH_ACTION, MOUSE_DRAG_ACTIVATION, TOUCH_DRAG_ACTIVATION } from './dnd-activation';
import { flattenFolderPaths, needsYouSessions } from './folder-tree';
import { Icon, type IconName } from './icons';
import { useT } from './i18n/react';
import { lazyPanel } from './lazy-chunk';
import { effectiveSessionPhase } from './pixel-office/sessionPhase';
import type { AgentPhase } from './pixel-office/types';
import type { HarnessSession } from './session-harness';
import { isSameSession, sessionKey } from './session-key';
import { sessionLightTitle } from './session-light';
import { getRunningSessionTitle, sessionAddress } from './session-list-utils';
import { sessionMenuItems, type MenuItem, type RowMenuActions } from './session-row-menu';
import { clampDrag, dropIndex, moveTab, tabHints, type Slot } from './session-tab-order';
import { sessionDrag, useSessionDrag } from './split/session-drag';
import { useTheme } from './theme';
import type { ProjectFolder } from './useProjectFolders';
import { useSidewaysScroll } from './useSidewaysScroll';
import './session-tab-strip.css';

// 终端上方的一条标签（「会话标签位置」选了顶部时，docs/appearance.md）：开着的会话按保存的顺序排，用起来和浏览器的标签一样。
// 这里只管画和操作；开哪个、关了之后切到哪个、顺序存在哪，都由 Dashboard 决定。
//
// 键盘：方向键 / Home / End 只挪焦点，回车或空格才切过去。每切到一个标签就要在开发机上打开它的终端、按这个窗口的大小
// 排一遍，路过的不该都这样来一次。焦点还在标签上时终端不抢焦点（TerminalPanel.jsx），用鼠标点、按回车切过去的才交给终端。

const SessionSharing = lazyPanel(() => import('./SessionSharing'));
const SessionTransfer = lazyPanel(() => import('./SessionTransfer'));

interface Term { machineId: string; sessionId: string; cwd?: string; command?: string[] }
type ListedSession = Term & HarnessSession & RowSession & { statusPhase?: AgentPhase; pendingName?: string; autoSpawned?: boolean };
type RowSession = Parameters<typeof sessionMenuItems>[1];
type Actions = Omit<RowMenuActions<ListedSession>, 'folderPaths' | 'onShare' | 'onTransfer'>;

interface Props extends Pick<Actions, 'onTitleSource' | 'onPinSession' | 'onNeedsYouHidden' | 'onPinInFolder' | 'onMoveSession' | 'splitWith'> {
  /** 开着的会话，按标签的顺序 */
  terminals: Term[];
  sessions: ListedSession[];
  /** 当前会话；onShow 为假时正看着别的视图（用量、看板、像素），没有哪个标签和下面的内容连着 */
  active: Term | null;
  shown: boolean;
  /** 左右分屏时另一半里的会话 */
  beside?: Term | null;
  connection: { machines: { machineId: string }[] | null; ready: boolean; reported: ReadonlySet<string> };
  selfUsername: string;
  token: string;
  isAdmin: boolean;
  projectFolders: ProjectFolder[] | null;
  migrationActions?: Pick<Actions, 'onMigrate' | 'migrationFor'>;
  onRenameSession: (machineId: string, sessionId: string, name: string) => void;
  onSelect: (term: Term) => void;
  /** 关掉这些标签（会话照常运行）。keep：一次关好几个时留下来的那个，当前标签也在关掉的里面就切到它 */
  onClose: (terms: Term[], keep?: Term) => void;
  onReorder: (terms: Term[]) => void;
  onNewSession: () => void;
  onMoveToSidebar: () => void;
}

interface TabView {
  term: Term; key: string; session?: ListedSession;
  title: string; hint: string;
  /** 断线、会话结束、开发机离线时没有状态灯 */
  phase: AgentPhase | null; ended: boolean; offline: boolean;
  status: string;
  /** 在等人处理（同侧栏的「需要你处理」） */
  waiting: boolean;
}

const keyOf = (term: Term) => sessionKey(term.machineId, term.sessionId);

function useTabViews({ terminals, sessions, connection, selfUsername }: Props): TabView[] {
  const t = useT();
  const waiting = useMemo(() => new Set((needsYouSessions(sessions, selfUsername) as Term[]).map(keyOf)), [sessions, selfUsername]);
  const named = terminals.map(term => {
    const session = sessions.find(s => isSameSession(s, term.machineId, term.sessionId));
    return { ...term, term, session, autoSpawned: session?.autoSpawned, title: getRunningSessionTitle(session ?? term) as string };
  });
  const hints = tabHints(named);
  return named.map(({ term, session, title }, i) => {
    const { connected, ended, away } = composerSession(term, sessions, connection.machines, connection.ready, connection.reported);
    const phase = connected ? effectiveSessionPhase(session!) : null;
    return {
      term, key: keyOf(term), session, title, hint: hints[i], phase, ended, offline: away,
      status: phase ? sessionLightTitle(phase)
        : t(ended ? 'sessions.tabEnded' : away ? 'pixel.phaseOffline' : 'dashboard.awaitingSession'),
      waiting: connected && waiting.has(keyOf(term)),
    };
  });
}

/** 没有状态灯的标签用什么图标说明 */
const stateIcon = (tab: TabView): IconName | undefined => tab.ended ? 'x-circle' : tab.offline ? 'power' : undefined;

export default function SessionTabStrip(props: Props) {
  const { terminals, active, shown, beside, token, isAdmin, projectFolders, onSelect, onClose, onReorder, onNewSession, onMoveToSidebar } = props;
  const T = useTheme(), t = useT();
  const tabs = useTabViews(props);
  const activeKey = active && keyOf(active), besideKey = beside && keyOf(beside);
  const list = useRef<HTMLDivElement>(null);
  const { before, after, onScroll } = useSidewaysScroll(list, tabs.length);

  // ── 当前标签一直看得见：切了标签、多了少了标签、窗口变窄 ──
  useEffect(() => {
    const strip = list.current!;
    const reveal = () => {
      const tab = strip.querySelector<HTMLElement>('[data-active="true"]');
      if (!tab) return;
      // 两头渐隐的那一截（样式里的 24px）不算看得见。不用 scrollIntoView：它会连外层一起滚
      const from = tab.offsetLeft - 24, to = tab.offsetLeft + tab.offsetWidth + 24;
      if (from < strip.scrollLeft) strip.scrollLeft = from;
      else if (to > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = to - strip.clientWidth;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [activeKey, terminals.length]);

  // ── 焦点：Tab 键只停在一个标签上，方向键在标签之间走 ──
  const [focused, setFocused] = useState<string | null>(null);
  const stop = [focused, activeKey].find(key => tabs.some(tab => tab.key === key)) ?? tabs[0]?.key;
  const tabButton = (key: string) => [...list.current!.querySelectorAll<HTMLElement>('[role=tab]')].find(el => el.dataset.key === key);
  // 焦点所在的标签关掉、改完名之后，焦点接着落在哪个标签上（渲染完才有那个按钮）
  const focusNext = useRef<string | null>(null);
  const lastKeys = useRef<string[]>([]);
  useLayoutEffect(() => {
    // 开发机回话说改好名了：同一个位置换了 key，按钮重建，焦点就没了。当前标签不用管：它的终端这时会来拿焦点
    const keys = tabs.map(tab => tab.key), at = focused === null || keys.includes(focused) ? -1 : lastKeys.current.indexOf(focused);
    if (at >= 0 && keys.length === lastKeys.current.length && keys[at] !== activeKey) focusNext.current = keys[at];
    lastKeys.current = keys;
    const key = focusNext.current;
    if (key === null) return;
    focusNext.current = null;
    tabButton(key)?.focus({ preventScroll: true });
  });
  // 焦点在标签上时换了当前标签（关掉了当前的、按了切换会话的快捷键）：焦点跟过去
  useLayoutEffect(() => {
    if (activeKey && document.activeElement?.closest('[role=tab]') && list.current!.contains(document.activeElement)) tabButton(activeKey)?.focus({ preventScroll: true });
  }, [activeKey]);

  function select(tab: TabView) {
    // 焦点留在标签上的话终端不会来拿（见上），所以先放掉
    if (list.current!.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    onSelect(tab.term);
  }

  /** 关标签都走这里。焦点正在要关的标签上（按 Delete、键盘打开的菜单）：挪到留下的或旁边的那个 */
  function close(terms: Term[], keep?: Term) {
    const at = tabs.findIndex(tab => tab.key === (document.activeElement as HTMLElement).dataset.key);
    if (at >= 0 && terms.includes(tabs[at].term)) focusNext.current = keep ? keyOf(keep) : (tabs[at + 1] ?? tabs[at - 1])?.key ?? null;
    onClose(terms, keep);
  }

  function onKeyDown(event: KeyboardEvent) {
    const target = event.target as HTMLElement;
    if (target.getAttribute('role') !== 'tab' || event.altKey || event.ctrlKey || event.metaKey) return;
    const at = tabs.findIndex(tab => tab.key === target.dataset.key);
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (next !== undefined) {
      const key = tabs[(next + tabs.length) % tabs.length].key;
      tabButton(key)!.focus();
    } else if (event.key === 'Enter' || event.key === ' ') {
      // 不等浏览器把它变成一次点击：那时焦点已经进了终端，这个键会接着打进去
      select(tabs[at]);
    } else if (event.key === 'Delete') {
      close([tabs[at].term]);
    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      const { left, bottom } = target.getBoundingClientRect();
      setMenu({ x: left, y: bottom, key: tabs[at].key });
    } else return;
    event.preventDefault();
  }

  // ── 拖动换位：被拖的跟着指针走，别的让出位置，松手才真的换 ──
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: MOUSE_DRAG_ACTIVATION }),
    useSensor(TouchSensor, { activationConstraint: TOUCH_DRAG_ACTIVATION }),
  );
  const [drag, setDrag] = useState<{ key: string; slots: Slot[]; dx: number; dropped?: boolean } | null>(null);
  const from = drag ? tabs.findIndex(tab => tab.key === drag.key) : -1;
  // 按了 Esc，或者拖到一半多了少了标签（量过的位置就对不上了）：当没在拖
  const dragging = drag && !drag.dropped && from >= 0 && drag.slots.length === tabs.length ? drag : null;
  // 拖到下面终端区的左半、右半是要分屏：标签条里不换位，它回到原来的位置
  const held = useSessionDrag(), leaving = held !== null && held.side !== null;
  const to = !dragging ? -1 : leaving ? from : dropIndex(dragging.slots, from, dragging.dx);
  function shiftOf(i: number): CSSProperties | undefined {
    if (!dragging || leaving) return undefined;
    if (i === from) return { transform: `translateX(${clampDrag(dragging.slots, from, dragging.dx)}px)` };
    const width = dragging.slots[from].width;
    if (i > from && i <= to) return { transform: `translateX(${-width}px)` };
    if (i < from && i >= to) return { transform: `translateX(${width}px)` };
    return undefined;
  }
  // 拖的时候焦点还在终端里，Esc 会打断正在干活的 agent。所以从拖起到松手都由这里接走（按住不放会连着来）；
  // dnd-kit 那边留到松手才结束，松手那一下的点击由它拦
  const holding = !!drag;
  useEffect(() => {
    if (!holding) return undefined;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setDrag(cur => cur && { ...cur, dropped: true });
      sessionDrag.cancel();
    };
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [holding]);

  // ── 菜单 ──
  /** key：在哪个标签上点的右键；空白处是 null；'all' 是末尾那个按钮列出的全部标签 */
  const [menu, setMenu] = useState<{ x: number; y: number; key: string | null; all?: boolean } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [sharing, setSharing] = useState<ListedSession | null>(null);
  const [transferring, setTransferring] = useState<ListedSession | null>(null);
  const folderPaths = useMemo(() => projectFolders && flattenFolderPaths(projectFolders), [projectFolders]);

  function tabMenu(key: string | null): MenuItem[] {
    const toSidebar: MenuItem = { label: t('sessions.tabsToLeft'), icon: 'panel-left', onClick: onMoveToSidebar };
    const at = tabs.findIndex(tab => tab.key === key);
    if (at < 0) return [{ label: t('mobile.newSessionButton'), icon: 'plus', onClick: onNewSession }, toSidebar];
    const { term, session } = tabs[at];
    const rest = terminals.filter(other => other !== term), right = terminals.slice(at + 1);
    const actions = { ...props, ...props.migrationActions, folderPaths, onShare: setSharing, onTransfer: isAdmin ? setTransferring : undefined };
    return [
      ...(session ? [...sessionMenuItems(actions, session, term.machineId, () => setEditing(key)), null] : []),
      { label: t('docs.closeTab'), icon: 'close', onClick: () => close([term]) },
      ...(rest.length ? [{ label: t('sessions.closeOtherTabs'), onClick: () => close(rest, term) }] : []),
      ...(right.length ? [{ label: t('sessions.closeTabsToRight'), onClick: () => close(right, term) }] : []),
      null,
      toSidebar,
    ];
  }
  const allTabs = (): MenuItem[] => tabs.map(tab => ({
    label: [tab.title, tab.hint, (tab.waiting || !tab.phase) && tab.status].filter(Boolean).join(' · '),
    icon: tab.waiting ? (tab.phase === 'done' ? 'check-circle' : 'warning') : stateIcon(tab), checked: shown && tab.key === activeKey, onClick: () => select(tab),
  }));

  function openMenu(event: MouseEvent, key: string | null) {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: event.clientX, y: event.clientY, key });
  }
  /** 就在眼前的会话在等人，不用标签再提醒 */
  const inView = (key: string) => shown && (key === activeKey || key === besideKey);
  const waitingTabs = tabs.filter(tab => tab.waiting && !inView(tab.key)).length;
  const allTitle = t('sessions.allTabs', { count: tabs.length }) + (waitingTabs ? ` · ${t('sessions.needsYou', { count: waitingTabs })}` : '');

  return <div className="session-tabs" data-session-tabs
    // 从这里打开的菜单和对话框挂在 body 上，React 仍把里面的右键冒泡到这里：不归标签条管
    onContextMenu={event => { if (event.currentTarget.contains(event.target as Node)) openMenu(event, null); }}>
    <DndContext sensors={sensors} autoScroll={{ canScroll: el => !drag?.dropped && !sessionDrag.over() && el === list.current }} accessibility={SILENT}
      onDragStart={({ active: { id } }) => {
        setDrag({
          key: String(id), dx: 0,
          slots: [...list.current!.children].map(el => ({ left: (el as HTMLElement).offsetLeft, width: (el as HTMLElement).offsetWidth })),
        });
        const tab = tabs.find(({ key }) => key === id)!;
        sessionDrag.start(tab.term, tab.title);
      }}
      onDragMove={({ delta }) => setDrag(cur => cur && { ...cur, dx: delta.x })}
      onDragEnd={() => { if (!sessionDrag.drop() && dragging && to !== from) onReorder(moveTab(terminals, dragging.key, to)); setDrag(null); }}
      onDragCancel={() => { sessionDrag.cancel(); setDrag(null); }}>
      <div className="session-tabs-list" role="tablist" aria-label={t('sessions.openTabs')} ref={list}
        data-more-before={before} data-more-after={after} data-dragging={!!dragging} onScroll={onScroll} onKeyDown={onKeyDown}
        onFocus={event => setFocused((event.target as HTMLElement).dataset.key ?? null)}
        // 切到别的窗口也会触发，那时焦点其实还在这个标签上
        onBlur={event => { if (event.target !== document.activeElement && !event.currentTarget.contains(event.relatedTarget)) setFocused(null); }}>
        {tabs.map((tab, i) => <Tab key={tab.key} tab={tab} active={shown && tab.key === activeKey} current={tab.key === activeKey} beside={shown && tab.key === besideKey}
          stop={tab.key === stop} style={shiftOf(i)} held={!!dragging && i === from}
          onSelect={() => select(tab)} onClose={() => close([tab.term])} onMenu={event => openMenu(event, tab.key)}
          rename={editing !== tab.key ? undefined : (name, refocus) => {
            setEditing(null);
            if (refocus) focusNext.current = tab.key;
            if (name) props.onRenameSession(tab.term.machineId, tab.term.sessionId, name);
          }} />)}
      </div>
    </DndContext>
    <button type="button" className="session-tabs-tool" title={t('mobile.newSessionButton')} aria-label={t('mobile.newSessionButton')} onClick={onNewSession}>
      <Icon name="plus" size={15} /></button>
    <button type="button" className="session-tabs-tool session-tabs-all" title={allTitle} aria-label={allTitle} aria-haspopup="menu" aria-expanded={!!menu?.all}
      // 菜单开着时再点一下是收起：不让这次按下先把它关掉、随后的点击又打开
      onMouseDown={event => { if (menu?.all) event.stopPropagation(); }}
      onClick={event => {
        const { right, bottom } = event.currentTarget.getBoundingClientRect();
        setMenu(menu?.all ? null : { x: right, y: bottom, key: null, all: true });
      }}>
      <Icon name="chevron-down" size={15} />
      {waitingTabs > 0 && <span className="session-tabs-dot" style={{ background: T.danger }} />}
    </button>
    {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.all ? allTabs() : tabMenu(menu.key)} onClose={() => setMenu(null)} />}
    {sharing && createPortal(<LazyDialog dialog={SessionSharing} token={token} session={sharing} onClose={() => setSharing(null)} />, document.body)}
    {transferring && createPortal(<LazyDialog dialog={SessionTransfer} token={token} session={transferring} onClose={() => setTransferring(null)} />, document.body)}
  </div>;
}

// dnd-kit 自带的英文读屏提示说的是「按空格拿起」：这里拖动只有指针能用，不念
const quiet = () => undefined;
const SILENT = {
  announcements: { onDragStart: quiet, onDragOver: quiet, onDragEnd: quiet, onDragCancel: quiet },
  screenReaderInstructions: { draggable: '' },
};

function Tab({ tab, active, current, beside, stop, held, style, rename, onSelect, onClose, onMenu }: {
  tab: TabView;
  /** 终端就在下面开着的那个；current：同一个会话，但正看着别的视图时也算 */
  active: boolean; current: boolean;
  /** 在左右分屏的另一半里 */
  beside: boolean;
  /** Tab 键停在它上面 */
  stop: boolean;
  held: boolean; style?: CSSProperties;
  /** 正在改名时才给；name 为 null = 没改 */
  rename?: (name: string | null, refocus: boolean) => void;
  onSelect: () => void; onClose: () => void; onMenu: (event: MouseEvent) => void;
}) {
  const T = useTheme(), t = useT();
  const { setNodeRef, listeners } = useDraggable({ id: tab.key, disabled: !!rename });
  const { term, session, title, hint, phase, status, waiting } = tab;
  const icon = stateIcon(tab);
  const where = beside && t('split.otherSide');
  const tooltip = [title, sessionAddress(term), session?.cwd || term.cwd, status, where].filter(Boolean).join('\n');
  const submit = (refocus: boolean) => (value: string, prefilled: string) => rename!(value.trim() !== prefilled ? value : null, refocus);
  return <div ref={setNodeRef} className="session-tab" data-active={active} data-current={current} data-beside={beside} data-held={held}
    data-waiting={waiting && !active && !beside ? (phase === 'done' ? 'done' : 'answer') : undefined} data-gone={!phase}
    style={{ touchAction: DRAGGABLE_TOUCH_ACTION, ...style }}
    {...listeners}
    // 按下不拿走焦点：在终端里打着字拖一下、关掉别的标签，接着还能打。中键同时拦掉浏览器的自动滚动
    onMouseDown={event => { if (event.button === 0) listeners?.onMouseDown(event); event.preventDefault(); }}
    onAuxClick={event => { if (event.button === 1) onClose(); }}
    onContextMenu={onMenu}>
    {rename ? <span className="session-tab-rename"><EditableText value={title} ariaLabel={t('sessions.menuRename')} T={T}
      onSubmit={submit(true)} onBlur={submit(false)} onCancel={() => rename(null, true)} /></span>
      : <button type="button" role="tab" id={current ? 'session-tab-current' : beside ? 'session-tab-beside' : undefined} data-key={tab.key} aria-selected={active} tabIndex={stop ? 0 : -1}
        title={tooltip} aria-label={[title, hint, status, where].filter(Boolean).join(', ')} onClick={onSelect}>
        {phase ? <SessionLight phase={phase} /> : icon ? <Icon name={icon} size={13} /> : <span className="session-tab-unknown" />}
        {session && <SessionHarnessBadge session={session} />}
        <span className="session-tab-name">{title}</span>
        {hint && <span className="session-tab-hint">{hint}</span>}
      </button>}
    <button type="button" className="session-tab-close" tabIndex={-1} title={t('sessions.closeTabTitle')} aria-label={t('docs.closeTabNamed', { title })} onClick={onClose}>
      <Icon name="close" size={12} /></button>
  </div>;
}
