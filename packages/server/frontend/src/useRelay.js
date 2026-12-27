import { useAccountQuota } from './useAccountQuota';
import { isPendingLaunchError } from './launch-session';
import { useCallback, useEffect, useRef, useState } from 'react';
import { renameListedSession } from './session-merge';
import { useSessionList } from './composer-session';
import { isSameSession } from './session-key';
import { applyPin, applyNeedsYouHidden } from './session-pins';
import { playSound } from './sound';
import { loadHideOthers, saveHideOthers } from './machine-prefs';
import useSessionMessages from './useSessionMessages';
import useTasks from './useTasks';
import { createMachineLoadStore } from './machine-load-store';
import useNotices from './useNotices';
import { isSessionActionReply, reportSessionAction, sendOrNotify, sendTitleSource } from './session-action-feedback';
import useMigrations from './useMigrations';
import useProjectFolders from './useProjectFolders';
import { openRelayConnection } from './relay-reconnect';
import { usePendingSessionActions } from './usePendingSessionActions';

// 页面与 relay 的接线：一条 WebSocket + 它带来的全部会话状态，桌面版 Dashboard 与手机版 MobileShell 共用。
// 两个页面只画状态、调这里的操作；只有一边要做的事（桌面跟着改名的文档标签、手机告诉 app 谁登录了）由回调交给它们。

const EMPTY_MACHINES = [];

/**
 * @param {string} token 登录 JWT。续期换票不会让连接重建（重建一次所有终端都要重开）：重连时才取最新的票（tokenRef）
 * @param {object} handlers 每次渲染换新的也行
 * @param {() => Promise<string|null>} handlers.onAuthFailed
 *        relay 回 4001（token 失效）或握手就被拒（没连上就断）→ 去续期：resolve 新票就用它重连；
 *        续期被拒时调用方已退出登录（组件卸载），其余情况（断网等）resolve null，按退避重连
 * @param {(machineId: string, sessionId: string) => void} handlers.onCloseSession
 *        会话停了，或归属鉴权被拒：把它的终端关掉，否则它会每次重连都重试
 * @param {(machineId: string, oldSessionId: string, newSessionId: string) => void} handlers.onSessionRenamed
 *        会话改名成功（sessionId 就是会话名，改名后它会变）：把开着的标签换成新名
 * @param {(socket: WebSocket) => void} [handlers.onOpen] 连上了（ws 是还在握手时就有的）
 * @param {(whoami: object) => void} [handlers.onSignedIn] relay 认出了这张票是谁的
 */
