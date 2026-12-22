import { useAccountQuota } from '../useAccountQuota';
import { isPendingLaunchError } from '../launch-session';
import { useCallback, useEffect, useRef, useState } from 'react';
import { mergeActiveSessions, dropOfflineMachines } from '../session-merge';
import { useReportedMachines } from '../composer-session';
import { isSameSession } from '../session-key';
import { applyPin, applyNeedsYouHidden } from '../session-pins';
import { parseWsMessage } from '../ws-message';
import { loadHideOthers } from '../machine-prefs';
import { playSound } from '../sound';
import useSessionMessages from '../useSessionMessages';
import useTasks from '../useTasks';
import useMachineLoad from '../useMachineLoad';
import useNotices from '../useNotices';
import { reportSessionAction } from '../session-action-feedback';
import useMigrations from '../useMigrations';
import useProjectFolders from '../useProjectFolders';
import { t } from '../i18n';
import { createReconnector } from '../relay-reconnect';
import { usePendingSessionActions } from '../usePendingSessionActions';

// 手机版与 relay 的连接：一条 WebSocket + 它带来的全部会话状态。
// 桌面版 Dashboard 把连接和界面揉在一个组件里，手机版把连接独立成 hook，
// 界面组件只消费状态、调用 send()。
//
// 协议与桌面版完全一致（同一个 relay、同一份 BROWSER_POLICY），差别只在
// 手机版用不到的消息（文件浏览、用量）不订阅也不处理。

const EMPTY_MACHINES = [];

/**
 * @param {string} token 登录 JWT。只用于判断是否已登录：重连时取的是最新票（tokenRef），
 *        续期换票不会让连接重建。
 * @param {object} handlers
 * @param {() => Promise<string|null>} handlers.onAuthFailed
 *        relay 回 4001（token 失效）或握手就被拒（没连上就断）→ 去续期：resolve 新票就用它重连；
 *        续期被拒时调用方已退出登录（组件卸载），其余情况（断网等）resolve null，按退避重连
 * @param {(machineId: string, sessionId: string) => void} [handlers.onCloseSession]
 *        会话归属鉴权被拒：把这个会话的终端关掉，否则它会每次重连都重试
 * @param {(machineId: string, oldSessionId: string, newSessionId: string) => void} [handlers.onSessionRenamed]
 *        会话改名成功（sessionId 就是会话名，改名后它会变）：把开着的标签换成新名
 */
