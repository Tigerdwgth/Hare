import { useFeishuProjectSelection } from '../feishu';
import SessionHarnessBadge from '../SessionHarnessBadge';
import { TodoBadge } from '../TodoBadge';
import { lazyPanel } from '../lazy-chunk';
import { LazyPanel } from '../LazyPanel';
import SessionSearch from '../SessionSearch';
import { searchSessionsAndFolders } from '../session-search';
import NewSessionPanel from '../NewSessionPanel';
import FolderLaunch, { DefaultFolderOption } from '../FolderLaunch';
import { useDefaultFolderChoice } from '../useDefaultFolderChoice';
import FolderSearchResults, { SearchHeading } from '../FolderSearchResults';
import { RevealContext, useFolderReveal } from '../folder-reveal';
import { memo, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useCommittedCallback } from '../useCommittedCallback';
import { useTheme } from '../theme';
import {
  buildSessionTree, splitPinnedFolders, sessionsInFolders, flattenFolderPaths, isDescendant,
  countSessionPhases, needsYouSessions, groupRunningByOwner, UNOWNED_OWNER_KEY, launchDefaultFolder,
} from '../folder-tree';
import useFolderCollapse, { PROJECT_FOLDERS_SCOPE } from '../useFolderCollapse';
import useStoredCollapse from '../useStoredCollapse';
import { isPinned } from '../session-pins';
import { shortMachineId } from '../machine-name';
import { conversationMenuItems } from '../session-conversation.js';
import { sessionKey } from '../session-key';
import { MobileActionSheet, MobilePromptSheet } from './MobileSheet';
import SessionMessageBadge from '../SessionMessageBadge';
import { ShowBadge } from '../docs/ShowIndicators';
import MigrationBadge from '../MigrationBadge';
import SessionGitChip from '../SessionGitChip';
import { MachineLoadRow } from '../MachineLoad';
import { SessionLight, SessionName, NeedsYou, EmptySessions, SessionsLoading } from '../SessionListParts';
import { sessionLightTitle } from '../session-light';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import { FolderStatus } from '../FolderStatus';
import {
  getRunningSessionTitle, getRunningSessionDetail, getRunningSessionCommand, canStopSession, compareSessionActivity,
} from '../session-list-utils';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import { useConfirm } from '../useConfirm';
import { DIALOG_LAYER, PAGE_LAYER, SAFE_AREA_PADDING } from '../layers';
import { formatRelativeTime } from '../i18n';
import { useSessionAgeClock } from '../useSessionAgeClock';

const FolderProjectPanel = lazyPanel(() => import('../FolderProjectPanel'));
const SessionSharing = lazyPanel(() => import('../SessionSharing'));
const SessionTransfer = lazyPanel(() => import('../SessionTransfer'));

// 手机版显示全部开发机的会话；新建时在共享表单选择机器，文件夹用菜单操作。

// 行尾那一小列：刚刚 / 5m / 3h / 2d（紧凑形式，两种语言都由 i18n 的 formatRelativeTime 给出）
function timeAgo(ts) {
  if (!ts) return '';
  return formatRelativeTime(new Date(ts).getTime(), { style: 'short' });
}

const ROW_MIN_HEIGHT = 56;   // 手指点得准的行高
// 会话多时只排版、绘制屏幕附近的行；滚出屏幕的行按记住的高度占位（没量过时按 64px），滚动条不跳。
// 写成行内样式：手机入口没有自己的样式表，为两条规则多一次请求不划算
const ROW_CONTAINMENT = { contentVisibility: 'auto', containIntrinsicBlockSize: 'auto 64px' };
const INDENT_PX = 14;        // 每层缩进。手机屏窄，比桌面版小一档，免得深层会话只剩一条缝
const ROOT_FOLDER_KEY = '__root__';

