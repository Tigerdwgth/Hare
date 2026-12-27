// 会话列表里行的 ⋯ 菜单，以及从它打开的面板：改名、移动、分享、转让。点了才用得上，不放进首屏。
import { useMemo } from 'react';
import { createPortal } from 'react-dom';
import { lazyPanel } from '../lazy-chunk';
import { LazyDialog } from '../LazyPanel';
import { flattenFolderPaths, isDescendant } from '../folder-tree';
import { isPinned } from '../session-pins';
import { sessionKey } from '../session-key';
import { canStopSession, distinctSessionTitles, getRunningSessionTitle, sessionAddress } from '../session-list-utils';
import { useT } from '../i18n/react';
import { useConfirm } from '../useConfirm';
import MobileSheet from './MobileSheet';

const SessionSharing = lazyPanel(() => import('../SessionSharing'));
const SessionTransfer = lazyPanel(() => import('../SessionTransfer'));
const ROOT_FOLDER_KEY = '__root__';
/** 会话 ⋯ 里常用的几项排在最前面，不用往下翻；其余保持原来的先后 */
const SESSION_MENU_FIRST = ['rename', 'move', 'docs', 'messages', 'pin'];

// Shared ordering actions for the session, folder, and destination menus.
function orderMenus({ folders, sessions, onMoveSession, onMoveFolder, onPinFolder, close, t }) {
  function orderedSessions(folderId) {
    return sessions.filter(s => s.folderId === folderId)
      .sort((a, b) => a.folderOrder - b.folderOrder);
  }

  function moveBeside(session, target, after) {
    let position = target.folderOrder + (after ? 1 : 0);
    if (session.folderOrder != null && session.folderOrder < position) position--;
    onMoveSession(session.machineId, session.sessionId, target.folderId, position);
    close();
  }

  function sessionOrderItems(session) {
    if (!session.folderId) return [];
    const siblings = orderedSessions(session.folderId).filter(s => !isPinned(s));
    const i = siblings.findIndex(s => sessionKey(s.machineId, s.sessionId) === sessionKey(session.machineId, session.sessionId));
    return [
      ...(i > 0 ? [{ key: 'up', label: t('sessions.moveUp'), icon: 'chevron-up', onSelect: () => moveBeside(session, siblings[i - 1], false) }] : []),
      ...(i >= 0 && i < siblings.length - 1 ? [{ key: 'down', label: t('sessions.moveDown'), icon: 'chevron-down', onSelect: () => moveBeside(session, siblings[i + 1], true) }] : []),
    ];
  }

  function folderOrderItems(node) {
    const pinned = node.pinnedOrder !== undefined;
    const siblings = pinned ? folders.filter(f => f.pinnedOrder !== undefined).sort((a, b) => a.pinnedOrder - b.pinnedOrder)
      : folders.filter(f => f.parentId === node.parentId);
    const visible = pinned ? siblings : siblings.filter(f => f.pinnedOrder === undefined);
    const i = visible.findIndex(f => f.id === node.id);
    const move = target => {
      const position = siblings.indexOf(target);
      if (pinned) onPinFolder(node.id, true, position);
      else onMoveFolder(node.id, node.parentId, position);
      close();
    };
    return [
      ...(i > 0 ? [{ key: 'up', label: t('sessions.moveUp'), icon: 'chevron-up', onSelect: () => move(visible[i - 1]) }] : []),
      ...(i < visible.length - 1 ? [{ key: 'down', label: t('sessions.moveDown'), icon: 'chevron-down', onSelect: () => move(visible[i + 1]) }] : []),
    ];
  }

  function positionItems(sheet) {
    const { destination, moving } = sheet;
    if (moving === 'move-folder') {
      const siblings = folders.filter(f => f.parentId === destination && f.id !== sheet.node.id);
      return [...siblings.map((f, position) => ({ key: f.id, label: t('sessions.beforeItem', { name: f.name }),
        onSelect: () => { onMoveFolder(sheet.node.id, destination, position); close(); } })),
        { key: 'end', label: t('sessions.atEnd'), onSelect: () => { onMoveFolder(sheet.node.id, destination, siblings.length); close(); } }];
    }
    const siblings = orderedSessions(destination).filter(s => sessionKey(s.machineId, s.sessionId) !== sessionKey(sheet.session.machineId, sheet.session.sessionId));
    const names = distinctSessionTitles(siblings, true);
    return [...siblings.map(s => ({ key: sessionKey(s.machineId, s.sessionId), label: t('sessions.beforeItem', { name: names.get(sessionKey(s.machineId, s.sessionId)) }),
      onSelect: () => moveBeside(sheet.session, s, false) })),
      { key: 'end', label: t('sessions.atEnd'), onSelect: () => {
        if (siblings.length) moveBeside(sheet.session, siblings[siblings.length - 1], true);
        else { onMoveSession(sheet.session.machineId, sheet.session.sessionId, destination); close(); }
      } }];
  }

  return { sessionOrderItems, folderOrderItems, positionItems };
}