export default function useRelay(token, { onAuthFailed, onCloseSession, onSessionRenamed } = {}) {
  const [ws, setWs] = useState(null);
  const [relayState, setRelayState] = useState('connecting');
  const wsReady = relayState === 'open';
  const [machineSnapshot, setMachines] = useState(null);
  const machines = machineSnapshot ?? EMPTY_MACHINES;
  const [sessions, setSessions] = useState([]);          // session_list：hook 上报的会话
  const [activeSessions, setActiveSessions] = useState([]); // active_sessions：机器上真实存在的终端会话
  const [reportedMachines, recordReport] = useReportedMachines();
  const { notices, notify, dismiss } = useNotices();
  const showActionError = useCallback(message => notify(message, 'error'), [notify]);
  // 停止 / 改名发出后到开发机回话之间：行上的「停止中…」、先显示的新名（与桌面版共用）
  const pendingActions = usePendingSessionActions(activeSessions, notify);
  const handlePendingAction = pendingActions.handleMessage;
  const resetPendingActions = pendingActions.reset;
  const markStopping = pendingActions.markStopping;
  const markRenaming = pendingActions.markRenaming;
  const [isAdmin, setIsAdmin] = useState(false);
  const [username, setUsername] = useState('');
  const [relayFeatures, setRelayFeatures] = useState(null);   // whoami 的 features：relay 支持的功能（旧 relay 不带，为 null）
  const [publicHttpsOrigin, setPublicHttpsOrigin] = useState(null);
  const wsRef = useRef(null);
  // 断线后下一次自动重连的时刻（横幅倒计时）；reconnectNow 给横幅的「立即重连」
  const [retryAt, setRetryAt] = useState(null);
  const reconnectRef = useRef(null);
  const reconnectNow = useCallback(() => reconnectRef.current?.now(), []);
  // 重连要用最新的票：续期会换票，而连接的 effect 只在登录态变化时重建，闭包里的 token 会过时
  const tokenRef = useRef(token);
  useEffect(() => { tokenRef.current = token; }, [token]);

  // 回调放 ref：它们来自组件，每次渲染都是新函数；进 deps 会让 WS 每渲染一次就重连
  const handlersRef = useRef({ onAuthFailed, onCloseSession, onSessionRenamed });
  useEffect(() => { handlersRef.current = { onAuthFailed, onCloseSession, onSessionRenamed }; });

  const send = useCallback((payload) => {
    const socket = wsRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }, []);

  // 会话间消息（与桌面版共用 useSessionMessages）：连上就拉一次列表；relay 不支持时 available 为假，界面不显示入口。
  // handleMessage 引用稳定（useCallback 无依赖），放进连接 effect 的依赖也不会让连接重建。
  const { accounts, handleQuotaMessage, refreshQuota, quotaRefreshing } = useAccountQuota(send, notify);
  const messaging = useSessionMessages(send, wsReady, activeSessions);
  const handleSessionMessage = messaging.handleMessage;
  // 任务看板（与桌面版共用 useTasks）：relay 没推过 tasks 时 available 为假，手机上没有「看板」入口。
  const tasks = useTasks(send, wsReady, activeSessions, { onNotice: notify });
  const handleTaskMessage = tasks.handleMessage;
  // 跨机迁移（与桌面版共用 useMigrations）：手机上只读 —— 会话行显示迁移状态，不提供发起入口（设计 6.2）。
  // relay 没推过 migrations 时 available 为假，行上没有标记；重连后自己补拉一次 list_migrations。
  const migrations = useMigrations(send, wsReady, { onNotice: notify });
  const handleMigrationMessage = migrations.handleMessage;
  // 项目文件夹（与桌面版共用 useProjectFolders）：树与归属都记在 relay 上、按用户存，跨开发机。
  // relay 没推过 project_folders 时 available 为假，手机上没有文件夹这一段和「移动到文件夹」。
  const projectFolders = useProjectFolders(send, setActiveSessions, notify);
  const handleFolderMessage = projectFolders.handleMessage;
  // 机器负载（machine_list 的 stats/load 与 machine_stats），机器胶囊里显示
  const machineLoad = useMachineLoad();
  const handleLoadMessage = machineLoad.handleMessage;

  const loggedIn = Boolean(token);
  useEffect(() => {
    if (!loggedIn) return undefined;
    // 退避节奏、切回前台 / 网络恢复时立刻重连，与桌面版共用（relay-reconnect.ts）。
    // 手机锁屏、切后台期间网络常常是断的，连续失败会把退避推到 30s 上限；解锁回来不能让横幅挂半分钟。
    const reconnect = createReconnector(createWs, setRetryAt);
    reconnectRef.current = reconnect;

    function handleMessage(msg) {
      if (isPendingLaunchError(wsRef.current, msg)) return;
      if (handleQuotaMessage(msg)) return;
      if (handleSessionMessage(msg)) return;   // session_messages / session_message
      if (handleTaskMessage(msg)) return;      // 看板：tasks / task / task_result / task_error …
      if (handleMigrationMessage(msg)) return; // 迁移：migrations / migration / migration_candidates / migration_error
      if (handleLoadMessage(msg)) return;      // machine_stats（machine_list 只旁听）
      if (handleFolderMessage(msg)) return;    // project_folders
      handlePendingAction(msg);
      if (msg.type === 'whoami') {
        setIsAdmin(msg.role === 'admin');
        setUsername(msg.username || '');
        setRelayFeatures(msg.features || null);   // 旧 relay 不带：按都不支持处理（文档里的 HTML 退回单文件方式）
        setPublicHttpsOrigin(msg.publicHttpsOrigin);
      } else if (msg.type === 'machine_list') {
        setMachines(msg.machines);
        // 下线的机器不会再推空的 active_sessions，它的会话要在这里摘掉（见 session-merge.js）
        setActiveSessions(prev => dropOfflineMachines(prev, msg.machines));
      } else if (msg.type === 'session_list') {
        setSessions(msg.sessions || []);
      } else if (msg.type === 'active_sessions') {
        recordReport(msg.machineId);
        setActiveSessions(prev => mergeActiveSessions(prev, msg.sessions, msg.machineId));
      } else if (msg.type === 'session_stopped') {
        setActiveSessions(prev => prev.filter(s => !isSameSession(s, msg.machineId, msg.sessionId)));
        handlersRef.current.onCloseSession?.(msg.machineId, msg.sessionId);
      } else if (msg.type === 'session_renamed') {
        // 改名成功。会话列表由开发机随后推的 active_sessions 刷新，这里只管一件
        // 列表管不了的事：把开着的那个标签指向新名（旧名已经不存在了）。
        handlersRef.current.onSessionRenamed?.(msg.machineId, msg.oldSessionId, msg.newSessionId);
      } else if (msg.type === 'hook_event') {
        playSound(msg.hookEvent);
      } else if (msg.type === 'pty_error' || msg.type === 'rename_error' || msg.type === 'folder_error'
        || msg.type === 'session_status_error' || msg.type === 'session_action_succeeded') {
        reportSessionAction(msg, notify);
        if (msg.type === 'pty_error' && (msg.action === 'scope' || msg.action === 'open_terminal')) {
          handlersRef.current.onCloseSession?.(msg.machineId, msg.sessionId);
        }
      }
    }

    function createWs() {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const basePath = location.pathname.replace(/\/m(\/.*)?$/, '').replace(/\/+$/, '');
      // ownOnly 与桌面版共用同一份偏好：同一个浏览器里两个页面对「看谁的会话」要一致
      const scope = loadHideOthers() ? '1' : '0';
      const socket = new WebSocket(`${proto}://${location.host}${basePath}/ws?token=${encodeURIComponent(tokenRef.current)}&ownOnly=${scope}&capability=session-delta%2F1`);
      wsRef.current = socket;
      setWs(socket);

      let opened = false;
      socket.onopen = () => {
        opened = true;
        setRelayState('open');
        reconnect.connected();
      };
      socket.onmessage = (e) => {
        const msg = parseWsMessage(e);
        if (!msg) return;
        handleMessage(msg);
      };
      socket.onerror = (e) => console.error('[mobile] WebSocket error:', e);
      socket.onclose = (e) => {
        setRelayState('disconnected');
        resetPendingActions();
        recordReport(null);
        // 没连上就断（!opened）：新 relay 在握手阶段就拒绝失效的票（HTTP 401），浏览器只看得到 1006，同样先续期（见 Dashboard.jsx）
        if (e.code === 4001 || !opened) {
          // 票失效不等于登录失效：多半只是改过密码 / 服务端撤销了旧版本，先续期换票。
          // 真被撤销时续期被拒，调用方会退出登录，组件卸载时重连器已停，不再重连。
          Promise.resolve(handlersRef.current.onAuthFailed()).then((fresh) => {
            if (fresh) tokenRef.current = fresh;
            reconnect.schedule();
          });
          return;
        }
        reconnect.schedule();
      };
    }

    createWs();
    return () => {
      reconnect.dispose();
      wsRef.current?.close();
    };
  }, [loggedIn, handleQuotaMessage, handleSessionMessage, handleTaskMessage, handleMigrationMessage, handleLoadMessage, handleFolderMessage, handlePendingAction, resetPendingActions, notify]);


  const stopSession = useCallback((machineId, sessionId) => {
    if (!send({ type: 'stop_terminal', machineId, sessionId })) { showActionError(t('mobile.notConnectedRetry')); return; }
    markStopping(machineId, sessionId);
  }, [send, showActionError, markStopping]);

  // ── 会话 ──
  // 开发机改名成功后用 session_renamed 回报新的 sessionId，再更新本地标签。
  const renameSession = useCallback((machineId, sessionId, newName) => {
    const name = String(newName || '').trim();
    if (!name) return;
    if (!send({ type: 'rename_session', machineId, sessionId, newName: name })) { showActionError(t('mobile.notConnectedRetry')); return; }
    // sessionId 会变：本地不改 sessionId，只在行上先显示新名，失败 / 断线 / 超时就显示回原名
    markRenaming(machineId, sessionId, name);
  }, [send, showActionError, markRenaming]);

  const setNeedsYouHidden = useCallback((machineId, sessionId, hidden) => {
    if (!send({ type: 'set_needs_you_hidden', machineId, sessionId, hidden })) {
      showActionError(t('mobile.notConnectedRetry'));
      return;
    }
    setActiveSessions(prev => applyNeedsYouHidden(prev, machineId, sessionId, hidden));
  }, [send, showActionError]);

  // 置顶 / 取消置顶：记在 relay 上、按登录用户存，所以桌面版置顶的这里也看得到（反过来一样）。
  // 本地先改，relay 随后把这台机器的列表重推给这个人的所有页面。
  const pinSession = useCallback((machineId, sessionId, pinned) => {
    if (!send({ type: 'pin_session', machineId, sessionId, pinned })) {
      showActionError(t('mobile.notConnectedRetry'));
      return;
    }
    setActiveSessions(prev => applyPin(prev, machineId, sessionId, pinned));
  }, [send, showActionError]);

  return {
    ws, wsReady, disconnected: relayState === 'disconnected', retryAt, reconnectNow, machineSnapshot, machines, sessions,
    activeSessions: pendingActions.sessions, isStopping: pendingActions.isStopping, reportedMachines, isAdmin, username, relayFeatures, publicHttpsOrigin, send, stopSession, messaging, tasks, migrations, machineLoad,
    accounts, refreshQuota, quotaRefreshing, projectFolders, notices, dismiss, notify, showActionError,
    renameSession, pinSession, setNeedsYouHidden,
  };
}
