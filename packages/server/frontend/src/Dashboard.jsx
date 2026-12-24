import AccountQuotaBar from './AccountQuota';
import { useAccountQuota } from './useAccountQuota';
import { useReadSessionCompletion } from './useReadSessionCompletion';
import { hasSavedTabs, useOpenTerminals } from './useOpenTerminals';
import ErrorText from './ErrorText';
import ReconnectBanner from './ReconnectBanner';
import ConfirmDialog from './ConfirmDialog';
import { ConfirmContext } from './useConfirm';
import { useOverlayClose } from './useDialogFocus';
import { DIALOG_LAYER, MIGRATE_LAYER } from './layers';
import { usePendingSessionActions } from './usePendingSessionActions';
import { openRelayConnection } from './relay-reconnect';
import { useAccountProfile } from './useAccountProfile';
import { FolderDocsProvider } from './docs/FolderDocsProvider';
import { flushSync, preload } from 'react-dom';
import monoFont from './assets/fonts/tDbv2o-flEEny0FZhsfKu5WU4zr3E_BX0PnT8RD8yKwBNntkaToggR7BYRbKPxDcwg.woff2';
import { launchSession, isPendingLaunchError } from './launch-session';
import { DefaultMachineProvider } from './DefaultMachine';
import { useDocumentTitle } from './useDocumentTitle';
import { FeishuEnabled, returningProject, useFeishuProjectSelection } from './feishu';
import FolderLaunch from './FolderLaunch';
import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { composerSession, useReportedMachines } from './composer-session';
import { createDraftStore } from './composer-drafts';
import NoticeStack from './NoticeStack';
import { TerminalHeading } from './TerminalHeading';
import { canMigrate, isOpenMigration } from './migrations';
import QuestionStack from './QuestionStack';
import useNotices from './useNotices';
import useBuildWatch from './useBuildWatch';
// 点小人打开会话时要拼启动命令（与侧栏点会话走同一套规则）
import { getRunningSessionCommand, getRunningSessionTitle, stopSessionPrompt } from './session-list-utils';
import { sessionHarness } from './session-harness';
import { sendSlashCommand } from './slash-commands';
import SessionTabs from './SessionTabs';
import { useCommittedCallback } from './useCommittedCallback';
import { useTheme } from './theme';
import useResizable from './useResizable';
import { playSound, setSoundEnabled } from './sound';
import { useSoundEnabled } from './useSoundEnabled';
import { createSessionId, getLaunchCommand } from './launch-config';
import { FULL_VIEWPORT_HEIGHT } from './mobile-layout-config';
import { loadHideOthers, loadTabsPosition, saveHideOthers, OPEN_TERMINALS_KEY } from './machine-prefs';
import { compareMachineId } from './machine-name';
import { mergeActiveSessions, renameListedSession, dropOfflineMachines, mergeTownSessions } from './session-merge';
import useProjectFolders from './useProjectFolders';
import { foldersByMachine, launchDefaultFolder, needsYouSessions } from './folder-tree';
import { useAttentionFavicon } from './useAttentionFavicon';
import { useSessionShortcuts, visibleSessionRows, SESSION_SEARCH_ATTR } from './session-shortcuts';
import { resizeKeyDelta } from './resize-keys';
import { sessionKey, isSameSession, renameOpenTerminals } from './session-key';
import { applyPin, applyNeedsYouHidden } from './session-pins';
import { lazyPanel, loadSessionDocuments, prefetchChunk } from './lazy-chunk';
import { LazyPanel } from './LazyPanel';
import { useDocClient } from './docs/doc-client';
import useDocsPanelLayout, { WIDE_PANEL_WIDTH, MIN_PANEL_WIDTH, panelWidthCss } from './docs/useDocsPanelLayout';
import { insertPathIntoSession } from './docs/insert-path';
import { useSessionShow } from './docs/useSessionShow';
import { NO_SESSION, useDocTabs } from './docs/doc-tabs';
import { SessionShowProvider, ShowBanner } from './docs/ShowIndicators';
import { encodeInput, FOCUS_TERMINAL_EVENT } from './terminal-io';
import useSessionMessages from './useSessionMessages';
import useTasks from './useTasks';
import RebalanceSuggestions from './RebalanceSuggestions';
import { createMachineLoadStore } from './machine-load-store';
import { AccountLanguageSync } from './LanguagePicker';
import { AccountAccentSync } from './AppearanceSettings';
import { reportSessionAction, sendOrNotify } from './session-action-feedback';
import useMigrations from './useMigrations';
import { useDeepLinkOpen } from './deep-link';
import { chooseTabsPosition, useOpeningOrder, useSidebarFollowsTabs, useTabsPosition } from './session-tabs-position';
import './sidebar.css';
import ViewSwitcher from './ViewSwitcher';
import RailButton from './RailButton';
import { useT } from './i18n/react';
import { Icon, ICON_BUTTON_BOX } from './icons';
import { DIRECT_FEATURE, directUrlsOf } from './direct-urls';

// 顶栏胶囊按钮（隐藏他人会话等）同款，只有选中态不同
const pillStyle = (T, active) => ({
  background: active ? T.accentDim : 'none',
  border: `1px solid ${active ? T.borderAccent : 'transparent'}`,
  color: active ? T.accent : T.textMuted,
  borderRadius: T.radiusPill,
  cursor: 'pointer', padding: '3px 12px',
  fontSize: T.fontCaption, fontWeight: 500,
  fontFamily: T.fontSans,
  transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
});

// 只在切到对应视图时才用到的大块（像素引擎、markdown 解析、用量图表）按需加载，
// 不进首屏包 —— 大多数时候只开终端，用不着它们。
// 部署后旧页面去拉已删掉的旧分块会失败：外面都套 LazyPanel，在原位置提示刷新，不整页白屏。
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
const MessagesPanel = lazyPanel(() => import('./MessagesPanel'));
// 任务看板（含抽屉、新建表单）：只有切到「看板」才用到
const TaskBoard = lazyPanel(() => import('./TaskBoard'));
const MigrateDialog = lazyPanel(() => import('./MigrateDialog'));
// 终端右边的面板（markdown 解析、代码高亮都在这一块里）：打开文档、看板或项目文件夹时才用到
const SessionDocuments = lazyPanel(loadSessionDocuments);
const FolderProjectPanel = lazyPanel(() => import('./FolderProjectPanel'));
const SettingsModal = lazyPanel(() => import('./SettingsModal'));
// 终端上方的会话标签：「会话标签位置」选了顶部才用到
const loadTabStrip = () => import('./SessionTabStrip');
const SessionTabStrip = lazyPanel(loadTabStrip);
if (loadTabsPosition() === 'top') prefetchChunk(loadTabStrip, true);

