import { parseWsMessage } from './ws-message';
import { describeServerMessage } from './i18n/server-errors';
import { t } from './i18n';
import { sessionKey } from './session-key';
import { shortMachineId } from './machine-name';

type Launch = { machineId: string; sessionId: string; cwd: string; command: string[]; folderId?: string };
const pending = new WeakMap<WebSocket, Set<string>>();
const key = (m: { machineId: string; sessionId: string }) => sessionKey(m.machineId, m.sessionId);

/** The submitting form owns errors for this request, including relay rejections. */
export function isPendingLaunchError(ws: WebSocket, msg: Launch & { type: string; action?: string }): boolean {
  return (msg.type === 'pty_error' || (msg.type === 'folder_error' && msg.action === 'open_terminal'))
    && pending.get(ws)?.has(key(msg)) === true;
}

/** Wait for the daemon's real session listing before closing the form and opening its terminal. */
export function launchSession(ws: WebSocket | null, request: Launch): Promise<void> {
  if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(t('dashboard.notConnected')));
  const socket = ws;
  const requests = pending.get(socket) ?? new Set<string>();
  pending.set(socket, requests);
  const id = key(request);
  requests.add(id);
  return new Promise((resolve, reject) => {
    const name = shortMachineId(request.machineId);
    const offline = () => new Error(t('dashboard.launchOffline', { name }));
    const startDeadline = () => setTimeout(() => finish(new Error(t('dashboard.launchTimeout', { name }))), 15_000);
    let timeout = startDeadline();
    function finish(error?: Error, releaseViewer = true) {
      clearTimeout(timeout);
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      requests.delete(id);
      if (error) {
        if (releaseViewer && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'close_terminal', machineId: request.machineId, sessionId: request.sessionId }));
        reject(error);
      } else resolve();
    }
    function onClose() { finish(new Error(t('dashboard.notConnected'))); }
    function onMessage(event: MessageEvent) {
      const msg = parseWsMessage(event);
      if (!msg) return;
      if (msg.type === 'terminal_launch_wait' && key(msg) === id && typeof msg.waiting === 'boolean') {
        clearTimeout(timeout);
        if (!msg.waiting) timeout = startDeadline();
      } else if (isPendingLaunchError(socket, msg) && key(msg) === id) {
        finish(msg.code === 'machine_unavailable' ? offline() : new Error(describeServerMessage(msg, t('dashboard.unknownError'))),
          msg.code !== 'session_forbidden' && msg.code !== 'machine_unavailable' && msg.type !== 'folder_error');
      }
      else if (msg.type === 'pty_data' && key(msg) === id && msg.data === '') finish(new Error(t('terminal.launchExited')));
      else if (msg.type === 'machine_list' && !msg.machines.some((m: { machineId: string }) => m.machineId === request.machineId)) finish(offline());
      else if (msg.type === 'active_sessions' && msg.machineId === request.machineId
        && msg.sessions.some((s: { sessionId: string }) => s.sessionId === request.sessionId)) finish();
    }
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    socket.send(JSON.stringify({ type: 'open_terminal', ...request, create: true }));
  });
}
