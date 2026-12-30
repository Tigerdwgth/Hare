import AccountQuotaBar from './AccountQuota';
import { hasSavedTabs, useOpenTerminals } from './useOpenTerminals';
import ErrorText from './ErrorText';
import ReconnectBanner from './ReconnectBanner';
import ConfirmDialog from './ConfirmDialog';
import { ConfirmContext } from './useConfirm';
import { useOverlayClose } from './useDialogFocus';
import { MIGRATE_LAYER } from './layers';
import useRelay from './useRelay';
import { useAccountProfile } from './useAccountProfile';
import { FolderDocsProvider } from './docs/FolderDocsProvider';
import { flushSync, preload } from 'react-dom';
import monoFont from './assets/fonts/tDbv2o-flEEny0FZhsfKu5WU4zr3E_BX0PnT8RD8yKwBNntkaToggR7BYRbKPxDcwg.woff2';
import { launchSession } from './launch-session';
import { DefaultMachineProvider } from './DefaultMachine';
import { useDocumentTitle } from './useDocumentTitle';
import { FeishuEnabled, forgetLinkedProject, returningProject, useLinkedProject } from './feishu';
import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { composerSession, useTerminalLink } from './composer-session';
import { createDraftStore } from './composer-drafts';
import NoticeStack from './NoticeStack';
import { canMigrate, isOpenMigration } from './migrations';
import useBuildWatch from './useBuildWatch';
// 点小人打开会话时要拼启动命令（与侧栏点会话走同一套规则）
import { getRunningSessionCommand, getRunningSessionTitle, stopSessionPrompt } from './session-list-utils';
import { sendSlashCommand } from './slash-commands';
import SessionTabs from './SessionTabs';
import { useCommittedCallback } from './useCommittedCallback';
import { useTheme } from './theme';
import useResizable from './useResizable';
import { useQuotaHidden } from './quota-hidden';
import { createSessionId, getLaunchCommand } from './launch-config';
import { FULL_VIEWPORT_HEIGHT } from './mobile-layout-config';
import { loadTabsPosition, OPEN_TERMINALS_KEY } from './machine-prefs';
import * as split from './split/halves';
import { useDesktopSplit } from './split/useDesktopSplit';
import { useHalfActivation } from './split/useHalfActivation';
import { useKeyboardPlace } from './split/useKeyboardPlace';
import { ELSEWHERE, HalfPlace, HERE } from './split/half-place';
import HalfHeading from './split/HalfHeading';
import EmptyHalf from './split/EmptyHalf';
import LazySplitTools from './split/LazySplitTools';
import { Beside } from './split/beside';
import './split/split.css';
import { compareMachineId } from './machine-name';
import { effectiveSessionPhase } from './pixel-office/sessionPhase';
import { mergeTownSessions } from './session-merge';
import { foldersByMachine, launchDefaultFolder, needsYouSessions } from './folder-tree';
import { useAttentionFavicon } from './useAttentionFavicon';
import { useSessionShortcuts, visibleSessionRows, SESSION_SEARCH_ATTR } from './session-shortcuts';
import { resizeKeyDelta } from './resize-keys';
import { sessionKey, isSameSession, renameOpenTerminals } from './session-key';
import { createLastViewed } from './last-viewed';
import { lazyPanel, loadFolderLaunch, loadSessionDocuments, prefetchChunk } from './lazy-chunk';
import { LazyDialog, LazyPanel } from './LazyPanel';
import { useDocClient } from './docs/doc-client';
import useDocsPanelLayout from './docs/useDocsPanelLayout';
import { insertPathIntoSession } from './docs/insert-path';
import { useSessionShow } from './docs/useSessionShow';
import { focusDocument, inFront, NO_SESSION, useDocTabs } from './docs/doc-tabs';
import { SessionShowProvider, ShowBanner } from './docs/ShowIndicators';
import { encodeInput, FOCUS_TERMINAL_EVENT } from './terminal-input';
import { useProjectPage } from './project/page-source';
import { UNFILED, UNFILED_FOLDER } from './project/waiting';
import RebalanceSuggestions from './RebalanceSuggestions';
import { AccountLanguageSync } from './account-language-sync';
import { AccountAccentSync } from './account-accent-sync';
import { parseOpenTarget, useDeepLinkOpen } from './deep-link';
import { chooseTabsPosition, useOpeningOrder, useSidebarFollowsTabs, useTabsPosition } from './session-tabs-position';
import './sidebar.css';
import ViewSwitcher from './ViewSwitcher';
import RailButton from './RailButton';
import { useT } from './i18n/react';
import { Icon, ICON_BUTTON_BOX } from './icons';
import { DIRECT_FEATURE, directUrlsOf } from './direct-urls';

// 只在切到对应视图时才用到的大块（像素引擎、markdown 解析、用量图表）按需加载，
// 不进首屏包 —— 大多数时候只开终端，用不着它们。
// 断网、部署后旧分块已删掉时会拉不到：外面都套 LazyPanel，在原位置说明，不整页白屏。
const loadTerminalPanel = () => import('./TerminalPanel');
const TerminalPanel = lazyPanel(loadTerminalPanel);
// 首个终端不等点开才下载终端分块（xterm 在里面）：上次开着终端就马上拉，否则空闲时拉
prefetchChunk(loadTerminalPanel, hasSavedTabs(OPEN_TERMINALS_KEY));
const PixelView = lazyPanel(() => import('./PixelView'));
// 管理员才用、偶尔才开的弹窗
const AddUser = lazyPanel(() => import('./AddUser'));
const MachinesPanel = lazyPanel(() => import('./MachinesPanel'));
const ChangePasswordModal = lazyPanel(() => import('./ChangePasswordModal'));
const UsagePanel = lazyPanel(() => import('./UsagePanel'));
// 会话间消息抽屉：只有点开「消息」才用到
// 任务看板（含抽屉、新建表单）：只有切到「看板」才用到
const MigrateDialog = lazyPanel(() => import('./MigrateDialog'));
// 终端右边的面板（markdown 解析、代码高亮都在这一块里）：打开文档、看板或项目文件夹时才用到
const SessionDocuments = lazyPanel(loadSessionDocuments);
const FolderProjectPanel = lazyPanel(() => import('./FolderProjectPanel'));
const loadSettings = () => import('./DesktopSettings');
const SettingsModal = lazyPanel(loadSettings);
prefetchChunk(loadSettings);
// 新建会话的对话框：空闲时先拉好，点开当场出来
const FolderLaunch = lazyPanel(loadFolderLaunch);
prefetchChunk(loadFolderLaunch);
// 终端上方的会话标签：「会话标签位置」选了顶部才用到
const loadTabStrip = () => import('./SessionTabStrip');
const SessionTabStrip = lazyPanel(loadTabStrip);
if (loadTabsPosition() === 'top') prefetchChunk(loadTabStrip, true);

// 侧栏窄于这个宽度换紧凑排版（拖动侧栏时跨过它要立刻换，见 useResizable 的 breakpoints）
const COMPACT_SIDEBAR_WIDTH = 240;
const refOf = ({ machineId, sessionId }) => ({ machineId, sessionId });
/** 把键盘焦点交给一个看得见的终端。typing：触屏上正在别处打字，键盘开着 */
const focusTerminal = (ref, typing = false) => window.dispatchEvent(new CustomEvent(FOCUS_TERMINAL_EVENT, { detail: { ...refOf(ref), typing } }));

