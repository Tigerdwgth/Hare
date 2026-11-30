import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import TerminalPanel from './TerminalPanel';
import AddUser from './AddUser';
import MachinesPanel from './MachinesPanel';
import NoticeStack from './NoticeStack';
import QuestionStack from './QuestionStack';
import useNotices from './useNotices';
import useBuildWatch from './useBuildWatch';
// 点小人打开会话时要拼启动命令（与侧栏点会话走同一套规则）
import { getRunningSessionCommand, getRunningSessionTitle, stopSessionPrompt, toolName } from './session-list-utils';
import SessionTabs from './SessionTabs';
import MachineSelector from './MachineSelector';
import ChangePasswordModal from './ChangePasswordModal';
import ProfileModal from './ProfileModal';
import Avatar from './Avatar';
import { displayNameOf } from './profile';
import { useTheme } from './theme';
import useResizable from './useResizable';
import { playSound, isSoundEnabled, setSoundEnabled } from './sound';
import { createSessionId, getLaunchCommand } from './launch-config';
import { FULL_VIEWPORT_HEIGHT } from './mobile-layout-config';
import { resolveDefaultMachine, loadPreferredMachine, savePreferredMachine, loadHideOthers, saveHideOthers, OPEN_TERMINALS_KEY } from './machine-prefs';
import { compareMachineId } from './machine-name';
import { mergeActiveSessions, dropOfflineMachines, setSessionRunning, mergeTownSessions } from './session-merge';
import { sessionKey, isSameSession, renameOpenTerminals } from './session-key';
import { applyPin } from './session-pins';
import { parseWsMessage } from './ws-message';
import { lazyPanel } from './lazy-chunk';
import { LazyPanel } from './LazyPanel';
import { useDocClient } from './docs/doc-client';
import useDocsPanelLayout, { WIDE_PANEL_WIDTH, MIN_PANEL_WIDTH, MIN_TERMINAL_WIDTH } from './docs/useDocsPanelLayout';
import { insertPathIntoSession } from './docs/insert-path';
import { FOCUS_TERMINAL_EVENT } from './terminal-io';
import useSessionMessages from './useSessionMessages';
import useTasks from './useTasks';
import useMachineLoad from './useMachineLoad';
import SettingsModal from './SettingsModal';
import { TASK_REQUEST_TYPES } from './tasks';
import { MESSAGING_REQUEST_TYPES } from './session-messages';
import useMigrations from './useMigrations';
import { MIGRATION_REQUEST_TYPES } from './migrations';
import { useDeepLinkOpen } from './deep-link';

// 顶栏胶囊按钮：三处（隐藏他人会话 / 视图切换 / 并列）同款，只有选中态不同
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

// 分屏工具条的四个方向。「新建」与「切换」两组共用同一份定义 ——
// 新建走 tmux split-window（切出新窗格），切换走 tmux select-pane（只挪焦点）。
const SPLIT_DIRECTIONS = [
  { key: 'up', arrow: '↑', zh: '上' },
  { key: 'down', arrow: '↓', zh: '下' },
  { key: 'left', arrow: '←', zh: '左' },
  { key: 'right', arrow: '→', zh: '右' },
];

// 「新建 / 切换」这类组内小标签：比 SPLIT 主标签更弱，只用来分隔两组同形箭头
const splitGroupLabelStyle = (T) => ({
  fontSize: '0.62rem',
  color: T.textMuted,
  opacity: 0.75,
  marginLeft: '2px',
});

// 分屏工具条按钮：9 个按钮同款，只有「删除」用危险色区分
const splitBtnStyle = (T, enabled, { danger = false } = {}) => ({
  background: enabled ? (danger ? T.dangerDim : 'none') : T.bgCard,
  border: `1px solid ${enabled ? (danger ? T.danger : 'transparent') : T.border}`,
  color: enabled ? (danger ? T.danger : T.textSecondary) : T.textMuted,
  borderRadius: T.radiusPill,
  cursor: enabled ? 'pointer' : 'not-allowed',
  // 箭头是等宽符号，给个 minWidth 让 9 个按钮排出来是齐的
  padding: '3px 8px',
  minWidth: '26px',
  fontSize: '0.72rem',
  fontWeight: 500,
  fontFamily: T.fontSans,
  opacity: enabled ? 1 : 0.65,
  transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
});

// 只在切到对应视图时才用到的大块（像素引擎、markdown 解析、用量图表）按需加载，
// 不进首屏包 —— 大多数时候只开终端，用不着它们。
// 部署后旧页面去拉已删掉的旧分块会失败：外面都套 LazyPanel，在原位置提示刷新，不整页白屏。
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

