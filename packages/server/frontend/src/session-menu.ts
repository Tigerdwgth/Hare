import { t } from './i18n';
import type { IconName } from './icons';
import { isPinned } from './session-pins';
import { conversationMenuItems, copyItem } from './session-conversation';
import { sessionAddress } from './session-list-utils';

interface MenuSession {
  machineId: string;
  sessionId: string;
  canShare?: boolean;
  hideFromNeedsYou?: boolean;
  folderPinned?: boolean;
  /** 会话里 agent 的标题；title 只在正显示着它时才有（docs/session-folders.md 的「会话标题」） */
  title?: string;
  agentTitle?: string;
}
type OnSession = (machineId: string, sessionId: string) => void;
type OnSwitch = (machineId: string, sessionId: string, on: boolean) => void;

export interface SessionMenuActions<S extends MenuSession> {
  /** 在这个人自己的某个文件夹里 */
  filed: boolean;
  onPinSession: OnSwitch;
  onNeedsYouHidden: OnSwitch;
  onPinInFolder: OnSwitch;
  onRename: () => void;
  /** 显示会话里的名字（agent），还是不用它（hare） */
  onTitleSource: (machineId: string, sessionId: string, source: 'hare' | 'agent') => void;
  onShare: (session: S) => void;
  /** 改会话主人：只有管理员给 */
  onTransfer?: (session: S) => void;
  /** 会话间消息、任务看板：relay 不支持时不给，也就没有这几项 */
  onViewMessages?: OnSession;
  onAssignTask?: OnSession;
  isTaskWorker?: (machineId: string, sessionId: string) => boolean;
  onToggleWorker?: OnSwitch;
}

export interface SessionMenuItem {
  key: string;
  label: string;
  icon: IconName;
  /** 开关项：开着时行尾一个勾 */
  checked?: boolean;
  onClick: () => void;
}

/** 标题最长 80 字，菜单里只写开头，免得撑出屏幕 */
const MENU_TITLE_CHARS = 24;
function titleItem({ title, agentTitle }: MenuSession, choose: (source: 'hare' | 'agent') => void): SessionMenuItem[] {
  if (title) return [{ key: 'title-source', label: t('sessions.menuIgnoreAgentTitle'), icon: 'eraser', onClick: () => choose('hare') }];
  if (!agentTitle) return [];
  const chars = [...agentTitle];
  const short = chars.length > MENU_TITLE_CHARS ? `${chars.slice(0, MENU_TITLE_CHARS).join('')}…` : agentTitle;
  return [{ key: 'title-source', label: t('sessions.menuUseAgentTitle', { title: short }), icon: 'swap', onClick: () => choose('agent') }];
}

/**
 * 会话菜单里两端都有的那些项，桌面右键菜单与手机「会话操作」面板用同一套名字，做同样的事。
 * 只有一端有的（桌面的迁移和文件夹子菜单、手机的上移下移、项目文档、关闭、停止）由各自接在后面；
 * 手机一屏放不下，把常用的几项提到最前面（ListSheet.jsx 的 SESSION_MENU_FIRST）。
 */
export function sessionActions<S extends MenuSession>(session: S, on: SessionMenuActions<S>): SessionMenuItem[] {
  const { machineId, sessionId, folderPinned, hideFromNeedsYou } = session;
  const pinned = isPinned(session);
  const items: SessionMenuItem[] = [
    { key: 'pin', label: t(pinned ? 'sessions.menuUnpin' : 'sessions.menuPin'), icon: pinned ? 'pin-off' : 'pin',
      onClick: () => on.onPinSession(machineId, sessionId, !pinned) },
    { key: 'needs-you', label: t(hideFromNeedsYou ? 'sessions.menuShowNeedsYou' : 'sessions.menuHideNeedsYou'),
      icon: hideFromNeedsYou ? 'arrow-up' : 'arrow-down',
      onClick: () => on.onNeedsYouHidden(machineId, sessionId, !hideFromNeedsYou) },
  ];
  // 每个文件夹只置顶一个，置顶这个会把原来的换下来
  if (on.filed) items.push({ key: 'pin-in-folder', label: t(folderPinned ? 'sessions.menuUnpinInFolder' : 'sessions.menuPinInFolder'),
    icon: folderPinned ? 'pin-off' : 'pin', onClick: () => on.onPinInFolder(machineId, sessionId, !folderPinned) });
  if (on.onViewMessages) items.push({ key: 'messages', label: t('sessions.menuViewMessages'), icon: 'mail',
    onClick: () => on.onViewMessages!(machineId, sessionId) });
  if (on.onAssignTask) {
    const worker = on.isTaskWorker!(machineId, sessionId);
    items.push(
      { key: 'assign-task', label: t('sessions.menuAssignTask'), icon: 'clipboard', onClick: () => on.onAssignTask!(machineId, sessionId) },
      { key: 'task-worker', label: t('sessions.menuWorker'), icon: 'inbox', checked: worker, onClick: () => on.onToggleWorker!(machineId, sessionId, !worker) },
    );
  }
  if (session.canShare) items.push({ key: 'share', label: t('sessions.menuShare'), icon: 'share', onClick: () => on.onShare(session) });
  if (on.onTransfer) items.push({ key: 'transfer', label: t('sessions.menuTransfer'), icon: 'user', onClick: () => on.onTransfer!(session) });
  items.push({ key: 'rename', label: t('sessions.menuRename'), icon: 'pencil', onClick: on.onRename },
    ...titleItem(session, source => on.onTitleSource(machineId, sessionId, source)));
  return [...items, ...conversationMenuItems(session).map(item => ({ ...item, key: 'copy-conversation-id' })),
    { ...copyItem(t('sessions.copyAddress'), sessionAddress(session), t('sessions.copyAddressPrompt')), key: 'copy-address' }];
}