export default function Dashboard({ token, onLogout, onAuthFailed, onTokenRenewed, isDark, onToggleTheme }) {
  preload(monoFont, { as: 'font', type: 'font/woff2', crossOrigin: 'anonymous' });
  const T = useTheme();
  const t = useT();
  const sidebar = useResizable({ collapsedWidth: 56, breakpoints: [COMPACT_SIDEBAR_WIDTH] });
  const tabsPosition = useTabsPosition();
  const movingTabs = useSidebarFollowsTabs(tabsPosition, sidebar);
  const [sidebarTab, setSidebarTab] = useState('running');
  const docTabs = useDocTabs();   // 右侧面板里开着的标签，每个会话一组
  const [drafts] = useState(createDraftStore);
  const linkedProject = useLinkedProject();
  const [showAddUser, setShowAddUser]       = useState(false);
  const [showMachines, setShowMachines]     = useState(() => new URLSearchParams(location.search).get('panel') === 'machines');   // 开发机台账（仅管理员）
  const [showSettings, setShowSettings]     = useState(() => new URLSearchParams(location.search).has('feishu') && !returningProject());   // 设置面板（开发机负载）
  const [viewMode, setViewMode]             = useState('terminal');
  // 应用内确认框：{ title, message, confirmLabel, onConfirm }；里面的组件用 useConfirm() 打开它
  const [confirming, setConfirming] = useState(null);
  const { tabs: openTerminals, setTabs: setOpenTerminals, error: tabError } = useOpenTerminals(OPEN_TERMINALS_KEY);
  const [isMobile, setIsMobile] = useState(() => window.innerWidth < 768);
  const looseTabs = !!docTabs.groups[NO_SESSION]?.tabs.length;
  const { halves, setHalves, row, attachRow, rowWidth, roomToSplit, splitShown, onScreen, front, fraction, resizeHalves } = useDesktopSplit({
    terminals: openTerminals, linked: () => !!parseOpenTarget(location.search, location.hash), narrow: isMobile, pages: looseTabs,
  });
  const { session: active, terminal: activeTerminal } = front;
  // A launch destination belongs to the pending request, never to a restored tab.
  const launchFolders = useRef(new Map());
  const openTerminalsRef = useRef([]);
  useEffect(() => { openTerminalsRef.current = openTerminals; }, [openTerminals]);
  const activeSessionsRef = useRef([]);
  const [lastViewed] = useState(createLastViewed);
  useEffect(() => { if (active) lastViewed.see(sessionKey(active.machineId, active.sessionId)); }, [active, lastViewed]);

  // 关闭几个 tab（不杀进程）。relay 也会来关，拿到的是旧闭包：读的是 ref 而不是 state。
  // 一律按 machineId + sessionId 认会话：两台机器上同名会话 很常见（见 session-key.js）。
  // keep：眼前的也关掉时换成哪个；没指明就回到上次看的。
  function closeTerminals(terms, keep) {
    for (const { machineId, sessionId } of terms) {
      launchFolders.current.delete(sessionKey(machineId, sessionId));
      drafts.drop(machineId, sessionId);
    }
    const remaining = openTerminalsRef.current.filter(t => !terms.some(term => isSameSession(t, term.machineId, term.sessionId)));
    openTerminalsRef.current = remaining;
    setOpenTerminals(remaining);
    // 已经不在的会话（上次留下的标签）不切过去：那里只有一片空终端
    const next = keep ?? lastViewed.latest(remaining.filter(t => activeSessionsRef.current.some(s => isSameSession(s, t.machineId, t.sessionId))));
    setHalves(cur => split.leave(cur, terms, next ? refOf(next) : null));
  }
  const closeTerminal = (machineId, sessionId) => closeTerminals([{ machineId, sessionId }]);

  // 改名成功，开着的标签必须跟着换（与手机版同一份规则，见 session-key.js）
  function followRename(machineId, oldSessionId, newSessionId) {
    setOpenTerminals(prev => renameOpenTerminals(prev, machineId, oldSessionId, newSessionId));
    docTabs.move(sessionKey(machineId, oldSessionId), sessionKey(machineId, newSessionId));
    docsPanel.moveOpen(docsScope({ machineId, sessionId: oldSessionId }), docsScope({ machineId, sessionId: newSessionId }));
    drafts.rename(machineId, oldSessionId, newSessionId);
    lastViewed.rename(machineId, oldSessionId, newSessionId);
    setHalves(cur => split.rename(cur, machineId, oldSessionId, newSessionId));
  }

  const [openWs, setOpenWs] = useState(null);   // 已经连上的那条连接：断线时留着旧的，重连上了才换
  const {
    ws, wsReady, connection, send, machineSnapshot, machines: onlineMachines, machineLoad, awayMachines, reportedMachines, hasReported,
    activeSessions, shownSessions, isStopping, isAdmin, username, relayFeatures, publicHttpsOrigin, hideOthers, toggleHideOthers,
    migrations, projectFolders, accounts, hasAccounts, refreshQuota, quotaRefreshing, notices, dismiss, notify,
    stopSession, renameSession, setTitleSource, pinSession, setNeedsYouHidden,
  } = useRelay(token, { onAuthFailed, onCloseSession: closeTerminal, onSessionRenamed: followRename, onOpen: setOpenWs });
  useEffect(() => {
    activeSessionsRef.current = activeSessions;
    for (const s of activeSessions) launchFolders.current.delete(sessionKey(s.machineId, s.sessionId));
  }, [activeSessions]);

  // 线上换了前端产物（部署只 rsync dist、不重启服务）→ 提示这个开着好几天的标签页去刷新。
  // 不自动刷：页面上可能有没发出去的输入框内容，什么时候重载由用户决定。
  useBuildWatch(() => notify(t('dashboard.newBuild'), 'info', {
    sticky: true, actionLabel: t('common.refresh'), onAction: () => window.location.reload(),
  }));
  // 深链接 /?open=<machineId::sessionId>（菜单栏状态灯点会话时打开）：会话出现就切过去，等不到就提示一句
  useDeepLinkOpen({
    activeSessions, onlineMachines, ready: wsReady,
    onOpen: (s) => openTerminal(s.machineId, s.sessionId, getRunningSessionCommand(s), s.cwd),
    notify, dismiss,
  });
  const tabsOnTop = tabsPosition === 'top' && !isMobile;
  const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [launchFolder, setLaunchFolder] = useState(null);
  const [newSession, setNewSession] = useState(null);
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  // 个人信息（昵称 / 头像）。走 HTTP 而不是 whoami：昵称改完要立刻生效，
  // 而 whoami 来自要隔很久才续期的 JWT，那里塞不进会变的字段。
  const { profile, setProfile, error: profileError } = useAccountProfile(token);
  // 读文档清单 / 正文 / 文档里的图片（docs/doc-client.js）。回执按请求配对，别的标签页、别人点开的文件不会串进来
  const docClient = useDocClient(openWs);
  const [migrateTarget, setMigrateTarget] = useState(null);  // 迁移对话框 { machineId, sessionId, migrationId }
  const rebalance = migrations.available && <RebalanceSuggestions loads={machineLoad} onPick={setMigrateTarget} />;

  // relay 的 session_list 只含在线机器的会话（getAllSessions 遍历的就是在线机器），机器表只看 machine_list
  const machines = useMemo(() => onlineMachines
    .map(m => ({ machineId: m.machineId, defaultWorkDir: m.defaultWorkDir || '' }))
    // 与会话分组同一顺序（machineId），不随 machine_list 的连接先后变（见 machine-name.js）
    .sort((a, b) => compareMachineId(a.machineId, b.machineId)), [onlineMachines]);

  const listed = ref => ref ? shownSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId)) : undefined;
  const listedSession = listed(activeTerminal);
  // 刷新期间已经结束的会话不留一片空终端：它的机器第一次报来的清单里没有它，就回到空页（分着屏时收起那一半）
  const awaitingReport = useRef(halves.shown.flatMap(half => half.session ?? []));
  useEffect(() => {
    const due = awaitingReport.current.filter(ref => reportedMachines.has(ref.machineId));
    if (!due.length) return;
    awaitingReport.current = awaitingReport.current.filter(ref => !due.includes(ref));
    const ended = due.filter(ref => !shownSessions.some(s => isSameSession(s, ref.machineId, ref.sessionId)));
    if (ended.length) setHalves(cur => split.leave(cur, ended, null));
  }, [shownSessions, reportedMachines, setHalves]);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)');
    const handler = (e) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  /** place：放在屏幕的哪里（split/halves.ts 里的一种摆法），默认换掉当前那一半 */
  function openTerminal(machineId, sessionId, command, cwd, folderId, place = split.open) {
    const ref = { machineId, sessionId };
    const exists = openTerminals.some(t => isSameSession(t, machineId, sessionId));
    const launchCommand = getLaunchCommand(command);
    if (!exists) {
      if (folderId) launchFolders.current.set(sessionKey(machineId, sessionId), folderId);
      setOpenTerminals(prev => [...prev, { machineId, sessionId, cwd, command: launchCommand }]);
      // open_terminal 由 TerminalPanel useEffect 在注册 listener 后发送（保证时序）
    }
    setHalves(cur => place(cur, ref));
    setViewMode('terminal');
    askKeyboard();
    if (isMobile) setMobileMenuOpen(false);
  }

  // ── 会话快捷键（session-shortcuts.ts）──────────────────────
  // 侧栏收着 / 停在「目录」页时先摊开会话列表：搜索框和会话行都在那里
  function showSessionList() {
    flushSync(() => {
      if (isMobile) setMobileMenuOpen(true);
      else if (sidebar.collapsed) sidebar.toggle();
      setSidebarTab('running');
    });
  }
  useSessionShortcuts({
    search() {
      showSessionList();
      const input = document.querySelector(`[${SESSION_SEARCH_ATTR}]`);
      input?.focus();
      input?.select();
    },
    previous: () => stepSession(-1),
    next: () => stepSession(1),
    'next-waiting'() {
      const waiting = needsYouSessions(activeSessions, username);
      if (!waiting.length) return;
      const at = waiting.findIndex(s => isSameSession(activeTerminal, s.machineId, s.sessionId));
      const target = waiting[(at + 1) % waiting.length];
      openTerminal(target.machineId, target.sessionId, getRunningSessionCommand(target), target.cwd);
    },
  });
  function stepSession(delta) {
    if (tabsOnTop) {
      const at = openTerminals.indexOf(activeTerminal);
      const next = openTerminals[at < 0 && delta < 0 ? openTerminals.length - 1 : at + delta];
      if (next) selectTab(next);
      return;
    }
    showSessionList();
    const rows = visibleSessionRows();
    if (!rows.length) return;
    const at = activeTerminal ? rows.findIndex(row => row.dataset.sessionKey === sessionKey(activeTerminal.machineId, activeTerminal.sessionId)) : -1;
    const next = at < 0 ? (delta > 0 ? 0 : rows.length - 1) : at + delta;
    if (next < 0 || next >= rows.length) return;
    rows[next].scrollIntoView?.({ block: 'nearest' });
    rows[next].querySelector('.sess-name').click();
  }

  // ── 终端上方的标签（SessionTabStrip.tsx）──────────────────
  function selectTab(term) {
    // 切过去之后文档会铺满、盖住终端：回到并排。看的是要去的那个会话：每个会话各记开没开
    if (!split.isSplit(halves) && docsPanel.expanded && docsPanel.isOpen(docsScope(term))) docsPanel.toggleExpanded();
    openTerminal(term.machineId, term.sessionId, term.command, term.cwd);
  }

  async function launchInDir(cwd, command, mid, folderId) {
    const launchCommand = getLaunchCommand(command);
    const sessionId = createSessionId(launchCommand);
    await launchSession(ws, { machineId: mid, sessionId, command: launchCommand, cwd, folderId });
    openTerminal(mid, sessionId, launchCommand, cwd, folderId);
  }

  // 断线重连期间这几个操作发不出去：直接说清楚，不能装作做成了（列表里先摘掉，
  // 下一轮 active_sessions 又冒出来），更不能把还在握手的连接拿去 send —— 那会抛异常
  const notConnected = () => notify(t('dashboard.notConnected'), 'error');

  // ── 右侧面板（docs/project-docs.md 第 1 节）─────────────────
  // 每个会话一组标签，跟着当前会话走；没有打开会话时另有一组。
  const showEnabled = Array.isArray(relayFeatures) && relayFeatures.includes('show/1');
  // 终端直连（direct-terminal.ts）：relay 会签票时才试；开发机开没开看 machine_list 里的 direct
  const directEnabled = Array.isArray(relayFeatures) && relayFeatures.includes(DIRECT_FEATURE);
  const panelScope = activeTerminal ? sessionKey(activeTerminal.machineId, activeTerminal.sessionId) : NO_SESSION;
  const docsScope = term => showEnabled ? JSON.stringify([username, term.machineId, term.sessionId]) : '';
  const docsPanel = useDocsPanelLayout(activeTerminal ? docsScope(activeTerminal) : NO_SESSION, rowWidth);

  // ── 左右分屏（docs/split-view.md）────────────────────────────
  /** 左边（左半，或者文档面板左边的终端）占几分之几。画在哪由那一行的 --split 定，窗口变宽变窄时不等它 */
  const leftShare = rowWidth ? split.clampShare(splitShown ? fraction : 1 - docsPanel.width / rowWidth, rowWidth) : 0.5;
  const otherTerminal = onScreen.find(half => !half.active)?.terminal;
  const halfAt = side => onScreen.find(half => half.side === side);
  /** 收起一半。收起的是一页：它的标签归剩下的那个会话，但不摆到眼前 */
  function closeHalf(half) {
    const left = onScreen.find(({ id }) => id !== half.id);
    if (!half.terminal && left.terminal) docTabs.move(NO_SESSION, left.scope, false);
    setHalves(cur => split.close(cur, half.id));
  }
  const activation = useHalfActivation(splitShown, {
    activate: side => setHalves(cur => split.activate(cur, halfAt(side)?.id)), takeKeyboard: giveKeyboard,
  });
  function swapHalves() {
    setHalves(split.swap);
    askKeyboard();
  }
  /** 菜单里的「分屏打开」；它已经在屏幕上时是「左右对调」 */
  const splitWith = !roomToSplit || viewMode !== 'terminal' || !(splitShown || activeTerminal) ? undefined : {
    onScreen: ref => onScreen.some(half => isSameSession(half.terminal, ref.machineId, ref.sessionId)),
    swap: splitShown ? swapHalves : undefined,
    open: session => openTerminal(session.machineId, session.sessionId, getRunningSessionCommand(session), session.cwd, undefined, split.beside),
  };

  const docsAvailable = !!activeTerminal || looseTabs;
  /** 当前这一半的文档开着没有：分着屏时盖着终端，不分屏时在旁边 */
  const docsOpen = docsAvailable && (front.covered || (!split.isSplit(halves) && docsPanel.open));
  // 只在终端视图里显示；窄屏放不下并排，直接铺满
  const docsShown = !splitShown && docsOpen && viewMode === 'terminal';
  const docsExpanded = docsPanel.expanded || front.covered || isMobile;
  /** 正显示着的面板：不分屏时至多一个，分着屏时每半各一个 */
  const shownPanels = splitShown ? (viewMode === 'terminal' ? onScreen.filter(half => half.covered) : []) : docsShown ? onScreen : [];
  // 看过的面板一直挂着：切会话、收起面板、去看别的视图再回来，里面的看板和文档都不重新加载
  const [keptPanels, setKeptPanels] = useState([]);
  const shownScopes = shownPanels.map(half => half.scope).join('\n'), loose = halves.shown.some(half => !half.session);
  useEffect(() => {
    setKeptPanels(prev => {
      const live = new Set(openTerminals.map(term => sessionKey(term.machineId, term.sessionId)));
      const next = prev.filter(scope => live.has(scope) || (scope === NO_SESSION && loose));
      for (const scope of shownScopes.split('\n')) if (scope && !next.includes(scope)) next.push(scope);
      return next.length === prev.length && next.every((scope, i) => scope === prev[i]) ? prev : next;
    });
  }, [shownScopes, openTerminals, loose]);
  const panels = [...new Set([...keptPanels, ...shownPanels.map(half => half.scope)])].flatMap(scope => {
    const terminal = openTerminals.find(term => sessionKey(term.machineId, term.sessionId) === scope);
    return terminal || (scope === NO_SESSION && loose) ? [{ scope, terminal, half: shownPanels.find(half => half.scope === scope) }] : [];
  });
  /** 会话所在 git 工作区的顶层优先（会话在里面 cd 来 cd 去，清单不跟着重置）；开发机还会按它再算一遍项目根。 */
  function docsCwdOf(terminal) {
    const listed = activeSessions.find(s => isSameSession(s, terminal.machineId, terminal.sessionId));
    return listed?.git?.root || listed?.cwd || terminal.cwd || '';
  }
  // 断线说在哪里：屏幕上有终端就写在它的标题行里，终端不变高矮；文档铺满时盖住了标题，写在文档上面；其余视图用横幅
  const docsCover = docsShown && docsExpanded;
  const link = useTerminalLink(activeTerminal, activeSessions, machineSnapshot, connection, reportedMachines);
  const offlineBar = link.offline && <ReconnectBanner {...link.offline} />;
  /** 终端那一行就在眼前，没被对话框、别的视图盖住 */
  const terminalsInView = viewMode === 'terminal' && !(isMobile && mobileMenuOpen) && !migrateTarget && !launchFolder && !newSession
    && !showSettings && !(isAdmin && showMachines) && !showAddUser && !showPasswordModal;

  /** 键盘交给当前那一半：它的终端；文档盖着终端时是那份文档 */
  function giveKeyboard(typing) {
    const at = front.side ? `[data-side=${front.side}]` : '';
    if (front.covered || docsCover) focusDocument(row.current.querySelector(`.docs-panel:not([inert])${at}`));
    else if (activeTerminal) focusTerminal(activeTerminal, typing);
  }
  const askKeyboard = useKeyboardPlace(row, viewMode === 'terminal'
    ? { side: front.side, key: [front.id, front.side, front.scope, front.covered || docsCover, docsShown].join() } : null, giveKeyboard);

  /** 打开或收起一半里的文档：分着屏时盖在它的终端上，不分屏时在旁边。会话各记各的，另一半收起之后还是那样 */
  function showDocs(half, open) {
    docsPanel.setOpenOf(half.terminal ? docsScope(half.terminal) : NO_SESSION, open);
    setHalves(cur => split.cover(cur, half.id, open && split.isSplit(cur) ? true : null));
  }
  function toggleDocsPanel() {
    // 在别的视图（像素 / 用量 / 看板）里点「文档」：回到终端视图并把面板打开，而不是把看不见的面板关掉
    setViewMode('terminal');
    if (viewMode !== 'terminal' && docsOpen) return;
    showDocs(front, !docsOpen);
    if (front.covered || docsCover) askKeyboard();   // 终端又露出来了
  }
  /** 「并排 / 展开」。没有会话的一页占满着：放回空白旁边 */
  function toggleDocsExpanded() {
    if (front.covered) showDocs(front, true);
    if (!front.covered || docsPanel.expanded) docsPanel.toggleExpanded();
  }

  /** 侧栏里点开的东西（项目文件夹、「目录」里的文件）：在右侧开一个标签。分着屏时放在没有会话的那一半，两半都是会话就盖在当前那一半上 */
  function presentFromSidebar(openTab) {
    const page = halves.shown.find(half => !half.session), half = page ? { id: page.id, scope: NO_SESSION } : front;
    openTab(half.scope);
    setViewMode('terminal');
    setMobileMenuOpen(false);
    if (!split.isSplit(halves)) { docsPanel.present(); return; }
    showDocs(half, true);
    setHalves(cur => split.activate(cur, half.id));
  }
  const openProject = (folderId) => presentFromSidebar(scope => docTabs.openProject(scope, folderId));
  const previewMd = (path, machineId) => presentFromSidebar(scope => docTabs.openFile(scope, machineId, path));
  // 链接里点名的、从飞书授权回来的项目文档。刷新不靠这里：标签自己记得开着哪一份。就在眼前的不用再开
  const toOpen = useRef(linkedProject);
  const openLinkedProject = useCommittedCallback(() => {
    // 等 relay 说了它会什么：在那之前面板不按会话分，这一开就成了每个会话的面板都开着
    if (!toOpen.current || !Array.isArray(relayFeatures)) return;
    const { folderId, visit } = toOpen.current;
    toOpen.current = null;
    forgetLinkedProject();
    if (shownPanels.some(({ scope }) => inFront(docTabs.groups[scope], folderId, visit))) return;
    presentFromSidebar(scope => docTabs.openProject(scope, folderId, visit && { visits: [visit], index: 0 }));
  });
  useEffect(() => { openLinkedProject(); }, [openLinkedProject, relayFeatures]);
  // 没有会话时打开的标签，跟进接着打开的第一个会话；面板铺满时不盖住刚打开的终端。刷新之前就收起了的（null）不摆到眼前
  const looseTabsShown = useRef(null);
  useEffect(() => { if (panelScope === NO_SESSION) looseTabsShown.current = docsShown; }, [panelScope, docsShown]);
  const adoptTabs = useCommittedCallback(() => {
    if (loose || !docTabs.groups[NO_SESSION]) return;
    docTabs.move(NO_SESSION, panelScope, looseTabsShown.current !== null);
    if (looseTabsShown.current && !docsExpanded) docsPanel.present();
  });
  useEffect(() => { adoptTabs(); }, [adoptTabs, panelScope, loose]);
  // 从项目页去一个会话：终端打开，这一页留在它旁边；窄窗口放不下两样，只看终端
  const { page, waiting } = useProjectPage(relayFeatures, {
    username, reported: reportedMachines, openFolder: openProject,
    openSession: (ref, folderId) => {
      if (split.isSplit(halves)) {
        // 这一页盖着当前那一半：会话放到另一半去。要看的就是这一页下面那个：收起这一页
        const under = isSameSession(activeTerminal, ref.machineId, ref.sessionId);
        openListed(ref, undefined, (cur, to) => split.open(cur, to, under ? front.id : cur.shown.find(half => half.id !== front.id).id));
        return;
      }
      docTabs.openProject(sessionKey(ref.machineId, ref.sessionId), folderId);
      docsPanel.setOpenOf(docsScope(ref), !isMobile);
      if (docsPanel.expanded) docsPanel.toggleExpanded();
      openListed(ref);
    },
  }, activeSessions, projectFolders.folders);
  const renderProject = (folderId, tab) => {
    const folder = folderId === UNFILED ? page && UNFILED_FOLDER : projectFolders.folders?.find(f => f.id === folderId && f.panel);
    return folder && <FolderProjectPanel {...tab} page={page} folder={folder} token={token} onLaunch={setLaunchFolder} />;
  };

  // 「把路径给 agent」：路径进这份文档所属会话的终端输入（不回车），焦点交回终端，接着就能打字。文档盖着终端时先让开
  function insertDocPath(half, path) {
    if (!insertPathIntoSession(send, half.terminal, path)) { notConnected(); return false; }
    if (half.covered || isMobile) showDocs(half, false);
    else if (docsPanel.expanded) docsPanel.toggleExpanded();
    askKeyboard();
    return true;
  }

  const sessionShow = useSessionShow({
    client: docClient,
    docTabs,
    enabled: showEnabled,
    username,
    sessions: activeSessions,
    // 键盘在的那一半排最后（useSessionShow.ts 的 viewing）
    current: terminalsInView ? [...onScreen].sort((a, b) => Number(a.active) - Number(b.active)).flatMap(half => listed(half.terminal) ?? []) : [],
    covers: ref => isMobile || (split.isSplit(halves) && !onScreen.find(half => isSameSession(half.terminal, ref.machineId, ref.sessionId))?.covered),
    onOpen: ref => {
      if (split.isSplit(halves)) showDocs(onScreen.find(half => isSameSession(half.terminal, ref.machineId, ref.sessionId)), true);
      else docsPanel.present();
    },
    onError: (message) => notify(message, 'error'),
  });

  function askToStop(machineId, sessionId) {
    // 已经在停了（右键菜单还能点到）：不再问、不再发第二次
    if (isStopping(machineId, sessionId)) return;
    if (!hasReported(machineId)) { notConnected(); return; }
    // 确认语写清楚是哪台机器的哪个会话、在跑什么（原来固定写「claude 进程」，bash 会话也这么说）
    const session = activeSessions.find(s => isSameSession(s, machineId, sessionId));
    setConfirming({
      title: t('sessions.stopConfirmTitle'),
      message: stopSessionPrompt(machineId, session, sessionId),
      confirmLabel: t('sessions.stopConfirmButton'),
      onConfirm: () => stopSession(machineId, sessionId),
    });
  }

  // 项目页、迁移对话框里点会话名 = 打开那个会话的终端（与侧栏点会话同一套启动命令规则）
  const openListed = useCommittedCallback((ref, folderId, place) => {
    const found = activeSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
    if (!found) { notify(t('dashboard.sessionGone'), 'error'); return; }
    openTerminal(found.machineId, found.sessionId, getRunningSessionCommand(found), found.cwd, folderId, place);
  });
  // ── 跨机迁移 ──────────────────────────────────────────────
  // 会话行与右键菜单里的迁移入口（relay 不支持迁移时整组不给）
  const migrationActions = migrations.available ? {
    sessionMigrations: migrations.sessionBadges,
    migrationFor: migrations.forSession,
    onMigrate: (machineId, sessionId, migrationId) => setMigrateTarget({ machineId, sessionId, migrationId: migrationId || null }),
  } : undefined;
  const closeMigrate = useCallback(() => setMigrateTarget(null), []);
  const migrateOverlay = useOverlayClose(closeMigrate);
  // 对话框里「打开新会话」：新会话可能还没出现在列表里（目标机下一轮 active_sessions 才带上）
  function openSessionFromMigration(ref) {
    const found = activeSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
    if (!found) { notify(t('dashboard.migratedNotListed'), 'error'); return; }
    setMigrateTarget(null);
    openTerminal(found.machineId, found.sessionId, getRunningSessionCommand(found), found.cwd);
  }
  function migrateDialogSession(target) {
    const found = activeSessions.find(s => isSameSession(s, target.machineId, target.sessionId));
    return {
      machineId: target.machineId, sessionId: target.sessionId,
      title: found ? getRunningSessionTitle(found) : target.sessionId,
      agent: found?.agent, conversationId: found?.conversationId,
    };
  }

  // 标题栏的 Opus / Fable。切换前要先 Ctrl+C：正在干活、或停着等你回答时会把它打断，先问一句
  function switchModel(terminal, model) {
    const busy = ['working', 'permission', 'question'].includes(effectiveSessionPhase(listed(terminal)));
    if (!busy) { sendModelCommand(terminal, model); return; }
    setConfirming({
      title: t('dashboard.modelInterruptTitle'), message: t('dashboard.modelInterrupt', { model }),
      confirmLabel: t('dashboard.modelInterruptButton'), onConfirm: () => sendModelCommand(terminal, model),
    });
  }
  /** 断线由哪一半的标题行来说（「立即重连」只放一个）：当前那一半，它没有会话时是另一半 */
  const speaker = onScreen.find(half => half.active && half.terminal) ?? onScreen.find(half => half.terminal);
  function headingOf(half) {
    const { id, terminal, side, active: focused, covered } = half;
    const session = listed(terminal), migration = session && migrations.forSession(session.machineId, session.sessionId);
    const migrating = isOpenMigration(migration) ? migration : null;
    return <HalfHeading key={id} terminal={terminal} session={session} side={side} active={focused} quiet={id !== speaker.id}
      sessions={activeSessions} machines={machineSnapshot} connection={connection} reported={reportedMachines}
      readable={terminalsInView && !docsCover && !covered} send={send}
      onModel={model => switchModel(terminal, model)} onStop={() => askToStop(terminal.machineId, terminal.sessionId)}
      onMigrate={migrations.available && (migrating || canMigrate(session)) ? () => setMigrateTarget({ ...refOf(terminal), migrationId: migrating?.id }) : undefined}
      onSplit={!side && roomToSplit ? () => setHalves(cur => split.split(cur)) : undefined} onCloseHalf={side && (() => closeHalf(half))}
    />;
  }

  // 向这个终端发送 /model <model>，快速切换模型省 token。
  // 先 Ctrl+C 打断当前输出回到输入框（和 /clear、/compact 按钮同一套路），再发命令。
  // 问那一句的时候可能断过线：按下去用的是那一刻的连接。命令分几次发，中途重连了不接到新的那条上。
  const sendModelCommand = useCommittedCallback((term, model) => {
    const socket = ws;
    if (socket?.readyState !== WebSocket.OPEN || !hasReported(term.machineId)) { notConnected(); return; }
    sendSlashCommand(text => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({
        type: 'terminal_input', machineId: term.machineId, sessionId: term.sessionId, data: encodeInput(text),
      }));
    }, `/model ${model.toLowerCase()}`);
  });

  // 像素小镇的会话列表。必须记住引用：PixelView 的主 effect 以它为依赖，每换一个新数组就
  // 重算一遍楼层规划、重读一遍 localStorage 里的座位表 —— 而 Dashboard 的重渲染多得很
  // （提示、连接状态、拖侧栏宽度时每个 pointermove 都是一次）。
  const townSessions = useMemo(() => mergeTownSessions(activeSessions, openTerminals), [activeSessions, openTerminals]);
  // 小镇一台机器一栋楼、一个文件夹一间房：从全局的项目文件夹里取出每台机器用到的那几个（见 folder-tree.js）
  const townFolders = useMemo(() => foldersByMachine(projectFolders.folders, townSessions), [projectFolders.folders, townSessions]);

  const viewTitles = {
    pixel: t('dashboard.viewPixel'), usage: t('dashboard.viewUsage'),
  };
  // 标签页标题前的 (N) 和图标上的圆点：N = 侧栏「需要你处理」里的会话数，像素 / 用量页也保留
  const waitingCount = useMemo(() => needsYouSessions(activeSessions, username).length, [activeSessions, username]);
  useDocumentTitle(listedSession, viewTitles[viewMode], waitingCount);
  useAttentionFavicon(waitingCount > 0);

  const compact = !isMobile && !sidebar.collapsed && sidebar.width < COMPACT_SIDEBAR_WIDTH;
  // 顶栏：窄窗口放视图切换和额度条，宽窗口只放额度条，没有额度可看就不占这一行
  const quotaHidden = useQuotaHidden().bar;
  const topBar = isMobile || (hasAccounts && !quotaHidden);
  const openSettings = () => { setMobileMenuOpen(false); setShowSettings(true); };
  const toolbarButton = { ...ICON_BUTTON_BOX, color: T.textMuted, borderRadius: T.radiusSm,
    background: 'none', border: '1px solid transparent', cursor: 'pointer' };
  // 从设置里打开另一个对话框：设置先收起，不叠两层
  const leaveSettings = open => () => { setShowSettings(false); open(true); };

  // 文档开关 + 主视图切换：侧栏顶部（桌面）或顶栏（窄窗口）画的是同一组按钮
  const viewSwitcher = {
    viewMode,
    onSelect: setViewMode,
    views: [
      { key: 'terminal', icon: 'terminal', name: t('dashboard.viewTerminal'), railName: t('dashboard.viewTerminalRail') },
      { key: 'pixel', icon: 'gamepad', name: t('dashboard.viewPixel') },
      { key: 'usage', icon: 'chart', name: t('dashboard.viewUsage') },
    ],
    docs: { shown: docsOpen && viewMode === 'terminal', enabled: docsAvailable, onToggle: toggleDocsPanel },
  };

  const tabStrip = tabsOnTop && openTerminals.length > 0;
  const terminalPanels = useOpeningOrder(openTerminals);
  // 会话的右键菜单要用的：侧栏的会话行和上方的标签是同一份
  const rowActions = {
    token, isAdmin, selfUsername: username, projectFolders: projectFolders.folders, migrationActions,
    onRenameSession: renameSession, onTitleSource: setTitleSource, onPinSession: pinSession, onNeedsYouHidden: setNeedsYouHidden,
    onMoveSession: projectFolders.moveSession, onPinInFolder: projectFolders.pinInFolder, splitWith,
  };

  return (
    <ConfirmContext.Provider value={setConfirming}>
    <DefaultMachineProvider onlineMachines={machineSnapshot} token={token} profile={profile} onSaved={setProfile}>
    <FeishuEnabled.Provider value={Array.isArray(relayFeatures) && relayFeatures.includes('feishu-doc-sync/1')}>
    <SessionShowProvider value={sessionShow}><FolderDocsProvider value={{client:docClient, token, folders:projectFolders.folders, machines:onlineMachines, sessions:activeSessions, features:relayFeatures, publicHttpsOrigin, isAdmin}}>
      {/* 窄屏会话行保留紧凑的操作按钮，给标题留出空间。 */}
      <style>{`
        * { box-sizing: border-box; }
        ::-webkit-scrollbar { width: 4px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: ${T.borderHover}; border-radius: ${T.radiusPill}; }
        .sidebar-btn:not(:disabled):hover { background: ${T.bgHover} !important; color: ${T.textPrimary} !important; }
        .view-pill:not(:disabled):hover { background: ${T.bgHover} !important; }
        .sidebar-btn:not(:disabled):active, .view-pill:not(:disabled):active { background: ${T.border} !important; }
        .sidebar-btn:focus-visible, .view-pill:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 1px; }
        @container (max-width: 560px) { .terminal-title:has(.terminal-reconnect) + .terminal-tools > .terminal-actions { display: none !important; } }
        @media (max-width: 768px) {
          button:not(:where(.sidebar-compact *)), [role="button"]:not(:where(.sidebar-compact *)), a:not(:where(.sidebar-compact *)) { min-height: 44px; min-width: 44px; }
          .sess-item button { min-width: 0; min-height: 0; }
          .terminal-title { min-height: 44px !important; }
          .sess-item { padding: 0.5rem 0.6rem !important; }
        }
      `}</style>

      <div style={{
        display: 'flex', height: FULL_VIEWPORT_HEIGHT,
        background: T.bgBase, color: T.textPrimary,
        fontFamily: T.fontSans, overflow: 'hidden',
      }}>
        {/* 移动端汉堡按钮 */}
        {isMobile && !mobileMenuOpen && (
          <button onClick={() => setMobileMenuOpen(true)}
            aria-label={t('dashboard.openSidebar')} title={t('dashboard.openSidebar')}
            style={{
              position: 'fixed', top: 8, left: 8, zIndex: 1001,
              background: T.bgCard, border: `1px solid ${T.border}`,
              color: T.textPrimary, borderRadius: T.radiusSm,
              cursor: 'pointer', padding: '6px 8px', display: 'inline-flex',
            }}>
            <Icon name="menu" size={18} />
          </button>
        )}

        {/* 移动端遮罩层 */}
        {isMobile && mobileMenuOpen && (
          <div className="hare-fade" onClick={() => setMobileMenuOpen(false)}
            style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 999 }} />
        )}

        {/* ── 左侧面板 ── */}
        <div className={compact ? 'workspace-sidebar sidebar-compact' : 'workspace-sidebar'} style={{
          width: isMobile ? '280px' : `${sidebar.width}px`,
          flexShrink: 0,
          background: T.material,
          borderRight: `1px solid ${T.border}`,
          display: 'flex', flexDirection: 'column',
          transition: sidebar.dragging || movingTabs ? 'none' : 'width 0.2s ease, transform 0.25s ease',
          overflow: 'hidden', position: isMobile ? 'fixed' : 'relative',
          ...(isMobile ? {
            top: 0, left: 0, bottom: 0, zIndex: 1000,
            transform: mobileMenuOpen ? 'translateX(0)' : 'translateX(-100%)',
            boxShadow: mobileMenuOpen ? T.shadow : 'none',
          } : {}),
          animation: isMobile ? 'none' : 'slideIn var(--hare-dur) var(--hare-ease-out)',
        }}>
          {/* 折叠按钮 */}
          {!isMobile && <button
            onClick={sidebar.toggle}
            style={{
              position: 'absolute', top: '6px', zIndex: 2,
              // 折叠成窄条时居中占满一行，展开时靠右上角
              ...(sidebar.collapsed ? { left: '7px', right: '7px' } : { right: '6px', width: T.controlSize }),
              height: T.controlSize, padding: 0, lineHeight: 1,
              background: T.bgHover, border: `1px solid ${T.border}`, color: T.textSecondary,
              cursor: 'pointer', fontSize: '0.8rem', fontWeight: 600,
              borderRadius: T.radiusSm, transition: 'color 0.15s',
            }}
            title={t(sidebar.collapsed ? 'dashboard.expandSidebar' : 'dashboard.collapseSidebar')}
          >
            {sidebar.collapsed ? '»' : '«'}
          </button>}
          {!isMobile && (
            <div style={{
              padding: sidebar.collapsed ? '34px 0 8px' : compact ? '8px 32px 8px 6px' : '8px 32px 8px 12px',
              borderBottom: `1px solid ${T.border}`,
            }}>
              <ViewSwitcher layout={sidebar.collapsed ? 'rail' : 'sidebar'} {...viewSwitcher} />
            </div>
          )}

          {/* Session Tabs */}
          {isMobile || !sidebar.collapsed ? (
            <>
              <div className="sidebar-create-actions" style={{ display: 'flex', alignItems: 'center', gap: compact ? '4px' : '6px', margin: '6px 8px' }}>
                <button aria-label={t('mobile.newSessionButton')} onClick={() => setNewSession({})}
                  style={{ flex: '1 1 0', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: T.space1, padding: compact ? '6px 4px' : '6px', background: T.accentFill, color: T.onAccent, border: '1px solid transparent', borderRadius: T.radiusSm, fontSize: T.fontBody }}>
                  <Icon name="plus" size={14} /><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t('mobile.newSessionButton')}</span>
                </button>
                {projectFolders.available && <button type="button" aria-label={t('sessions.newFolder')} title={t('sessions.newFolder')}
                  // 不抢焦点：命名框开着时再点一下不会先让它失焦（失焦 = 取消或按已起的名字建）
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => { setSidebarTab('running'); projectFolders.startCreateFolder(null); }}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '6px', background: T.bgCard, color: T.accent, border: `1px solid ${T.border}`, borderRadius: T.radiusSm }}>
                  <Icon name="folder-plus" size={14} />
                </button>}
                <button type="button" className="sidebar-btn" onClick={openSettings}
                  title={t('dashboard.settings')} aria-label={t('dashboard.settings')} style={toolbarButton}
                ><Icon name="settings" /></button>
              </div>
              <Beside.Provider value={otherTerminal ? sessionKey(otherTerminal.machineId, otherTerminal.sessionId) : null}><SessionTabs {...rowActions} compact={compact}
                tab={sidebarTab} onTabChange={setSidebarTab}
                activeSessions={shownSessions}
                awayMachines={awayMachines}
                openTerminals={openTerminals}
                active={active}
                onOpen={openTerminal}
                onClose={closeTerminal}
                onStop={askToStop}
                onCreateFolder={projectFolders.createFolder}
                folderDraft={projectFolders.draft}
                onStartCreateFolder={projectFolders.startCreateFolder}
                onCancelCreateFolder={projectFolders.cancelCreateFolder}
                onRenameFolder={projectFolders.renameFolder}
                onDeleteFolder={projectFolders.deleteFolder}
                onMoveFolder={projectFolders.moveFolder}
                onPinFolder={projectFolders.pinFolder}
                onOpenProject={openProject}
                onLaunchFolder={setLaunchFolder}
                waiting={waiting}
                ws={ws}
                machines={onlineMachines}
                loading={machineSnapshot === null}
                onLaunch={(cwd, command, machineId) => setNewSession({ sourceDirectory: { cwd, machineId }, initialCommand: command })}
                onPreviewMd={previewMd}
              /></Beside.Provider>
            </>
          ) : (
            // 折叠成窄条：页签 + 设置，图标带名字；点页签 = 展开侧栏并直接进那个页签
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px', padding: '8px 0', overflowY: 'auto' }}>
              {[['running', 'sessions', t('sessions.tabSessions')], ['files', 'folder', t('sessions.tabFiles')]].map(([key, icon, name]) => (
                <RailButton key={key} icon={icon} name={name} title={t('dashboard.railExpandTo', { name })} onClick={() => { setSidebarTab(key); sidebar.toggle(); }} />
              ))}
              <RailButton icon="settings" name={t('dashboard.settings')} onClick={openSettings} />
            </div>
          )}

          {/* 拖拽手柄：Pointer Events 统一鼠标与触屏，触摸设备加宽命中区并 touch-action:none
              （否则平板手指拖不动，侧边栏调不了宽，会话名只能被省略号截断） */}
          {!isMobile && <div
            role="separator" aria-orientation="vertical" tabIndex={0}
            aria-label={t('dashboard.sidebarResize')} title={t('dashboard.sidebarResize')}
            aria-valuenow={sidebar.width} aria-valuemin={sidebar.collapsed ? sidebar.width : sidebar.min} aria-valuemax={sidebar.max}
            onKeyDown={e => { const delta = resizeKeyDelta(e, 'ArrowRight'); if (delta) { e.preventDefault(); sidebar.nudge(delta); } }}
            onPointerDown={sidebar.onPointerDown}
            onDoubleClick={sidebar.onDoubleClick}
            style={{
              position: 'absolute', right: 0, top: 0, bottom: 0,
              width: isTouchDevice ? '18px' : '6px',
              cursor: 'col-resize',
              touchAction: 'none',
              display: 'flex', alignItems: 'stretch', justifyContent: 'center',
              zIndex: 1,
            }}
          >
            <div style={{
              width: '3px', alignSelf: 'stretch',
              background: sidebar.dragging ? T.accentFill : 'transparent',
              transition: 'background 0.15s',
            }} />
          </div>}
        </div>

        {/* ── 右侧主区域 ── */}
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {!(viewMode === 'terminal' && speaker) && !docsCover && offlineBar}
          {tabError && <ErrorText>{tabError}</ErrorText>}
          {profileError && <ErrorText>{t('common.profileLoadFailed', { error: profileError })}</ErrorText>}
          {topBar && <div className="dashboard-topbar" style={{
            position: 'relative', boxSizing: 'border-box',
            display: 'flex', alignItems: 'center', flexWrap: 'wrap', flexShrink: 0,
            // 额度条的分块晚一点到，高度先留好；窄窗口左侧让出 52px 给固定定位的汉堡按钮，避免内容被盖住
            minHeight: 41, padding: isMobile ? '6px 8px 6px 52px' : '6px 12px', gap: isMobile ? '4px' : '8px',
            borderBottom: `1px solid ${T.border}`, background: T.bgPanel,
          }}>
            <AccountQuotaBar accounts={accounts} connected={wsReady} refreshing={quotaRefreshing} mobile={isMobile} onRefresh={refreshQuota}
              onHideBar={isMobile ? undefined : () => notify(t('quota.barHiddenNotice'))}/>
            {/* 文档开关 + 视图切换：桌面在侧栏顶部（见上面的侧栏），窄窗口留在这一排；放不下时横向滚动 */}
            {isMobile && <div style={{ flex: '1 1 0', minWidth: 0, overflowX: 'auto' }}><ViewSwitcher layout="bar" {...viewSwitcher} /></div>}
          </div>}

          {/* 会话标签放在顶部：壳定高，标签条的分块晚到也不会让终端再变一次高 */}
          {tabStrip && <div style={{ display: 'flex', height: 'calc(var(--hare-control-size) + 10px)', flexShrink: 0, background: T.bgBase, borderBottom: `1px solid ${T.border}` }}>
            <LazyPanel><SessionTabStrip {...rowActions}
              terminals={openTerminals} sessions={shownSessions} active={activeTerminal} beside={otherTerminal} shown={viewMode === 'terminal'}
              connection={{ machines: machineSnapshot, ready: wsReady, reported: reportedMachines }}
              onSelect={selectTab} onClose={closeTerminals} onReorder={setOpenTerminals}
              onNewSession={() => setNewSession({})} onMoveToSidebar={() => chooseTabsPosition('left')}
            /></LazyPanel>
          </div>}
          {/* 内容区：终端始终挂载，避免切视图时 xterm 实例被销毁 */}
          <div ref={attachRow} {...activation} className={splitShown && viewMode === 'terminal' ? 'split-row' : undefined}
            style={{ flex: 1, display: 'flex', overflow: 'hidden', position: 'relative',
              '--split': `min(calc(100% - ${split.MIN_SIDE_PX}px), max(${split.MIN_SIDE_PX}px, ${splitShown ? `${fraction * 100}%` : `calc(100% - ${docsPanel.width}px)`}))` }}>
            {/* 终端层（始终挂载，仅在非终端视图时隐藏）。minWidth:0：文档面板并排时终端要能让出宽度 */}
            <div className="terminal-layer" inert={docsCover} {...(tabStrip && activeTerminal && { role: 'tabpanel', 'aria-labelledby': `session-tab-current${otherTerminal ? ' session-tab-beside' : ''}` })}
              style={{ flex: 1, minWidth: 0, display: viewMode === 'terminal' ? 'grid' : 'none', overflow: 'hidden' }}>
              {onScreen.filter(half => half.terminal).map(headingOf)}
              <LazyPanel>{terminalPanels.map(term => {
                const half = onScreen.find(({ terminal }) => terminal === term);
                return <TerminalPanel
                  {...composerSession(term, activeSessions, machineSnapshot, wsReady, reportedMachines)}
                  key={sessionKey(term.machineId, term.sessionId)}
                  machineId={term.machineId}
                  sessionId={term.sessionId}
                  drafts={drafts}
                  command={term.command}
                  folderId={launchFolders.current.get(sessionKey(term.machineId, term.sessionId))}
                  cwd={term.cwd}
                  directUrls={directEnabled ? directUrlsOf(machineSnapshot, term.machineId) : undefined}
                  ws={openWs}
                  visible={viewMode === 'terminal' && !!half} active={half?.active} covered={half?.covered} side={half?.side}
                />;
              })}</LazyPanel>
              {onScreen.filter(half => !half.terminal && !half.covered).map(half => <EmptyHalf key={half.id} side={half.side} active={half.active} tabsOnTop={tabStrip}
                onNewSession={() => setNewSession({})} onClose={half.side && (() => closeHalf(half))} />)}
              {!isMobile && onScreen.map(({ id, terminal, side, covered }) => !covered && <ShowBanner key={id} current={terminal} side={side} />)}
            </div>
            {viewMode === 'terminal' && <LazySplitTools
              divider={splitShown ? { share: leftShare, width: rowWidth, onResize: resizeHalves, onClose: side => closeHalf(onScreen[side]) }
                // 文档面板拖到右边收起，拖到左边铺满
                : docsShown && !docsExpanded ? { share: leftShare, width: rowWidth, onResize: share => docsPanel.setWidth(rowWidth * (1 - share)),
                  onClose: side => { if (side === split.LEFT) docsPanel.toggleExpanded(); else showDocs(front, false); } } : undefined}
              drop={roomToSplit ? { middle: splitShown ? leftShare : 0.5, onDrop: (ref, side) => {
                const place = (cur, to) => split.drop(cur, to, side), tab = openTerminals.find(term => isSameSession(term, ref.machineId, ref.sessionId));
                if (tab) openTerminal(tab.machineId, tab.sessionId, tab.command, tab.cwd, undefined, place); else openListed(ref, undefined, place);
              } } : undefined} />}

            {/* 右侧面板：并排时是这一行里定宽的一列（终端照常可用）；展开时盖住整行，终端在下面原样不动；收起时不占位置、看不见，
                但里面开着的标签都还挂着。外壳定宽，所以分块加载中的「加载中…」不会挤到终端 */}
            {panels.length > 0 && (
              <div
                data-docs-shell={splitShown ? 'halves' : docsShown ? (docsExpanded ? 'expanded' : 'side') : undefined}
                style={docsCover
                  ? { position: 'absolute', inset: 0, zIndex: 20, display: 'flex', flexDirection: 'column', background: T.bgBase }
                  : {
                    display: 'flex',
                    width: 'calc(100% - var(--split))',
                    ...(docsShown ? { position: 'relative', flexShrink: 0, borderLeft: `1px solid ${T.border}` }
                      : { position: 'absolute', top: 0, right: 0, bottom: 0, visibility: 'hidden' }),
                  }}
              >
                {docsCover && offlineBar}
                <div className="docs-panels" style={{ position: 'relative', flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>
                  {panels.map(({ scope, terminal, half }) => (
                    <div key={scope} className="docs-panel" data-active={!!half} data-side={half?.side} data-loose={!terminal} data-current={splitShown && half?.active}
                      inert={!half} {...half?.side && { role: 'group', ...(terminal ? { 'aria-labelledby': `split-title-${half.side}` } : { 'aria-label': t('dashboard.docs') }) }}>
                      <HalfPlace.Provider value={!half || half.active ? HERE : ELSEWHERE}><LazyPanel>
                        <SessionDocuments
                          session={terminal ?? null} client={docClient} cwd={terminal ? docsCwdOf(terminal) : ''} visible={!!half}
                          {...splitShown ? { half: true, onClose: () => { if (terminal) { showDocs(half, false); askKeyboard(); } else closeHalf(half); } }
                            : { expanded: docsExpanded, onToggleExpand: isMobile || split.isSplit(halves) ? undefined : toggleDocsExpanded, onClose: () => showDocs(front, false) }}
                          onInsertPath={path => insertDocPath(half, path)} renderProject={renderProject}
                        />
                      </LazyPanel></HalfPlace.Provider>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {isMobile && <ShowBanner current={activeTerminal} />}

            {/* 像素视图层 */}
            {viewMode === 'pixel' && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <LazyPanel>
                <PixelView activeSessions={townSessions} machines={machines} foldersByMachine={townFolders} onFocusSession={(sessionId, machineId) => {
                  // 点小人 = 打开那个会话的终端。原来只 setActive 不 openTerminal ——
                  // 对一个还没开过标签的会话，切过去是一片空占位（终端层只渲染 openTerminals）。
                  const sameMachine = (s) => (s.machineId || 'local') === (machineId || 'local');
                  const found = [...openTerminals, ...activeSessions].find(s => s.sessionId === sessionId && sameMachine(s));
                  if (found) {
                    openTerminal(found.machineId, sessionId, found.command || getRunningSessionCommand(found), found.cwd);
                  } else {
                    notify(t('dashboard.sessionGone'), 'error');
                  }
                }} onCloseSession={(machineId, sessionId) => closeTerminal(machineId, sessionId)} />
                </LazyPanel>
              </div>
            )}

            {/* 用量层 */}
            {viewMode === 'usage' && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <LazyPanel>
                  <UsagePanel token={token} isAdmin={isAdmin} selfUsername={username} onlineMachines={onlineMachines} />
                </LazyPanel>
              </div>
            )}

          </div>
        </div>
      </div>

      {/* 界面语言跟着账号走：账号里有就用账号的，本机选过就回填，都没有就问一次（docs/i18n.md） */}
      <AccountLanguageSync token={token} profile={profile} onProfileSaved={setProfile} />
      {/* 强调色同理：账号里有就用账号的，本机选过就回填（docs/appearance.md） */}
      <AccountAccentSync token={token} profile={profile} onProfileSaved={setProfile} />
      {launchFolder && <LazyDialog dialog={FolderLaunch} folderId={launchFolder} machines={onlineMachines} sessions={activeSessions} onClose={() => setLaunchFolder(null)} onLaunch={(mid, cwd, command, fid) => launchInDir(cwd, command, mid, fid)} />}
      {/* 一般的新建会话（新会话按钮、空列表、文件浏览器）默认归到当前选中会话所在的文件夹，对话框里可以取消 */}
      {newSession && <LazyDialog dialog={FolderLaunch} {...newSession} machines={onlineMachines} sessions={activeSessions}
        defaultFolder={launchDefaultFolder(projectFolders.folders, activeSessions.find(s => isSameSession(active, s.machineId, s.sessionId)))}
        onClose={() => setNewSession(null)} onLaunch={(mid, cwd, command, fid) => launchInDir(cwd, command, mid, fid)} />}
      {isAdmin && showAddUser && <LazyDialog dialog={AddUser} token={token} onClose={() => setShowAddUser(false)} />}
      {isAdmin && showMachines && <LazyDialog dialog={MachinesPanel} token={token} rebalance={rebalance} onClose={() => setShowMachines(false)} />}
      {showSettings && (
        <LazyDialog dialog={SettingsModal}
          rebalance={rebalance}
          token={token}
          profile={profile || { username }}
          onProfileSaved={setProfile}
          onChangePassword={leaveSettings(setShowPasswordModal)}
          onLogout={() => setConfirming({
            title: t('dashboard.logout'), message: t('dashboard.logoutConfirm'), confirmLabel: t('dashboard.logout'), onConfirm: onLogout,
          })}
          admin={isAdmin ? {
            showsOthers: !hideOthers, onToggleOthers: toggleHideOthers,
            onAddUser: leaveSettings(setShowAddUser), onMachines: leaveSettings(setShowMachines),
          } : undefined}
          machines={machines}
          loads={machineLoad} isDark={isDark} onToggleTheme={onToggleTheme}
          publicHttpsOrigin={publicHttpsOrigin}
          onClose={() => setShowSettings(false)}
        />
      )}
      {/* 迁移对话框：固定定位的遮罩 + 定高卡片是外壳，懒加载的对话框只填满卡片（「加载中…」是 flex:1，不能进终端那一行） */}
      {migrateTarget && migrations.available && (
        <div className="hare-fade migrate-overlay" {...migrateOverlay} style={{
          position: 'fixed', inset: 0, zIndex: MIGRATE_LAYER, background: T.scrim,
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px',
        }}>
          <div className="migrate-shell" style={{
            width: 'min(620px, 100%)', height: 'min(640px, 100%)', display: 'flex', flexDirection: 'column',
            background: T.material, backdropFilter: 'blur(16px)', border: `1px solid ${T.border}`, borderRadius: T.radiusLg,
            boxShadow: T.shadow, overflow: 'hidden',
          }}>
            <LazyPanel dialog onClose={closeMigrate}>
              <MigrateDialog
                key={`${sessionKey(migrateTarget.machineId, migrateTarget.sessionId)}:${migrateTarget.migrationId || ''}`}
                session={migrateDialogSession(migrateTarget)}
                migrations={migrations}
                migrationId={migrateTarget.migrationId}
                initialTarget={migrateTarget.to}
                onOpenSession={openSessionFromMigration}
                onClose={closeMigrate}
              />
            </LazyPanel>
          </div>
        </div>
      )}
      <NoticeStack notices={notices} onDismiss={dismiss} />
      {confirming && <ConfirmDialog {...confirming} onClose={() => setConfirming(null)} />}
      {showPasswordModal && (
        <LazyDialog dialog={ChangePasswordModal}
          onClose={() => setShowPasswordModal(false)}
          onSuccess={(renewedToken) => {
            setShowPasswordModal(false);
            // 改密码会让所有旧票作废；服务端给当前设备补发了新票，存下它，本设备不掉线。
            onTokenRenewed(renewedToken);
            notify(t('dashboard.passwordChanged'));
          }}
        />
      )}
    </FolderDocsProvider></SessionShowProvider>
    </FeishuEnabled.Provider>
    </DefaultMachineProvider>
    </ConfirmContext.Provider>
  );
}
