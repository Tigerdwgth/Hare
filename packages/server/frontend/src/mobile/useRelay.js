import { isPendingLaunchError } from '../launch-session';
import { useCallback, useEffect, useRef, useState } from 'react';
import { mergeActiveSessions, dropOfflineMachines, setSessionRunning } from '../session-merge';
import { isSameSession } from '../session-key';
import { applyPin } from '../session-pins';
import { parseWsMessage } from '../ws-message';
import { loadHideOthers } from '../machine-prefs';
import { playSound } from '../sound';
import useSessionMessages from '../useSessionMessages';
import useTasks from '../useTasks';
import useMachineLoad from '../useMachineLoad';
import { TASK_REQUEST_TYPES } from '../tasks';
import { MESSAGING_REQUEST_TYPES } from '../session-messages';
import useMigrations from '../useMigrations';
import useProjectFolders from '../useProjectFolders';
import { MIGRATION_REQUEST_TYPES } from '../migrations';
import { stopErrorText } from '../session-list-utils';
import { t } from '../i18n';
import { describeServerMessage } from '../i18n/server-errors';

// 手机版与 relay 的连接：一条 WebSocket + 它带来的全部会话状态。
// 桌面版 Dashboard 把连接和界面揉在一个组件里，手机版把连接独立成 hook，
// 界面组件只消费状态、调用 send()。
//
// 协议与桌面版完全一致（同一个 relay、同一份 BROWSER_POLICY），差别只在
// 手机版用不到的消息（文件浏览、历史会话、用量）不订阅也不处理。

const MAX_RECONNECT_DELAY = 30_000;
const INITIAL_RECONNECT_DELAY = 1000;
// 乐观红绿灯：hook_event 先把灯点亮，服务端 2.5s 轮询的 active_sessions 随后覆盖
const HOOK_STATE_RUNNING = 'running';
const EMPTY_MACHINES = [];

/**
 * @param {string} token 登录 JWT。只用于判断是否已登录：重连时取的是最新票（tokenRef），
 *        续期换票不会让连接重建。
 * @param {object} handlers
 * @param {() => Promise<string|null>} handlers.onAuthFailed
 *        relay 回 4001（token 失效）→ 去续期：resolve 新票就用它重连；
 *        续期被拒时调用方已退出登录（组件卸载），其余情况（断网等）resolve null，按退避重连
 * @param {(machineId: string, sessionId: string) => void} [handlers.onCloseSession]
 *        会话归属鉴权被拒：把这个会话的终端关掉，否则它会每次重连都重试
 * @param {(machineId: string, oldSessionId: string, newSessionId: string) => void} [handlers.onSessionRenamed]
 *        会话改名成功（sessionId 就是 tmux 名，改名后它会变）：把开着的标签换成新名
 */