const FolderRow = memo(function FolderRow({ node, total, permission, question, done, working, idle, depth, collapsed, onToggle, onMenu, onLaunch, T }) {
  const t = useT();
  // 搜索里点了这个文件夹：定位过来后亮一下
  const revealed = useContext(RevealContext) === node.id;
  return (
    <div
      onClick={() => onToggle(node.id)}
      aria-label={t('mobile.folderAria', { name: node.name })}
      data-folder-id={node.id}
      data-revealed={revealed || undefined}
      style={{
        display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: '8px',
        minHeight: 52, padding: `4px 4px 4px ${12 + depth * INDENT_PX}px`,
        borderBottom: `1px solid ${T.border}`,
        background: revealed ? T.accentDim : T.bgCard, transition: 'background 0.4s',
      }}
    >
      {/* 折叠箭头。整行都能点，箭头只是指示 —— 手机上别做只有 20px 宽的点击目标 */}
      <Icon name="chevron-right" size={14} style={{
        color: T.textMuted, transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.12s',
      }} />
      <Icon name={collapsed ? 'folder' : 'folder-open'} size={18} style={{ color: T.textSecondary }} />
      <button type="button" aria-expanded={!collapsed} aria-label={t('mobile.folderAria', { name: node.name })} style={{
        flex: 1, minWidth: 0, height: 44, padding: 0, border: 0, background: 'none', textAlign: 'left',
        color: T.textPrimary, fontSize: T.fontBody, fontWeight: 600, fontFamily: T.fontSans,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>{node.name}</button>
      <TodoBadge panel={node.panel} />
      <button type="button" aria-label={t('sessions.launchInFolderButton')} title={t('sessions.launchInFolderButton')}
        onClick={e => { e.stopPropagation(); onLaunch(node.id); }}
        style={{ minWidth: 44, minHeight: 44, flexShrink: 0, background: 'none', border: 'none', color: T.accent, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><Icon name="plus" size={20} /></button>
      <FolderStatus counts={{ permission, question, done, working, idle }} />
      <span title={t('sessions.groupSessions', { count: total })} style={{ color: T.textMuted, fontSize: 12, flexShrink: 0 }}><Icon name="terminal" size={13} /> {total}</span>
      <button
        type="button"
        aria-label={t('mobile.folderActionsAria', { name: node.name })}
        onClick={(e) => { e.stopPropagation(); onMenu(node, total); }}
        style={{
          minWidth: 44, minHeight: 44, flexShrink: 0,
          background: 'none', border: 'none', color: T.textMuted,
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        }}
      ><Icon name="more" size={20} /></button>
    </div>
  );
});

// machineLabel：置顶组、项目文件夹里的行要标出会话在哪台开发机上（里面混着几台机器的会话）
// migrationBadge：迁移状态（只读，手机上不发起迁移）
const SessionRow = memo(function SessionRow({ session, machineId, machineLabel, depth, inFolder = false, age, isOpen, isActive, onOpen, onCloseTab, onMenu, msgBadge, onViewMessages, migrationBadge, T }) {
  const t = useT();
  const phase = effectiveSessionPhase(session);
  const name = getRunningSessionTitle(session);
  const detail = getRunningSessionDetail(session);
  return (
    <div className="mobile-session-row"
      onClick={() => onOpen(machineId, session.sessionId, getRunningSessionCommand(session), session.cwd)}
      style={{
        display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center',
        minHeight: ROW_MIN_HEIGHT, padding: `3px 4px 7px ${12 + depth * INDENT_PX}px`,
        borderBottom: `1px solid ${T.border}`,
        background: isActive ? T.accentDim : (isOpen ? T.bgCard : 'transparent'),
        borderLeft: `3px solid ${isActive ? T.accent : 'transparent'}`,
        ...ROW_CONTAINMENT,
      }}>
      <button type="button" aria-label={name} title={name} style={{
        display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, minHeight: 44, border: 0, padding: 0,
        textAlign: 'left', background: 'none', color: T.textPrimary, font: 'inherit', fontWeight: 600,
      }}>
        <SessionLight phase={phase} />
        <span className="sess-name" style={{ minWidth: 0 }}><SessionName name={name} /></span>
        {session.folderPinned && inFolder && (
          <span role="img" title={t('sessions.pinnedInFolder')} aria-label={t('sessions.pinnedInFolder')} data-folder-pinned
            style={{ color: T.textMuted, flexShrink: 0, display: 'inline-flex' }}><Icon name="pin" size={12} /></span>
        )}
      </button>
      <div style={{ display: 'flex' }}>
      {isOpen && (
        <button
          type="button"
          title={t('mobile.closeTabKeepProcess')}
          aria-label={t('mobile.closeTab')}
          onClick={(e) => { e.stopPropagation(); onCloseTab(machineId, session.sessionId); }}
          style={{
            minWidth: 44, minHeight: 44, flexShrink: 0,
            background: 'none', border: 'none', color: T.textMuted,
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          }}
        ><Icon name="close" size={17} /></button>
      )}
      {/* 「停止会话」挪进了这个面板：它会杀掉里面跑的进程，不该在手指常扫过的行尾
          放一个一碰就中的按钮。「移动到文件夹」也在这里。 */}
      <button
        type="button"
        aria-label={t('mobile.sessionActionsAria')}
        onClick={(e) => { e.stopPropagation(); onMenu(session); }}
        style={{
          minWidth: 44, minHeight: 44, flexShrink: 0,
          background: 'none', border: 'none', color: T.textMuted,
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        }}
      ><Icon name="more" size={20} /></button>
      </div>
      <div className="mobile-sess-meta" style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center',
        gap: '3px 8px', flexWrap: 'wrap', minWidth: 0, fontSize: 12, color: T.textSecondary }}>
        {session.stopping && <span className="sess-stopping" role="status" style={{ color: T.danger }}>{t('sessions.stopping')}</span>}
        {phase !== 'idle' && <span>{sessionLightTitle(phase)}</span>}
        {isOpen && <span style={{ color: isActive ? T.accent : T.textSecondary }}>{t(isActive ? 'sessions.selected' : 'sessions.opened')}</span>}
        {session.sharedBy && <span style={{ color: T.accent }}>{t('mobile.sharedTag')}</span>}
        <ShowBadge session={session} />
        <SessionMessageBadge badge={msgBadge} size="md" onOpen={() => onViewMessages(machineId, session.sessionId)} />
        <MigrationBadge badge={migrationBadge} size="md" />
        {machineLabel && <span title={t('mobile.machineTitle', { machineId })}>{machineLabel}</span>}
        <SessionHarnessBadge session={session} />
        {session.autoSpawned && <span style={{ color: T.accent }}>{t('tasks.autoWorker')}</span>}
        <SessionGitChip session={session} size="md" />
        <span title={detail} dir="rtl" style={{ flex: '1 1 8ch', minWidth: 0, textAlign: 'left', color: T.textMuted,
          fontFamily: T.fontMono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <bdi>{detail}</bdi>
        </span>
        <span style={{ color: T.textMuted }}>{age}</span>
      </div>
    </div>
  );
});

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
    return [...siblings.map(s => ({ key: sessionKey(s.machineId, s.sessionId), label: t('sessions.beforeItem', { name: `${shortMachineId(s.machineId)} / ${getRunningSessionTitle(s)}` }),
      onSelect: () => moveBeside(sheet.session, s, false) })),
      { key: 'end', label: t('sessions.atEnd'), onSelect: () => {
        if (siblings.length) moveBeside(sheet.session, siblings[siblings.length - 1], true);
        else { onMoveSession(sheet.session.machineId, sheet.session.sessionId, destination); close(); }
      } }];
  }

  return { sessionOrderItems, folderOrderItems, positionItems };
}

// 新建会话面板：默认归到当前选中会话所在的文件夹（可以取消勾选），与桌面的新建会话对话框一致。只决定归类、不改目录。
function NewSessionWithFolder({ defaultFolder, onCreate, ...panel }) {
  const { fileInto, setFileInto, target } = useDefaultFolderChoice(defaultFolder);
  return <>
    {defaultFolder && <div style={{ padding: '8px 12px 0' }}>
      <DefaultFolderOption folder={defaultFolder} checked={fileInto} onChange={setFileInto} />
    </div>}
    <NewSessionPanel {...panel} onCreate={(mid, cwd, command) => (target ? onCreate(mid, cwd, command, target) : onCreate(mid, cwd, command))} />
  </>;
}

export default function MobileSessionList({
  token, isAdmin, selfUsername,
  machines, machineLoad,
  // 还没收到第一份开发机列表（首屏握手中）：显示「连接中」而不是空态
  loading = false,
  sessions, openSessionKeys, activeSessionKey,
  // 置顶的会话（来自所有开发机，已按置顶先后排好）；sessions 里不含它们
  pinnedSessions = [], onPinSession, onNeedsYouHidden,
  onOpen, onCloseTab, onStop, onCreate, onRenameSession,
  // 项目文件夹：folders 是登录用户自己的整棵树（null = relay 不支持，没有文件夹这一段）；
  // folderSessions 是归进了文件夹的会话，来自所有开发机；sessions 里不含它们
  folders = null, folderSessions = [],
  onMoveSession, onPinInFolder, onCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, onPinFolder,
  // 会话间消息：relay 不支持时都不给（没有徽标、⋯ 里没有「消息」）
  messageBadges, onViewMessages, onViewAllMessages, unreadMessages = 0,
  // 跨机迁移状态（只读）：relay 不支持时不给
  migrationBadges,
  rebalance,
  // 任务看板（与桌面右键同两项）：{ isWorker, onToggleWorker, onAssignTask }；relay 不支持任务时不给
  taskActions,
  // ⋯ 里的「项目文档」：打开这个会话所在项目的核心文档（docs/project-docs.md）
  onViewDocs, onRecentShow,
}) {
  const T = useTheme();
  const t = useT();
  const confirm = useConfirm();
  const [creating, setCreating] = useState(false);
  const allSessions = useMemo(() => [...pinnedSessions, ...folderSessions, ...sessions], [sessions, pinnedSessions, folderSessions]);
  useSessionAgeClock(allSessions);
  const [query, setQuery] = useState('');
  const searching = Boolean(query.trim());
  const [showLoad, setShowLoad] = useState(false);
  const { panelHistories, projectId, initialDocumentId, initialUrl, setProjectId } = useFeishuProjectSelection();
  const project = folders && folders.find(f => f.id === projectId && f.panel);
  const [launchFolder, setLaunchFolder] = useState(null);
  // 一个底部面板一次只开一个：{ kind, ... }
  const [sheet, setSheet] = useState(null);
  const collapse = useFolderCollapse(PROJECT_FOLDERS_SCOPE);
  const { isCollapsed, toggle, storageFailed } = collapse;
  const [pinnedCollapsed, setPinnedCollapsed, pinStorageFailed] = useStoredCollapse('pinnedCollapsed');
  const scrollerRef = useRef(null);
  // 搜索结果里点文件夹：回到树、展开它和上级（在置顶区就展开置顶区）、滚过去亮一下（与桌面侧栏同一套）
  const { revealed, reveal } = useFolderReveal({
    folders, collapse, showPinned: () => setPinnedCollapsed(false), clearSearch: () => setQuery(''), searching, scrollerRef,
  });
  const foldersAvailable = folders !== null;

  // 项目文件夹的树：所有开发机上归了类的会话都在里面
  const { rootFolders, pinnedFolders } = useMemo(
    () => splitPinnedFolders(buildSessionTree(folders || [], folderSessions).rootFolders, folders || [], pinnedSessions),
    [folders, folderSessions, pinnedSessions]
  );

  const attention = useMemo(() => needsYouSessions(allSessions, selfUsername), [allSessions, selfUsername]);
  const pinnedContents = [...sessionsInFolders(pinnedFolders), ...pinnedSessions];
  const folderPaths = useMemo(() => flattenFolderPaths(folders || []), [folders]);

  const sortedSessions = useMemo(() => [...sessions].sort(compareSessionActivity), [sessions]);
  const ownerSections = useMemo(() => groupRunningByOwner(sortedSessions, selfUsername), [sortedSessions, selfUsername]);

  const close = () => setSheet(null);

  // ── 会话行的 ⋯ ──
  const openSessionMenu = useCallback(session => {
    setSheet({ kind: 'session', session });
  }, []);
  const openFolderMenu = useCallback((node, total) => setSheet({ kind: 'folder', node, total }), []);
  const openRow = useCommittedCallback(onOpen);
  const closeRowTab = useCommittedCallback(onCloseTab);
  const viewRowMessages = useCommittedCallback(onViewMessages);

  function sessionMenuItems(session) {
    const pinned = isPinned(session);
    const items = [{
      key: 'pin',
      label: pinned ? t('mobile.unpin') : t('mobile.pin'),
      icon: pinned ? 'pin-off' : 'pin',
      hint: pinned ? t('mobile.unpinHint') : t('mobile.pinHint'),
      onSelect: () => { close(); onPinSession(session.machineId, session.sessionId, !pinned); },
    }, {
      key: 'needs-you',
      label: t(session.hideFromNeedsYou ? 'sessions.menuShowNeedsYou' : 'sessions.menuHideNeedsYou'),
      icon: session.hideFromNeedsYou ? 'arrow-up' : 'arrow-down',
      onSelect: () => { close(); onNeedsYouHidden(session.machineId, session.sessionId, !session.hideFromNeedsYou); },
    }, ...(foldersAvailable && folders.some(f => f.id === session.folderId) ? [{
      // 文件夹内置顶：每个文件夹一个，置顶这个会把原来的换下来
      key: 'pin-in-folder',
      label: t(session.folderPinned ? 'sessions.menuUnpinInFolder' : 'sessions.menuPinInFolder'),
      icon: session.folderPinned ? 'pin-off' : 'pin',
      onSelect: () => { close(); onPinInFolder(session.machineId, session.sessionId, !session.folderPinned); },
    }] : []), {
      key: 'rename',
      label: t('common.rename'),
      icon: 'pencil',
      onSelect: () => setSheet({ kind: 'rename-session', session }),
    }, ...conversationMenuItems(session).map(item => ({
      // 与桌面右键菜单同一项：复制 agent 的对话 ID（手动 resume 用），对不上对话 ID 时是窗口编号
      key: 'copy-conversation-id', label: item.label, icon: item.icon, onSelect: () => { item.onClick(); close(); },
    }))];
    // 文件夹是自己的、不分机器：哪台开发机上的会话、在不在置顶组里，都能直接挪
    if (foldersAvailable) {
      items.push(...sessionOrderItems(session));
      items.push({
        key: 'move',
        label: t('mobile.moveToFolderEllipsis'),
        icon: 'folder',
        hint: folderPaths.find(f => f.id === session.folderId)?.label || t('sessions.unfiled'),
        onSelect: () => setSheet({ kind: 'move-session', session }),
      });
    }
    if (session.canShare) {
      items.unshift({ key: 'share', label: t('mobile.shareWindow'), icon: 'share', onSelect: () => setSheet({ kind: 'share', session }) });
    }
    // 改会话主人：只有管理员有
    if (isAdmin) items.push({ key: 'transfer', label: t('sessions.menuTransfer'), icon: 'user', onSelect: () => setSheet({ kind: 'transfer', session }) });
    if (onViewMessages) {
      const unread = messageBadges?.get(sessionKey(session.machineId, session.sessionId))?.unread || 0;
      items.unshift({
        key: 'messages',
        label: t('mobile.messages'),
        icon: 'mail',
        hint: unread ? t('mobile.unreadCount', { count: unread }) : t('mobile.messagesHint'),
        onSelect: () => { close(); onViewMessages(session.machineId, session.sessionId); },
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
    if (taskActions) {
      const on = taskActions.isWorker(session.machineId, session.sessionId);
      items.push({
        key: 'assign-task',
        label: t('mobile.assignTask'),
        icon: 'clipboard',
        hint: t('mobile.assignTaskHint'),
        onSelect: () => { close(); taskActions.onAssignTask(session.machineId, session.sessionId); },
      }, {
        key: 'task-worker',
        label: t('mobile.worker'),
        icon: 'inbox',
        hint: on ? t('mobile.workerOnHint') : t('mobile.workerOffHint'),
        checked: on,
        onSelect: () => { close(); taskActions.onToggleWorker(session.machineId, session.sessionId, !on); },
      });
    }
    if (openSessionKeys.has(sessionKey(session.machineId, session.sessionId))) {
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
    return items;
  }

  // ── 文件夹行的 ⋯ ──
  function folderMenuItems(node) {
    return [
      ...(node.panel ? [{ key: 'project', label: t('project.title'), icon: 'folder-open', onSelect: () => { close(); setProjectId(node.id); } }] : []),
      { key: 'pin', label: t(node.pinnedOrder === undefined ? 'sessions.pinFolder' : 'sessions.unpinFolder'), icon: 'pin', onSelect: () => { onPinFolder(node.id, node.pinnedOrder === undefined); close(); } },
      ...folderOrderItems(node),
      { key: 'launch', label: t('sessions.launchInFolder'), icon: 'plus', onSelect: () => { close(); setLaunchFolder(node.id); } },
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
        label: t('mobile.deleteFolder'),
        icon: 'trash',
        hint: t('mobile.deleteFolderHint'),
        danger: true,
        onSelect: () => {
          close();
          // 删除不丢会话（服务端把子文件夹和会话提到上一层），但树结构变了要确认一下
          confirm({
            title: t('mobile.deleteFolder'), message: t('sessions.deleteFolderConfirm', { name: node.name }),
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
      if (excludeId && (f.id === excludeId || isDescendant(folders || [], f.id, excludeId))) continue;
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
    folders, sessions: [...folderSessions, ...pinnedSessions], onMoveSession, onMoveFolder, onPinFolder, close, t,
  });

  function pickTarget(folderId) {
    if (sheet.kind === 'move-session' && folderId === null) {
      onMoveSession(sheet.session.machineId, sheet.session.sessionId, null); close(); return;
    }
    setSheet({ ...sheet, kind: 'position', moving: sheet.kind, destination: folderId });
  }

  // ── 递归渲染一层 ──
  // 文件夹里的会话来自不同开发机，每行标出机器短名
  function renderFolder(node, depth) {
    const collapsed = isCollapsed(node.id);
    const rows = [
      <FolderRow
        key={`f:${node.id}`}
        node={node.folder} total={node.total} {...node.counts} depth={depth} collapsed={collapsed}
        onToggle={toggle}
        onLaunch={setLaunchFolder}
        onMenu={openFolderMenu}
        T={T}
      />,
    ];
    if (collapsed) return rows;
    for (const child of node.children) rows.push(...renderFolder(child, depth + 1));
    for (const s of node.sessions) rows.push(renderSession(s, depth + 1, shortMachineId(s.machineId), true));
    if (node.children.length === 0 && node.sessions.length === 0) {
      rows.push(
        <div key={`e:${node.id}`} style={{
          padding: `8px 12px 8px ${12 + (depth + 1) * INDENT_PX}px`,
          color: T.textMuted, fontSize: 12,
          borderBottom: `1px solid ${T.border}`,
        }}>{t('mobile.emptyFolder')}</div>
      );
    }
    return rows;
  }

  function renderSession(s, depth, machineLabel, inFolder = false) {
    const key = sessionKey(s.machineId, s.sessionId);
    return (
      <SessionRow
        key={key}
        session={s}
        machineId={s.machineId}
        machineLabel={machineLabel}
        depth={depth}
        inFolder={inFolder}
        age={timeAgo(s.mtime)}
        isOpen={openSessionKeys.has(key)}
        isActive={activeSessionKey === key}
        onViewMessages={viewRowMessages}
        msgBadge={messageBadges?.get(key)}
        migrationBadge={migrationBadges?.get(key)}
        onOpen={openRow}
        onCloseTab={closeRowTab}
        onMenu={openSessionMenu}
        T={T}
      />
    );
  }

  const headerBtn = (extra = {}) => ({
    minWidth: 44, minHeight: 44, padding: '4px 8px', borderRadius: T.radiusMd,
    border: 'none',
    background: 'transparent',
    color: T.textSecondary,
    fontSize: T.fontBody, fontWeight: 600, fontFamily: T.fontSans,
    whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '4px',
    ...extra,
  });

  const found = searching ? searchSessionsAndFolders(folders, allSessions, query) : null;
  const folderHits = found ? found.folderHits : [];
  const matches = found ? found.sessions : null;
  return (
    <div className="mobile-session-list" style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: T.bgPanel }}>


      <div style={{
        display: 'flex', alignItems: 'center', gap: '6px',
        padding: '8px 12px', borderBottom: `1px solid ${T.border}`, flexShrink: 0,
      }}>
        <span style={{
          flex: 1, minWidth: 0, fontSize: 12, fontWeight: 600, color: T.textMuted,
          whiteSpace: 'nowrap',
        }}>{t('mobile.sessionsHeader', { count: allSessions.length })}</span>
        {onViewAllMessages && <button
          type="button" onClick={onViewAllMessages} title={t('mobile.sessionMessages')}
          aria-label={unreadMessages ? t('mobile.messagesUnread', { count: unreadMessages }) : t('mobile.messages')}
          style={headerBtn({ position: 'relative' })}
        >
          <Icon name="mail" size={15} />
          {unreadMessages > 0 && <span style={{
            position: 'absolute', top: '-4px', right: '-4px', padding: '0 3px',
            borderRadius: T.radiusPill, background: T.accentFill, color: T.onAccent,
            fontSize: 12, lineHeight: '14px',
          }}>{unreadMessages > 99 ? '99+' : unreadMessages}</span>}
        </button>}
        {machineLoad?.available && <button aria-label={t('settings.tabLoad')} onClick={() => setShowLoad(v => !v)} style={headerBtn()}><Icon name="monitor" size={15} /></button>}
        {foldersAvailable && (
          <button
            type="button"
            aria-label={t('sessions.newFolder')} title={t('sessions.newFolder')}
            onClick={() => setSheet({ kind: 'create-folder', parentId: null })}
            style={headerBtn()}
          ><Icon name="folder-plus" size={15} /></button>
        )}
        <button
          type="button"
          onClick={() => setCreating(v => !v)}
          disabled={machines.length === 0}
          aria-expanded={creating}
          style={headerBtn({ color: T.accent, background: T.accentDim })}
        ><Icon name={creating ? 'chevron-up' : 'plus'} size={15} />{creating ? t('mobile.collapseNewSession') : t('mobile.newSessionButton')}</button>
      </div>

      {(storageFailed || pinStorageFailed) && <p role="alert">{t('dashboard.machinePreferenceFailed')}</p>}
      <div style={{ padding: '8px 12px', flexShrink: 0 }}>
        <SessionSearch query={query} onChange={setQuery} />
      </div>
      <div ref={scrollerRef} style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', paddingBottom: 'var(--safe-bottom)' }}>
      <RevealContext.Provider value={revealed}>

      {showLoad && <div aria-label={t('settings.tabLoad')} style={{ padding: 12 }}>
        {rebalance}
        {machines.map(m => <MachineLoadRow key={m.machineId} machineId={m.machineId} entry={machineLoad.byMachine[m.machineId]} />)}
      </div>}
      {creating && (
        <NewSessionWithFolder
          machines={machines}
          sessions={[...sessions, ...pinnedSessions, ...folderSessions]}
          defaultFolder={launchDefaultFolder(folders, allSessions.find(s => sessionKey(s.machineId, s.sessionId) === activeSessionKey))}
          onCancel={() => setCreating(false)}
          onCreate={onCreate}
          T={T}
        />
      )}

      {matches ? <>
        {folderHits.length > 0 && <FolderSearchResults hits={folderHits} onReveal={reveal} touch />}
        {folderHits.length > 0 && matches.length > 0 && <SearchHeading>{t('sessions.searchSessionResults')}</SearchHeading>}
        {matches.map(s => renderSession(s, 0, shortMachineId(s.machineId)))}
        {matches.length === 0 && folderHits.length === 0 && <p role="status" style={{ textAlign: 'center', color: T.textSecondary }}>{t('sessions.noMatches')}</p>}
      </> : <>
        <NeedsYou count={attention.length}>
          {attention.map(s => renderSession(s, 0, shortMachineId(s.machineId)))}
        </NeedsYou>
        {allSessions.length === 0 && (loading ? <SessionsLoading /> : <EmptySessions token={token} isAdmin={isAdmin} hasMachines={machines.length > 0} />)}
        {(pinnedSessions.length > 0 || pinnedFolders.length > 0) && (
          <>
            <button
              type="button"
              aria-label={pinnedCollapsed ? t('mobile.expandPinned') : t('mobile.collapsePinned')}
              aria-expanded={!pinnedCollapsed}
              onClick={() => setPinnedCollapsed(!pinnedCollapsed)}
              style={{
                display: 'flex', alignItems: 'center', gap: '4px 8px', flexWrap: 'wrap', width: '100%',
                minHeight: '46px', padding: '8px 12px 8px 10px', textAlign: 'left',
                background: T.bgCard, border: 'none', borderBottom: `1px solid ${T.border}`,
                color: T.textPrimary, fontSize: '0.85rem', fontWeight: 600, fontFamily: T.fontSans,
              }}
            >
              <Icon name="chevron-right" size={14} style={{
                color: T.textMuted, transform: pinnedCollapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.12s',
              }} />
              <Icon name="pin" size={18} style={{ color: T.textSecondary }} />
              <span style={{ flex: 1, minWidth: 0 }}>{t('mobile.pinnedSection')}</span>
              <span style={{ color: T.textMuted, fontSize: 12 }}>{t('sessions.groupSessions', { count: pinnedContents.length })}</span>
              <FolderStatus counts={countSessionPhases(pinnedContents)} />
            </button>
            {!pinnedCollapsed && pinnedFolders.flatMap(node => renderFolder(node, 1))}
            {!pinnedCollapsed && pinnedSessions.map(s => renderSession(s, 1, shortMachineId(s.machineId)))}
          </>
        )}
        {foldersAvailable && (
          <>
            {rootFolders.flatMap(node => renderFolder(node, 0))}
            {folders.length === 0 && allSessions.length > 0 && <div className="project-empty" style={{ padding: '8px 12px', color: T.textMuted, fontSize: '0.75rem' }}>
              {t('sessions.projectsEmpty')}
              <button type="button" onClick={() => setSheet({ kind: 'create-folder', parentId: null })} style={headerBtn({ marginLeft: '6px' })}>
                {t('sessions.newFolder')}
              </button>
            </div>}
            {/* 未归类会话也显示所有开发机，每行标出机器短名 */}
            {sessions.length > 0 && <div className="machine-section" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5,
              padding: '6px 12px', borderBottom: `1px solid ${T.border}`,
              color: T.textMuted, fontSize: 12, fontFamily: T.fontSans,
            }}>{t('sessions.unfiled')}<FolderStatus counts={countSessionPhases(sessions)} /></div>}
          </>
        )}
        {ownerSections ? ownerSections.flatMap(sec => [
          <div key={`o:${sec.owner}`} style={{
            display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px',
            padding: '8px 12px', background: T.bgCard,
            borderBottom: `1px solid ${T.border}`,
            color: sec.owner === UNOWNED_OWNER_KEY ? T.warning : T.textPrimary,
            fontSize: '0.78rem', fontWeight: 700, fontFamily: T.fontSans,
          }}>
            <Icon name="user" size={15} />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {sec.owner === UNOWNED_OWNER_KEY ? t('mobile.unowned') : sec.owner === selfUsername ? t('mobile.ownerSelf', { owner: sec.owner }) : sec.owner}
            </span>
            <span style={{ fontSize: 12, fontWeight: 400, color: T.textMuted }}>{t('sessions.groupSessions', { count: sec.sessions.length })}</span>
            <FolderStatus counts={countSessionPhases(sec.sessions)} />
          </div>,
          ...sec.sessions.map(s => renderSession(s, 0, shortMachineId(s.machineId))),
        ]) : sortedSessions.map(s => renderSession(s, 0, shortMachineId(s.machineId)))}
      </>}
      </RevealContext.Provider>
      </div>

      {/* 列表画在抽屉里时，抽屉自己是一层（z-index 46），里面的 z-index 再大也在额度条下面：整页的东西挂到 body 上 */}
      {sheet?.kind === 'share' && createPortal(<LazyPanel overlayZIndex={DIALOG_LAYER}><SessionSharing token={token} session={sheet.session} onClose={close} /></LazyPanel>, document.body)}
      {sheet?.kind === 'transfer' && createPortal(<LazyPanel overlayZIndex={DIALOG_LAYER}><SessionTransfer token={token} session={sheet.session} onClose={close} /></LazyPanel>, document.body)}
      {sheet?.kind === 'session' && (
        <MobileActionSheet
          title={getRunningSessionTitle(sheet.session)}
          subtitle={sheet.session.cwd}
          items={sessionMenuItems(sheet.session)}
          onClose={close}
        />
      )}
      {sheet?.kind === 'position' && <MobileActionSheet title={t('sessions.choosePosition')} items={positionItems(sheet)} onClose={close} />}
      {sheet?.kind === 'move-session' && (
        <MobileActionSheet
          title={t('mobile.moveToFolder')}
          subtitle={getRunningSessionTitle(sheet.session)}
          items={targetItems({ currentId: sheet.session.folderId, rootLabel: t('mobile.leaveFolder') })}
          onClose={close}
        />
      )}
      {project && createPortal(<div data-project-page style={{
        color: T.textPrimary, fontFamily: T.fontSans,
        position: 'fixed', inset: 0, zIndex: PAGE_LAYER, display: 'flex', height: 'var(--app-height, 100dvh)',
        padding: SAFE_AREA_PADDING, background: T.bgBase,
      }}>
        <LazyPanel>
          <FolderProjectPanel key={project.id} panelHistories={panelHistories} initialDocumentId={initialDocumentId} initialUrl={initialUrl} folder={project} token={token} mobile onLaunch={() => setLaunchFolder(project.id)} onClose={() => setProjectId(null)} />
        </LazyPanel>
      </div>, document.body)}
      {launchFolder && createPortal(<FolderLaunch folderId={launchFolder} machines={machines} sessions={[...folderSessions, ...pinnedSessions]} onClose={() => setLaunchFolder(null)} onLaunch={(mid, cwd, command, fid) => onCreate(mid, cwd, command, fid)} />, document.body)}
      {sheet?.kind === 'folder' && (
        <MobileActionSheet
          title={sheet.node.name}
          subtitle={t('mobile.folderSessionCount', { count: sheet.total })}
          items={folderMenuItems(sheet.node)}
          onClose={close}
        />
      )}
      {sheet?.kind === 'move-folder' && (
        <MobileActionSheet
          title={t('mobile.moveFolderTo')}
          subtitle={sheet.node.name}
          items={targetItems({ currentId: sheet.node.parentId, excludeId: sheet.node.id, rootLabel: t('mobile.topLevel') })}
          onClose={close}
        />
      )}
      {sheet?.kind === 'create-folder' && (
        <MobilePromptSheet
          title={t('mobile.newFolder')}
          subtitle={sheet.parentName ? t('mobile.createInside', { name: sheet.parentName }) : t('mobile.createAtTop')}
          placeholder={t('mobile.folderName')}
          confirmLabel={t('mobile.createConfirm')}
          onConfirm={(name) => { if (onCreateFolder(name, sheet.parentId)) close(); }}
          onClose={close}
        />
      )}
      {sheet?.kind === 'rename-session' && (
        <MobilePromptSheet
          title={t('mobile.renameSession')}
          // 说清楚改的是什么：这不是给列表加个别名，是真去改开发机上的会话名，
          // 名字里的 . : 空格会被换成 -，撞名会被开发机拒掉（错误走上面那条行内提示）。
          subtitle={t('mobile.sessionIdLabel', { name: sheet.session.sessionId })}
          initial={getRunningSessionTitle(sheet.session)}
          placeholder={t('mobile.sessionName')}
          onConfirm={(name) => { if (onRenameSession(sheet.session.machineId, sheet.session.sessionId, name)) close(); }}
          onClose={close}
        />
      )}
      {sheet?.kind === 'rename-folder' && (
        <MobilePromptSheet
          title={t('mobile.renameFolder')}
          initial={sheet.node.name}
          placeholder={t('mobile.folderName')}
          onConfirm={(name) => { if (onRenameFolder(sheet.node.id, name)) close(); }}
          onClose={close}
        />
      )}
    </div>
  );
}
