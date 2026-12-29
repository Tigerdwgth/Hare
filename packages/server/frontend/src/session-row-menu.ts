import { t } from './i18n';
import type { IconName } from './icons';
import { canMigrate, isOpenMigration } from './migrations';
import { sessionActions, type SessionMenuActions } from './session-menu';

// 桌面版的会话右键菜单：侧栏的会话行（SessionTabs.jsx）和终端上方的标签（SessionTabStrip.tsx）用同一份。
// 前面一段与手机版共用（session-menu.ts），这里接上只有桌面有的迁移和文件夹。

export interface SubmenuItem { label: string; onClick: () => void; icon?: IconName; indent?: number; searchText?: string }
/** ContextMenu 的一项；null 是分隔线 */
export type MenuItem = {
  label: string; icon?: IconName; checked?: boolean; danger?: boolean; onClick?: () => void;
  submenu?: { items: SubmenuItem[]; searchPlaceholder?: string; emptyText?: string };
} | null;

export interface FolderPath { id: string; name: string; depth: number; label: string }

type RowSession = Parameters<typeof sessionActions>[0] & { folderId?: string | null };

export interface RowMenuActions<S extends RowSession> extends Omit<SessionMenuActions<S>, 'filed' | 'onRename'> {
  /** null：relay 不支持项目文件夹（旧版本），菜单里没有这几项 */
  folderPaths: FolderPath[] | null;
  onMoveSession: (machineId: string, sessionId: string, folderId: string | null) => void;
  /** 跨机迁移：relay 不支持时不给 */
  onMigrate?: (machineId: string, sessionId: string, migrationId: string | null) => void;
  migrationFor?: (machineId: string, sessionId: string) => { id: string } | null | undefined;
}

// agent 跨机迁移（docs/machine-load-and-migration.md 6.1）在会话右键菜单里的一项。relay 不支持迁移时 onMigrate 不给，这一项不出。
// 这个会话有没结束的迁移 →「迁移中…」打开同一个对话框看进度；否则能迁（三家 agent、绑定了对话、自己的）才给「迁移到…」。
function migrateMenuItems<S extends RowSession>(actions: RowMenuActions<S>, session: S, machineId: string): MenuItem[] {
  const { onMigrate, migrationFor } = actions;
  if (!onMigrate) return [];
  const sid = session.sessionId;
  const open = migrationFor!(machineId, sid);
  if (isOpenMigration(open)) return [{ label: t('sessions.menuMigrating'), icon: 'truck', onClick: () => onMigrate(machineId, sid, open!.id) }];
  if (!canMigrate(session)) return [];
  return [{ label: t('sessions.menuMigrateTo'), icon: 'truck', onClick: () => onMigrate(machineId, sid, null) }];
}

/**
 * 会话的右键菜单项。文件夹那几项在 relay 支持项目文件夹时才有：文件夹树是这个人自己的、不分机器，
 * 所以哪台开发机上的会话、在不在置顶组里，都能直接挪。
 */
export function sessionMenuItems<S extends RowSession>(actions: RowMenuActions<S>, session: S, machineId: string, onRename: () => void): MenuItem[] {
  const sid = session.sessionId;
  const { folderPaths, onMoveSession } = actions;
  const filed = Boolean(folderPaths?.some(f => f.id === session.folderId));
  const items: MenuItem[] = [
    ...sessionActions({ ...session, machineId }, { ...actions, filed, onRename }),
    ...migrateMenuItems(actions, session, machineId),
  ];
  if (!folderPaths) return items;
  // 「移动到文件夹」是一层子菜单：按树的层级缩进、能搜索（搜出来显示完整路径）。文件夹一多，平铺在主菜单末尾就找不到了
  const folderItems: MenuItem[] = [
    ...(filed ? [{ label: t('sessions.menuUnfile'), icon: 'folder-out' as const, onClick: () => onMoveSession(machineId, sid, null) }] : []),
    ...moveToFolderItem(folderPaths, session.folderId, id => onMoveSession(machineId, sid, id)),
  ];
  return folderItems.length ? [...items, null, ...folderItems] : items;
}

/** 「移动到文件夹」子菜单，会话和文件夹的右键菜单共用。没有可选的文件夹时不出现。 */
export function moveToFolderItem(folderPaths: FolderPath[], currentId: string | null | undefined, onMove: (id: string) => void): MenuItem[] {
  return folderPaths.length ? [{ label: t('sessions.menuMoveToFolder'), icon: 'folder', submenu: {
    searchPlaceholder: t('sessions.searchFolders'),
    emptyText: t('sessions.noFolderMatches'),
    // 当前所在的文件夹用勾代替文件夹图标
    items: folderPaths.map(f => ({
      label: f.name, searchText: f.label, indent: f.depth,
      icon: f.id === currentId ? 'check' : 'folder',
      onClick: () => onMove(f.id),
    })),
  } }] : [];
}