export default function useRelay(token, { onAuthFailed, onCloseSession, onSessionRenamed } = {}) {
  const [ws, setWs] = useState(null);
  const [relayState, setRelayState] = useState('connecting');
  const wsReady = relayState === 'open';
  const [machineSnapshot, setMachines] = useState(null);
  const machines = machineSnapshot ?? EMPTY_MACHINES;
  const [sessions, setSessions] = useState([]);          // session_list：hook 上报的会话
  const [activeSessions, setActiveSessions] = useState([]); // active_sessions：机器上真实存在的 tmux 会话
  const [historySessions, setHistorySessions] = useState([]);
  const [historySearch, setHistorySearch] = useState(false);
  const [historySocket, setHistorySocket] = useState(null);
  const historyRevisions = useRef(new Map());
  useEffect(() => {
    if (!historySocket) return;
    function subscribe() {
      if (historySocket.readyState === WebSocket.OPEN) historySocket.send(JSON.stringify({
        type: 'history_subscription', visible: historySearch && !document.hidden,
        known: Object.fromEntries(historyRevisions.current),
      }));
    }
    if (historySearch) {
      subscribe();
      document.addEventListener('visibilitychange', subscribe);
      return () => {
        document.removeEventListener('visibilitychange', subscribe);
        if (historySocket.readyState === WebSocket.OPEN) historySocket.send(JSON.stringify({
          type: 'history_subscription', visible: false, known: Object.fromEntries(historyRevisions.current),
        }));
      };
    }
  }, [historySearch, historySocket]);
  // 文件夹/改名这类「没有自己的窗口」的操作出错时的行内提示（手机上不弹系统框，见下）
  const [actionError, setActionError] = useState('');
  const [isAdmin, setIsAdmin] = useState(false);
  const [username, setUsername] = useState('');
  const [relayFeatures, setRelayFeatures] = useState(null);   // whoami 的 features：relay 支持的功能（旧 relay 不带，为 null）
  const [publicHttpsOrigin, setPublicHttpsOrigin] = useState(null);
  const wsRef = useRef(null);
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
  const messaging = useSessionMessages(send, wsReady, activeSessions);
  const handleSessionMessage = messaging.handleMessage;
  // 任务看板（与桌面版共用 useTasks）：relay 没推过 tasks 时 available 为假，手机上没有「看板」入口。
  // 看板操作失败的提示走同一条行内提示（actionError）。
  const tasks = useTasks(send, wsReady, activeSessions, { onNotice: setActionError });
  const handleTaskMessage = tasks.handleMessage;
  // 跨机迁移（与桌面版共用 useMigrations）：手机上只读 —— 会话行显示迁移状态，不提供发起入口（设计 6.2）。
  // relay 没推过 migrations 时 available 为假，行上没有标记；重连后自己补拉一次 list_migrations。
  const migrations = useMigrations(send, wsReady, { onNotice: setActionError });
  const handleMigrationMessage = migrations.handleMessage;
  // 项目文件夹（与桌面版共用 useProjectFolders）：树与归属都记在 relay 上、按用户存，跨开发机。
  // relay 没推过 project_folders 时 available 为假，手机上没有文件夹这一段和「移动到文件夹」。
  const projectFolders = useProjectFolders(send, setActiveSessions);
  const handleFolderMessage = projectFolders.handleMessage;
  // 机器负载（machine_list 的 stats/load 与 machine_stats），机器胶囊里显示
  const machineLoad = useMachineLoad();
  const handleLoadMessage = machineLoad.handleMessage;

  const loggedIn = Boolean(token);
  useEffect(() => {
    if (!loggedIn) return undefined;
    let reconnectTimer = null;
    let reconnectDelay = INITIAL_RECONNECT_DELAY;
    let disposed = false;

    function handleMessage(msg) {
      if (handleSessionMessage(msg)) return;   // session_messages / session_message
      if (handleTaskMessage(msg)) return;      // 看板：tasks / task / task_result / task_error …
      if (handleMigrationMessage(msg)) return; // 迁移：migrations / migration / migration_candidates / migration_error
      if (handleLoadMessage(msg)) return;      // machine_stats（machine_list 只旁听）
      if (handleFolderMessage(msg)) return;    // project_folders
      if (msg.type === 'whoami') {
        setIsAdmin(msg.role === 'admin');
        setUsername(msg.username || '');
        if (msg.features?.includes('history-subscription/1')) setHistorySocket(wsRef.current);
        setRelayFeatures(msg.features || null);   // 旧 relay 不带：按都不支持处理（文档里的 HTML 退回单文件方式）
        setPublicHttpsOrigin(msg.publicHttpsOrigin);
      } else if (msg.type === 'machine_list') {
        setMachines(msg.machines);
        // 下线的机器不会再推空的 active_sessions，它的会话要在这里摘掉（见 session-merge.js）
        setActiveSessions(prev => dropOfflineMachines(prev, msg.machines));
        const online = new Set(msg.machines.map(machine => machine.machineId));
        for (const id of historyRevisions.current.keys()) if (!online.has(id)) historyRevisions.current.delete(id);
        setHistorySessions(prev => dropOfflineMachines(prev, msg.machines));
      } else if (msg.type === 'session_list') {
        setSessions(msg.sessions || []);
      } else if (msg.type === 'active_sessions') {
        setActiveSessions(prev => mergeActiveSessions(prev, msg.sessions, msg.machineId));
      } else if (msg.type === 'session_history') {
        if (typeof msg.revision === 'string') historyRevisions.current.set(msg.machineId, msg.revision);
        else historyRevisions.current.delete(msg.machineId);
        setHistorySessions(prev => mergeActiveSessions(prev, msg.sessions, msg.machineId));
      } else if (msg.type === 'session_stopped') {
        setActiveSessions(prev => prev.filter(s => !isSameSession(s, msg.machineId, msg.sessionId)));
        handlersRef.current.onCloseSession?.(msg.machineId, msg.sessionId);
      } else if (msg.type === 'session_deleted') {
        historyRevisions.current.delete(msg.machineId);
        setHistorySessions(prev => prev.filter(s => !isSameSession(s, msg.machineId, msg.sessionId)));
      } else if (msg.type === 'folder_error') {
        // 桌面版这里是 alert()，手机上弹系统框会挡住半屏且要多点一次，
        // 改成把错误交给界面用行内提示显示。
        setActionError(describeServerMessage(msg, t('mobile.folderActionFailed')));
      } else if (msg.type === 'rename_error') {
        setActionError(describeServerMessage(msg, t('mobile.renameFailed')));
      } else if (msg.type === 'session_renamed') {
        // 改名成功。会话列表由开发机随后推的 active_sessions 刷新，这里只管一件
        // 列表管不了的事：把开着的那个标签指向新名（旧名已经不存在了）。
        handlersRef.current.onSessionRenamed?.(msg.machineId, msg.oldSessionId, msg.newSessionId);
      } else if (msg.type === 'hook_event') {
        playSound(msg.hookEvent);
        if (msg.hookState && msg.sessionId) {
          // 灯没变就原样返回（与桌面版共用）：hook 事件是高频心跳，每条都生成新数组会让整个列表重渲染
          const running = msg.hookState === HOOK_STATE_RUNNING;
          setActiveSessions(prev => setSessionRunning(prev, msg.machineId, msg.sessionId, running));
        }
      } else if (isPendingLaunchError(wsRef.current, msg)) {
        // The launch form displays this request's error in place.
      } else if (msg.type === 'pty_error' && (MESSAGING_REQUEST_TYPES.has(msg.action)
        || TASK_REQUEST_TYPES.has(msg.action) || MIGRATION_REQUEST_TYPES.has(msg.action))) {
        // 消息 / 看板 / 迁移请求被拒（会话不归自己）：不是终端出错，不能走下面的关会话
        console.warn('[mobile] 会话间消息请求被拒:', msg.action, msg.sessionId, msg.error);
      } else if (msg.type === 'pty_error' && msg.action === 'stop_terminal') {
        setActionError(stopErrorText(msg));
      } else if (msg.type === 'pty_error' && msg.action === 'scroll_to_bottom') {
        // 每次发送前都会退出 copy-mode，失败不代表无权访问，不能走下面的关会话
        console.warn('[mobile] 退出复制模式失败:', msg.sessionId, msg.error);
      } else if (msg.type === 'pty_error' && String(msg.action || '').startsWith('pty_')) {
        // 开发机侧处理失败（action 是开发机协议的 pty_open / pty_input …）：PTY 起不来、tmux 报错之类。
        // 不是「无权」，不能静默关会话 —— 否则点开只看到一闪就没了。与桌面版 Dashboard 同一判定。
        setActionError(t('mobile.terminalActionFailed', { error: describeServerMessage(msg, t('mobile.unknownError')) }));
      } else if (msg.type === 'pty_error' && msg.sessionId) {
        // 不弹窗：localStorage 里可能存着隔离前打开的旧会话，每次重连都会重发
        // open_terminal，弹窗会被刷屏。直接把这个无权会话关掉。
        console.warn('[mobile] 会话操作被拒:', msg.action, msg.sessionId, msg.error);
        handlersRef.current.onCloseSession?.(msg.machineId, msg.sessionId);
      }
    }

    function createWs() {
      if (disposed) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const basePath = location.pathname.replace(/\/m(\/.*)?$/, '').replace(/\/+$/, '');
      // ownOnly 与桌面版共用同一份偏好：同一个浏览器里两个页面对「看谁的会话」要一致
      const scope = loadHideOthers() ? '1' : '0';
      const socket = new WebSocket(`${proto}://${location.host}${basePath}/ws?token=${tokenRef.current}&ownOnly=${scope}&capability=session-delta%2F1&capability=history-subscription%2F1`);
      wsRef.current = socket;
      setWs(socket);

      socket.onopen = () => {
        setRelayState('open');
        reconnectDelay = INITIAL_RECONNECT_DELAY;
      };
      socket.onmessage = (e) => {
        const msg = parseWsMessage(e);
        if (!msg) return;
        handleMessage(msg);
      };
      socket.onerror = (e) => console.error('[mobile] WebSocket error:', e);
      socket.onclose = (e) => {
        setRelayState('disconnected');
        if (e.code === 4001) {
          // 票失效不等于登录失效：多半只是改过密码 / 服务端撤销了旧版本，先续期换票。
          // 真被撤销时续期被拒，调用方会退出登录，组件卸载后 disposed 为真，不再重连。
          Promise.resolve(handlersRef.current.onAuthFailed()).then((fresh) => {
            if (fresh) tokenRef.current = fresh;
            scheduleReconnect();
          });
          return;
        }
        scheduleReconnect();
      };
    }

    function scheduleReconnect() {
      if (disposed) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
        createWs();
      }, reconnectDelay);
    }

    // 切回前台 / 网络恢复时，正在退避等待的重连立刻做，不再等完剩下的延迟。
    // 手机锁屏、切后台期间网络常常是断的，连续失败会把退避推到 30s 上限；
    // 用户解锁回来，看到的就是「连接中断」横幅挂半分钟、终端一动不动。
    // 只接管「已断开、定时器在等」这一种状态：连接中 / 已连上的不碰，
    // 4001 续期还在路上时也没有定时器，不会和续期抢着拿旧票重连。
    function reconnectNow() {
      if (disposed || !reconnectTimer) return;
      if (document.visibilityState === 'hidden') return;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      reconnectDelay = INITIAL_RECONNECT_DELAY;
      createWs();
    }
    document.addEventListener('visibilitychange', reconnectNow);
    window.addEventListener('online', reconnectNow);

    createWs();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      document.removeEventListener('visibilitychange', reconnectNow);
      window.removeEventListener('online', reconnectNow);
      wsRef.current?.close();
    };
  }, [loggedIn, handleSessionMessage, handleTaskMessage, handleMigrationMessage, handleLoadMessage, handleFolderMessage]);


  const stopSession = useCallback((machineId, sessionId) => {
    if (!send({ type: 'stop_terminal', machineId, sessionId })) setActionError(t('mobile.notConnectedRetry'));
  }, [send]);

  // ── 会话 ──
  // 真改开发机上的 tmux 名，成功后 sessionId 会跟着变（新名由开发机回的 session_renamed 给出），
  // 所以这里**不做乐观改名**：本地猜的名字和 tmux 清洗（`.`/`:`/空白 → `-`）后的结果可能不一样。
  const renameSession = useCallback((machineId, sessionId, newName) => {
    const name = String(newName || '').trim();
    if (!name) return;
    send({ type: 'rename_session', machineId, sessionId, newName: name });
  }, [send]);

  // 置顶 / 取消置顶：记在 relay 上、按登录用户存，所以桌面版置顶的这里也看得到（反过来一样）。
  // 本地先改，relay 随后把这台机器的列表重推给这个人的所有页面。
  const pinSession = useCallback((machineId, sessionId, pinned) => {
    if (!send({ type: 'pin_session', machineId, sessionId, pinned })) {
      setActionError(t('mobile.notConnectedRetry'));
      return;
    }
    setActiveSessions(prev => applyPin(prev, machineId, sessionId, pinned));
  }, [send]);

  const clearActionError = useCallback(() => setActionError(''), []);

  return {
    setHistorySearch,
    ws, wsReady, disconnected: relayState === 'disconnected', machineSnapshot, machines, sessions, activeSessions, historySessions, isAdmin, username, relayFeatures, publicHttpsOrigin, send, stopSession, messaging, tasks, migrations, machineLoad,
    projectFolders, actionError, clearActionError, showActionError: setActionError,
    renameSession, pinSession,
  };
}