export default function useRelay(token, handlers) {
  const [ws, setWs] = useState(null);
  const [relayState, setRelayState] = useState('connecting');
  const wsReady = relayState === 'open';
  const [machineSnapshot, setMachines] = useState(null);
  const machines = machineSnapshot ?? EMPTY_MACHINES;
  const { sessions: activeSessions, setSessions: setActiveSessions, awayMachines, reportedMachines, hasReported, recordReport } = useSessionList();
  const { notices, notify, dismiss } = useNotices();
  // 停止 / 改名发出后到开发机回话之间：行上的「停止中…」、先显示的新名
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
  // 断线后下一次自动重连的时刻（倒计时）；reconnectNow 是「立即重连」
  const [retryAt, setRetryAt] = useState(null);
  const relayRef = useRef(null);
  const reconnectNow = useCallback(() => relayRef.current?.now(), []);
  // 重连要用最新的票：续期会换票，而连接的 effect 只建一次，闭包里的 token 会过时
  const tokenRef = useRef(token);
  useEffect(() => { tokenRef.current = token; }, [token]);

  // 回调放 ref：它们来自组件，每次渲染都是新函数；进 deps 会让 WS 每渲染一次就重连
  const handlersRef = useRef(handlers);
  useEffect(() => { handlersRef.current = handlers; });

  /** 连接开着才发；返回是否发出去了。引用稳定 */
  const send = useCallback((payload) => {
    const socket = wsRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }, []);

  // 下面几块各管一类消息。它们的 handleMessage 引用稳定，放进连接 effect 的依赖不会让连接重建；
  // relay 是旧版本、不发那类消息时 available 为假，两个页面都不显示入口 —— 不能有「点了没反应」的按钮。
  const { accounts, hasAccounts, handleQuotaMessage, refreshQuota, quotaRefreshing } = useAccountQuota(send, notify);
  // 会话间消息（docs/session-messaging.md）
  const messaging = useSessionMessages(send, wsReady, activeSessions);
  const handleSessionMessage = messaging.handleMessage;
  // 任务看板（docs/agent-tasks.md）。看板请求的错误走 task_error → 行内提示
  const tasks = useTasks(send, wsReady, activeSessions, { onNotice: notify });
  const handleTaskMessage = tasks.handleMessage;
  // agent 跨机迁移（docs/agent-tasks.md）
  const migrations = useMigrations(send, wsReady, { onNotice: notify });
  const handleMigrationMessage = migrations.handleMessage;
  // 项目文件夹（docs/session-folders.md）：树与归属都记在 relay 上、按用户存，跨开发机
  const projectFolders = useProjectFolders(send, setActiveSessions, notify);
  const handleFolderMessage = projectFolders.handleMessage;
  // 机器负载（machine_list 的 stats/load 与 machine_stats）
  const [machineLoad] = useState(createMachineLoadStore);
  const handleLoadMessage = machineLoad.handleMessage;

  useEffect(() => {
    function handleMessage(msg, socket) {
      if (isPendingLaunchError(socket, msg)) return;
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
        handlersRef.current.onSignedIn?.(msg);
      } else if (msg.type === 'machine_list') {
        setMachines(msg.machines);
        recordReport(msg);
      } else if (msg.type === 'active_sessions') {
        recordReport(msg);
      } else if (msg.type === 'session_stopped') {
        setActiveSessions(prev => prev.filter(s => !isSameSession(s, msg.machineId, msg.sessionId)));
        handlersRef.current.onCloseSession(msg.machineId, msg.sessionId);
      } else if (msg.type === 'session_renamed') {
        // 改名成功：列表里那一行和开着的标签都指向新名（旧名已经不存在了）。
        setActiveSessions(prev => renameListedSession(prev, msg.machineId, msg.oldSessionId, msg.newSessionId));
        handlersRef.current.onSessionRenamed(msg.machineId, msg.oldSessionId, msg.newSessionId);
      } else if (msg.type === 'hook_event') {
        playSound(msg.hookEvent);
      } else if (isSessionActionReply(msg)) {
        reportSessionAction(msg, notify);
        if (msg.type === 'pty_error' && (msg.action === 'scope' || msg.action === 'open_terminal')) {
          handlersRef.current.onCloseSession(msg.machineId, msg.sessionId);
        }
      }
    }

    // 建连、认出已经断掉的连接、断线重连（relay-reconnect.ts）
    const relay = openRelayConnection({
      ticketRef: tokenRef,
      onSocket: (socket) => { wsRef.current = socket; setWs(socket); },
      onOpen: (socket) => {
        setRelayState('open');
        handlersRef.current.onOpen?.(socket);
      },
      onMessage: handleMessage,
      onDown: () => {
        setRelayState('disconnected');
        resetPendingActions();
        recordReport('disconnected');
      },
      renewTicket: () => handlersRef.current.onAuthFailed(),
      onRetryAt: setRetryAt,
    });
    relayRef.current = relay;
    return () => relay.dispose();
  }, [handleQuotaMessage, handleSessionMessage, handleTaskMessage, handleMigrationMessage, handleLoadMessage, handleFolderMessage, handlePendingAction, resetPendingActions, recordReport, setActiveSessions, notify]);

  const request = useCallback(msg => sendOrNotify(send, notify, msg), [send, notify]);
  // 管理员的「显示哪些会话」。服务端才是权威：relay 收到后会摘掉他人会话的订阅、回 pty_error 关掉已打开的他人窗口，
  // 并按新范围重推列表（按机器分区合并，见 session-merge.js）。没连上时只记下选择，重连的握手会带上它（relay-reconnect.ts）。
  // 本地不先清空：清空后列表会闪一下「没有会话」的空态，而行没变的机器 relay 不会再推一遍，清掉就回不来了。
  const [hideOthers, setHideOthers] = useState(loadHideOthers);
  const toggleHideOthers = () => {
    const next = !hideOthers;
    setHideOthers(next);
    saveHideOthers(next);
    send({ type: 'set_visibility_scope', ownOnly: next });
    // 消息、看板、迁移记录同样按可见范围投影，但 relay 切范围时只重推会话列表：这里按新范围各重拉一份
    // （同一条连接上按序处理，这几条一定在范围切换之后）
    messaging.refresh();
    if (tasks.available) tasks.refresh();
    if (migrations.available) migrations.refresh();
  };
  // 停止、改名要开发机来做：它还没报过会话时行上的可能是断线之前的，不发
  const requestMachine = useCallback(msg => sendOrNotify(m => hasReported(m.machineId) && send(m), notify, msg), [hasReported, send, notify]);
  const stopSession = useCallback((machineId, sessionId) => {
    if (requestMachine({ type: 'stop_terminal', machineId, sessionId })) markStopping(machineId, sessionId);
  }, [requestMachine, markStopping]);

  // ── 会话 ──
  // 开发机改名成功后用 session_renamed 回报新的 sessionId，再更新本地标签。
  const renameSession = useCallback((machineId, sessionId, newName) => {
    const name = newName.trim();
    if (!name || !requestMachine({ type: 'rename_session', machineId, sessionId, newName: name })) return false;
    // sessionId 会变：本地不改 sessionId，只在行上先显示新名，失败 / 断线 / 超时就显示回原名
    markRenaming(machineId, sessionId, name);
    return true;
  }, [requestMachine, markRenaming]);

  const setTitleSource = useCallback((machineId, sessionId, source) => sendTitleSource(request, machineId, sessionId, source), [request]);

  const setNeedsYouHidden = useCallback((machineId, sessionId, hidden) => {
    if (request({ type: 'set_needs_you_hidden', machineId, sessionId, hidden })) {
      setActiveSessions(prev => applyNeedsYouHidden(prev, machineId, sessionId, hidden));
    }
  }, [request, setActiveSessions]);

  // 置顶 / 取消置顶：记在 relay 上、按登录用户存，两个页面看到的一样。本地先改，relay 随后把这台机器的列表重推给这个人的所有页面。
  const pinSession = useCallback((machineId, sessionId, pinned) => {
    if (request({ type: 'pin_session', machineId, sessionId, pinned })) setActiveSessions(prev => applyPin(prev, machineId, sessionId, pinned));
  }, [request, setActiveSessions]);

  return {
    ws, wsReady, send,
    /** 断线说在哪里由页面定（useTerminalLink）：断没断、几点重试、点了马上重连 */
    connection: { wsReady, disconnected: relayState === 'disconnected', retryAt, onRetry: reconnectNow },
    machineSnapshot, machines, machineLoad, awayMachines, reportedMachines, hasReported,
    // activeSessions 是开发机报来的，shownSessions 再加上「停止中…」和先显示的新名
    activeSessions, shownSessions: pendingActions.sessions, isStopping: pendingActions.isStopping,
    isAdmin, username, relayFeatures, publicHttpsOrigin, hideOthers, toggleHideOthers,
    messaging, tasks, migrations, projectFolders, accounts, hasAccounts, refreshQuota, quotaRefreshing,
    notices, dismiss, notify,
    stopSession, renameSession, setTitleSource, pinSession, setNeedsYouHidden,
  };
}
