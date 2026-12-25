import { t } from './i18n';
import { describeServerMessage, type ServerMessage } from './i18n/server-errors';
import { stopErrorText } from './session-list-utils';
import { MESSAGING_REQUEST_TYPES } from './session-messages';
import { TASK_REQUEST_TYPES } from './tasks';
import { MIGRATION_REQUEST_TYPES } from './migrations';
import { newRequestId } from './docs/doc-client';

type Reply = ServerMessage & { type: string; action?: string; sessionId?: string };
export type Notify = (text: string, kind: 'info' | 'error') => void;

/** 发一条操作请求；没连上时说一声、返回 false，调用方据此不动本地、不收起没提交成的输入。 */
export function sendOrNotify<M>(send: (msg: M) => boolean, notify: Notify, msg: M): boolean {
  const sent = send(msg);
  if (!sent) notify(t('dashboard.notConnected'), 'error');
  return sent;
}

/** 用不用会话里的名字。选择记在开发机上，成功后列表里那一行会变；失败回 title_source_error */
export function sendTitleSource(send: (msg: object) => unknown, machineId: string, sessionId: string, source: 'hare' | 'agent') {
  send({ type: 'set_title_source', machineId, sessionId, source, requestId: newRequestId() });
}

const REPLIES = new Set(['pty_error', 'rename_error', 'title_source_error', 'folder_error', 'session_status_error', 'session_action_succeeded']);
/** 要交给 reportSessionAction 提示的回执 */
export const isSessionActionReply = (msg: Reply) => REPLIES.has(msg.type);

export function reportSessionAction(msg: Reply, notify: Notify) {
  if (msg.type === 'session_action_succeeded') {
    switch (msg.action) {
      case 'stop_terminal': notify(t('dashboard.sessionStopped'), 'info'); break;
      case 'rename_session': notify(t('dashboard.sessionRenamed'), 'info'); break;
      case 'move_session': notify(t('dashboard.sessionMoved'), 'info'); break;
      default: throw new TypeError('Invalid session_action_succeeded.action');
    }
    return;
  }

  const reason = describeServerMessage(msg, t('dashboard.unknownError'));
  if (msg.type === 'session_status_error' || msg.type === 'title_source_error') notify(reason, 'error');
  else if (msg.type === 'folder_error') notify(t('dashboard.folderFailed', { reason }), 'error');
  else if (msg.type === 'rename_error' || msg.action === 'rename_session') notify(t('dashboard.renameFailed', { reason }), 'error');
  else {
    const { action } = msg;
    if (action === 'stop_terminal') notify(stopErrorText(msg), 'error');
    else if (action && TASK_REQUEST_TYPES.has(action)) notify(t('tasks.boardActionFailed', { reason }), 'error');
    else if (action && MIGRATION_REQUEST_TYPES.has(action)) notify(t('dashboard.migrationFailed', { reason }), 'error');
    else if (action && MESSAGING_REQUEST_TYPES.has(action)) notify(t('dashboard.messagingFailed', { reason }), 'error');
    else notify(t('dashboard.terminalFailed', { reason }), 'error');
  }
}