/** sheet：{ kind, ... }，一次只开一个。sharedItems：与桌面共用的那几项。sessions：归进了文件夹的和置顶的会话。其余同 MobileSessionList。 */
export default function ListSheet({
  sheet, setSheet, sharedItems, token, folders, sessions, openSessionKeys, messageBadges, taskActions, onOpenProject, onLaunch,
  onCloseTab, onStop, onRenameSession, onMoveSession,
  onCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, onPinFolder, onViewDocs, onRecentShow,
}) {
  const t = useT();
  const confirm = useConfirm();
  const folderPaths = useMemo(() => flattenFolderPaths(folders || []), [folders]);
  const close = () => setSheet(null);

  function sessionMenuItems(session) {
    const key = sessionKey(session.machineId, session.sessionId);
    const unread = messageBadges?.get(key)?.unread;
    const folder = folderPaths.find(f => f.id === session.folderId);
    const hints = {
      pin: t(isPinned(session) ? 'mobile.unpinHint' : 'mobile.pinHint'),
      messages: unread ? t('mobile.unreadCount', { count: unread }) : t('mobile.messagesHint'),
      'assign-task': t('mobile.assignTaskHint'),
      'task-worker': t(taskActions?.isWorker(session.machineId, session.sessionId) ? 'mobile.workerOnHint' : 'mobile.workerOffHint'),
    };
    const items = sharedItems.map(({ onClick, ...item }) => ({ ...item, hint: hints[item.key], onSelect: () => { close(); onClick(); } }));
    // 文件夹是自己的、不分机器：哪台开发机上的会话、在不在置顶组里，都能直接挪
    if (folders) {
      items.push(...sessionOrderItems(session));
      items.push({
        key: 'move',
        label: t('mobile.moveToFolderEllipsis'),
        icon: 'folder',
        hint: folder?.label || t('sessions.unfiled'),
        onSelect: () => setSheet({ kind: 'move-session', session }),
      });
    }
    if (onViewDocs) {
      items.push({
        key: 'docs',
        label: t('mobile.projectDocs'),
        icon: 'book',
        hint: t('mobile.projectDocsHint'),
        onSelect: () => { close(); onViewDocs(session); },
      });
    }
    if (onRecentShow) items.push({ key: 'recent-show', label: t('docs.showRecent'), icon: 'restore',
      onSelect: () => { close(); onRecentShow(session); } });
    if (openSessionKeys.has(key)) {
      items.push({
        key: 'close',
        label: t('mobile.closeTabKeepProcess'),
        icon: 'close',
        onSelect: () => { close(); onCloseTab(session.machineId, session.sessionId); },
      });
    }
    // 别人共享进来的会话不给停止入口（与桌面版同一规则，见 canStopSession）；已经在停的不再给（行上写着「停止中…」）
    if (canStopSession(session) && !session.stopping) {
      items.push({
        key: 'stop',
        label: t('mobile.stopSession'),
        icon: 'stop',
        hint: t('mobile.stopSessionHint'),
        danger: true,
        onSelect: () => { close(); onStop(session.machineId, session.sessionId); },
      });
    }
    return [...SESSION_MENU_FIRST.flatMap(key => items.filter(item => item.key === key)), ...items.filter(item => !SESSION_MENU_FIRST.includes(item.key))];
  }

  // ── 文件夹行的 ⋯ ──
  function folderMenuItems(node) {
    return [
      ...(node.panel ? [{ key: 'project', label: t('project.title'), icon: 'folder-open', onSelect: () => { close(); onOpenProject(node.id); } }] : []),
      { key: 'pin', label: t(node.pinnedOrder === undefined ? 'sessions.pinFolder' : 'sessions.unpinFolder'), icon: 'pin', onSelect: () => { onPinFolder(node.id, node.pinnedOrder === undefined); close(); } },
      ...folderOrderItems(node),
      { key: 'launch', label: t('sessions.launchInFolder'), icon: 'plus', onSelect: () => { close(); onLaunch(node.id); } },
      {
        key: 'new-child',
        label: t('mobile.newSubfolder'),
        icon: 'folder-plus',
        onSelect: () => setSheet({ kind: 'create-folder', parentId: node.id, parentName: node.name }),
      },
      {
        key: 'rename',
        label: t('common.rename'),
        icon: 'pencil',
        onSelect: () => setSheet({ kind: 'rename-folder', node }),
      },
      {
        key: 'move',
        label: t('mobile.moveToEllipsis'),
        icon: 'folder-out',
        onSelect: () => setSheet({ kind: 'move-folder', node }),
      },
      {
        key: 'delete',
        label: t('sessions.menuDeleteFolder'),
        icon: 'trash',
        hint: t('mobile.deleteFolderHint'),
        danger: true,
        onSelect: () => {
          close();
          // 删除不丢会话（服务端把子文件夹和会话提到上一层），但树结构变了要确认一下
          confirm({
            title: t('sessions.menuDeleteFolder'), message: t('sessions.deleteFolderConfirm', { name: node.name }),
            confirmLabel: t('common.delete'), onConfirm: () => onDeleteFolder(node.id),
          });
        },
      },
    ];
  }

  // ── 目标选择：「不放进文件夹 / 根级」 + 全部文件夹（带层级路径）──
  // rootLabel：会话的第一项是「拿出文件夹」，文件夹的第一项是「挪到最外层」，说法不同
  function targetItems({ currentId, excludeId, rootLabel }) {
    const items = [{
      key: ROOT_FOLDER_KEY,
      label: rootLabel,
      checked: !folderPaths.some(f => f.id === currentId),
      onSelect: () => pickTarget(null),
    }];
    for (const f of folderPaths) {
      // 移动文件夹时要排掉自己和自己的子树，否则树会成环
      if (excludeId && (f.id === excludeId || isDescendant(folders, f.id, excludeId))) continue;
      items.push({
        key: f.id,
        label: f.name,
        indent: f.depth,
        checked: currentId === f.id,
        onSelect: () => pickTarget(f.id),
      });
    }
    return items;
  }

  const { sessionOrderItems, folderOrderItems, positionItems } = orderMenus({
    folders, sessions, onMoveSession, onMoveFolder, onPinFolder, close, t,
  });

  function pickTarget(folderId) {
    if (sheet.kind === 'move-session' && folderId === null) {
      onMoveSession(sheet.session.machineId, sheet.session.sessionId, null); close(); return;
    }
    setSheet({ ...sheet, kind: 'position', moving: sheet.kind, destination: folderId });
  }

  return (
    <>
      {/* 列表画在抽屉里时，抽屉自己是一层（z-index 46），里面的 z-index 再大也在额度条下面：整页的东西挂到 body 上 */}
      {sheet.kind === 'share' && createPortal(<LazyDialog dialog={SessionSharing} token={token} session={sheet.session} onClose={close} />, document.body)}
      {sheet.kind === 'transfer' && createPortal(<LazyDialog dialog={SessionTransfer} token={token} session={sheet.session} onClose={close} />, document.body)}
      {sheet.kind === 'session' && (
        <MobileSheet
          title={getRunningSessionTitle(sheet.session)}
          subtitle={[sheet.session.title && sessionAddress(sheet.session), sheet.session.cwd].filter(Boolean).join(' · ')}
          items={sessionMenuItems(sheet.session)}
          onClose={close}
        />
      )}
      {sheet.kind === 'position' && <MobileSheet title={t('sessions.choosePosition')} items={positionItems(sheet)} onClose={close} />}
      {sheet.kind === 'move-session' && (
        <MobileSheet
          title={t('sessions.menuMoveToFolder')}
          subtitle={getRunningSessionTitle(sheet.session)}
          items={targetItems({ currentId: sheet.session.folderId, rootLabel: t('mobile.leaveFolder') })}
          onClose={close}
        />
      )}
      {sheet.kind === 'folder' && (
        <MobileSheet
          title={sheet.node.name}
          subtitle={t('mobile.folderSessionCount', { count: sheet.total })}
          items={folderMenuItems(sheet.node)}
          onClose={close}
        />
      )}
      {sheet.kind === 'move-folder' && (
        <MobileSheet
          title={t('mobile.moveFolderTo')}
          subtitle={sheet.node.name}
          items={targetItems({ currentId: sheet.node.parentId, excludeId: sheet.node.id, rootLabel: t('mobile.topLevel') })}
          onClose={close}
        />
      )}
      {sheet.kind === 'create-folder' && (
        <MobileSheet
          title={t('sessions.newFolder')}
          subtitle={sheet.parentName ? t('mobile.createInside', { name: sheet.parentName }) : t('mobile.createAtTop')}
          placeholder={t('mobile.folderName')}
          confirmLabel={t('mobile.createConfirm')}
          onConfirm={(name) => { if (onCreateFolder(name, sheet.parentId)) close(); }}
          onClose={close}
        />
      )}
      {sheet.kind === 'rename-session' && (
        <MobileSheet
          title={t('mobile.renameSession')}
          // 说清楚改的是什么：这不是给列表加个别名，是真去改开发机上的会话名，
          // 名字里的 . : 空格会被换成 -，撞名会被开发机拒掉（错误走上面那条行内提示）。
          subtitle={t('mobile.sessionIdLabel', { name: sheet.session.sessionId })}
          initial={getRunningSessionTitle(sheet.session)}
          placeholder={t('mobile.sessionName')}
          // 没改过就不发：预填的可能是 agent 的标题，发出去会把会话真的改成那个名字
          onConfirm={(name) => { if (name === getRunningSessionTitle(sheet.session) || onRenameSession(sheet.session.machineId, sheet.session.sessionId, name)) close(); }}
          onClose={close}
        />
      )}
      {sheet.kind === 'rename-folder' && (
        <MobileSheet
          title={t('mobile.renameFolder')}
          initial={sheet.node.name}
          placeholder={t('mobile.folderName')}
          onConfirm={(name) => { if (onRenameFolder(sheet.node.id, name)) close(); }}
          onClose={close}
        />
      )}
    </>
  );
}
