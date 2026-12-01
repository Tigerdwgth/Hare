import { parseWsMessage } from './ws-message';
import { describeServerMessage } from './i18n/server-errors';
import { t } from './i18n';
import { sessionKey } from './session-key';

type Launch = { machineId: string; sessionId: string; cwd: string; command: string[]; folderId?: string };
const pending = new WeakMap<WebSocket, Set<string>>();
const key = (m: { machineId: string; sessionId: string }) => sessionKey(m.machineId, m.sessionId);

/** The submitting form owns errors for this request, including relay rejections. */
export function isPendingLaunchError(ws: WebSocket, msg: Launch & { type: string }): boolean {
  return msg.type === 'pty_error' && (pending.get(ws)?.has(key(msg)) === true);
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
    function finish(error?: Error) {
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      requests.delete(id);
      if (error) {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'close_terminal', machineId: request.machineId, sessionId: request.sessionId }));
        reject(error);
      } else resolve();
    }
    function onClose() { finish(new Error(t('dashboard.notConnected'))); }
    function onMessage(event: MessageEvent) {
      const msg = parseWsMessage(event);
      if (!msg) return;
      if (msg.type === 'pty_error' && key(msg) === id) finish(new Error(describeServerMessage(msg, t('dashboard.unknownError'))));
      else if (msg.type === 'pty_data' && key(msg) === id && msg.data === '') finish(new Error(t('terminal.launchExited')));
      else if (msg.type === 'machine_list' && !msg.machines.some((m: { machineId: string }) => m.machineId === request.machineId)) finish(new Error(t('dashboard.notConnected')));
      else if (msg.type === 'folder_error' && msg.action === 'open_terminal' && msg.folderId === request.folderId) finish(new Error(describeServerMessage(msg)));
      else if (msg.type === 'active_sessions' && msg.machineId === request.machineId
        && msg.sessions.some((s: { sessionId: string }) => s.sessionId === request.sessionId)) finish();
    }
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    socket.send(JSON.stringify({ type: 'open_terminal', ...request }));
  });
}