export default function Dashboard({ token, onLogout, onAuthFailed, onTokenRenewed, isDark, onToggleTheme }) {
  const T = useTheme();
  const sidebar = useResizable({ min: 160, max: 400, defaultWidth: 240 });
  // 项目文档面板的摆法（开没开 / 多宽 / 是否铺满），按浏览器记忆
  const { attachRow: attachDocsRow, ...docsPanel } = useDocsPanelLayout();
  const [sessions, setSessions]             = useState([]);
  const [onlineMachines, setOnlineMachines] = useState([]); // 在线机器列表（独立于 session）
  const [activeSessions, setActiveSessions] = useState([]);
  const [foldersByMachine, setFoldersByMachine] = useState({}); // { [machineId]: [{id,name,parentId}] }
  const [historySessions, setHistorySessions] = useState([]);
  const [active, setActive]                 = useState(null);
  const [wsReady, setWsReady]               = useState(false);
  const [showAddUser, setShowAddUser]       = useState(false);
  const [showMachines, setShowMachines]     = useState(false);   // 开发机台账（仅管理员）
  const [showSettings, setShowSettings]     = useState(false);   // 设置面板（开发机负载）
  const [viewMode, setViewMode]             = useState('terminal');
  // 行内提示（替掉 alert：Dashboard 开一整天，弹窗会把整个标签页阻塞到有人点确定）
  const { notices, notify, dismiss } = useNotices();
  const [mdPreview, setMdPreview]           = useState(null); // 「目录」Tab 点开的文档 { machineId, path } or null
  const [openTerminals, setOpenTerminals]   = useState(() => {
    try { return JSON.parse(localStorage.getItem(OPEN_TERMINALS_KEY) || '[]'); } catch { return []; }
  }); // [{machineId, sessionId, cwd, command}]
  const openTerminalsRef = useRef([]);
  useEffect(() => { openTerminalsRef.current = openTerminals; }, [openTerminals]);
  useEffect(() => { notifyRef.current = notify; }, [notify]);

  // 线上换了前端产物（部署只 rsync dist、不重启服务）→ 提示这个开着好几天的标签页去刷新。
  // 不自动刷：页面上可能有没发出去的输入框内容，什么时候重载由用户决定。
  useBuildWatch(() => notify('前端有新版本已上线', 'info', {
    sticky: true, actionLabel: '刷新', onAction: () => window.location.reload(),
  }));
  // 持久化到 localStorage
  useEffect(() => {
    localStorage.setItem(OPEN_TERMINALS_KEY, JSON.stringify(openTerminals));
  }, [openTerminals]);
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
  const [selectedMachine, setSelectedMachine] = useState(() => loadPreferredMachine() || '');
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  // 个人信息（昵称 / 头像）。走 HTTP 而不是 whoami：昵称改完要立刻生效，
  // 而 whoami 来自要隔很久才续期的 JWT，那里塞不进会变的字段。
  const [profile, setProfile] = useState(null);
  const [isAdmin, setIsAdmin] = useState(false);   // 由 relay 连接时下发的 whoami 决定
  const [username, setUsername] = useState('');    // 同上，用量面板「仅我」要用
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
  const tasks = useTasks(sendWs, activeSessions, { onNotice: notify });
  const handleTaskMessage = tasks.handleMessage;          // 引用稳定，同上
  const [openTaskId, setOpenTaskId] = useState(null);     // 看板抽屉里开着的任务
  const [assignTarget, setAssignTarget] = useState(null); // 右键「派任务给它…」的会话 { machineId, sessionId }
  // agent 跨机迁移（docs/agent-tasks.md 5 / 6.1）。relay 没推过 migrations（旧版本）时 available 为假：
  // 右键没有「迁移到…」、会话行没有迁移标记。迁移请求的错误走 migration_error → 对话框里行内显示。
  const migrations = useMigrations(sendWs, wsReady, { onNotice: notify });
  const handleMigrationMessage = migrations.handleMessage;   // 引用稳定，同上
  const [migrateTarget, setMigrateTarget] = useState(null);  // 迁移对话框 { machineId, sessionId, migrationId }
  // 机器负载（machine_list 的 stats/load 与 machine_stats）。旧 relay 没有这些字段时 available 为假，界面照旧
  const machineLoad = useMachineLoad();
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

  const filteredSessions = useMemo(() => {
    if (!selectedMachine) return sessions;
    return sessions.filter(s => s.machineId === selectedMachine);
  }, [sessions, selectedMachine]);

  const activeTerminal = useMemo(() => {
    if (!active) return null;
    return openTerminals.find(t =>
      t.sessionId === active.sessionId && t.machineId === active.machineId
    ) || null;
  }, [active, openTerminals]);

  // 当前终端里跑的是什么工具：以开发机扫描结果（activeSessions 的 tool）为准，
  // 列表里还没有它（刚新建、还没扫到）时按打开时的启动命令推断。
  const activeTool = useMemo(() => {
    if (!activeTerminal) return '';
    const listed = activeSessions.find(s => isSameSession(s, activeTerminal.machineId, activeTerminal.sessionId));
    return listed?.tool || toolName(activeTerminal.command);
  }, [activeTerminal, activeSessions]);
  // 「Opus / Fable」发的是 claude 的 /model 命令，发给 bash / codex 会被当成普通输入执行
  const canSwitchModel = !!activeTerminal && wsReady && activeTool === 'claude';

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)');
    const handler = (e) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  // 拉个人信息。拉不到不算错：侧边栏会退回「用户名 + 默认头像」，
  // 这条链路挂了不该把整个面板拦在门外。
  useEffect(() => {
    let cancelled = false;
    fetch('/api/me', { headers: { Authorization: `Bearer ${token}` } })
      .then(r => (r.ok ? r.json() : null))
      .then(p => { if (!cancelled && p) setProfile(p); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [token]);

  // 关闭一个 tab（不杀进程）。不读闭包里的 openTerminals/active —— ws 消息回调
  // （归属被拒时自动关窗）拿到的是首次渲染的旧闭包，必须走 ref + 函数式更新。
  // 一律按 machineId + sessionId 认会话：两台机器上同名 tmux 很常见（见 session-key.js）。
  function closeTerminal(machineId, sessionId) {
    const remaining = openTerminalsRef.current.filter(t => !isSameSession(t, machineId, sessionId));
    setOpenTerminals(remaining);
    setActive(cur => !isSameSession(cur, machineId, sessionId) ? cur
      : (remaining[0] ? { machineId: remaining[0].machineId, sessionId: remaining[0].sessionId } : null));
  }

  useEffect(() => {
    let reconnectTimer = null;
    let reconnectDelay = 1000;  // 起始 1s，指数退避
    const MAX_RECONNECT_DELAY = 30_000;
    let disposed = false;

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
      const ws = new WebSocket(`${endpoint}?token=${encodeURIComponent(tokenRef.current)}&ownOnly=${scope}`);
      wsRef.current = ws;

      ws.onopen = () => {
        console.log('[dashboard] WebSocket connected');
        setWsReady(true);
        setOpenWs(ws);
        reconnectDelay = 1000;  // 连接成功，重置退避
        ws.send(JSON.stringify({ type: 'scan_history', machineId: '_all' }));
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
          if (msg.type === 'whoami')        { setIsAdmin(msg.role === 'admin'); setUsername(msg.username || ''); }
          if (msg.type === 'session_list')    setSessions(msg.sessions || []);
          if (msg.type === 'machine_list') {
            setOnlineMachines(msg.machines || []);
            // 下线的机器不会再推空的 active_sessions，它的会话要在这里摘掉（见 session-merge.js）
            setActiveSessions(prev => dropOfflineMachines(prev, msg.machines));
          }
          if (msg.type === 'active_sessions') {
            // 按 machineId 分区合并（规则与手机版共用，见 session-merge.js）
            setActiveSessions(prev => mergeActiveSessions(prev, msg.sessions, msg.machineId));
          }
          if (msg.type === 'folders') {
            // 按 machineId 分区合并：每条 folders 消息携带一台机器的全量文件夹树，只替换该机器
            const mid = msg.machineId;
            setFoldersByMachine(prev => ({ ...prev, [mid]: msg.folders || [] }));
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
            notifyRef.current(`重命名失败：${msg.error || '未知错误'}`, 'error');
          }
          if (msg.type === 'folder_error') {
            // 文件夹归属被拒：多半是别人的分组，或管理员切了隐藏后动到无权的旧节点
            notifyRef.current(`文件夹操作失败：${msg.error || '未知错误'}`, 'error');
          }
          if (msg.type === 'session_history') {
            const mid = msg.machineId;
            const incoming = (msg.sessions || []).map(s => ({ ...s, machineId: s.machineId || mid }));
            setHistorySessions(prev => [...prev.filter(s => s.machineId !== mid), ...incoming]);
          }
          if (msg.type === 'session_deleted') setHistorySessions(prev => prev.filter(s => !isSameSession(s, msg.machineId, msg.sessionId)));
          if (msg.type === 'hook_event') {
            playSound(msg.hookEvent);
            // 乐观更新红绿灯：hookState 为 running/done 时即时改对应会话的 isRunning，
            // 不必等下一轮 active_sessions（后端 2.5s 轮询也会兜底刷新）。
            if (msg.hookState && msg.sessionId) {
              // 没变就原样返回：hook 事件每次工具调用都来一条，不能每条都让整个侧栏重算
              setActiveSessions(prev => setSessionRunning(prev, msg.machineId, msg.sessionId, msg.hookState === 'running'));
            }
            window.dispatchEvent(new CustomEvent('hook:event', { detail: msg }));
          }
          if (msg.type === 'pty_error') {
            if (MESSAGING_REQUEST_TYPES.has(msg.action) || TASK_REQUEST_TYPES.has(msg.action) || MIGRATION_REQUEST_TYPES.has(msg.action)) {
              // 消息面板 / 看板 / 迁移的请求被拒（会话不归自己）：不是终端出错，更不能走下面的关 tab。
              // 看板、迁移请求按契约回 task_error / migration_error，这里是防万一（set_task_worker、migrate_* 带着 sessionId）
              console.warn('[dashboard] 会话间消息 / 看板请求被拒:', msg.action, msg.sessionId, msg.error);
            } else if (msg.action === 'split') {
              notifyRef.current(`tmux 分屏失败：${msg.error}`, 'error');
            } else if (msg.action === 'kill_pane') {
              notifyRef.current(`删除分屏失败：${msg.error}`, 'error');
            } else if (msg.action === 'select_pane') {
              // 切换焦点失败只是没动，不值得打断用户
              console.warn('[dashboard] 切换分屏失败:', msg.error);
            } else if (msg.action === 'scroll_to_bottom') {
              // 每次发送前都会退出 copy-mode，失败不代表无权访问，不能走下面的关 tab
              console.warn('[dashboard] 退出复制模式失败:', msg.error);
            } else if (String(msg.action || '').startsWith('pty_')) {
              // 开发机侧处理失败（action 是开发机协议的 pty_open / pty_input / pty_resize …，
              // 见 lib/ws-client.js 的 _handleMessage）：PTY 起不来、tmux 命令报错之类。
              // 这不是「无权」，不能走下面的静默关 tab —— 那样用户点开会话只看到标签一闪就没了。
              notifyRef.current(`终端操作失败：${msg.error || '未知错误'}`, 'error');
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
        setWsReady(false);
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

    createWs();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current) wsRef.current.close();
    };
  }, [handleSessionMessage, handleTaskMessage, handleMigrationMessage, handleLoadMessage]);

  // 在线机器列表到达/变化后确定默认开发机：优先用户上次的选择，其次推荐机器，再其次列表第一台。
  // 选中的机器掉线时也在这里回落，避免侧边栏与目录树空着却没有任何提示。
  // 新建会话（目录页签）拿到了推荐机器（suggest_machines 的第一名）时，从没选过机器的人默认落在它上面；
  // 没收到回复（旧 relay）或推荐的机器不在线，就取列表第一台。
  const suggestedDefault = tasks.suggestedMachine?.machineId || null;
  useEffect(() => {
    const resolved = resolveDefaultMachine(machines, loadPreferredMachine(), suggestedDefault);
    if (resolved !== selectedMachine) setSelectedMachine(resolved);
  }, [machines, suggestedDefault]); // eslint-disable-line react-hooks/exhaustive-deps

  function chooseMachine(mid) {
    setSelectedMachine(mid);
    savePreferredMachine(mid);
  }

  // 管理员切换「隐藏他人会话」。服务端才是权威：relay 收到后会摘掉他人会话的订阅、
  // 回 pty_error 关掉已打开的他人窗口，并按新范围重推列表。
  // 本地先清空列表只为即时反馈，紧接着就会被服务端下发的数据覆盖。
  function toggleHideOthers() {
    const next = !hideOthers;
    setHideOthers(next);
    saveHideOthers(next);
    setSessions([]);
    setActiveSessions([]);
    sendWs({ type: 'set_visibility_scope', ownOnly: next });
    // 会话间消息同样按可见范围投影，但 relay 切范围时只重推会话列表：这里按新范围重拉一份
    // （同一条连接上按序处理，这条一定在范围切换之后）
    messaging.refresh();
    if (tasks.available) tasks.refresh();   // 看板也按可见范围投影，同理重拉
    if (migrations.available) migrations.refresh();   // 迁移记录同理
  }

  // 「现在该对哪台机器操作」的唯一答案：选中的机器；选了「所有开发机」时取第一台在线的。
  // 各处再各写一条回退链会各给各的答案（历史上回退到过并不存在的 'local-dev'）。
  function currentMachineId() {
    return selectedMachine || resolveDefaultMachine(machines, null);
  }

  function openTerminal(machineId, sessionId, command, cwd) {
    const isResume = command?.includes('--resume');
    const exists = openTerminals.some(t => isSameSession(t, machineId, sessionId));
    const launchCommand = getLaunchCommand(command);
    if (!exists) {
      setOpenTerminals(prev => [...prev, { machineId, sessionId, cwd, command: launchCommand }]);
      // open_terminal 由 TerminalPanel useEffect 在注册 listener 后发送（保证时序）
      // 乐观更新：恢复的 session 立即出现在运行中 Tab
      if (isResume) {
        setActiveSessions(prev => {
          if (prev.some(s => isSameSession(s, machineId, sessionId))) return prev;
          return [...prev, { sessionId, machineId, cwd, mtime: new Date().toISOString(), _optimistic: true }];
        });
        setTimeout(() => {
          setActiveSessions(prev => prev.filter(s => !(isSameSession(s, machineId, sessionId) && s._optimistic)));
        }, 10000);
      }
    }
    setActive({ machineId, sessionId });
    setViewMode('terminal');
    if (isMobile) setMobileMenuOpen(false);
  }

  function launchInDir(cwd, command, overrideMachineId) {
    // FileBrowser 传入 overrideMachineId 时优先使用（保证目录树选择的机器与启动目标一致）
    const mid = overrideMachineId || currentMachineId();
    const launchCommand = getLaunchCommand(command);
    const sessionId = createSessionId(launchCommand);
    openTerminal(mid, sessionId, launchCommand, cwd);
  }

  // 断线重连期间这几个操作发不出去：直接说清楚，不能装作做成了（列表里先摘掉，
  // 下一轮 active_sessions 又冒出来），更不能把还在握手的连接拿去 send —— 那会抛异常
  const notConnected = () => notify('还没连上服务器，稍后再试', 'error');

  // 「目录」Tab 点开一篇 markdown / html：预览层自己去读（读不到就在原位置说明原因）
  function previewMd(filePath) {
    setMdPreview({ machineId: currentMachineId(), path: filePath });
    setViewMode('markdown');
  }

  // ── 项目文档面板 ────────────────────────────────────────────
  // 跟着当前打开的会话走。目录优先用会话所在 git 工作区的顶层（会话在里面 cd 来 cd 去，面板不跟着重置），
  // 开发机还会按它再算一遍项目根，所以不在仓库里时给会话目录就行。
  const docsCwd = useMemo(() => {
    if (!activeTerminal) return '';
    const listed = activeSessions.find(s => isSameSession(s, activeTerminal.machineId, activeTerminal.sessionId));
    return listed?.git?.root || listed?.cwd || activeTerminal.cwd || '';
  }, [activeTerminal, activeSessions]);
  // 只在终端视图里、有打开的会话时显示；窄屏放不下并排，直接铺满
  const docsShown = docsPanel.open && viewMode === 'terminal' && !!activeTerminal;
  const docsExpanded = docsPanel.expanded || isMobile;

  function toggleDocsPanel() {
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
    if (!confirm('确定删除此 session？')) return;
    if (!sendWs({ type: 'delete_session', machineId, sessionId })) { notConnected(); return; }
    setHistorySessions(prev => prev.filter(s => !isSameSession(s, machineId, sessionId)));
  }

  function stopSession(machineId, sessionId) {
    // 确认语写清楚是哪台机器的哪个会话、在跑什么（原来固定写「claude 进程」，bash 会话也这么说）
    const session = activeSessions.find(s => isSameSession(s, machineId, sessionId));
    if (!confirm(stopSessionPrompt(machineId, session, sessionId))) return;
    if (!sendWs({ type: 'stop_terminal', machineId, sessionId })) { notConnected(); return; }
    setOpenTerminals(prev => prev.filter(t => !isSameSession(t, machineId, sessionId)));
    setActiveSessions(prev => prev.filter(s => !isSameSession(s, machineId, sessionId)));
    if (isSameSession(active, machineId, sessionId)) setActive(null);
  }

  // ── 会话间消息 ──────────────────────────────────────────────
  function viewSessionMessages(machineId, sessionId) {
    setMessageFilter({ machineId, sessionId });
    setMessagesOpen(true);
  }
  // 抽屉里点会话名 = 打开那个会话的终端（与侧栏点会话同一套启动命令规则）
  function openSessionFromMessage(ref) {
    const found = activeSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
    if (!found) { notify('这个会话已经不在了', 'error'); return; }
    setMessagesOpen(false);
    openTerminal(found.machineId, found.sessionId, getRunningSessionCommand(found), found.cwd);
  }
  const closeMessages = useCallback(() => setMessagesOpen(false), []);

  // ── 任务看板 ──────────────────────────────────────────────
  // 卡片 / 抽屉里点认领者 = 打开那个会话的终端（切回终端视图）
  function openSessionFromTask(ref) {
    const found = activeSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
    if (!found) { notify('这个会话已经不在了', 'error'); return; }
    openTerminal(found.machineId, found.sessionId, getRunningSessionCommand(found), found.cwd);
  }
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
    if (!found) { notify('新会话还没出现在列表里，稍等几秒再试', 'error'); return; }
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

  // ── 会话重命名 + 文件夹分组 ──────────────────────────────────
  function renameSession(machineId, sessionId, newName) {
    const name = String(newName || '').trim();
    if (!name) return;
    // 真改 tmux 名 → sessionId 会变，不做乐观改名，等服务器回推刷新
    sendWs({ type: 'rename_session', machineId, sessionId, newName: name });
  }
  // 置顶 / 取消置顶：记在 relay 上（按用户），本地先改，relay 随后回推这台机器的列表
  function pinSession(machineId, sessionId, pinned) {
    sendWs({ type: 'pin_session', machineId, sessionId, pinned });
    setActiveSessions(prev => applyPin(prev, machineId, sessionId, pinned));
  }
  function moveSession(machineId, sessionId, folderId) {
    const fid = folderId || null;
    sendWs({ type: 'move_session', machineId, sessionId, folderId: fid });
    setActiveSessions(prev => prev.map(s => isSameSession(s, machineId, sessionId) ? { ...s, folderId: fid } : s));
  }
  function createFolder(machineId, name, parentId) {
    sendWs({ type: 'create_folder', machineId, name: name || '新文件夹', parentId: parentId || null });
  }
  function renameFolder(machineId, folderId, newName) {
    const name = String(newName || '').trim();
    if (!name) return;
    sendWs({ type: 'rename_folder', machineId, folderId, newName: name });
    setFoldersByMachine(prev => ({
      ...prev,
      [machineId]: (prev[machineId] || []).map(f => f.id === folderId ? { ...f, name } : f),
    }));
  }
  function deleteFolder(machineId, folderId) {
    sendWs({ type: 'delete_folder', machineId, folderId });
  }
  function moveFolder(machineId, folderId, parentId) {
    const pid = parentId || null;
    sendWs({ type: 'move_folder', machineId, folderId, parentId: pid });
    setFoldersByMachine(prev => ({
      ...prev,
      [machineId]: (prev[machineId] || []).map(f => f.id === folderId ? { ...f, parentId: pid } : f),
    }));
  }

  function splitActiveTerminal(direction) {
    const currentWs = wsRef.current;
    if (!activeTerminal) {
      notify('请先点一个终端，再分屏');
      return;
    }
    if (currentWs?.readyState !== WebSocket.OPEN) {
      notify('还没连上服务器，无法分屏', 'error');
      return;
    }

    currentWs.send(JSON.stringify({
      type: 'split_terminal',
      machineId: activeTerminal.machineId,
      sessionId: activeTerminal.sessionId,
      direction,
      cwd: activeTerminal.cwd,
    }));
  }

  // 在已有分屏之间移动焦点。tmux 到边界会回绕到另一头，只有一个窗格时原地不动，
  // 两种情况都不报错，所以这里不需要额外判定。
  // 分屏工具条的可用性：要有激活的终端，且 ws 通着（9 个按钮同一个条件）
  const splitEnabled = !!activeTerminal && wsReady;

  function selectPane(direction) {
    const currentWs = wsRef.current;
    if (!activeTerminal || currentWs?.readyState !== WebSocket.OPEN) return;
    currentWs.send(JSON.stringify({
      type: 'select_pane',
      machineId: activeTerminal.machineId,
      sessionId: activeTerminal.sessionId,
      direction,
    }));
  }

  // 删除当前分屏。会连里面跑着的进程一起收掉，所以先确认。
  // 只剩一个窗格时删掉等于结束整个会话 —— 那由开发机侧拒绝并回一条 pty_error，
  // 不在这里猜（前端拿不到实时的 pane 数）。
  function killActivePane() {
    const currentWs = wsRef.current;
    if (!activeTerminal || currentWs?.readyState !== WebSocket.OPEN) return;
    if (!window.confirm('删除当前分屏？该窗格内正在运行的进程会一起结束。')) return;
    currentWs.send(JSON.stringify({
      type: 'kill_pane',
      machineId: activeTerminal.machineId,
      sessionId: activeTerminal.sessionId,
    }));
  }

  // 向当前激活的终端发送 /model <model>，快速切换模型省 token。
  // 先 Ctrl+C 打断当前输出回到输入框（和 /clear、/compact 按钮同一套路），再发命令。
  // Claude Code 切模型会弹 y/n 确认（实测需要多按一次回车），这里隔 1.2s / 2.6s 各补一个
  // 回车兜底确认 —— 空回车在提示符处无副作用，早发被吞掉第二发还能接住，不用用户再手摁。
  function sendModelCommand(model) {
    const t = activeTerminal;
    const currentWs = wsRef.current;
    if (!t || !canSwitchModel || currentWs?.readyState !== WebSocket.OPEN) return;
    const encode = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
    const payload = (data) => JSON.stringify({
      type: 'terminal_input',
      machineId: t.machineId,
      sessionId: t.sessionId,
      data: encode(data),
    });
    currentWs.send(payload('\x03'));
    setTimeout(() => {
      if (currentWs.readyState !== WebSocket.OPEN) return;
      currentWs.send(payload(`/model ${model}\r`));
      // 确认 y/n 提示（两次兜底，覆盖慢速场景；已确认的话多余回车在提示符处是空操作）
      [1200, 2600].forEach((delay) => {
        setTimeout(() => {
          if (currentWs.readyState === WebSocket.OPEN) currentWs.send(payload('\r'));
        }, delay);
      });
    }, 60);
  }

  const machineId = sessions[0]?.machineId || activeSessions[0]?.machineId;

  // 像素小镇的会话列表。必须记住引用：PixelView 的主 effect 以它为依赖，每换一个新数组就
  // 重算一遍楼层规划、重读一遍 localStorage 里的座位表 —— 而 Dashboard 的重渲染多得很
  // （提示、连接状态、拖侧栏宽度时每个 pointermove 都是一次）。
  const townSessions = useMemo(() => mergeTownSessions(activeSessions, openTerminals), [activeSessions, openTerminals]);

  return (
    <>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap');
        * { box-sizing: border-box; }
        ::-webkit-scrollbar { width: 4px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.1); border-radius: 4px; }
        .sidebar-btn:hover { background: ${T.bgHover} !important; color: ${T.textPrimary} !important; }
        .view-pill:hover { background: ${T.bgHover} !important; }
        .topbar-btn:hover { background: ${T.bgHover} !important; }
        @media (max-width: 768px) {
          button, [role="button"], a { min-height: 44px; min-width: 44px; }
          /* 会话/历史列表里的小图标按钮（✕ 关闭 / ■ 停止 / 新建文件夹）不撑成 44px，
             否则整行标题被挤到只剩省略号、文字全部看不见 */
          .sess-item button, .hist-item button, .folder-add-btn { min-width: 0; min-height: 0; }
          /* 手机端没有 hover，历史会话的操作按钮（▶新建/↩恢复/✕删除）常显，否则点了没反应 */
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
        {isMobile && (
          <button onClick={() => setMobileMenuOpen(true)}
            style={{
              position: 'fixed', top: 8, left: 8, zIndex: 1001,
              background: T.bgCard, border: `1px solid ${T.border}`,
              color: T.textPrimary, borderRadius: T.radiusSm,
              cursor: 'pointer', padding: '6px 10px', fontSize: '1rem',
            }}>
            ☰
          </button>
        )}

        {/* 移动端遮罩层 */}
        {isMobile && mobileMenuOpen && (
          <div className="hare-fade" onClick={() => setMobileMenuOpen(false)}
            style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 999 }} />
        )}

        {/* ── 左侧面板 ── */}
        <div style={{
          width: isMobile ? '280px' : `${sidebar.width}px`,
          flexShrink: 0,
          background: T.bgPanel,
          borderRight: `1px solid ${T.border}`,
          display: 'flex', flexDirection: 'column',
          transition: sidebar.dragging ? 'none' : 'width 0.2s ease, transform 0.25s ease',
          overflow: 'hidden', position: isMobile ? 'fixed' : 'relative',
          ...(isMobile ? {
            top: 0, left: 0, bottom: 0, zIndex: 1000,
            transform: mobileMenuOpen ? 'translateX(0)' : 'translateX(-100%)',
            boxShadow: mobileMenuOpen ? '4px 0 24px rgba(0,0,0,0.5)' : 'none',
          } : {}),
          animation: isMobile ? 'none' : 'slideIn 0.3s ease',
        }}>
          {/* 折叠按钮 */}
          <button
            onClick={sidebar.toggle}
            style={{
              position: 'absolute', top: '8px', right: '6px', zIndex: 2,
              background: 'none', border: 'none', color: T.textMuted,
              cursor: 'pointer', fontSize: '0.8rem', padding: '2px 4px',
              borderRadius: T.radiusSm, transition: 'color 0.15s',
            }}
            title={sidebar.collapsed ? '展开侧边栏' : '折叠侧边栏'}
          >
            {sidebar.collapsed ? '›' : '‹'}
          </button>
          {/* 顶部 Logo + 状态 */}
          <div style={{
            padding: '0.875rem 1rem',
            borderBottom: `1px solid ${T.border}`,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.6rem' }}>
              <img
                src="/usagi.png" alt="Hare" draggable={false}
                style={{
                  width: '26px', height: '26px', borderRadius: '6px',
                  objectFit: 'cover', flexShrink: 0, userSelect: 'none',
                }}
              />
              <span style={{ fontWeight: 600, fontSize: '0.875rem', letterSpacing: '-0.01em', display: sidebar.collapsed ? 'none' : 'inline' }}>Hare</span>
            </div>

            {/* 连接状态 badge */}
            {!sidebar.collapsed && (
            <div style={{
              display: 'inline-flex', alignItems: 'center', gap: '5px',
              padding: '3px 8px', borderRadius: T.radiusPill,
              background: wsReady ? T.successDim : T.dangerDim,
              border: `1px solid ${wsReady ? 'rgba(16,185,129,0.25)' : 'rgba(239,68,68,0.25)'}`,
              fontSize: '0.7rem', fontWeight: 500,
              color: wsReady ? T.success : T.danger,
            }}>
              <span style={{
                width: '5px', height: '5px', borderRadius: '50%',
                background: wsReady ? T.success : T.danger,
                animation: wsReady ? 'none' : 'pulse 1.5s infinite',
                display: 'inline-block',
              }} />
              {wsReady ? (machineId || '已连接') : '连接中…'}
            </div>
            )}

            {/* 会话间消息入口（带总未读数）。relay 不支持时不显示 */}
            {!sidebar.collapsed && messaging.available && (
              <button
                type="button"
                className="sidebar-btn"
                onClick={() => { setMessageFilter(null); setMessagesOpen(v => !v); }}
                title="会话间消息（agent 之间互发的消息，只读）"
                aria-label={messaging.unreadTotal ? `消息，${messaging.unreadTotal} 条未读` : '消息'}
                aria-pressed={messagesOpen}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: '5px', marginLeft: '6px',
                  padding: '3px 8px', borderRadius: T.radiusPill, cursor: 'pointer',
                  background: messagesOpen ? T.accentDim : 'none',
                  border: `1px solid ${messagesOpen ? T.borderAccent : T.border}`,
                  color: messagesOpen ? T.accent : T.textSecondary,
                  fontSize: '0.7rem', fontWeight: 500, fontFamily: T.fontSans,
                  transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
                }}
              >
                ✉ 消息
                {messaging.unreadTotal > 0 && (
                  <span style={{
                    minWidth: '16px', height: '16px', padding: '0 4px', borderRadius: T.radiusPill,
                    background: T.accent, color: '#fff', fontSize: '0.62rem', fontWeight: 600,
                    lineHeight: '16px', textAlign: 'center',
                  }}>{messaging.unreadTotal > 99 ? '99+' : messaging.unreadTotal}</span>
                )}
              </button>
            )}

            {/* 当前用户：头像 + 昵称，点开改自己的个人信息。
                profile 还没拉回来时用 whoami 给的用户名顶上，头像自然是默认那只兔子 ——
                这一行不该出现「先空着、拉回来再冒出来」的跳变。 */}
            <button
              type="button"
              className="sidebar-btn"
              onClick={() => setShowProfileModal(true)}
              title="个人信息"
              aria-label="个人信息"
              style={{
                display: 'flex', alignItems: 'center', gap: '0.5rem',
                width: '100%', marginTop: '0.6rem', padding: '4px 6px',
                background: 'none', border: '1px solid transparent',
                borderRadius: T.radiusSm, cursor: 'pointer',
                color: T.textSecondary, fontFamily: T.fontSans,
                justifyContent: sidebar.collapsed ? 'center' : 'flex-start',
                transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
              }}
            >
              <Avatar profile={profile || { username }} size={22} radius="50%" />
              {!sidebar.collapsed && (
                <span style={{
                  flex: 1, minWidth: 0, textAlign: 'left',
                  fontSize: '0.78rem', fontWeight: 500,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>{displayNameOf(profile || { username }) || '未登录'}</span>
              )}
            </button>
          </div>

          {/* 工具栏 */}
          {!sidebar.collapsed && (
          <div style={{
            padding: '0.5rem 0.75rem',
            borderBottom: `1px solid ${T.border}`,
            display: 'flex', alignItems: 'center', gap: '4px',
          }}>
            <span style={{
              flex: 1, fontSize: '0.68rem', fontWeight: 600,
              color: T.textMuted, letterSpacing: '0.06em', textTransform: 'uppercase',
            }}>Sessions</span>
            <button
              className="sidebar-btn"
              onClick={() => setShowPasswordModal(true)}
              title="修改密码"
              aria-label="修改密码"
              style={{
                background: 'none', border: '1px solid transparent',
                color: T.textMuted, borderRadius: T.radiusSm,
                cursor: 'pointer', padding: '3px 6px', fontSize: '0.78rem',
                transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
              }}>🔑</button>
            {/* 添加用户走 /api/admin/users（服务端只放行管理员）：普通用户点了只会收到 403，按钮也只给管理员 */}
            {isAdmin && (
            <button
              className="sidebar-btn"
              onClick={() => setShowAddUser(true)}
              title="添加用户"
              aria-label="添加用户"
              style={{
                background: 'none', border: '1px solid transparent',
                color: T.textMuted, borderRadius: T.radiusSm,
                cursor: 'pointer', padding: '3px 6px', fontSize: '0.78rem',
                transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
              }}>👤</button>
            )}
            <button
              className="sidebar-btn"
              onClick={() => setShowSettings(true)}
              title="设置（开发机负载）"
              aria-label="设置"
              style={{
                background: 'none', border: '1px solid transparent',
                color: T.textMuted, borderRadius: T.radiusSm,
                cursor: 'pointer', padding: '3px 6px', fontSize: '0.78rem',
                transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
              }}>⚙</button>
            {/* 开发机台账 + 发装机邀请码。只有管理员能签发，所以按钮也只给管理员。 */}
            {isAdmin && (
            <button
              className="sidebar-btn"
              onClick={() => setShowMachines(true)}
              title="开发机（装机邀请码 / 撤销）"
              aria-label="开发机"
              style={{
                background: 'none', border: '1px solid transparent',
                color: T.textMuted, borderRadius: T.radiusSm,
                cursor: 'pointer', padding: '3px 6px', fontSize: '0.78rem',
                transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
              }}>🖥</button>
            )}
            <button
              className="sidebar-btn"
              onClick={() => { if (window.confirm('退出登录？下次打开要重新输密码。')) onLogout(); }}
              title="退出登录"
              aria-label="退出登录"
              style={{
                background: 'none', border: '1px solid transparent',
                color: T.textMuted, borderRadius: T.radiusSm,
                cursor: 'pointer', padding: '3px 6px', fontSize: '0.72rem',
                transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
              }}>⏻</button>
          </div>
          )}

          {/* Session Tabs */}
          {!sidebar.collapsed ? (
            <>
              <MachineSelector
                machines={machines}
                currentMachine={selectedMachine}
                onSelect={chooseMachine}
              />
              <SessionTabs
                token={token}
                selfUsername={username}
                sessions={filteredSessions}
                activeSessions={activeSessions}
                foldersByMachine={foldersByMachine}
                historySessions={historySessions}
                openTerminals={openTerminals}
                active={active}
                onOpen={openTerminal}
                onClose={closeTerminal}
                onDelete={deleteSession}
                onStop={stopSession}
                onRenameSession={renameSession}
                onPinSession={pinSession}
                onMoveSession={moveSession}
                onCreateFolder={createFolder}
                onRenameFolder={renameFolder}
                onDeleteFolder={deleteFolder}
                onMoveFolder={moveFolder}
                ws={wsRef.current}
                machineId={currentMachineId()}
                machines={machines}
                onLaunch={launchInDir}
                onPreviewMd={previewMd}
                onSelectMachine={chooseMachine}
                messageBadges={messaging.available ? messaging.badges : undefined}
                onViewMessages={messaging.available ? viewSessionMessages : undefined}
                taskActions={taskActions}
                migrationActions={migrationActions}
                machineSuggestion={tasks.available ? tasks.suggestedMachine : null}
                onRequestMachineSuggestion={tasks.available ? tasks.suggestMachines : undefined}
              />
            </>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px', padding: '8px 0' }}>
              <button className="sidebar-btn" onClick={() => sidebar.toggle()} title="活跃" aria-label="活跃" style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: '1rem', padding: '6px' }}>📡</button>
              <button className="sidebar-btn" onClick={() => sidebar.toggle()} title="运行中" aria-label="运行中" style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: '1rem', padding: '6px' }}>⚡</button>
              <button className="sidebar-btn" onClick={() => sidebar.toggle()} title="历史" aria-label="历史" style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: '1rem', padding: '6px' }}>📁</button>
              {messaging.available && (
                <button className="sidebar-btn" onClick={() => { setMessageFilter(null); setMessagesOpen(v => !v); }} title={messaging.unreadTotal ? `会话间消息（${messaging.unreadTotal} 条未读）` : '会话间消息'} aria-label="消息" style={{ position: 'relative', background: 'none', border: 'none', color: messaging.unreadTotal ? T.accent : T.textMuted, cursor: 'pointer', fontSize: '1rem', padding: '6px' }}>
                  ✉
                  {messaging.unreadTotal > 0 && <span style={{ position: 'absolute', top: '2px', right: '0', width: '7px', height: '7px', borderRadius: '50%', background: T.accent }} />}
                </button>
              )}
            </div>
          )}

          {/* 拖拽手柄：Pointer Events 统一鼠标与触屏，触摸设备加宽命中区并 touch-action:none
              （否则平板手指拖不动，侧边栏调不了宽，会话名只能被省略号截断） */}
          <div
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
              background: sidebar.dragging ? T.accent : 'transparent',
              transition: 'background 0.15s',
            }} />
          </div>
        </div>

        {/* ── 右侧主区域 ── */}
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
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
            {/* 分屏 —— 移动端隐藏（手机上一个终端就够用，分屏在窄屏没意义） */}
            {!isMobile && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
              <span style={{
                fontSize: '0.68rem', fontWeight: 600,
                color: T.textMuted, letterSpacing: '0.06em', textTransform: 'uppercase',
              }}>Split</span>

              {/* 新建分屏：在当前窗格的某一侧切出一个新窗格 */}
              <span style={splitGroupLabelStyle(T)}>新建</span>
              {SPLIT_DIRECTIONS.map(({ key, arrow, zh }) => (
                <button
                  key={`new-${key}`}
                  className="topbar-btn"
                  onClick={() => splitActiveTerminal(key)}
                  disabled={!splitEnabled}
                  title={splitEnabled ? `在当前窗格${zh}侧新建分屏` : '先打开并激活一个终端'}
                  style={splitBtnStyle(T, splitEnabled)}
                >
                  {arrow}
                </button>
              ))}

              {/* 切换焦点：在已有分屏之间移动，键盘输入随之转到目标窗格 */}
              <span style={splitGroupLabelStyle(T)}>切换</span>
              {SPLIT_DIRECTIONS.map(({ key, arrow, zh }) => (
                <button
                  key={`go-${key}`}
                  className="topbar-btn"
                  onClick={() => selectPane(key)}
                  disabled={!splitEnabled}
                  title={splitEnabled ? `切换到${zh}边的分屏` : '先打开并激活一个终端'}
                  style={splitBtnStyle(T, splitEnabled)}
                >
                  {arrow}
                </button>
              ))}

              {/* 删除当前分屏 */}
              <button
                className="topbar-btn"
                onClick={killActivePane}
                disabled={!splitEnabled}
                title={splitEnabled
                  ? '删除当前分屏（窗格内运行的进程会一起结束；只剩一个窗格时不允许删）'
                  : '先打开并激活一个终端'}
                style={splitBtnStyle(T, splitEnabled, { danger: true })}
              >
                ✕
              </button>
            </div>
            )}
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
                    ? '当前：只看我的会话。服务端已停止下发他人会话的列表、终端数据与提示音（无主会话仍显示）。点击查看全部'
                    : '当前：查看全部会话（管理员视图）。点击隐藏其他用户的会话'}
                  style={{
                    ...pillStyle(T, hideOthers),
                    padding: isMobile ? '3px 8px' : '3px 12px',
                    fontSize: isMobile ? '0.68rem' : '0.72rem',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  {hideOthers ? '🙈 只看我的' : '👥 全部会话'}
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
                  ? '提示音：开（只影响这台机器的浏览器，点此静音）'
                  : '提示音：关（只影响这台机器的浏览器，点此开启）'}
                style={{
                  background: 'none',
                  border: `1px solid transparent`,
                  color: T.textMuted,
                  borderRadius: T.radiusPill,
                  cursor: 'pointer',
                  padding: isMobile ? '3px 8px' : '3px 10px',
                  fontSize: isMobile ? '0.72rem' : '0.85rem',
                  transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
                  marginRight: '4px',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                {soundOn ? '🔔' : '🔕'}
              </button>
              <button
                className="view-pill"
                onClick={onToggleTheme}
                title={isDark ? '切换到日间模式' : '切换到夜间模式'}
                style={{
                  background: 'none',
                  border: `1px solid transparent`,
                  color: T.textMuted,
                  borderRadius: T.radiusPill,
                  cursor: 'pointer',
                  padding: isMobile ? '3px 8px' : '3px 10px',
                  fontSize: isMobile ? '0.72rem' : '0.85rem',
                  transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
                  marginRight: '4px',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                {isDark ? '☀' : '🌙'}
              </button>
              {/* 快速切换模型：自动向当前终端发 /model opus|fable，省 token */}
              {[
                { model: 'opus', label: 'Opus', fg: '#818cf8', bg: 'rgba(99,102,241,0.12)', bd: 'rgba(99,102,241,0.3)' },
                { model: 'fable', label: 'Fable', fg: '#fb923c', bg: 'rgba(249,115,22,0.12)', bd: 'rgba(249,115,22,0.3)' },
              ].map(({ model, label, fg, bg, bd }) => (
                <button
                  key={model}
                  className="view-pill model-pill"
                  onClick={() => sendModelCommand(model)}
                  disabled={!canSwitchModel}
                  title={!activeTerminal
                    ? '先打开一个 claude 会话'
                    : activeTool !== 'claude'
                      ? `只有 claude 会话能切换模型（当前终端是 ${activeTool}）`
                      : `切换模型为 ${model}（向当前终端发送 /model ${model}）`}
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
              {/* 项目文档：当前会话所在项目的核心文档，和终端并排（docs/project-docs.md） */}
              <button
                className="view-pill"
                onClick={toggleDocsPanel}
                disabled={!activeTerminal}
                aria-pressed={docsShown}
                title={activeTerminal
                  ? (docsShown ? '关闭文档面板' : '在终端旁边打开这个会话所在项目的核心文档')
                  : '先打开一个会话'}
                style={{
                  ...pillStyle(T, docsShown),
                  cursor: activeTerminal ? 'pointer' : 'not-allowed',
                  padding: isMobile ? '3px 8px' : '3px 12px',
                  fontSize: isMobile ? '0.68rem' : '0.72rem',
                  whiteSpace: 'nowrap', flexShrink: 0,
                  opacity: activeTerminal ? 1 : 0.45,
                }}
              >
                📚 文档
              </button>
              {[
                { key: 'terminal', label: '⌨ 终端' },
                { key: 'pixel', label: '🎮 像素' },
                { key: 'usage', label: '📊 用量' },
                ...(tasks.available ? [{ key: 'tasks', label: '📋 看板' }] : []),
                ...(mdPreview ? [{ key: 'markdown', label: '📄 预览' }] : []),
              ].map(({ key, label }) => (
                <button
                  key={key}
                  className="view-pill"
                  onClick={() => setViewMode(key)}
                  style={{
                    background: viewMode === key ? T.bgHover : 'none',
                    border: `1px solid ${viewMode === key ? T.border : 'transparent'}`,
                    color: viewMode === key ? T.textPrimary : T.textMuted,
                    borderRadius: T.radiusPill,
                    cursor: 'pointer',
                    padding: isMobile ? '3px 8px' : '3px 12px',
                    fontSize: isMobile ? '0.68rem' : '0.72rem',
                    fontWeight: 500,
                    fontFamily: T.fontSans,
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                    transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* 内容区：终端始终挂载，避免切视图时 xterm 实例被销毁 */}
          <div ref={attachDocsRow} style={{ flex: 1, display: 'flex', overflow: 'hidden', position: 'relative' }}>
            {/* 终端层（始终挂载，仅在非终端视图时隐藏）。minWidth:0：文档面板并排时终端要能让出宽度 */}
            <div style={{ flex: 1, minWidth: 0, display: viewMode === 'terminal' ? 'flex' : 'none', overflow: 'hidden' }}>
              {openTerminals.map(t => (
                <TerminalPanel
                  key={sessionKey(t.machineId, t.sessionId)}
                  machineId={t.machineId}
                  sessionId={t.sessionId}
                  command={t.command}
                  cwd={t.cwd}
                  ws={wsRef.current}
                  visible={isSameSession(active, t.machineId, t.sessionId)}
                />
              ))}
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
                    fontSize: '1.5rem', marginBottom: '0.25rem',
                  }}>⌨</div>
                  <div style={{ fontSize: '0.9rem', color: T.textSecondary, fontWeight: 500 }}>
                    选择 Session 或新建终端
                  </div>
                  <div style={{ fontSize: '0.78rem', color: T.textMuted }}>
                    从左侧面板选择，或点击"目录" Tab
                  </div>
                </div>
              )}
            </div>

            {/* 项目文档面板：并排时是这一行里定宽的一列（终端照常可用）；展开时盖住整行，终端在下面原样不动。
                外壳定宽，所以分块加载中的「加载中…」不会挤到终端（见下面消息抽屉的说明） */}
            {docsShown && (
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
                    title="拖动调整文档面板宽度"
                    style={{
                      position: 'absolute', left: '-4px', top: 0, bottom: 0, zIndex: 2,
                      width: isTouchDevice ? '18px' : '8px', cursor: 'col-resize', touchAction: 'none',
                      background: docsPanel.dragging ? T.accent : 'transparent', opacity: 0.5,
                    }}
                  />
                )}
                <LazyPanel>
                  <ProjectDocsPanel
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
                  />
                </LazyPanel>
              </div>
            )}
            {/* 拖动面板宽度时盖一层透明罩子：指针划过终端、HTML 文档的 iframe 时事件不会被它们吞掉 */}
            {docsPanel.dragging && <div style={{ position: 'fixed', inset: 0, zIndex: 2000, cursor: 'col-resize' }} />}

            {/* 像素视图层 */}
            {viewMode === 'pixel' && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <LazyPanel>
                <PixelView activeSessions={townSessions} machines={machines} foldersByMachine={foldersByMachine} activeSession={active} onFocusSession={(sessionId, machineId) => {
                  // 点小人 = 打开那个会话的终端。原来只 setActive 不 openTerminal ——
                  // 对一个还没开过标签的会话，切过去是一片空占位（终端层只渲染 openTerminals）。
                  const sameMachine = (s) => (s.machineId || 'local') === (machineId || 'local');
                  const found = [...openTerminals, ...activeSessions].find(s => s.sessionId === sessionId && sameMachine(s));
                  if (found) {
                    openTerminal(found.machineId, sessionId, found.command || getRunningSessionCommand(found), found.cwd);
                  } else {
                    notify('这个会话已经不在了', 'error');
                  }
                }} onCloseSession={(machineId, sessionId) => closeTerminal(machineId, sessionId)} />
                </LazyPanel>
              </div>
            )}

            {/* 用量层 */}
            {viewMode === 'usage' && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <LazyPanel>
                  <UsagePanel token={token} isAdmin={isAdmin} selfUsername={username} />
                </LazyPanel>
              </div>
            )}

            {/* 任务看板层：与用量同样铺满内容区（绝对定位，不进终端那一行 flex） */}
            {viewMode === 'tasks' && tasks.available && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <LazyPanel>
                  <TaskBoard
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
                boxShadow: '-8px 0 28px rgba(0,0,0,0.35)',
              }}>
              <LazyPanel>
                <MessagesPanel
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
                    visible
                    onClose={() => { setMdPreview(null); setViewMode('terminal'); }}
                    onInsertPath={activeTerminal ? insertDocPath : undefined}
                  />
                </LazyPanel>
              </div>
            )}
          </div>
        </div>
      </div>

      {isAdmin && showAddUser && <AddUser token={token} onClose={() => setShowAddUser(false)} />}
      {showMachines && <MachinesPanel token={token} onClose={() => setShowMachines(false)} />}
      {showSettings && (
        <SettingsModal
          machines={machines} currentMachine={selectedMachine} onSelectMachine={chooseMachine}
          loads={machineLoad} onClose={() => setShowSettings(false)}
        />
      )}
      {/* 迁移对话框：固定定位的遮罩 + 定高卡片是外壳，懒加载的对话框只填满卡片（「加载中…」是 flex:1，不能进终端那一行） */}
      {migrateTarget && migrations.available && (
        <div className="hare-fade migrate-overlay" onClick={closeMigrate} style={{
          position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.5)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px',
        }}>
          <div className="migrate-shell" onClick={e => e.stopPropagation()} style={{
            width: 'min(620px, 100%)', height: 'min(640px, 100%)', display: 'flex', flexDirection: 'column',
            background: T.bgCard, border: `1px solid ${T.border}`, borderRadius: T.radiusLg,
            boxShadow: '0 24px 64px rgba(0,0,0,0.5)', overflow: 'hidden',
          }}>
            <LazyPanel>
              <MigrateDialog
                key={`${sessionKey(migrateTarget.machineId, migrateTarget.sessionId)}:${migrateTarget.migrationId || ''}`}
                session={migrateDialogSession(migrateTarget)}
                migrations={migrations}
                migrationId={migrateTarget.migrationId}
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
      {showProfileModal && (
        <ProfileModal
          token={token}
          profile={profile || { username }}
          onClose={() => setShowProfileModal(false)}
          onSaved={setProfile}
        />
      )}
      {showPasswordModal && (
        <ChangePasswordModal
          onClose={() => setShowPasswordModal(false)}
          onSuccess={(renewedToken) => {
            setShowPasswordModal(false);
            // 改密码会让所有旧票作废；服务端给当前设备补发了新票，存下它，本设备不掉线。
            onTokenRenewed(renewedToken);
            notify('密码已修改，其他设备需要重新登录');
          }}
        />
      )}
    </>
  );
}