const EMPTY_MACHINES = [];
// 侧栏窄于这个宽度换紧凑排版（拖动侧栏时跨过它要立刻换，见 useResizable 的 breakpoints）
const COMPACT_SIDEBAR_WIDTH = 240;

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
  const { panelHistories, projectId, initialDocumentId, initialUrl } = useFeishuProjectSelection();
  const [machineSnapshot, setOnlineMachines] = useState(null);
  const onlineMachines = machineSnapshot ?? EMPTY_MACHINES;
  const [activeSessions, setActiveSessions] = useState([]);
  const [reportedMachines, recordReport] = useReportedMachines();
  const [active, setActive]                 = useState(null);
  const [relayState, setRelayState] = useState('connecting');
  const wsReady = relayState === 'open';
  const [showAddUser, setShowAddUser]       = useState(false);
  const [showMachines, setShowMachines]     = useState(() => new URLSearchParams(location.search).get('panel') === 'machines');   // 开发机台账（仅管理员）
  const [showSettings, setShowSettings]     = useState(() => new URLSearchParams(location.search).has('feishu') && !returningProject());   // 设置面板（开发机负载）
  const [viewMode, setViewMode]             = useState('terminal');
  // 行内提示（替掉 alert：Dashboard 开一整天，弹窗会把整个标签页阻塞到有人点确定）
  const { notices, notify, dismiss } = useNotices();
  // 停止 / 改名发出后到开发机回话之间：行上的「停止中…」、先显示的新名（与手机版共用）
  const pendingActions = usePendingSessionActions(activeSessions, notify);
  const handlePendingAction = pendingActions.handleMessage;
  const resetPendingActions = pendingActions.reset;
  const shownSessions = pendingActions.sessions;
  // 应用内确认框：{ title, message, confirmLabel, onConfirm }；里面的组件用 useConfirm() 打开它
  const [confirming, setConfirming] = useState(null);
  const { tabs: openTerminals, setTabs: setOpenTerminals, error: tabError } = useOpenTerminals(OPEN_TERMINALS_KEY);
  // A launch destination belongs to the pending request, never to a restored tab.
  const launchFolders = useRef(new Map());
  useEffect(() => {
    for (const s of activeSessions) {
      launchFolders.current.delete(sessionKey(s.machineId, s.sessionId));
    }
  }, [activeSessions]);
  const openTerminalsRef = useRef([]);
  useEffect(() => { openTerminalsRef.current = openTerminals; }, [openTerminals]);
  const activeSessionsRef = useRef([]);
  useEffect(() => { activeSessionsRef.current = activeSessions; }, [activeSessions]);
  // 看过的会话，最近的在最后：关掉眼前的标签后切到上一个还在跑的
  const recentKeys = useRef([]);
  useEffect(() => {
    if (!active) return;
    const key = sessionKey(active.machineId, active.sessionId);
    recentKeys.current = [...recentKeys.current.filter(k => k !== key), key];
  }, [active]);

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
  const [isMobile, setIsMobile]             = useState(() => window.innerWidth < 768);
  const tabsOnTop = tabsPosition === 'top' && !isMobile;
  const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  // 提示音开关：按浏览器记忆（见 sound.js），默认静音，想听提醒的那台自己打开
  const soundOn = useSoundEnabled();
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), 1000);
    return () => clearTimeout(timer);
  }, []);
  const [launchFolder, setLaunchFolder] = useState(null);
  const [newSession, setNewSession] = useState(null);
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  // 个人信息（昵称 / 头像）。走 HTTP 而不是 whoami：昵称改完要立刻生效，
  // 而 whoami 来自要隔很久才续期的 JWT，那里塞不进会变的字段。
  const { profile, setProfile, error: profileError } = useAccountProfile(token);
  const [isAdmin, setIsAdmin] = useState(false);   // 由 relay 连接时下发的 whoami 决定
  const [username, setUsername] = useState('');    // 同上，用量面板「仅我」要用
  const [relayFeatures, setRelayFeatures] = useState(null);   // 同上：relay 支持的功能（旧 relay 不带，为 null）
  const [publicHttpsOrigin, setPublicHttpsOrigin] = useState(null);
  // 管理员的「隐藏他人会话」开关：默认开着 —— 管理员日常只关心自己的窗口。
  // 真正的隐藏在服务端（relay 不再下发他人会话的列表 / PTY 流 / hook 事件），
  // 这里只是记住选择并同步给 relay。
  const [hideOthers, setHideOthers] = useState(loadHideOthers);
  const wsRef = useRef(null);
  // 重连要用最新的票：续期会换票，而连接的 effect 只建一次（换票不能让终端断线重连），
  // 闭包里的 token 会过时。
  const tokenRef = useRef(token);
  useEffect(() => { tokenRef.current = token; }, [token]);
  const authCallbacksRef = useRef({ onAuthFailed });
  useEffect(() => { authCallbacksRef.current = { onAuthFailed }; });
  // 读文档清单 / 正文 / 文档里的图片（docs/doc-client.js）。回执按请求配对，别的标签页、别人点开的文件不会串进来
  const [openWs, setOpenWs] = useState(null);   // 已经连上的那条连接（重连后换成新的）
  const docClient = useDocClient(openWs);

  // ── 会话 ──
  /** 连接开着才发；返回是否发出去了。只读 ref，引用稳定（会话间消息的 hook 拿它在连上时拉列表）。 */
  const sendWs = useCallback((payload) => {
    const ws = wsRef.current;
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }, []);
  // 会话间消息（docs/session-messaging.md 6.1）。relay 没回过 session_messages（旧版本）时
  // available 为假：不显示入口、徽标和右键菜单项 —— 新前端配旧后端不能有「点了没反应」的按钮。
  const { accounts, handleQuotaMessage, refreshQuota, quotaRefreshing } = useAccountQuota(sendWs, notify);
  const messaging = useSessionMessages(sendWs, wsReady, activeSessions);
  const handleSessionMessage = messaging.handleMessage;   // 引用稳定，放进连接 effect 的依赖不会重连
  const [messagesOpen, setMessagesOpen] = useState(false);
  const [messageFilter, setMessageFilter] = useState(null);   // { machineId, sessionId } | null
  // 任务看板（docs/agent-tasks.md 6.1）。relay 没推过 tasks（旧版本）时 available 为假：
  // 没有「看板」标签、会话行没有任务号、右键菜单没有任务项。看板请求的错误走 task_error → 行内提示。
  const tasks = useTasks(sendWs, wsReady, activeSessions, { onNotice: notify });
  const handleTaskMessage = tasks.handleMessage;          // 引用稳定，同上
  const [openTaskId, setOpenTaskId] = useState(null);     // 看板抽屉里开着的任务
  const [assignTarget, setAssignTarget] = useState(null); // 右键「派任务给它…」的会话 { machineId, sessionId }
  // agent 跨机迁移（docs/agent-tasks.md 5 / 6.1）。relay 没推过 migrations（旧版本）时 available 为假：
  // 右键没有「迁移到…」、会话行没有迁移标记。迁移请求的错误走 migration_error → 对话框里行内显示。
  const migrations = useMigrations(sendWs, wsReady, { onNotice: notify });
  // 项目文件夹（跨开发机，docs/session-folders.md）：树记在 relay 上、按用户存；relay 没推过 project_folders
  // （旧版本）时 available 为假，侧栏不显示文件夹这一层，右键菜单里也没有「移到文件夹」
  const projectFolders = useProjectFolders(sendWs, setActiveSessions, notify);
  const handleFolderMessage = projectFolders.handleMessage;
  const handleMigrationMessage = migrations.handleMessage;   // 引用稳定，同上
  const [migrateTarget, setMigrateTarget] = useState(null);  // 迁移对话框 { machineId, sessionId, migrationId }
  // 机器负载（machine_list 的 stats/load 与 machine_stats）。旧 relay 没有这些字段时 available 为假，界面照旧
  const [machineLoad] = useState(createMachineLoadStore);
  const rebalance = migrations.available && <RebalanceSuggestions loads={machineLoad} onPick={setMigrateTarget} />;
  const handleLoadMessage = machineLoad.handleMessage;

  // relay 的 session_list 只含在线机器的会话（getAllSessions 遍历的就是在线机器），机器表只看 machine_list
  const machines = useMemo(() => onlineMachines
    .map(m => ({ machineId: m.machineId, defaultWorkDir: m.defaultWorkDir || '' }))
    // 与会话分组同一顺序（machineId），不随 machine_list 的连接先后变（见 machine-name.js）
    .sort((a, b) => compareMachineId(a.machineId, b.machineId)), [onlineMachines]);

  const activeTerminal = useMemo(() => {
    if (!active) return null;
    return openTerminals.find(term =>
      term.sessionId === active.sessionId && term.machineId === active.machineId
    ) || null;
  }, [active, openTerminals]);

  const listedSession = useMemo(() => {
    if (!activeTerminal) return null;
    return shownSessions.find(s => isSameSession(s, activeTerminal.machineId, activeTerminal.sessionId));
  }, [activeTerminal, shownSessions]);
  const isClaude = listedSession && sessionHarness(listedSession)?.id === 'claude';
  const canSwitchModel = wsReady && isClaude;
  const currentMigration = listedSession && migrations.forSession(listedSession.machineId, listedSession.sessionId);
  const openMigration = isOpenMigration(currentMigration) ? currentMigration : null;

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)');
    const handler = (e) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  // 关闭一个 tab（不杀进程）。不读闭包里的 openTerminals/active —— ws 消息回调
  // （归属被拒时自动关窗）拿到的是首次渲染的旧闭包，必须走 ref + 函数式更新。
  // 一律按 machineId + sessionId 认会话：两台机器上同名会话 很常见（见 session-key.js）。
  function closeTerminal(machineId, sessionId) {
    launchFolders.current.delete(sessionKey(machineId, sessionId));
    drafts.drop(machineId, sessionId);
    const remaining = openTerminalsRef.current.filter(t => !isSameSession(t, machineId, sessionId));
    openTerminalsRef.current = remaining;
    setOpenTerminals(remaining);
    // 已经不在的会话（上次留下的标签）不切过去：那里只有一片空终端
    const lastSeen = (t) => recentKeys.current.indexOf(sessionKey(t.machineId, t.sessionId));
    const [next] = remaining
      .filter(t => activeSessionsRef.current.some(s => isSameSession(s, t.machineId, t.sessionId)))
      .sort((a, b) => lastSeen(b) - lastSeen(a));
    setActive(cur => !isSameSession(cur, machineId, sessionId) ? cur
      : (next ? { machineId: next.machineId, sessionId: next.sessionId } : null));
  }

  // 断线后下一次自动重连的时刻（横幅倒计时）；「立即重连」按钮调 relayRef.current.now()
  const [retryAt, setRetryAt] = useState(null);
  const relayRef = useRef(null);
  useEffect(() => {
    function handleMessage(msg, ws) {
      if (isPendingLaunchError(ws, msg)) return;
      if (handleQuotaMessage(msg)) return;
      if (handleSessionMessage(msg)) return;   // session_messages / session_message
      if (handleTaskMessage(msg)) return;      // tasks / task / task_workers / task_result / task_error / *_suggestions
      if (handleMigrationMessage(msg)) return; // migrations / migration / migration_candidates / migration_error
      if (handleLoadMessage(msg)) return;      // machine_stats（machine_list 只旁听，下面照常处理）
      if (handleFolderMessage(msg)) return;    // project_folders
      if (msg.type === 'whoami') {
        setIsAdmin(msg.role === 'admin');
        setUsername(msg.username || '');
        setRelayFeatures(msg.features || null);
        setPublicHttpsOrigin(msg.publicHttpsOrigin);
      }
      handlePendingAction(msg);
      if (msg.type === 'machine_list') {
        setOnlineMachines(msg.machines);
        recordReport({ online: msg.machines });
        // 下线的机器不会再推空的 active_sessions，它的会话要在这里摘掉（见 session-merge.js）
        setActiveSessions(prev => dropOfflineMachines(prev, msg.machines));
      }
      if (msg.type === 'active_sessions') {
        recordReport({ reported: msg.machineId });
        // 按 machineId 分区合并（规则与手机版共用，见 session-merge.js）
        setActiveSessions(prev => mergeActiveSessions(prev, msg.sessions, msg.machineId));
      }
      if (msg.type === 'session_renamed') {
        // 改名成功，开着的标签必须跟着换（与手机版同一份规则，见 session-key.js）。
        // 这是建连时的闭包，只能用函数式更新，不读 state。
        const { machineId: mid, oldSessionId, newSessionId } = msg;
        setActiveSessions(prev => renameListedSession(prev, mid, oldSessionId, newSessionId));
        setOpenTerminals(prev => renameOpenTerminals(prev, mid, oldSessionId, newSessionId));
        docTabs.move(sessionKey(mid, oldSessionId), sessionKey(mid, newSessionId));
        drafts.rename(mid, oldSessionId, newSessionId);
        const oldKey = sessionKey(mid, oldSessionId);
        recentKeys.current = recentKeys.current.map(k => (k === oldKey ? sessionKey(mid, newSessionId) : k));
        setActive(cur => (isSameSession(cur, mid, oldSessionId) && newSessionId
          ? { machineId: mid, sessionId: newSessionId } : cur));
      }
      if (msg.type === 'session_stopped') {
        setActiveSessions(prev => prev.filter(s => !isSameSession(s, msg.machineId, msg.sessionId)));
        closeTerminal(msg.machineId, msg.sessionId);
      }
      if (msg.type === 'hook_event') {
        playSound(msg.hookEvent);
      }
      if (msg.type === 'pty_error' || msg.type === 'rename_error' || msg.type === 'folder_error'
        || msg.type === 'session_status_error' || msg.type === 'session_action_succeeded') {
        reportSessionAction(msg, notify);
        if (msg.type === 'pty_error' && (msg.action === 'scope' || msg.action === 'open_terminal')) {
          closeTerminal(msg.machineId, msg.sessionId);
        }
      }
    }

    // 建连、认出已经断掉的连接、断线重连，与手机版共用（relay-reconnect.ts）
    const relay = openRelayConnection({
      ticketRef: tokenRef,
      onSocket: (ws) => { wsRef.current = ws; },
      onOpen: (ws) => {
        setRelayState('open');
        setOpenWs(ws);
      },
      onMessage: handleMessage,
      onDown: () => {
        setRelayState('disconnected');
        recordReport('disconnected');
        resetPendingActions();
      },
      renewTicket: () => authCallbacksRef.current.onAuthFailed(),
      onRetryAt: setRetryAt,
    });
    relayRef.current = relay;
    return () => relay.dispose();
  }, [handleQuotaMessage, handleSessionMessage, handleTaskMessage, handleMigrationMessage, handleLoadMessage, handleFolderMessage, handlePendingAction, resetPendingActions, notify]);

  // 管理员切换「隐藏他人会话」。服务端才是权威：relay 收到后会摘掉他人会话的订阅、
  // 回 pty_error 关掉已打开的他人窗口，并按新范围重推列表（按机器分区合并，见 session-merge.js）。
  // 本地不先清空：清空后侧栏会闪一下「没有会话」的空态，而行没变的机器 relay 不会再推一遍，清掉就回不来了。
  function toggleHideOthers() {
    const next = !hideOthers;
    setHideOthers(next);
    saveHideOthers(next);
    sendWs({ type: 'set_visibility_scope', ownOnly: next });
    // 会话间消息同样按可见范围投影，但 relay 切范围时只重推会话列表：这里按新范围重拉一份
    // （同一条连接上按序处理，这条一定在范围切换之后）
    messaging.refresh();
    if (tasks.available) tasks.refresh();   // 看板也按可见范围投影，同理重拉
    if (migrations.available) migrations.refresh();   // 迁移记录同理
  }

  function openTerminal(machineId, sessionId, command, cwd, folderId) {
    // 点的就是眼前这个会话：没什么可切的，把键盘焦点交回它的终端
    if (viewMode === 'terminal' && isSameSession(activeTerminal, machineId, sessionId)) {
      window.dispatchEvent(new CustomEvent(FOCUS_TERMINAL_EVENT, { detail: { machineId, sessionId } }));
      if (isMobile) setMobileMenuOpen(false);
      return;
    }
    const exists = openTerminals.some(t => isSameSession(t, machineId, sessionId));
    const launchCommand = getLaunchCommand(command);
    if (!exists) {
      if (folderId) launchFolders.current.set(sessionKey(machineId, sessionId), folderId);
      setOpenTerminals(prev => [...prev, { machineId, sessionId, cwd, command: launchCommand }]);
      // open_terminal 由 TerminalPanel useEffect 在注册 listener 后发送（保证时序）
    }
    setActive({ machineId, sessionId });
    setViewMode('terminal');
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
    if (docsPanel.expanded && docsPanel.isOpen(docsScope(term))) docsPanel.toggleExpanded();
    openTerminal(term.machineId, term.sessionId, term.command, term.cwd);
  }
  function closeTabs(terms, keep) {
    if (keep && terms.includes(activeTerminal)) setActive({ machineId: keep.machineId, sessionId: keep.sessionId });
    for (const term of terms) closeTerminal(term.machineId, term.sessionId);
  }

  async function launchInDir(cwd, command, mid, folderId) {
    const launchCommand = getLaunchCommand(command);
    const sessionId = createSessionId(launchCommand);
    await launchSession(wsRef.current, { machineId: mid, sessionId, command: launchCommand, cwd, folderId });
    openTerminal(mid, sessionId, launchCommand, cwd, folderId);
  }

  // 断线重连期间这几个操作发不出去：直接说清楚，不能装作做成了（列表里先摘掉，
  // 下一轮 active_sessions 又冒出来），更不能把还在握手的连接拿去 send —— 那会抛异常
  const notConnected = () => notify(t('dashboard.notConnected'), 'error');
  const request = (msg) => sendOrNotify(sendWs, notify, msg);

  // ── 右侧面板（docs/project-docs.md 第 1 节）─────────────────
  // 每个会话一组标签，跟着当前会话走；没有打开会话时另有一组。
  const showEnabled = Array.isArray(relayFeatures) && relayFeatures.includes('show/1');
  // 终端直连（direct-terminal.ts）：relay 会签票时才试；开发机开没开看 machine_list 里的 direct
  const directEnabled = Array.isArray(relayFeatures) && relayFeatures.includes(DIRECT_FEATURE);
  const panelScope = activeTerminal ? sessionKey(activeTerminal.machineId, activeTerminal.sessionId) : NO_SESSION;
  const docsScope = term => showEnabled ? JSON.stringify([username, term.machineId, term.sessionId]) : '';
  const { attachRow: attachDocsRow, ...docsPanel } = useDocsPanelLayout(activeTerminal ? docsScope(activeTerminal) : NO_SESSION);
  const docsAvailable = !!activeTerminal || !!docTabs.groups[NO_SESSION]?.tabs.length;
  // 只在终端视图里显示；窄屏放不下并排，直接铺满
  const docsShown = docsPanel.open && viewMode === 'terminal' && docsAvailable;
  const docsExpanded = docsPanel.expanded || isMobile;
  // 看过的面板一直挂着：切会话、收起面板、去看别的视图再回来，里面的看板和文档都不重新加载
  const [keptPanels, setKeptPanels] = useState([]);
  useEffect(() => {
    setKeptPanels(prev => {
      const live = new Set(openTerminals.map(term => sessionKey(term.machineId, term.sessionId)));
      const next = prev.filter(scope => live.has(scope) || (scope === NO_SESSION && !activeTerminal));
      if (docsShown && !next.includes(panelScope)) next.push(panelScope);
      return next.length === prev.length && next.every((scope, i) => scope === prev[i]) ? prev : next;
    });
  }, [docsShown, panelScope, openTerminals, activeTerminal]);
  const activeScopes = docsShown && !keptPanels.includes(panelScope) ? [...keptPanels, panelScope] : keptPanels;
  const panels = activeScopes.flatMap(scope => {
    const terminal = openTerminals.find(term => sessionKey(term.machineId, term.sessionId) === scope);
    return terminal || (scope === NO_SESSION && !activeTerminal) ? [{ scope, terminal }] : [];
  });
  /** 会话所在 git 工作区的顶层优先（会话在里面 cd 来 cd 去，清单不跟着重置）；开发机还会按它再算一遍项目根。 */
  function docsCwdOf(terminal) {
    const listed = activeSessions.find(s => isSameSession(s, terminal.machineId, terminal.sessionId));
    return listed?.git?.root || listed?.cwd || terminal.cwd || '';
  }
  const readingTerminal = viewMode === 'terminal' && !(docsExpanded && docsShown)
    && !(isMobile && mobileMenuOpen) && !messagesOpen && !migrateTarget && !launchFolder && !newSession
    && !showSettings && !(isAdmin && showMachines) && !showAddUser && !showPasswordModal;
  useReadSessionCompletion(listedSession, readingTerminal && wsReady, sendWs);

  function toggleDocsPanel() {
    // 在别的视图（像素 / 用量 / 看板）里点「文档」：回到终端视图并把面板打开，而不是把看不见的面板关掉
    if (viewMode !== 'terminal') {
      setViewMode('terminal');
      if (!docsPanel.open) docsPanel.toggleOpen();
      return;
    }
    docsPanel.toggleOpen();
  }

  /** 侧栏里点开的东西（项目文件夹、「目录」里的文件）：在右侧开一个标签。 */
  function presentFromSidebar(openTab) {
    openTab(panelScope);
    setViewMode('terminal');
    setMobileMenuOpen(false);
    docsPanel.present();
  }
  const openProject = (folderId) => presentFromSidebar(scope => docTabs.openProject(scope, folderId));
  const previewMd = (path, machineId) => presentFromSidebar(scope => docTabs.openFile(scope, machineId, path));
  // 刷新页面、从飞书授权回来：接着看刚才的项目文档
  const restoreProject = useCommittedCallback(() => { if (projectId) openProject(projectId); });
  useEffect(() => { restoreProject(); }, [restoreProject]);
  // 没有会话时打开的标签，跟进接着打开的第一个会话；面板铺满时不盖住刚打开的终端
  const looseTabsShown = useRef(false);
  useEffect(() => { if (panelScope === NO_SESSION) looseTabsShown.current = docsShown; }, [panelScope, docsShown]);
  const adoptTabs = useCommittedCallback(() => {
    if (panelScope === NO_SESSION || !docTabs.groups[NO_SESSION]) return;
    docTabs.move(NO_SESSION, panelScope);
    if (looseTabsShown.current && !docsExpanded) docsPanel.present();
  });
  useEffect(() => { adoptTabs(); }, [adoptTabs, panelScope]);
  const renderProject = (folderId, visible, onClose) => {
    const folder = projectFolders.folders?.find(f => f.id === folderId && f.panel);
    return folder && <FolderProjectPanel panelHistories={panelHistories} visible={visible} folder={folder} token={token} onLaunch={setLaunchFolder} onClose={onClose}
      initialDocumentId={folderId === projectId ? initialDocumentId : undefined} initialUrl={folderId === projectId ? initialUrl : undefined} />;
  };

  // 「把路径给 agent」：路径进当前会话的终端输入（不回车），焦点交回终端，接着就能打字
  function insertDocPath(path) {
    if (!insertPathIntoSession(sendWs, activeTerminal, path)) { notConnected(); return false; }
    window.dispatchEvent(new CustomEvent(FOCUS_TERMINAL_EVENT, { detail: { machineId: activeTerminal.machineId, sessionId: activeTerminal.sessionId } }));
    return true;
  }

  const sessionShow = useSessionShow({
    client: docClient,
    docTabs,
    enabled: showEnabled,
    username,
    sessions: activeSessions,
    current: viewMode === 'terminal' && !messagesOpen && !migrateTarget && !showSettings && !launchFolder && !newSession && !(isMobile && mobileMenuOpen) && !(isAdmin && showMachines) && !showPasswordModal && !showAddUser ? listedSession : null,
    mobile: isMobile,
    onOpen: docsPanel.present,
    onError: (message) => notify(message, 'error'),
  });

  function stopSession(machineId, sessionId) {
    // 已经在停了（右键菜单还能点到）：不再问、不再发第二次
    if (pendingActions.isStopping(machineId, sessionId)) return;
    if (!wsReady) { notConnected(); return; }
    // 确认语写清楚是哪台机器的哪个会话、在跑什么（原来固定写「claude 进程」，bash 会话也这么说）
    const session = activeSessions.find(s => isSameSession(s, machineId, sessionId));
    setConfirming({
      title: t('sessions.stopConfirmTitle'),
      message: stopSessionPrompt(machineId, session, sessionId),
      confirmLabel: t('sessions.stopConfirmButton'),
      onConfirm: () => {
        if (request({ type: 'stop_terminal', machineId, sessionId })) pendingActions.markStopping(machineId, sessionId);
      },
    });
  }

  // ── 会话间消息 ──────────────────────────────────────────────
  function toggleMessageOverview() {
    setMobileMenuOpen(false);
    setMessagesOpen(!messagesOpen || !!messageFilter);
    setMessageFilter(null);
  }

  function viewSessionMessages(machineId, sessionId) {
    setMobileMenuOpen(false);
    setMessageFilter({ machineId, sessionId });
    setMessagesOpen(true);
  }
  // 抽屉里点会话名 = 打开那个会话的终端（与侧栏点会话同一套启动命令规则）
  const openSessionFromMessage = useCommittedCallback((ref) => {
    const found = activeSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
    if (!found) { notify(t('dashboard.sessionGone'), 'error'); return; }
    setMessagesOpen(false);
    openTerminal(found.machineId, found.sessionId, getRunningSessionCommand(found), found.cwd);
  });
  const closeMessages = useCallback(() => setMessagesOpen(false), []);

  // ── 任务看板 ──────────────────────────────────────────────
  // 卡片 / 抽屉里点认领者 = 打开那个会话的终端（切回终端视图）
  const openSessionFromTask = useCommittedCallback((ref) => {
    const found = activeSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
    if (!found) { notify(t('dashboard.sessionGone'), 'error'); return; }
    openTerminal(found.machineId, found.sessionId, getRunningSessionCommand(found), found.cwd);
  });
  // 会话行与右键菜单里的任务入口（relay 不支持任务时整组不给）
  const taskActions = tasks.available ? {
    sessionTasks: tasks.sessionTasks,
    isTaskWorker: tasks.isWorker,
    onAssignTask: (machineId, sessionId) => { setAssignTarget({ machineId, sessionId }); setOpenTaskId(null); setViewMode('tasks'); },
    onToggleWorker: (machineId, sessionId, on) => tasks.setWorker(machineId, sessionId, on),
    onOpenTask: (taskId) => { setOpenTaskId(taskId); setViewMode('tasks'); },
  } : undefined;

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

  // ── 会话重命名 + 置顶（项目文件夹的操作在 useProjectFolders 里）──────
  function renameSession(machineId, sessionId, newName) {
    const name = String(newName || '').trim();
    if (!name) return;
    // 真改会话名 → sessionId 会变：本地不改 sessionId，只在行上先显示新名，失败 / 断线 / 超时就显示回原名
    if (request({ type: 'rename_session', machineId, sessionId, newName: name })) pendingActions.markRenaming(machineId, sessionId, name);
  }
  function setNeedsYouHidden(machineId, sessionId, hidden) {
    if (request({ type: 'set_needs_you_hidden', machineId, sessionId, hidden })) setActiveSessions(prev => applyNeedsYouHidden(prev, machineId, sessionId, hidden));
  }

  // 置顶 / 取消置顶：记在 relay 上（按用户），本地先改，relay 随后回推这台机器的列表
  function pinSession(machineId, sessionId, pinned) {
    if (request({ type: 'pin_session', machineId, sessionId, pinned })) setActiveSessions(prev => applyPin(prev, machineId, sessionId, pinned));
  }

  // 向当前激活的终端发送 /model <model>，快速切换模型省 token。
  // 先 Ctrl+C 打断当前输出回到输入框（和 /clear、/compact 按钮同一套路），再发命令。
  function sendModelCommand(model) {
    const term = activeTerminal;
    const socket = wsRef.current;
    if (!canSwitchModel || socket?.readyState !== WebSocket.OPEN) return;
    sendSlashCommand(text => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({
        type: 'terminal_input', machineId: term.machineId, sessionId: term.sessionId, data: encodeInput(text),
      }));
    }, `/model ${model}`);
  }

  // 像素小镇的会话列表。必须记住引用：PixelView 的主 effect 以它为依赖，每换一个新数组就
  // 重算一遍楼层规划、重读一遍 localStorage 里的座位表 —— 而 Dashboard 的重渲染多得很
  // （提示、连接状态、拖侧栏宽度时每个 pointermove 都是一次）。
  const townSessions = useMemo(() => mergeTownSessions(activeSessions, openTerminals), [activeSessions, openTerminals]);
  // 小镇一台机器一栋楼、一个文件夹一间房：从全局的项目文件夹里取出每台机器用到的那几个（见 folder-tree.js）
  const townFolders = useMemo(() => foldersByMachine(projectFolders.folders, townSessions), [projectFolders.folders, townSessions]);

  const viewTitles = {
    pixel: t('dashboard.viewPixel'), usage: t('dashboard.viewUsage'),
    tasks: t('dashboard.viewTasks'),
  };
  // 标签页标题前的 (N) 和图标上的圆点：N = 侧栏「需要你处理」里的会话数，像素 / 用量 / 看板页也保留
  const waitingCount = useMemo(() => needsYouSessions(activeSessions, username).length, [activeSessions, username]);
  useDocumentTitle(listedSession, viewTitles[viewMode], waitingCount);
  useAttentionFavicon(waitingCount > 0);

  const compact = !isMobile && !sidebar.collapsed && sidebar.width < COMPACT_SIDEBAR_WIDTH;
  const moreActions = useRef(null);
  const toolbarActions = [
    ...(isMobile ? [] : [{ icon: tabsOnTop ? 'panel-left' : 'panel-top', label: t(tabsOnTop ? 'sessions.tabsToLeft' : 'sessions.tabsToTop'), run: () => chooseTabsPosition(tabsOnTop ? 'left' : 'top') }]),
    { icon: 'key', label: t('dashboard.changePassword'), run: () => setShowPasswordModal(true) },
    ...(isAdmin ? [{ icon: 'user-plus', label: t('dashboard.addUser'), run: () => { setMobileMenuOpen(false); setShowAddUser(true); } }] : []),
    { icon: 'settings', label: t('dashboard.settings'), title: t('dashboard.settingsTitle'), run: () => { setMobileMenuOpen(false); setShowSettings(true); } },
    ...(isAdmin ? [{ icon: 'monitor', label: t('dashboard.machines'), title: t('dashboard.machinesTitle'), run: () => { setMobileMenuOpen(false); setShowMachines(true); } }] : []),
    { icon: 'power', label: t('dashboard.logout'), run: () => setConfirming({
      title: t('dashboard.logout'), message: t('dashboard.logoutConfirm'), confirmLabel: t('dashboard.logout'), onConfirm: onLogout,
    }) },
  ];
  const toolbarButton = { ...ICON_BUTTON_BOX, color: T.textMuted, borderRadius: T.radiusSm,
    background: 'none', border: '1px solid transparent', cursor: 'pointer' };

  // 文档开关 + 主视图切换：侧栏顶部（桌面）或顶栏（窄窗口）画的是同一组按钮
  const viewSwitcher = {
    viewMode,
    onSelect: setViewMode,
    views: [
      { key: 'terminal', icon: 'terminal', name: t('dashboard.viewTerminal'), railName: t('dashboard.viewTerminalRail') },
      { key: 'pixel', icon: 'gamepad', name: t('dashboard.viewPixel') },
      { key: 'usage', icon: 'chart', name: t('dashboard.viewUsage') },
      ...(tasks.available ? [{ key: 'tasks', icon: 'board', name: t('dashboard.viewTasks') }] : []),
    ],
    docs: { shown: docsShown, enabled: docsAvailable, onToggle: toggleDocsPanel },
  };

  const tabStrip = tabsOnTop && openTerminals.length > 0;
  const terminalPanels = useOpeningOrder(openTerminals);
  // 会话的右键菜单要用的：侧栏的会话行和上方的标签是同一份
  const rowActions = {
    token, isAdmin, selfUsername: username, projectFolders: projectFolders.folders, taskActions, migrationActions,
    onRenameSession: renameSession, onPinSession: pinSession, onNeedsYouHidden: setNeedsYouHidden,
    onMoveSession: projectFolders.moveSession, onPinInFolder: projectFolders.pinInFolder,
    onViewMessages: messaging.available ? viewSessionMessages : undefined,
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
        @media (max-width: 768px) {
          button:not(:where(.sidebar-compact *)), [role="button"]:not(:where(.sidebar-compact *)), a:not(:where(.sidebar-compact *)) { min-height: 44px; min-width: 44px; }
          .sess-item button { min-width: 0; min-height: 0; }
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

          {/* 工具栏 */}
          {(isMobile || !sidebar.collapsed) && (
          <div style={{
            padding: '4px 8px',
            display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '4px', flexWrap: 'wrap',
          }}>
            {messaging.available && (
              <button
                type="button" className="sidebar-btn"
                onClick={toggleMessageOverview}
                title={t('dashboard.messagesTitle')}
                aria-label={messaging.unreadTotal ? t('dashboard.messagesUnreadAria', { count: messaging.unreadTotal }) : t('dashboard.messages')}
                aria-pressed={messagesOpen && !messageFilter}
                style={{
                  ...ICON_BUTTON_BOX, position: 'relative', cursor: 'pointer',
                  background: messagesOpen ? T.accentDim : 'none', border: '1px solid transparent',
                  color: messagesOpen ? T.accent : T.textMuted, borderRadius: T.radiusSm,
                }}
              >
                <Icon name="mail" />
                {messaging.unreadTotal > 0 && <span style={{
                  position: 'absolute', top: '-4px', right: '-4px', padding: '0 3px',
                  borderRadius: T.radiusPill, background: T.accentFill, color: T.onAccent,
                  fontSize: T.fontBadge, lineHeight: '14px',
                }}>{messaging.unreadTotal > 99 ? '99+' : messaging.unreadTotal}</span>}
              </button>
            )}
            {toolbarActions.filter(action => !compact || action.icon === 'settings').map(action => (
              <button key={action.icon} className="sidebar-btn" onClick={action.run}
                title={action.title ?? action.label} aria-label={action.label} style={toolbarButton}>
                <Icon name={action.icon} />
              </button>
            ))}
            {compact && <>
              <button className="sidebar-btn" popoverTarget="sidebar-more" title={t('common.more')}
                aria-label={t('common.more')} style={toolbarButton}
                onClick={e => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  moreActions.current.style.top = rect.bottom + 'px';
                  moreActions.current.style.left = Math.max(4, rect.right - 160) + 'px';
                }}><Icon name="more" /></button>
              <div id="sidebar-more" popover="auto" ref={moreActions} aria-label={t('common.more')}
                style={{ margin: 0, width: 160, padding: 4, background: T.material, backdropFilter: 'blur(16px)', boxShadow: T.shadow, border: `1px solid ${T.border}`, borderRadius: T.radiusMd }}>
                {toolbarActions.filter(action => action.icon !== 'settings').map(action => (
                  <button key={action.icon} className="sidebar-btn" style={{ ...toolbarButton, width: '100%', gap: 8, justifyContent: 'start', paddingLeft: 8 }}
                    onClick={() => { moreActions.current.hidePopover(); action.run(); }}>
                    <Icon name={action.icon} />{action.label}
                  </button>
                ))}
              </div>
            </>}
          </div>
          )}

          {/* Session Tabs */}
          {isMobile || !sidebar.collapsed ? (
            <>
              <div className="sidebar-create-actions" style={{ display: 'flex', gap: '6px', margin: '6px 8px' }}>
                <button aria-label={t('mobile.newSessionButton')} onClick={() => setNewSession({})}
                  style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: T.space1, padding: '6px', background: T.accentFill, color: T.onAccent, border: '1px solid transparent', borderRadius: T.radiusSm }}>
                  <Icon name="plus" size={14} /> {t('mobile.newSessionButton')}
                </button>
                {projectFolders.available && <button type="button" aria-label={t('sessions.newFolder')} title={t('sessions.newFolder')}
                  // 不抢焦点：命名框开着时再点一下不会先让它失焦（失焦 = 取消或按已起的名字建）
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => { setSidebarTab('running'); projectFolders.startCreateFolder(null); }}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '6px', background: T.bgCard, color: T.accent, border: `1px solid ${T.border}`, borderRadius: T.radiusSm }}>
                  <Icon name="folder-plus" size={14} />
                </button>}
              </div>
              <SessionTabs {...rowActions} compact={compact}
                tab={sidebarTab} onTabChange={setSidebarTab}
                activeSessions={shownSessions}
                openTerminals={openTerminals}
                active={active}
                onOpen={openTerminal}
                onClose={closeTerminal}
                onStop={stopSession}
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
                ws={wsRef.current}
                machines={onlineMachines}
                loading={machineSnapshot === null}
                onLaunch={(cwd, command, machineId) => setNewSession({ sourceDirectory: { cwd, machineId }, initialCommand: command })}
                onPreviewMd={previewMd}
                messageBadges={messaging.available ? messaging.badges : undefined}
                machineSuggestion={tasks.available ? tasks.suggestedMachine : null}
                onRequestMachineSuggestion={tasks.available ? tasks.suggestMachines : undefined}
              />
            </>
          ) : (
            // 折叠成窄条：页签 + 消息，图标带名字；点页签 = 展开侧栏并直接进那个页签
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px', padding: '8px 0', overflowY: 'auto' }}>
              {[['running', 'sessions', t('sessions.tabSessions')], ['files', 'folder', t('sessions.tabFiles')]].map(([key, icon, name]) => (
                <RailButton key={key} icon={icon} name={name} title={t('dashboard.railExpandTo', { name })} onClick={() => { setSidebarTab(key); sidebar.toggle(); }} />
              ))}
              {messaging.available && (
                <RailButton
                  icon="mail" name={t('dashboard.railMessages')} aria-label={t('dashboard.messages')} active={messagesOpen} accent={messaging.unreadTotal > 0} badge={messaging.unreadTotal > 0}
                  title={messaging.unreadTotal ? t('dashboard.railMessagesUnread', { count: messaging.unreadTotal }) : t('dashboard.railMessagesTitle')}
                  aria-pressed={messagesOpen && !messageFilter}
                  onClick={toggleMessageOverview}
                />
              )}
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
          {relayState === 'disconnected' && <ReconnectBanner retryAt={retryAt} onRetry={() => relayRef.current?.now()} />}
          {tabError && <ErrorText>{tabError}</ErrorText>}
          {profileError && <ErrorText>{t('common.profileLoadFailed', { error: profileError })}</ErrorText>}
          {/* 顶栏 */}
          <div className="dashboard-topbar" style={{
            position: 'relative',
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            flexWrap: 'wrap',
            // 移动端左侧让出 52px 给固定定位的汉堡按钮，避免内容被盖住
            padding: isMobile ? '6px 8px 6px 52px' : '6px 12px',
            borderBottom: `1px solid ${T.border}`,
            background: T.bgPanel, flexShrink: 0,
            gap: isMobile ? '4px' : '8px',
          }}>
            <AccountQuotaBar accounts={accounts} connected={wsReady} refreshing={quotaRefreshing} mobile={isMobile} onRefresh={refreshQuota}/>
            <div style={{
              display: 'flex', alignItems: 'center',
              justifyContent: isMobile ? 'flex-start' : 'flex-end',
              gap: isMobile ? '2px' : '4px',
              flexWrap: 'nowrap',
              flex: isMobile ? '1 1 0' : 'none',
              minWidth: 0,
              marginLeft: isMobile ? 0 : 'auto',
              // 一排放不下时横向滚动，保证所有按钮都够得着
              overflowX: isMobile ? 'auto' : 'visible',
              WebkitOverflowScrolling: 'touch',
            }}>
              {/* 隐藏他人会话 —— 仅管理员可见（普通用户本来就只看得到自己的） */}
              {isAdmin && (
                <button
                  className="view-pill"
                  onClick={toggleHideOthers}
                  title={hideOthers
                    ? t('dashboard.hideOthersOnTitle')
                    : t('dashboard.hideOthersOffTitle')}
                  style={{
                    ...pillStyle(T, hideOthers),
                    padding: isMobile ? '3px 8px' : '3px 12px',
                    fontSize: T.fontCaption,
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                    display: 'inline-flex', alignItems: 'center', gap: '5px',
                  }}
                >
                  <Icon name={hideOthers ? 'eye-off' : 'users'} size={13} />
                  {t(hideOthers ? 'dashboard.onlyMine' : 'dashboard.allSessions')}
                </button>
              )}
              <button
                className="view-pill"
                onClick={() => setSoundEnabled(!soundOn)}
                title={soundOn
                  ? t('dashboard.soundOnTitle')
                  : t('dashboard.soundOffTitle')}
                style={{
                  background: 'none',
                  border: `1px solid transparent`,
                  color: T.textMuted,
                  borderRadius: T.radiusPill,
                  cursor: 'pointer',
                  ...ICON_BUTTON_BOX,
                  transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
                  marginRight: '2px',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                <Icon name={soundOn ? 'bell' : 'bell-off'} />
              </button>
              <button
                className="view-pill"
                onClick={onToggleTheme}
                title={t(isDark ? 'dashboard.toLight' : 'dashboard.toDark')}
                style={{
                  background: 'none',
                  border: `1px solid transparent`,
                  color: T.textMuted,
                  borderRadius: T.radiusPill,
                  cursor: 'pointer',
                  ...ICON_BUTTON_BOX,
                  transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
                  marginRight: '2px',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                <Icon name={isDark ? 'sun' : 'moon'} />
              </button>
              {/* 文档开关 + 视图切换：桌面在侧栏顶部（见上面的侧栏），窄窗口留在这一排 */}
              {isMobile && <ViewSwitcher layout="bar" {...viewSwitcher} />}
            </div>
          </div>

          <QuestionStack
            questions={messaging.questions} answering={messaging.answering} onAnswer={messaging.answerQuestion}
            sessionLabel={messaging.sessionLabel} onOpenSession={openSessionFromMessage}
          />
          {/* 会话标签放在顶部：壳定高，标签条的分块晚到也不会让终端再变一次高 */}
          {tabStrip && <div style={{ display: 'flex', height: 'calc(var(--hare-control-size) + 10px)', flexShrink: 0, background: T.bgBase, borderBottom: `1px solid ${T.border}` }}>
            <LazyPanel><SessionTabStrip {...rowActions}
              terminals={openTerminals} sessions={shownSessions} active={activeTerminal} shown={viewMode === 'terminal'}
              connection={{ machines: machineSnapshot, ready: wsReady, reported: reportedMachines }}
              onSelect={selectTab} onClose={closeTabs} onReorder={setOpenTerminals}
              onNewSession={() => setNewSession({})} onMoveToSidebar={() => chooseTabsPosition('left')}
            /></LazyPanel>
          </div>}
          {/* 内容区：终端始终挂载，避免切视图时 xterm 实例被销毁 */}
          <div ref={attachDocsRow} style={{ flex: 1, display: 'flex', overflow: 'hidden', position: 'relative' }}>
            {/* 终端层（始终挂载，仅在非终端视图时隐藏）。minWidth:0：文档面板并排时终端要能让出宽度 */}
            <div {...(tabStrip && activeTerminal && { role: 'tabpanel', 'aria-labelledby': 'session-tab-current' })}
              style={{ flex: 1, minWidth: 0, display: viewMode === 'terminal' ? 'flex' : 'none', flexDirection: 'column', overflow: 'hidden' }}>
              {activeTerminal && <TerminalHeading terminal={activeTerminal} session={listedSession} connected={wsReady}
                onModel={sendModelCommand} onStop={() => stopSession(activeTerminal.machineId, activeTerminal.sessionId)}
                onMigrate={migrations.available && (openMigration || canMigrate(listedSession))
                  ? () => setMigrateTarget({ ...active, migrationId: openMigration?.id }) : undefined}
              />}
              <LazyPanel>{terminalPanels.map(term => (
                <TerminalPanel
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
                  visible={viewMode === 'terminal' && isSameSession(active, term.machineId, term.sessionId)}
                />
              ))}</LazyPanel>
              {/* 等消息列表到了再画：待答问题排在它前面到，先画出来会被问题卡片顶下去。连不上、或 relay 不发消息列表时也只等一秒 */}
              {!active && (messaging.available || waited) && (
                <div style={{
                  flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
                  flexDirection: 'column', gap: '0.75rem',
                  color: T.textMuted,
                }}>
                  <div style={{
                    width: '56px', height: '56px', borderRadius: '14px',
                    background: T.bgCard, border: `1px solid ${T.border}`,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    marginBottom: '0.25rem',
                  }}><Icon name="terminal" size={26} /></div>
                  <div style={{ fontSize: '0.9rem', color: T.textSecondary, fontWeight: 500 }}>
                    {t('dashboard.emptyTitle')}
                  </div>
                  <div style={{ fontSize: '0.78rem', color: T.textMuted }}>
                    {t(tabStrip ? 'dashboard.emptyHintTabs' : 'dashboard.emptyHint')}
                    <button onClick={() => setNewSession({})} style={{ display: 'block', margin: '12px auto', color: T.accent, background: T.bgCard, border: `1px solid ${T.border}`, padding: '8px 16px', borderRadius: T.radiusSm }}>{t('mobile.newSessionButton')}</button>
                  </div>
                </div>
              )}
            </div>

            {/* 右侧面板：并排时是这一行里定宽的一列（终端照常可用）；展开时盖住整行，终端在下面原样不动；收起时不占位置、看不见，
                但里面开着的标签都还挂着。外壳定宽，所以分块加载中的「加载中…」不会挤到终端（见下面消息抽屉的说明） */}
            {panels.length > 0 && (
              <div
                data-docs-shell={docsShown ? (docsExpanded ? 'expanded' : 'side') : undefined}
                style={docsShown && docsExpanded
                  ? { position: 'absolute', inset: 0, zIndex: 20, display: 'flex', background: T.bgBase }
                  : {
                    display: 'flex',
                    width: panelWidthCss(docsPanel.width), minWidth: `${MIN_PANEL_WIDTH}px`,
                    ...(docsShown ? { position: 'relative', flexShrink: 0, borderLeft: `1px solid ${T.border}` }
                      : { position: 'absolute', top: 0, right: 0, bottom: 0, visibility: 'hidden' }),
                  }}
              >
                {docsShown && !docsExpanded && (
                  <div
                    role="separator" aria-orientation="vertical" tabIndex={0}
                    aria-label={t('dashboard.docsPanelResize')}
                    aria-valuenow={Math.min(docsPanel.width, docsPanel.maxWidth)} aria-valuemin={MIN_PANEL_WIDTH} aria-valuemax={docsPanel.maxWidth}
                    onKeyDown={e => { const delta = resizeKeyDelta(e, 'ArrowLeft'); if (delta) { e.preventDefault(); docsPanel.nudge(delta); } }}
                    onPointerDown={docsPanel.onResizeStart}
                    onDoubleClick={docsPanel.halve}
                    title={t('dashboard.docsResize')}
                    style={{
                      position: 'absolute', left: '-4px', top: 0, bottom: 0, zIndex: 2,
                      width: isTouchDevice ? '18px' : '8px', cursor: 'col-resize', touchAction: 'none',
                      background: docsPanel.dragging ? T.accentFill : 'transparent', opacity: 0.5,
                    }}
                  />
                )}
                <LazyPanel>
                  {panels.map(({ scope, terminal }) => {
                    const shown = docsShown && scope === panelScope;
                    return <div key={scope} className="docs-panel" data-active={shown}>
                      <SessionDocuments
                        session={terminal ?? null} client={docClient} cwd={terminal ? docsCwdOf(terminal) : ''} visible={shown}
                        expanded={docsExpanded} wide={docsExpanded || docsPanel.width >= WIDE_PANEL_WIDTH}
                        onToggleExpand={isMobile ? undefined : docsPanel.toggleExpanded} onClose={docsPanel.close}
                        onInsertPath={insertDocPath} renderProject={renderProject}
                      />
                    </div>;
                  })}
                </LazyPanel>
              </div>
            )}
            {/* 拖动面板宽度时盖一层透明罩子：指针划过终端、HTML 文档的 iframe 时事件不会被它们吞掉 */}
            {isMobile && <ShowBanner current={activeTerminal} />}
            {docsPanel.dragging && <div style={{ position: 'fixed', inset: 0, zIndex: 2000, cursor: 'col-resize' }} />}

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

            {/* 任务看板层：与用量同样铺满内容区（绝对定位，不进终端那一行 flex） */}
            {viewMode === 'tasks' && tasks.available && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <LazyPanel>
                  <TaskBoard
                    rebalance={rebalance}
                    tasks={tasks}
                    username={username}
                    activeSessions={activeSessions}
                    onOpenSession={openSessionFromTask}
                    openTaskId={openTaskId}
                    onOpenTask={setOpenTaskId}
                    assignTarget={assignTarget}
                    onAssignTargetDone={() => setAssignTarget(null)}
                  />
                </LazyPanel>
              </div>
            )}

            {/* 会话间消息抽屉：盖在右侧，不挤压终端（见 MessagesPanel.jsx）。外壳必须是绝对定位的：
                分块还在加载时 LazyPanel 渲染的「加载中…」是 flex:1，放进这一行会把终端层挤窄、触发 resize */}
            {messagesOpen && messaging.available && (
              <div style={{
                position: 'absolute', top: 0, right: 0, bottom: 0, zIndex: 30,
                width: 'min(440px, 100%)', display: 'flex', flexDirection: 'column',
                background: T.bgPanel, borderLeft: `1px solid ${T.border}`,
                boxShadow: T.shadow,
              }}>
              <LazyPanel>
                <MessagesPanel
                  groupSend={{ token, folders: projectFolders.folders, sessions: activeSessions, notify }}
                  threads={messaging.threads}
                  hasMore={messaging.hasMore}
                  sessionFilter={messageFilter}
                  onClearSessionFilter={() => setMessageFilter(null)}
                  sessionLabel={messaging.sessionLabel}
                  canSee={messaging.canSee}
                  onSeen={messaging.markSeen}
                  onOpenSession={openSessionFromMessage}
                  onClose={closeMessages}
                />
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
      {launchFolder && <FolderLaunch folderId={launchFolder} machines={onlineMachines} sessions={activeSessions} onClose={() => setLaunchFolder(null)} onLaunch={(mid, cwd, command, fid) => launchInDir(cwd, command, mid, fid)} />}
      {/* 一般的新建会话（新会话按钮、空列表、文件浏览器）默认归到当前选中会话所在的文件夹，对话框里可以取消 */}
      {newSession && <FolderLaunch {...newSession} machines={onlineMachines} sessions={activeSessions}
        defaultFolder={launchDefaultFolder(projectFolders.folders, activeSessions.find(s => isSameSession(active, s.machineId, s.sessionId)))}
        onClose={() => setNewSession(null)} onLaunch={(mid, cwd, command, fid) => launchInDir(cwd, command, mid, fid)} />}
      {isAdmin && showAddUser && <LazyPanel overlayZIndex={DIALOG_LAYER}><AddUser token={token} onClose={() => setShowAddUser(false)} /></LazyPanel>}
      {isAdmin && showMachines && <LazyPanel overlayZIndex={DIALOG_LAYER}><MachinesPanel token={token} rebalance={rebalance} onClose={() => setShowMachines(false)} /></LazyPanel>}
      {showSettings && (
        <LazyPanel overlayZIndex={DIALOG_LAYER}>
          <SettingsModal
            rebalance={rebalance}
            token={token}
            profile={profile || { username }}
            onProfileSaved={setProfile}
            onChangePassword={() => { setShowSettings(false); setShowPasswordModal(true); }}
            machines={machines}
            loads={machineLoad} isDark={isDark} onToggleTheme={onToggleTheme}
            publicHttpsOrigin={publicHttpsOrigin}
            onClose={() => setShowSettings(false)}
          />
        </LazyPanel>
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
            <LazyPanel>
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
        <LazyPanel overlayZIndex={DIALOG_LAYER}><ChangePasswordModal
          onClose={() => setShowPasswordModal(false)}
          onSuccess={(renewedToken) => {
            setShowPasswordModal(false);
            // 改密码会让所有旧票作废；服务端给当前设备补发了新票，存下它，本设备不掉线。
            onTokenRenewed(renewedToken);
            notify(t('dashboard.passwordChanged'));
          }}
        /></LazyPanel>
      )}
    </FolderDocsProvider></SessionShowProvider>
    </FeishuEnabled.Provider>
    </DefaultMachineProvider>
    </ConfirmContext.Provider>
  );
}
