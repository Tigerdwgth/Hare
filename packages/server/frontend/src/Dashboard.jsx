import { useOpenTerminals } from './useOpenTerminals';
import { useAccountProfile } from './useAccountProfile';
import { FolderDocsProvider } from './docs/FolderDocsProvider';
import { preload } from 'react-dom';
import monoFont from './assets/fonts/tDbv2o-flEEny0FZhsfKu5WU4zr3E_BX0PnT8RD8yKwBNntkaToggR7BYRbKPxDcwg.woff2';
import { launchSession, isPendingLaunchError } from './launch-session';
import { DefaultMachineProvider } from './DefaultMachine';
import { useDocumentTitle } from './useDocumentTitle';
import { FeishuEnabled, returningProject, useFeishuProjectSelection } from './feishu';
import FolderLaunch from './FolderLaunch';
import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { composerSession } from './composer-session';
import AddUser from './AddUser';
import MachinesPanel from './MachinesPanel';
import NoticeStack from './NoticeStack';
import QuestionStack from './QuestionStack';
import useNotices from './useNotices';
import useBuildWatch from './useBuildWatch';
// 点小人打开会话时要拼启动命令（与侧栏点会话走同一套规则）
import { getRunningSessionCommand, getRunningSessionTitle, stopSessionPrompt, stopErrorText } from './session-list-utils';
import { sessionHarness } from './session-harness';
import { sendSlashCommand } from './slash-commands';
import SessionTabs from './SessionTabs';
import { useCommittedCallback } from './useCommittedCallback';
import ChangePasswordModal from './ChangePasswordModal';
import { useTheme } from './theme';
import useResizable from './useResizable';
import { playSound, isSoundEnabled, setSoundEnabled } from './sound';
import { createSessionId, getLaunchCommand } from './launch-config';
import { FULL_VIEWPORT_HEIGHT } from './mobile-layout-config';
import { loadHideOthers, saveHideOthers, OPEN_TERMINALS_KEY } from './machine-prefs';
import { compareMachineId } from './machine-name';
import { mergeActiveSessions, dropOfflineMachines, applySessionHook, focusSession, mergeTownSessions } from './session-merge';
import useProjectFolders from './useProjectFolders';
import { foldersByMachine } from './folder-tree';
import { sessionKey, isSameSession, renameOpenTerminals } from './session-key';
import { applyPin } from './session-pins';
import { parseWsMessage } from './ws-message';
import { lazyPanel } from './lazy-chunk';
import { LazyPanel } from './LazyPanel';
import { useDocClient } from './docs/doc-client';
import { siteSupport } from './docs/site-preview';
import useDocsPanelLayout, { WIDE_PANEL_WIDTH, MIN_PANEL_WIDTH, MIN_TERMINAL_WIDTH } from './docs/useDocsPanelLayout';
import { insertPathIntoSession } from './docs/insert-path';
import { encodeInput, FOCUS_TERMINAL_EVENT } from './terminal-io';
import useSessionMessages from './useSessionMessages';
import useTasks from './useTasks';
import RebalanceSuggestions from './RebalanceSuggestions';
import useMachineLoad from './useMachineLoad';
import { AccountLanguageSync } from './LanguagePicker';
import { AccountAccentSync } from './AppearanceSettings';
import { TASK_REQUEST_TYPES } from './tasks';
import { MESSAGING_REQUEST_TYPES } from './session-messages';
import useMigrations from './useMigrations';
import { MIGRATION_REQUEST_TYPES } from './migrations';
import { useDeepLinkOpen } from './deep-link';
import './sidebar.css';
import ViewSwitcher from './ViewSwitcher';
import RailButton from './RailButton';
import { useT } from './i18n/react';
// ws 的 onmessage 是建连那一刻的闭包：里面取词要用调用那一刻的语言，不能用渲染时的 t
import { t as tNow } from './i18n';
import { describeServerMessage } from './i18n/server-errors';
import { Icon, ICON_BUTTON_BOX } from './icons';

// 顶栏胶囊按钮（隐藏他人会话等）同款，只有选中态不同
const pillStyle = (T, active) => ({
  background: active ? T.accentDim : 'none',
  border: `1px solid ${active ? T.borderAccent : 'transparent'}`,
  color: active ? T.accent : T.textMuted,
  borderRadius: T.radiusPill,
  cursor: 'pointer', padding: '3px 12px',
  fontSize: '0.72rem', fontWeight: 500,
  fontFamily: T.fontSans,
  transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
});

// 只在切到对应视图时才用到的大块（像素引擎、markdown 解析、用量图表）按需加载，
// 不进首屏包 —— 大多数时候只开终端，用不着它们。
// 部署后旧页面去拉已删掉的旧分块会失败：外面都套 LazyPanel，在原位置提示刷新，不整页白屏。
const TerminalPanel = lazyPanel(() => import('./TerminalPanel'));
const PixelView = lazyPanel(() => import('./PixelView'));
const MarkdownPreview = lazyPanel(() => import('./MarkdownPreview'));
const UsagePanel = lazyPanel(() => import('./UsagePanel'));
// 会话间消息抽屉：只有点开「消息」才用到
const MessagesPanel = lazyPanel(() => import('./MessagesPanel'));
// 任务看板（含抽屉、新建表单）：只有切到「看板」才用到
const TaskBoard = lazyPanel(() => import('./TaskBoard'));
const MigrateDialog = lazyPanel(() => import('./MigrateDialog'));
// 项目文档面板（markdown 解析、代码高亮都在这一块里）：只有点开「文档」才用到
const ProjectDocsPanel = lazyPanel(() => import('./docs/ProjectDocsPanel'));
const FolderProjectPanel = lazyPanel(() => import('./FolderProjectPanel'));
const SettingsModal = lazyPanel(() => import('./SettingsModal'));

const EMPTY_MACHINES = [];

export default function Dashboard({ token, onLogout, onAuthFailed, onTokenRenewed, isDark, onToggleTheme }) {
  preload(monoFont, { as: 'font', type: 'font/woff2', crossOrigin: 'anonymous' });
  const T = useTheme();
  const t = useT();
  const sidebar = useResizable({ collapsedWidth: 56 });
  const [sidebarTab, setSidebarTab] = useState('running');
  // 项目文档面板的摆法（开没开 / 多宽 / 是否铺满），按浏览器记忆
  const { attachRow: attachDocsRow, ...docsPanel } = useDocsPanelLayout();
  const { panelHistories, projectId, initialDocumentId, initialUrl, setProjectId } = useFeishuProjectSelection();
  const [sessions, setSessions]             = useState([]);
  const [machineSnapshot, setOnlineMachines] = useState(null);
  const onlineMachines = machineSnapshot ?? EMPTY_MACHINES;
  const [activeSessions, setActiveSessions] = useState([]);
  const [historySessions, setHistorySessions] = useState([]);
  const historyRevisions = useRef(new Map());
  const [active, setActive]                 = useState(null);
  const [relayState, setRelayState] = useState('connecting');
  const wsReady = relayState === 'open';
  const [showAddUser, setShowAddUser]       = useState(false);
  const [showMachines, setShowMachines]     = useState(false);   // 开发机台账（仅管理员）
  const [showSettings, setShowSettings]     = useState(() => new URLSearchParams(location.search).has('feishu') && !returningProject());   // 设置面板（开发机负载）
  const [viewMode, setViewMode]             = useState('terminal');
  // 行内提示（替掉 alert：Dashboard 开一整天，弹窗会把整个标签页阻塞到有人点确定）
  const { notices, notify, dismiss } = useNotices();
  const [mdPreview, setMdPreview]           = useState(null); // 「目录」Tab 点开的文档 { machineId, path } or null
  const { tabs: openTerminals, setTabs: setOpenTerminals, error: tabError } = useOpenTerminals(OPEN_TERMINALS_KEY);
  // A launch destination belongs to the pending request, never to a restored tab.
  const launchFolders = useRef(new Map());
  useEffect(() => {
    let nextExpiry = Infinity;
    for (const s of activeSessions) {
      launchFolders.current.delete(sessionKey(s.machineId, s.sessionId));
      if (s._optimistic) nextExpiry = Math.min(nextExpiry, Date.parse(s.mtime) + 10_000);
    }
    if (nextExpiry === Infinity) return;
    // A relay snapshot replaces the optimistic row and cancels its expiry.
    // Opening a running session has no placeholder and needs no timer.
    const expiry = setTimeout(() => {
      const now = Date.now();
      setActiveSessions(prev => prev.filter(s => !s._optimistic || Date.parse(s.mtime) + 10_000 > now));
    }, Math.max(0, nextExpiry - Date.now()));
    return () => clearTimeout(expiry);
  }, [activeSessions]);
  const openTerminalsRef = useRef([]);
  useEffect(() => { openTerminalsRef.current = openTerminals; }, [openTerminals]);
  useEffect(() => { notifyRef.current = notify; }, [notify]);

  // 线上换了前端产物（部署只 rsync dist、不重启服务）→ 提示这个开着好几天的标签页去刷新。
  // 不自动刷：页面上可能有没发出去的输入框内容，什么时候重载由用户决定。
  useBuildWatch(() => notify(t('dashboard.newBuild'), 'info', {
    sticky: true, actionLabel: t('common.refresh'), onAction: () => window.location.reload(),
  }));
  // 深链接 /?open=<machineId::sessionId>（菜单栏状态灯点会话时打开）：会话出现就切过去，等不到就提示一句
  useDeepLinkOpen({
    activeSessions, onlineMachines, ready: wsReady,
    onOpen: (s) => openTerminal(s.machineId, s.sessionId, getRunningSessionCommand(s), s.cwd),
    onFail: (message) => notify(message, 'error'),
  });
  const [isMobile, setIsMobile]             = useState(() => window.innerWidth < 768);
  const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  // 提示音开关：按浏览器记忆（见 sound.js），默认静音，想听提醒的那台自己打开
  const [soundOn, setSoundOn]               = useState(isSoundEnabled);
  const [launchFolder, setLaunchFolder] = useState(null);
  const launchFromProject = useCallback(() => setLaunchFolder(projectId), [projectId]);
  const closeProject = useCommittedCallback(() => setProjectId(null));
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
  // ws 的 onmessage 是建连那一刻的闭包，而 notify 每次渲染都是新函数 —— 走 ref 拿最新的那个
  const notifyRef = useRef(notify);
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
  const projectFolders = useProjectFolders(sendWs, setActiveSessions);
  const handleFolderMessage = projectFolders.handleMessage;
  const handleMigrationMessage = migrations.handleMessage;   // 引用稳定，同上
  const [migrateTarget, setMigrateTarget] = useState(null);  // 迁移对话框 { machineId, sessionId, migrationId }
  // 机器负载（machine_list 的 stats/load 与 machine_stats）。旧 relay 没有这些字段时 available 为假，界面照旧
  const machineLoad = useMachineLoad();
  const rebalance = migrations.available && <RebalanceSuggestions suggestions={machineLoad.rebalanceSuggestions} onPick={setMigrateTarget} />;
  const handleLoadMessage = machineLoad.handleMessage;

  const machines = useMemo(() => {
    // 优先用服务器推送的在线机器列表；session 里的机器作为补充
    const map = new Map();
    onlineMachines.forEach(m => map.set(m.machineId, { machineId: m.machineId, sessionCount: 0, defaultWorkDir: m.defaultWorkDir || '' }));
    sessions.forEach(s => {
      if (!map.has(s.machineId)) map.set(s.machineId, { machineId: s.machineId, sessionCount: 0 });
      map.get(s.machineId).sessionCount++;
    });
    // 与会话分组同一顺序（machineId），不随 machine_list 的连接先后变（见 machine-name.js）
    return Array.from(map.values()).sort((a, b) => compareMachineId(a.machineId, b.machineId));
  }, [onlineMachines, sessions]);

  const activeTerminal = useMemo(() => {
    if (!active) return null;
    return openTerminals.find(term =>
      term.sessionId === active.sessionId && term.machineId === active.machineId
    ) || null;
  }, [active, openTerminals]);

  const listedSession = useMemo(() => {
    if (!activeTerminal) return null;
    return activeSessions.find(s => isSameSession(s, activeTerminal.machineId, activeTerminal.sessionId));
  }, [activeTerminal, activeSessions]);
  const isClaude = listedSession && sessionHarness(listedSession)?.id === 'claude';
  const canSwitchModel = wsReady && isClaude;

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)');
    const handler = (e) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  // 关闭一个 tab（不杀进程）。不读闭包里的 openTerminals/active —— ws 消息回调
  // （归属被拒时自动关窗）拿到的是首次渲染的旧闭包，必须走 ref + 函数式更新。
  // 一律按 machineId + sessionId 认会话：两台机器上同名 tmux 很常见（见 session-key.js）。
  function closeTerminal(machineId, sessionId) {
    launchFolders.current.delete(sessionKey(machineId, sessionId));
    const remaining = openTerminalsRef.current.filter(t => !isSameSession(t, machineId, sessionId));
    openTerminalsRef.current = remaining;
    setOpenTerminals(remaining);
    setActive(cur => !isSameSession(cur, machineId, sessionId) ? cur
      : (remaining[0] ? { machineId: remaining[0].machineId, sessionId: remaining[0].sessionId } : null));
  }

  useEffect(() => {
    let reconnectTimer = null;
    let reconnectDelay = 1000;  // 起始 1s，指数退避
    const MAX_RECONNECT_DELAY = 30_000;
    let disposed = false;
    let historySocket = null;
    function syncHistoryVisibility() {
      if (historySocket && historySocket.readyState === WebSocket.OPEN) {
        historySocket.send(JSON.stringify({
          type: 'history_subscription', visible: !document.hidden,
          known: Object.fromEntries(historyRevisions.current),
        }));
      }
    }

    function createWs() {
      if (disposed) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const basePath = location.pathname.replace(/\/+$/, '');
      // ownOnly 随握手带上（原因见 relay.js 的浏览器连接处）。直接读偏好而不是读
      // state：切开关时同步写了偏好，两者恒等，这样也不必把 hideOthers 放进 deps 重连。
      const scope = loadHideOthers() ? '1' : '0';
      const endpoint = `${proto}://${location.host}${basePath}/ws`;
      // 日志里只打地址不打查询串：票就在查询串里（浏览器的 WebSocket 设不了请求头），
      // 打出来等于把 30 天有效的登录票留在控制台、截图和用户贴过来的排障日志里
      console.log('[dashboard] WebSocket connecting to:', endpoint);
      const ws = new WebSocket(`${endpoint}?token=${encodeURIComponent(tokenRef.current)}&ownOnly=${scope}&capability=session-delta%2F1&capability=history-subscription%2F1`);
      wsRef.current = ws;

      ws.onopen = () => {
        console.log('[dashboard] WebSocket connected');
        setRelayState('open');
        setOpenWs(ws);
        reconnectDelay = 1000;  // 连接成功，重置退避
      };

      ws.onmessage = (e) => {
        try {
          // 和各终端面板共用一次解析结果；pty_data 是热路径，这里没事可做直接返回
          const msg = parseWsMessage(e);
          if (!msg || msg.type === 'pty_data') return;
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
            if (msg.features?.includes('history-subscription/1')) {
              historySocket = ws;
              syncHistoryVisibility();
            }
          }
          if (msg.type === 'session_list')    setSessions(msg.sessions || []);
          if (msg.type === 'machine_list') {
            setOnlineMachines(msg.machines);
            // 下线的机器不会再推空的 active_sessions，它的会话要在这里摘掉（见 session-merge.js）
            setActiveSessions(prev => dropOfflineMachines(prev, msg.machines));
          }
          if (msg.type === 'active_sessions') {
            // 按 machineId 分区合并（规则与手机版共用，见 session-merge.js）
            setActiveSessions(prev => mergeActiveSessions(prev, msg.sessions, msg.machineId));
          }
          if (msg.type === 'session_renamed') {
            // 改名成功：sessionId 就是 tmux 名，开着的标签必须跟着换（与手机版同一份规则，见 session-key.js）。
            // 这是建连时的闭包，只能用函数式更新，不读 state。
            const { machineId: mid, oldSessionId, newSessionId } = msg;
            setOpenTerminals(prev => renameOpenTerminals(prev, mid, oldSessionId, newSessionId));
            setActive(cur => (isSameSession(cur, mid, oldSessionId) && newSessionId
              ? { machineId: mid, sessionId: newSessionId } : cur));
          }
          if (msg.type === 'rename_error') {
            notifyRef.current(tNow('dashboard.renameFailed', { reason: describeServerMessage(msg, tNow('dashboard.unknownError')) }), 'error');
          }
          if (msg.type === 'folder_error') {
            // 文件夹操作被拒：文件夹已经在别处删掉了、或到了数量上限
            notifyRef.current(tNow('dashboard.folderFailed', { reason: describeServerMessage(msg, tNow('dashboard.unknownError')) }), 'error');
          }
          if (msg.type === 'session_history') {
            const mid = msg.machineId;
            if (typeof msg.revision === 'string') historyRevisions.current.set(mid, msg.revision);
            else historyRevisions.current.delete(mid);
            const incoming = (msg.sessions || []).map(s => ({ ...s, machineId: s.machineId || mid }));
            setHistorySessions(prev => [...prev.filter(s => s.machineId !== mid), ...incoming]);
          }
          if (msg.type === 'session_deleted') {
            historyRevisions.current.delete(msg.machineId);
            setHistorySessions(prev => prev.filter(s => !isSameSession(s, msg.machineId, msg.sessionId)));
          }
          if (msg.type === 'session_stopped') {
            setActiveSessions(prev => prev.filter(s => !isSameSession(s, msg.machineId, msg.sessionId)));
            closeTerminal(msg.machineId, msg.sessionId);
          }
          if (msg.type === 'hook_event') {
            playSound(msg.hookEvent);
            setActiveSessions(prev => applySessionHook(prev, msg));
            window.dispatchEvent(new CustomEvent('hook:event', { detail: msg }));
          }
          if (msg.type === 'pty_error' && !isPendingLaunchError(ws, msg)) {
            if (MESSAGING_REQUEST_TYPES.has(msg.action) || TASK_REQUEST_TYPES.has(msg.action) || MIGRATION_REQUEST_TYPES.has(msg.action)) {
              // 消息面板 / 看板 / 迁移的请求被拒（会话不归自己）：不是终端出错，更不能走下面的关 tab。
              // 看板、迁移请求按契约回 task_error / migration_error，这里是防万一（set_task_worker、migrate_* 带着 sessionId）
              console.warn('[dashboard] 会话间消息 / 看板请求被拒:', msg.action, msg.sessionId, msg.error);
            } else if (msg.action === 'delete_session') {
              notifyRef.current(describeServerMessage(msg, tNow('dashboard.unknownError')), 'error');
            } else if (msg.action === 'stop_terminal') {
              notifyRef.current(stopErrorText(msg), 'error');
            } else if (msg.action === 'scroll_to_bottom') {
              // 每次发送前都会退出 copy-mode，失败不代表无权访问，不能走下面的关 tab
              console.warn('[dashboard] 退出复制模式失败:', msg.error);
            } else if (String(msg.action || '').startsWith('pty_')) {
              // 开发机侧处理失败（action 是开发机协议的 pty_open / pty_input / pty_resize …，
              // 见 lib/ws-client.js 的 _handleMessage）：PTY 起不来、tmux 命令报错之类。
              // 这不是「无权」，不能走下面的静默关 tab —— 那样用户点开会话只看到标签一闪就没了。
              notifyRef.current(tNow('dashboard.terminalFailed', { reason: describeServerMessage(msg, tNow('dashboard.unknownError')) }), 'error');
            } else if (msg.sessionId) {
              // 会话归属鉴权拒绝（relay 回的，action 是浏览器协议的消息名）：不弹窗。localStorage 里可能存着隔离前打开的旧 tab，
              // 每次重连都会重发 open_terminal，弹窗会被刷屏。
              // 直接关掉这个无权会话的 tab，避免它无限重试。
              console.warn('[dashboard] 会话操作被拒:', msg.action, msg.sessionId, msg.error);
              closeTerminal(msg.machineId, msg.sessionId);
            }
          }
        } catch {}
      };

      ws.onerror = (e) => console.error('[dashboard] WebSocket error:', e);

      ws.onclose = (e) => {
        console.log('[dashboard] WebSocket closed:', e.code, e.reason);
        setRelayState('disconnected');
        if (e.code === 4001) {
          // 票失效不等于登录失效：多半只是改过密码 / 服务端撤销了旧版本，先续期换票。
          // 真被撤销时续期被拒，App 会退出登录，本组件卸载后 disposed 为真，不再重连。
          Promise.resolve(authCallbacksRef.current.onAuthFailed()).then((fresh) => {
            if (fresh) tokenRef.current = fresh;
            scheduleReconnect();
          });
          return;
        }
        // 其他关闭 → 自动重连（指数退避）
        scheduleReconnect();
      };
    }

    function scheduleReconnect() {
      if (disposed) return;
      console.log(`[dashboard] ${reconnectDelay / 1000}s 后自动重连...`);
      reconnectTimer = setTimeout(() => {
        reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
        createWs();
      }, reconnectDelay);
    }

    document.addEventListener('visibilitychange', syncHistoryVisibility);
    createWs();
    return () => {
      document.removeEventListener('visibilitychange', syncHistoryVisibility);
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current) wsRef.current.close();
    };
  }, [handleSessionMessage, handleTaskMessage, handleMigrationMessage, handleLoadMessage, handleFolderMessage]);

  // 管理员切换「隐藏他人会话」。服务端才是权威：relay 收到后会摘掉他人会话的订阅、
  // 回 pty_error 关掉已打开的他人窗口，并按新范围重推列表。
  // 本地先清空列表只为即时反馈，紧接着就会被服务端下发的数据覆盖。
  function toggleHideOthers() {
    const next = !hideOthers;
    setHideOthers(next);
    saveHideOthers(next);
    setSessions([]);
    setActiveSessions([]);
    historyRevisions.current.clear();
    setHistorySessions([]);
    sendWs({ type: 'set_visibility_scope', ownOnly: next });
    if (!relayFeatures?.includes('history-subscription/1')) sendWs({ type: 'scan_history' });
    // 会话间消息同样按可见范围投影，但 relay 切范围时只重推会话列表：这里按新范围重拉一份
    // （同一条连接上按序处理，这条一定在范围切换之后）
    messaging.refresh();
    if (tasks.available) tasks.refresh();   // 看板也按可见范围投影，同理重拉
    if (migrations.available) migrations.refresh();   // 迁移记录同理
  }

  function openTerminal(machineId, sessionId, command, cwd, folderId) {
    const isResume = command?.includes('--resume');
    const exists = openTerminals.some(t => isSameSession(t, machineId, sessionId));
    const launchCommand = getLaunchCommand(command);
    if (!exists) {
      if (folderId) launchFolders.current.set(sessionKey(machineId, sessionId), folderId);
      setOpenTerminals(prev => [...prev, { machineId, sessionId, cwd, command: launchCommand }]);
      // open_terminal 由 TerminalPanel useEffect 在注册 listener 后发送（保证时序）
      // 乐观更新：恢复的 session 立即出现在运行中 Tab
      if (isResume) {
        setActiveSessions(prev => {
          if (prev.some(s => isSameSession(s, machineId, sessionId))) return prev;
          return [...prev, { sessionId, machineId, cwd, folderId, mtime: new Date().toISOString(), _optimistic: true }];
        });
      }
    }
    setActive({ machineId, sessionId });
    setViewMode('terminal');
    if (isMobile) setMobileMenuOpen(false);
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

  // 「目录」Tab 点开一篇 markdown / html：预览层自己去读（读不到就在原位置说明原因）
  function previewMd(filePath, machineId) {
    setMdPreview(prev => ({ machineId, path: filePath, seq: prev ? prev.seq + 1 : 1 }));
    setViewMode('markdown');
  }

  // ── 项目文档面板 ────────────────────────────────────────────
  // 跟着当前打开的会话走。目录优先用会话所在 git 工作区的顶层（会话在里面 cd 来 cd 去，面板不跟着重置），
  // 开发机还会按它再算一遍项目根，所以不在仓库里时给会话目录就行。
  const docsCwd = listedSession?.git?.root || listedSession?.cwd || activeTerminal?.cwd || '';
  // 只在终端视图里、有打开的会话时显示；窄屏放不下并排，直接铺满
  const project = projectFolders.folders && projectFolders.folders.find(f => f.id === projectId && f.panel);
  const docsShown = !project && docsPanel.open && viewMode === 'terminal' && !!activeTerminal;
  const docsExpanded = docsPanel.expanded || isMobile;
  const readingTerminal = viewMode === 'terminal' && !(docsExpanded && (docsShown || project))
    && !(isMobile && mobileMenuOpen) && !messagesOpen && !migrateTarget && !launchFolder && !newSession
    && !showSettings && !showMachines && !showAddUser && !showPasswordModal;
  useEffect(() => {
    if (readingTerminal && active) {
      setActiveSessions(prev => focusSession(prev, active.machineId, active.sessionId));
    }
  }, [active, readingTerminal]);

  function toggleDocsPanel() {
    setProjectId(null);
    if (project) { if (!docsPanel.open) docsPanel.toggleOpen(); setViewMode('terminal'); return; }
    // 在别的视图（像素 / 用量 / 看板）里点「文档」：回到终端视图并把面板打开，而不是把看不见的面板关掉
    if (viewMode !== 'terminal') {
      setViewMode('terminal');
      if (!docsPanel.open) docsPanel.toggleOpen();
      return;
    }
    docsPanel.toggleOpen();
  }

  // 「把路径给 agent」：路径进当前会话的终端输入（不回车），焦点交回终端，接着就能打字
  function insertDocPath(path) {
    if (!insertPathIntoSession(sendWs, activeTerminal, path)) { notConnected(); return false; }
    window.dispatchEvent(new CustomEvent(FOCUS_TERMINAL_EVENT, { detail: { machineId: activeTerminal.machineId, sessionId: activeTerminal.sessionId } }));
    return true;
  }

  function deleteSession(machineId, sessionId) {
    if (!confirm(t('dashboard.deleteSessionConfirm'))) return;
    if (!sendWs({ type: 'delete_session', machineId, sessionId })) { notConnected(); return; }
  }

  function stopSession(machineId, sessionId) {
    // 确认语写清楚是哪台机器的哪个会话、在跑什么（原来固定写「claude 进程」，bash 会话也这么说）
    const session = activeSessions.find(s => isSameSession(s, machineId, sessionId));
    if (!confirm(stopSessionPrompt(machineId, session, sessionId))) return;
    if (!sendWs({ type: 'stop_terminal', machineId, sessionId })) { notConnected(); return; }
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
    // 真改 tmux 名 → sessionId 会变，不做乐观改名，等服务器回推刷新
    sendWs({ type: 'rename_session', machineId, sessionId, newName: name });
  }
  // 置顶 / 取消置顶：记在 relay 上（按用户），本地先改，relay 随后回推这台机器的列表
  function pinSession(machineId, sessionId, pinned) {
    if (!sendWs({ type: 'pin_session', machineId, sessionId, pinned })) { notConnected(); return; }
    setActiveSessions(prev => applyPin(prev, machineId, sessionId, pinned));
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
    tasks: t('dashboard.viewTasks'), markdown: t('dashboard.viewPreview'),
  };
  useDocumentTitle(listedSession, viewTitles[viewMode]);

  const compact = !isMobile && !sidebar.collapsed && sidebar.width < 240;
  const moreActions = useRef(null);
  const toolbarActions = [
    { icon: 'key', label: t('dashboard.changePassword'), run: () => setShowPasswordModal(true) },
    ...(isAdmin ? [{ icon: 'user-plus', label: t('dashboard.addUser'), run: () => setShowAddUser(true) }] : []),
    { icon: 'settings', label: t('dashboard.settings'), title: t('dashboard.settingsTitle'), run: () => { setMobileMenuOpen(false); setShowSettings(true); } },
    ...(isAdmin ? [{ icon: 'monitor', label: t('dashboard.machines'), title: t('dashboard.machinesTitle'), run: () => setShowMachines(true) }] : []),
    { icon: 'power', label: t('dashboard.logout'), run: () => { if (window.confirm(t('dashboard.logoutConfirm'))) onLogout(); } },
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
      ...(mdPreview ? [{ key: 'markdown', icon: 'file-text', name: t('dashboard.viewPreview') }] : []),
    ],
    docs: { shown: docsShown, enabled: !!activeTerminal, onToggle: toggleDocsPanel },
  };

  return (
    <DefaultMachineProvider onlineMachines={machineSnapshot} token={token} profile={profile} onSaved={setProfile}>
    <FeishuEnabled.Provider value={Array.isArray(relayFeatures) && relayFeatures.includes('feishu-doc-sync/1')}>
    <FolderDocsProvider value={{client:docClient, token, folders:projectFolders.folders, machines:onlineMachines, sessions:activeSessions, features:relayFeatures, publicHttpsOrigin}}>
      {/* 窄屏（≤ 768px）规则：
          · 会话/历史列表里的小图标按钮（✕ 关闭 / ■ 停止 / 新建文件夹）不撑成 44px，否则整行标题被挤到只剩省略号、文字全部看不见；
          · 手机端没有 hover，历史会话的操作按钮（▶新建/↩恢复/✕删除）常显，否则点了没反应。 */}
      <style>{`
        * { box-sizing: border-box; }
        ::-webkit-scrollbar { width: 4px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: ${T.borderHover}; border-radius: ${T.radiusPill}; }
        .sidebar-btn:not(:disabled):hover { background: ${T.bgHover} !important; color: ${T.textPrimary} !important; }
        .view-pill:not(:disabled):hover { background: ${T.bgHover} !important; }
        .sidebar-btn:not(:disabled):active, .view-pill:not(:disabled):active { background: ${T.border} !important; }
        .sidebar-btn:focus-visible, .view-pill:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 1px; }
        .topbar-btn:hover { background: ${T.bgHover} !important; }
        @media (max-width: 768px) {
          button:not(:where(.sidebar-compact *)), [role="button"]:not(:where(.sidebar-compact *)), a:not(:where(.sidebar-compact *)) { min-height: 44px; min-width: 44px; }
          .sess-item button, .hist-item button, .folder-add-btn { min-width: 0; min-height: 0; }
          .hist-actions { opacity: 1 !important; }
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
          transition: sidebar.dragging ? 'none' : 'width 0.2s ease, transform 0.25s ease',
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
          {relayState === 'disconnected' && (
            <div role="status" title={t('common.reconnecting')} style={{
              padding: !isMobile && sidebar.collapsed ? '34px 4px 6px' : '6px 32px 6px 12px',
              background: T.dangerDim, color: T.danger, fontSize: '0.72rem',
            }}>{!isMobile && sidebar.collapsed ? '!' : t('common.reconnecting')}</div>
          )}
          {!isMobile && (
            <div style={{
              padding: sidebar.collapsed ? (relayState === 'disconnected' ? '8px 0' : '34px 0 8px') : compact ? '8px 32px 8px 6px' : '8px 32px 8px 12px',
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
                  fontSize: '0.6rem', lineHeight: '14px',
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
                  onClick={() => projectFolders.createFolder(t('sessions.newFolderName'), null)}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '6px', background: T.bgCard, color: T.accent, border: `1px solid ${T.border}`, borderRadius: T.radiusSm }}>
                  <Icon name="folder-plus" size={14} />
                </button>}
              </div>
              <SessionTabs compact={compact}
                tab={sidebarTab} onTabChange={setSidebarTab}
                token={token}
                selfUsername={username}
                activeSessions={activeSessions}
                projectFolders={projectFolders.folders}
                historySessions={historySessions}
                openTerminals={openTerminals}
                active={active}
                onOpen={openTerminal}
                onClose={closeTerminal}
                onDelete={deleteSession}
                onStop={stopSession}
                onRenameSession={renameSession}
                onPinSession={pinSession}
                onMoveSession={projectFolders.moveSession}
                onCreateFolder={projectFolders.createFolder}
                onRenameFolder={projectFolders.renameFolder}
                onDeleteFolder={projectFolders.deleteFolder}
                onMoveFolder={projectFolders.moveFolder}
                onPinFolder={projectFolders.pinFolder}
                onOpenProject={id => { setProjectId(id); setViewMode('terminal'); }}
                onLaunchFolder={setLaunchFolder}
                ws={wsRef.current}
                machines={onlineMachines}
                onLaunch={(cwd, command, machineId) => setNewSession({ sourceDirectory: { cwd, machineId }, initialCommand: command })}
                onPreviewMd={previewMd}
                messageBadges={messaging.available ? messaging.badges : undefined}
                onViewMessages={messaging.available ? viewSessionMessages : undefined}
                taskActions={taskActions}
                migrationActions={migrationActions}
                machineSuggestion={tasks.available ? tasks.suggestedMachine : null}
                onRequestMachineSuggestion={tasks.available ? tasks.suggestMachines : undefined}
              />
            </>
          ) : (
            // 折叠成窄条：三个页签 + 消息，图标带名字；点页签 = 展开侧栏并直接进那个页签
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px', padding: '8px 0', overflowY: 'auto' }}>
              {[['running', 'sessions', t('sessions.tabSessions')], ['history', 'history', t('sessions.tabHistory')], ['files', 'folder', t('sessions.tabFiles')]].map(([key, icon, name]) => (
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
          {tabError && <div role="alert" style={{ color: T.danger }}>{tabError}</div>}
          {profileError && <div role="alert" style={{ color: T.danger }}>{t('common.profileLoadFailed', { error: profileError })}</div>}
          {/* 顶栏 */}
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            flexWrap: isMobile ? 'nowrap' : 'wrap',
            // 移动端左侧让出 52px 给固定定位的汉堡按钮，避免内容被盖住
            padding: isMobile ? '6px 8px 6px 52px' : '6px 12px',
            borderBottom: `1px solid ${T.border}`,
            background: T.bgPanel, flexShrink: 0,
            gap: isMobile ? '4px' : '8px',
          }}>
            <div style={{
              display: 'flex', alignItems: 'center',
              justifyContent: isMobile ? 'flex-start' : 'flex-end',
              gap: isMobile ? '2px' : '4px',
              flexWrap: 'nowrap',
              flex: isMobile ? '1 1 auto' : 'none',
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
                    fontSize: isMobile ? '0.68rem' : '0.72rem',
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
                onClick={() => {
                  const next = !soundOn;
                  setSoundEnabled(next);
                  setSoundOn(next);
                }}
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
              {/* 快速切换模型：自动向当前终端发 /model opus|fable，省 token */}
              {[
                { model: 'opus', label: 'Opus', fg: isDark ? '#a5b4fc' : '#484698', bg: 'rgba(99,102,241,0.12)', bd: 'rgba(99,102,241,0.3)' },
                { model: 'fable', label: 'Fable', fg: T.warning, bg: T.bgCard, bd: T.border },
              ].map(({ model, label, fg, bg, bd }) => (
                <button
                  key={model}
                  className="view-pill model-pill"
                  onClick={() => sendModelCommand(model)}
                  disabled={!canSwitchModel}
                  title={!listedSession
                    ? t('dashboard.modelNeedsSession')
                    : !isClaude
                      ? t('dashboard.modelOnlyClaude', { tool: listedSession.agent || listedSession.tool })
                      : t('dashboard.modelSwitch', { model })}
                  style={{
                    background: bg, border: `1px solid ${bd}`, color: fg,
                    borderRadius: T.radiusPill,
                    cursor: canSwitchModel ? 'pointer' : 'not-allowed',
                    padding: isMobile ? '3px 8px' : '3px 10px',
                    fontSize: isMobile ? '0.68rem' : '0.72rem',
                    fontWeight: 600, fontFamily: T.fontSans,
                    whiteSpace: 'nowrap', flexShrink: 0,
                    opacity: canSwitchModel ? 1 : 0.45,
                    transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
                  }}
                >
                  {label}
                </button>
              ))}
              {/* 文档开关 + 视图切换：桌面在侧栏顶部（见上面的侧栏），窄窗口留在这一排 */}
              {isMobile && <ViewSwitcher layout="bar" {...viewSwitcher} />}
            </div>
          </div>

          {/* 内容区：终端始终挂载，避免切视图时 xterm 实例被销毁 */}
          <div ref={attachDocsRow} style={{ flex: 1, display: 'flex', overflow: 'hidden', position: 'relative' }}>
            {/* 终端层（始终挂载，仅在非终端视图时隐藏）。minWidth:0：文档面板并排时终端要能让出宽度 */}
            <div style={{ flex: 1, minWidth: 0, display: viewMode === 'terminal' ? 'flex' : 'none', overflow: 'hidden' }}>
              <LazyPanel>{openTerminals.map(term => (
                <TerminalPanel
                  {...composerSession(term, activeSessions, onlineMachines)}
                  key={sessionKey(term.machineId, term.sessionId)}
                  machineId={term.machineId}
                  sessionId={term.sessionId}
                  command={term.command}
                  folderId={launchFolders.current.get(sessionKey(term.machineId, term.sessionId))}
                  cwd={term.cwd}
                  ws={wsRef.current}
                  visible={viewMode === 'terminal' && isSameSession(active, term.machineId, term.sessionId)}
                />
              ))}</LazyPanel>
              {!active && (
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
                    {t('dashboard.emptyHint')}
                    <button onClick={() => setNewSession({})} style={{ display: 'block', margin: '12px auto', color: T.accent, background: T.bgCard, border: `1px solid ${T.border}`, padding: '8px 16px', borderRadius: T.radiusSm }}>{t('mobile.newSessionButton')}</button>
                  </div>
                </div>
              )}
            </div>

            {/* 项目文档面板：并排时是这一行里定宽的一列（终端照常可用）；展开时盖住整行，终端在下面原样不动。
                外壳定宽，所以分块加载中的「加载中…」不会挤到终端（见下面消息抽屉的说明） */}
            {(docsShown || (project && viewMode === 'terminal')) && (
              <div
                data-docs-shell={docsExpanded ? 'expanded' : 'side'}
                style={docsExpanded
                  ? { position: 'absolute', inset: 0, zIndex: 20, display: 'flex', background: T.bgBase }
                  : {
                    position: 'relative', flexShrink: 0, display: 'flex',
                    width: `min(${docsPanel.width}px, calc(100% - ${MIN_TERMINAL_WIDTH}px))`, minWidth: `${MIN_PANEL_WIDTH}px`,
                    borderLeft: `1px solid ${T.border}`,
                  }}
              >
                {!docsExpanded && (
                  <div
                    onPointerDown={docsPanel.onResizeStart}
                    title={t('dashboard.docsResize')}
                    style={{
                      position: 'absolute', left: '-4px', top: 0, bottom: 0, zIndex: 2,
                      width: isTouchDevice ? '18px' : '8px', cursor: 'col-resize', touchAction: 'none',
                      background: docsPanel.dragging ? T.accentFill : 'transparent', opacity: 0.5,
                    }}
                  />
                )}
                <LazyPanel>
                  {project ? <FolderProjectPanel key={project.id} panelHistories={panelHistories} initialDocumentId={initialDocumentId} initialUrl={initialUrl} folder={project} token={token} onLaunch={launchFromProject} expanded={docsExpanded} onToggleExpand={docsPanel.toggleExpanded} onClose={closeProject} /> : <ProjectDocsPanel
                    key={`${activeTerminal.machineId}\u0000${docsCwd}`}
                    client={docClient}
                    machineId={activeTerminal.machineId}
                    cwd={docsCwd}
                    visible
                    wide={docsExpanded || docsPanel.width >= WIDE_PANEL_WIDTH}
                    expanded={docsExpanded}
                    onToggleExpand={docsPanel.toggleExpanded}
                    onClose={docsPanel.close}
                    onInsertPath={insertDocPath}
                    sessionId={activeTerminal.sessionId}
                    sitePreview={siteSupport(relayFeatures, onlineMachines.find(m => m.machineId === activeTerminal.machineId))}
                  />}
                </LazyPanel>
              </div>
            )}
            {/* 拖动面板宽度时盖一层透明罩子：指针划过终端、HTML 文档的 iframe 时事件不会被它们吞掉 */}
            {docsPanel.dragging && <div style={{ position: 'fixed', inset: 0, zIndex: 2000, cursor: 'col-resize' }} />}

            {/* 像素视图层 */}
            {viewMode === 'pixel' && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <LazyPanel>
                <PixelView activeSessions={townSessions} machines={machines} foldersByMachine={townFolders} activeSession={active} onFocusSession={(sessionId, machineId) => {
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
                  groupSend={{ token, folders: projectFolders.folders, sessions: activeSessions }}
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

            {/* Markdown 预览层 */}
            {viewMode === 'markdown' && mdPreview && (
              <div style={{ position: 'absolute', inset: 0, background: T.bgBase, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <LazyPanel>
                  <MarkdownPreview
                    client={docClient}
                    machineId={mdPreview.machineId}
                    path={mdPreview.path}
                    selectionSeq={mdPreview.seq}
                    visible
                    onClose={() => { setMdPreview(null); setViewMode('terminal'); }}
                    onInsertPath={activeTerminal ? insertDocPath : undefined}
                    sitePreview={siteSupport(relayFeatures, onlineMachines.find(m => m.machineId === mdPreview.machineId))}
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
      {newSession && <FolderLaunch {...newSession} machines={onlineMachines} sessions={activeSessions}
        onClose={() => setNewSession(null)} onLaunch={(mid, cwd, command) => launchInDir(cwd, command, mid)} />}
      {isAdmin && showAddUser && <AddUser token={token} onClose={() => setShowAddUser(false)} />}
      {showMachines && <MachinesPanel token={token} rebalance={rebalance} onClose={() => setShowMachines(false)} />}
      {showSettings && (
        <LazyPanel overlayZIndex={80}>
          <SettingsModal
            rebalance={rebalance}
            token={token}
            profile={profile || { username }}
            onProfileSaved={setProfile}
            onChangePassword={() => { setShowSettings(false); setShowPasswordModal(true); }}
            machines={machines}
            loads={machineLoad} isDark={isDark} onToggleTheme={onToggleTheme}
            onClose={() => setShowSettings(false)}
          />
        </LazyPanel>
      )}
      {/* 迁移对话框：固定定位的遮罩 + 定高卡片是外壳，懒加载的对话框只填满卡片（「加载中…」是 flex:1，不能进终端那一行） */}
      {migrateTarget && migrations.available && (
        <div className="hare-fade migrate-overlay" onClick={closeMigrate} style={{
          position: 'fixed', inset: 0, zIndex: 1000, background: T.scrim,
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px',
        }}>
          <div className="migrate-shell" onClick={e => e.stopPropagation()} style={{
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
      <QuestionStack
        questions={messaging.questions} answering={messaging.answering} onAnswer={messaging.answerQuestion}
        sessionLabel={messaging.sessionLabel} onOpenSession={openSessionFromMessage}
      />
      {showPasswordModal && (
        <ChangePasswordModal
          onClose={() => setShowPasswordModal(false)}
          onSuccess={(renewedToken) => {
            setShowPasswordModal(false);
            // 改密码会让所有旧票作废；服务端给当前设备补发了新票，存下它，本设备不掉线。
            onTokenRenewed(renewedToken);
            notify(t('dashboard.passwordChanged'));
          }}
        />
      )}
    </FolderDocsProvider>
    </FeishuEnabled.Provider>
    </DefaultMachineProvider>
  );
}
