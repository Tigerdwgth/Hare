import SessionHarnessBadge from './SessionHarnessBadge';
import SessionSearch from './SessionSearch';
import { handleSearchKey } from './session-shortcuts';
import { useMediaQuery } from './useMediaQuery';
import { searchSessionsAndFolders } from './session-search';
import { TodoBadge } from './TodoBadge';
import { createContext, memo, useCallback, useContext, useLayoutEffect, useMemo, useState, useRef, useEffect, useId } from 'react';
import { createPortal } from 'react-dom';
import { useCommittedCallback } from './useCommittedCallback';
import { DndContext, useDraggable, useDroppable, MouseSensor, TouchSensor, useSensor, useSensors } from '@dnd-kit/core';
import { useTheme } from './theme';
import { sessionLightTitle } from './session-light';
import { SessionLight, SessionName, NeedsYou, EmptySessions, SessionsLoading } from './SessionListParts';
import { effectiveSessionPhase } from './pixel-office/sessionPhase';
import { FolderStatus } from './FolderStatus';
import { createOffscreenTracker } from './offscreen-tracker';
import { buildProjectTree, splitPinnedFolders, sessionsInFolders, countSessionPhases, needsYouSessions, flattenFolderPaths, isDescendant, resolveDrop, projectCollision, placementAt, dropHint, groupRunningByOwner, UNOWNED_OWNER_KEY } from './folder-tree';
import useFolderCollapse, { PROJECT_FOLDERS_SCOPE } from './useFolderCollapse';
import useStoredCollapse from './useStoredCollapse';
import FolderSearchResults, { SearchHeading } from './FolderSearchResults';
import { RevealContext, useFolderReveal } from './folder-reveal';
import { useSessionAgeClock } from './useSessionAgeClock';
import { splitPinned, isPinned } from './session-pins';
import ContextMenu from './ContextMenu';
import { useConfirm } from './useConfirm';
import ErrorText from './ErrorText';
import { DIALOG_LAYER } from './layers';
import { conversationMenuItems } from './session-conversation.js';
import { lazyPanel } from './lazy-chunk';
import { LazyPanel } from './LazyPanel';
import { MOUSE_DRAG_ACTIVATION, TOUCH_DRAG_ACTIVATION, DRAGGABLE_TOUCH_ACTION } from './dnd-activation';
import {
  getSessionGitLabel,
  getRunningSessionCommand,
  getRunningSessionDetail,
  getRunningSessionTitle,
  stripSessionPrefix,
  canStopSession,
  compareSessionActivity,
  timeAgo,
} from './session-list-utils';
// 机器名显示用短名、完整名放 title（共用模块，开发机面板/机器下拉同一份）
import { shortMachineId } from './machine-name';
import { sessionKey, isSameSession } from './session-key';
import SessionMessageBadge from './SessionMessageBadge';
import { ShowBadge } from './docs/ShowIndicators';
import MigrationBadge from './MigrationBadge';
import SessionGitChip from './SessionGitChip';
import { canMigrate, isOpenMigration } from './migrations';
import { useT } from './i18n/react';
import { Icon } from './icons';
// 组件外的菜单项构造函数在调用那一刻取词（调用它们的分组组件都经 useT 订阅了语言）
import { t as tNow } from './i18n';

const mouseOptions = { activationConstraint: MOUSE_DRAG_ACTIVATION };
const touchOptions = { activationConstraint: TOUCH_DRAG_ACTIVATION };

// 任务看板（docs/agent-tasks.md 6.1）在会话右键菜单里的两项。relay 不支持任务时 onAssignTask 不给，一项都不出。
function taskMenuItems(callbacks, machineId, sessionId) {
  if (!callbacks.onAssignTask) return [];
  const on = callbacks.isTaskWorker(machineId, sessionId);
  return [
    { label: tNow('sessions.menuAssignTask'), icon: 'clipboard', onClick: () => callbacks.onAssignTask(machineId, sessionId) },
    { label: tNow('sessions.menuWorker'), icon: 'inbox', checked: on, onClick: () => callbacks.onToggleWorker(machineId, sessionId, !on) },
  ];
}

// agent 跨机迁移（docs/agent-tasks.md 6.1）在会话右键菜单里的一项。relay 不支持迁移时 onMigrate 不给，这一项不出。
// 这个会话有没结束的迁移 →「迁移中…」打开同一个对话框看进度；否则能迁（三家 agent、绑定了对话、自己的）才给「迁移到…」。
function migrateMenuItems(callbacks, session, machineId) {
  if (!callbacks.onMigrate) return [];
  const sid = session.sessionId;
  const open = callbacks.migrationFor(machineId, sid);
  if (isOpenMigration(open)) return [{ label: tNow('sessions.menuMigrating'), icon: 'truck', onClick: () => callbacks.onMigrate(machineId, sid, open.id) }];
  if (!canMigrate(session)) return [];
  return [{ label: tNow('sessions.menuMigrateTo'), icon: 'truck', onClick: () => callbacks.onMigrate(machineId, sid, null) }];
}

// 状态灯旁的任务号：这个会话正在做的任务（进行中、认领者是它）。点一下在看板上打开那个任务。
function SessionTaskBadge({ taskIds, onOpenTask, T }) {
  const t = useT();
  if (!taskIds?.length) return null;
  const [first, ...rest] = taskIds;
  return (
    <button type="button"
      className="sess-task-badge"
      title={t('sessions.taskBadgeTitle', { tasks: taskIds.join(t('common.listSeparator')) })}
      onClick={e => { e.stopPropagation(); onOpenTask?.(first); }}
      onMouseDown={e => e.stopPropagation()}
      style={{
        color: T.accent, background: T.bgCard, border: 0, borderRadius: T.radiusSm, padding: '0 4px',
        fontSize: T.fontCaption, fontFamily: T.fontMono, flexShrink: 0, whiteSpace: 'nowrap', cursor: 'pointer',
      }}
    >{first}{rest.length > 0 ? ` +${rest.length}` : ''}</button>
  );
}

const itemStyle = (T, selected) => ({
  padding: '0.35rem 0.6rem',
  cursor: 'pointer',
  borderRadius: T.radiusSm,
  fontSize: '0.78rem',
  background: selected ? T.accentDim : 'transparent',
  color: selected ? T.accent : T.textSecondary,
  borderLeft: `2px solid ${selected ? T.accent : 'transparent'}`,
  transition: 'background-color 0.12s, border-color 0.12s, color 0.12s, opacity 0.12s, box-shadow 0.12s',
  display: 'flex', alignItems: 'center', gap: '6px',
});

function activateRow(e) {
  if (e.target !== e.currentTarget && !e.target.matches('.sess-name, .folder-name')) return;
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
    e.preventDefault();
    const { left, bottom } = e.currentTarget.getBoundingClientRect();
    e.currentTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: left, clientY: bottom }));
  } else if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    e.currentTarget.click();
  }
}

// 去除 sessionId 中的工具前缀（cc-、codex- 等）
// （终端类型徽章已移除：它常与真实打开的进程不符，且行内已有红绿灯状态点）

// ── 会话 Tab：置顶组 + 跨开发机的项目文件夹 + 未归类列表；重命名 + 拖拽 ──

// inline 文本编辑（重命名会话/文件夹共用）。onSubmit / onBlur 的第二个参数是预填的文字：没改过就不该发改名。
function EditableText({ value, onSubmit, onCancel, onBlur = undefined, ariaLabel = undefined, T }) {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) { ref.current.focus(); ref.current.select(); } }, []);
  return (
    <input
      ref={ref}
      defaultValue={value}
      aria-label={ariaLabel}
      onClick={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { e.preventDefault(); onSubmit(e.currentTarget.value, e.currentTarget.defaultValue); }
        else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
      }}
      onBlur={e => (onBlur || onSubmit)(e.currentTarget.value, e.currentTarget.defaultValue)}
      style={{
        flex: 1, minWidth: 0, fontSize: '0.78rem',
        background: T.bgBase, color: T.textPrimary,
        border: `1px solid ${T.accent}`, borderRadius: '4px',
        padding: '1px 4px', fontFamily: T.fontSans,
      }}
    />
  );
}

// 会话右键菜单：置顶组、项目文件夹、未归类列表三处共用同一份，只是「置顶 / 取消置顶」随会话当前的状态换。
// 文件夹那几项在 relay 支持项目文件夹时才有（callbacks.folderPaths 为 null = 旧 relay）：
// 文件夹树是这个人自己的、不分机器，所以哪台开发机上的会话、在不在置顶组里，都能直接挪。
function sessionMenuItems(callbacks, session, machineId, onRename) {
  const sid = session.sessionId;
  const filed = Boolean(callbacks.folderPaths?.some(f => f.id === session.folderId));
  const items = [
    isPinned(session)
      ? { label: tNow('sessions.menuUnpin'), icon: 'pin-off', onClick: () => callbacks.onPinSession(machineId, sid, false) }
      : { label: tNow('sessions.menuPin'), icon: 'pin', onClick: () => callbacks.onPinSession(machineId, sid, true) },
    { label: tNow(session.hideFromNeedsYou ? 'sessions.menuShowNeedsYou' : 'sessions.menuHideNeedsYou'),
      icon: session.hideFromNeedsYou ? 'arrow-up' : 'arrow-down',
      onClick: () => callbacks.onNeedsYouHidden(machineId, sid, !session.hideFromNeedsYou) },
    // 文件夹内置顶：只有归在文件夹里的会话有；每个文件夹一个，置顶这个会把原来的换下来
    ...(filed ? [session.folderPinned
      ? { label: tNow('sessions.menuUnpinInFolder'), icon: 'pin-off', onClick: () => callbacks.onPinInFolder(machineId, sid, false) }
      : { label: tNow('sessions.menuPinInFolder'), icon: 'pin', onClick: () => callbacks.onPinInFolder(machineId, sid, true) }] : []),
    ...(callbacks.onViewMessages ? [{ label: tNow('sessions.menuViewMessages'), icon: 'mail', onClick: () => callbacks.onViewMessages(machineId, sid) }] : []),
    ...taskMenuItems(callbacks, machineId, sid),
    ...migrateMenuItems(callbacks, session, machineId),
    ...(session.canShare ? [{ label: tNow('sessions.menuShare'), icon: 'share', onClick: () => callbacks.onShare({ ...session, machineId }) }] : []),
    // 改会话主人：只有管理员有（onTransfer 只在管理员时给）
    ...(callbacks.onTransfer ? [{ label: tNow('sessions.menuTransfer'), icon: 'user', onClick: () => callbacks.onTransfer({ ...session, machineId }) }] : []),
    { label: tNow('sessions.menuRename'), icon: 'pencil', onClick: onRename },
    ...conversationMenuItems(session),
  ];
  if (!callbacks.folderPaths) return items;
  // 「移动到文件夹」是一层子菜单：按树的层级缩进、能搜索（搜出来显示完整路径）。文件夹一多，平铺在主菜单末尾就找不到了
  const folderItems = [
    ...(filed ? [{ label: tNow('sessions.menuUnfile'), icon: 'folder-out', onClick: () => callbacks.onMoveSession(machineId, sid, null) }] : []),
    ...moveToFolderItem(callbacks.folderPaths, session.folderId, id => callbacks.onMoveSession(machineId, sid, id)),
  ];
  return folderItems.length ? [...items, null, ...folderItems] : items;
}

/** 「移动到文件夹」子菜单，会话和文件夹的右键菜单共用。没有可选的文件夹时不出现。 */
function moveToFolderItem(folderPaths, currentId, onMove) {
  return folderPaths.length ? [{ label: tNow('sessions.menuMoveToFolder'), icon: 'folder', submenu: {
    searchPlaceholder: tNow('sessions.searchFolders'),
    emptyText: tNow('sessions.noFolderMatches'),
    // 当前所在的文件夹用勾代替文件夹图标
    items: folderPaths.map(f => ({
      label: f.name, searchText: f.label, indent: f.depth,
      icon: f.id === currentId ? 'check' : 'folder',
      onClick: () => onMove(f.id),
    })),
  } }] : [];
}

// 拖动途中的落点提示：{ id: 放置目标的 droppable id, placement: 'before'|'after'|'inside' }，没在拖或松手不会有动作时为 null。
// 由 RunningTab 在 onDragMove 里算好往下发，会话行画插入线、文件夹整块高亮或画插入线（见 folder-tree.js 的 dropHint）。
const DropHintContext = createContext(null);
/** 这一行此刻是不是拖动的落点：是就返回落点方位（前 / 后 / 放进去），不是返回 null。 */
function useDropHint(dropId) {
  const hint = useContext(DropHintContext);
  return hint?.id === dropId ? hint.placement : null;
}

/** 插入线：排到前面画在上沿，排到后面画在下沿。 */
function insertionLine(placement, T) {
  if (placement === 'before') return { boxShadow: `inset 0 2px 0 ${T.accent}` };
  if (placement === 'after') return { boxShadow: `inset 0 -2px 0 ${T.accent}` };
  return {};
}

// 单个运行中会话项（可拖拽、右键菜单、inline 重命名），复用原两行 DOM 结构
// isOpened：该会话是否已在浏览器中打开（machineId + sessionId 在 openTerminals 里）
// onClose：关闭已打开的 Tab（只关 tab 不杀进程），仅对已打开会话显示关闭按钮
// showMachine：行内标出会话在哪台开发机上 —— 所有会话行都标出机器短名。
// onUnpin marks a pinned row. Filing it also removes the pin so the destination is visible.
// filing：能不能拖去归类。relay 不支持项目文件夹（旧版本）时为假 —— 旧 relay 下发的 folderId 是开发机上的旧归类，
//   拖到未归类列表上就会发出 move_session(folderId:null)，旧 daemon 随即把磁盘上的旧归类删掉。
// msgBadge：会话间消息徽标（未读数 / ⇄ 等回复 / ⏸ 排队），见 SessionMessageBadge.jsx
// taskIds / onOpenTask：它正在做的任务号（看板，relay 不支持时不给）
// migrationBadge / onOpenMigration：迁移标记（迁移中 / 迁入中 / 迁移失败 / 已迁到…），点它打开迁移对话框；relay 不支持时不给
const SessionItem = memo(function SessionItem({ compact, touchUi = false, session, machineId, index, showMachine = false, inFolder = false, attention, depth, selected, age, isOpened, canStop, canClose, pinned, filing, openMenu, editing, setEditingKey, msgBadge, taskIds, migrationBadge, actions, T }) {
  const drag = useDraggable({
    id: `${attention ? 'attention' : (pinned ? 'pin' : 's')}:${machineId}:${session.sessionId}`,
    data: { kind: 'session', machineId, id: session.sessionId, folderId: session.folderId ?? null, index, pinned: isPinned(session) },
    disabled: !filing,
  });
  const dropId = `drop-${attention ? 'attention' : 's'}:${machineId}:${session.sessionId}`;
  const hinted = useDropHint(dropId);
  const drop = useDroppable({ id: dropId, disabled: !filing || attention || !!pinned || !session.folderId, data: { kind: 'session', machineId, id: session.sessionId, folderId: session.folderId, index } });
  const setRowRef = useCallback(el => {
    drag.setNodeRef(el);
    drop.setNodeRef(el);
  }, [drag.setNodeRef, drop.setNodeRef]);
  const t = useT();
  // 停止按钮只在指针悬停这一行、或键盘焦点在这一行里时露出来：常驻时它紧挨取消置顶 / 关闭，
  // 鼠标扫过去顺手一点就把进程杀了。别人共享进来的会话不给停止入口。
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  // 停止已发出、还没回话：按钮常显、禁用，元信息里写「停止中…」（usePendingSessionActions.ts）
  const stopping = session.stopping === true;
  // 触屏（没有悬停）：停止按钮常驻，另加一个「⋯」打开右键菜单 —— 长按已经留给拖拽归档了
  const showStop = touchUi || hovered || focused || stopping;
  const detail = getRunningSessionDetail(session) || stripSessionPrefix(session.sessionId);
  const phase = effectiveSessionPhase(session);
  const detailTitle = compact ? [detail, getSessionGitLabel(session)?.title].filter(Boolean).join(' · ') : detail;
  const badges = (
    <>
      <SessionTaskBadge taskIds={taskIds} onOpenTask={id => actions.current.onOpenTask(id)} T={T} />
      <ShowBadge session={session} />
      {session.autoSpawned && <span style={{ color: T.accent, fontSize: '0.66rem' }}>{t('tasks.autoWorker')}</span>}
      <MigrationBadge badge={migrationBadge} onClick={id => actions.current.onMigrate(machineId, session.sessionId, id)} />
      <SessionMessageBadge badge={msgBadge} onOpen={() => actions.current.onViewMessages(machineId, session.sessionId)} />
    </>
  );
  return (
    <div
      ref={setRowRef}
      {...drag.listeners}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}
      className="sess-item"
      data-session-key={sessionKey(machineId, session.sessionId)}
      data-drop-hint={hinted || undefined}
      onKeyDown={activateRow}
      onClick={() => { if (!editing) actions.current.onOpen(machineId, session.sessionId, getRunningSessionCommand(session), session.cwd); }}
      onContextMenu={(e) => { e.preventDefault(); openMenu(e, { type: 'session', session, machineId }); }}
      style={{
        ...itemStyle(T, selected),
        ...(isOpened && !selected ? { background: T.bgCard } : {}),
        flexDirection: 'column', alignItems: 'stretch', gap: '2px',
        padding: '0.4rem 0.6rem', paddingLeft: `${0.6 + depth * 0.85}rem`,
        opacity: drag.isDragging ? 0.4 : 1,
        touchAction: DRAGGABLE_TOUCH_ACTION,
        ...insertionLine(hinted, T),
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
        <SessionLight phase={phase} />
        {editing ? (
          <EditableText value={getRunningSessionTitle(session)} onSubmit={(v, prefilled) => { if (v.trim() !== prefilled) actions.current.onRenameSession(machineId, session.sessionId, v); setEditingKey(null); }} onCancel={() => setEditingKey(null)} T={T} />
        ) : (
          <button type="button" className="sess-name" title={getRunningSessionTitle(session)} style={{ background: 'none', padding: 0, border: 0, textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit', color: T.textPrimary, fontSize: '0.78rem', fontWeight: 500, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            <SessionName name={getRunningSessionTitle(session)} />
          </button>
        )}
        {session.folderPinned && inFolder && (
          <span role="img" title={t('sessions.pinnedInFolder')} aria-label={t('sessions.pinnedInFolder')} data-folder-pinned
            style={{ color: T.textMuted, flexShrink: 0, display: 'inline-flex', alignItems: 'center' }}><Icon name="pin" size={11} /></span>
        )}
        <span className="sess-time" style={{ color: T.textMuted, fontSize: '0.65rem', flexShrink: 0 }}>{age}</span>
        {touchUi && !editing && (
          <button
            type="button"
            className="sess-more"
            aria-haspopup="menu"
            aria-label={t('sessions.rowActions', { title: getRunningSessionTitle(session) })}
            title={t('sessions.rowActionsTitle')}
            onClick={e => {
              e.stopPropagation();
              const { left, bottom } = e.currentTarget.getBoundingClientRect();
              openMenu({ clientX: left, clientY: bottom }, { type: 'session', session, machineId });
            }}
            onPointerDown={e => e.stopPropagation()}
            onMouseDown={e => e.stopPropagation()}
            onTouchStart={e => e.stopPropagation()}
            style={{
              background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', flexShrink: 0,
              minWidth: T.controlSize, minHeight: T.controlSize, padding: 0,
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            }}><Icon name="more" size={16} /></button>
        )}
        <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
        {pinned && (
          <button
            onClick={e => { e.stopPropagation(); actions.current.onPinSession(machineId, session.sessionId, false); }}
            onMouseDown={e => e.stopPropagation()}
            title={t('sessions.unpinTitle')}
            aria-label={t('sessions.unpinAria', { title: getRunningSessionTitle(session) })}
            style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', padding: '0 2px', flexShrink: 0, display: 'inline-flex', alignItems: 'center' }}><Icon name="pin-off" size={12} /></button>
        )}
        {/* 关闭（仅对已打开会话显示）：只关闭 Tab，不杀进程 */}
        {isOpened && canClose && (
          <button
            onClick={e => { e.stopPropagation(); actions.current.onClose(machineId, session.sessionId); }}
            onMouseDown={e => e.stopPropagation()}
            title={t('sessions.closeTabTitle')} aria-label={t('sessions.closeTabTitle')}
            style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', padding: '0 3px', flexShrink: 0, display: 'inline-flex', alignItems: 'center' }}><Icon name="close" size={12} /></button>
        )}
        {/* 停止此 session：真正杀进程。隐藏时用透明 + 不接指针（仍留在 Tab 序列里，键盘能走到它），
            点击区采用共用控件尺寸，并与左边的取消置顶 / 关闭隔开一段 */}
        {canStop && canStopSession(session) && (
          <button
            className="sess-stop"
            disabled={stopping}
            onClick={e => { e.stopPropagation(); actions.current.onStop(machineId, session.sessionId); }}
            onMouseDown={e => e.stopPropagation()}
            title={t(stopping ? 'sessions.stopping' : 'sessions.stopTitle')}
            aria-label={t('sessions.stopAria', { target: `${machineId}:${getRunningSessionTitle(session)}` })}
            style={{
              // 触屏上常驻：占自己的位置，不再浮在时间上面
              position: touchUi ? 'static' : 'absolute', right: '100%', zIndex: 1, background: T.bgCard, border: `1px solid ${T.border}`, color: T.danger, cursor: stopping ? 'default' : 'pointer',
              minWidth: T.controlSize, minHeight: T.controlSize, padding: T.space1,
              lineHeight: 1, flexShrink: 0, borderRadius: T.radiusSm,
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              opacity: showStop ? 1 : 0, pointerEvents: showStop ? 'auto' : 'none',
              transition: 'opacity 0.12s',
            }}><Icon name="stop" size={12} /></button>
        )}
        </div>
      </div>
      {/* 元信息整枚换行，路径保留可省略的独立空间。 */}
      <div className="sess-meta" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '2px 5px', minWidth: 0, fontSize: '0.72rem' }}>
        {stopping && <span className="sess-stopping" role="status" style={{ color: T.danger }}>{t('sessions.stopping')}</span>}
        {phase !== 'idle' && <span className="sess-status-text" style={{ color: T.textSecondary }}>{sessionLightTitle(phase)}</span>}
        {isOpened && <span style={{ color: selected ? T.accent : T.textSecondary }}>{t(selected ? 'sessions.selected' : 'sessions.opened')}</span>}
        {badges}
        {session.sharedBy && <span title={t('sessions.sharedBy', { user: session.sharedBy })} style={{ color: T.accent }}>{t('sessions.sharedBadge')}</span>}
        {showMachine && (
          <span
            className="sess-machine"
            title={t('sessions.machineChipTitle', { machine: machineId })}
            style={{
              color: T.textSecondary, border: `1px solid ${T.border}`, borderRadius: '3px',
              padding: '0 3px', fontSize: '0.6rem', fontFamily: T.fontSans, flexShrink: 0, whiteSpace: 'nowrap',
            }}>{shortMachineId(machineId)}</span>
        )}
        {!compact && <>
          <SessionHarnessBadge session={session} />
          <SessionGitChip session={session} />
        </>}
        <div
          className="sess-cwd" dir="rtl"
          title={detailTitle}
          style={{ flex: '1 1 3.5rem', minWidth: 0, textAlign: 'left', color: T.textMuted, fontSize: '0.68rem', fontFamily: T.fontMono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          <bdi>{detail}</bdi>
        </div>
      </div>
    </div>
  );
});

// 一组会话行。置顶组、文件夹、未归类列表都渲染同一个 SessionItem，差别只在 rowProps
// （showMachine / onUnpin）。list 是所在分组的状态：{ active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey }。
// 会话各带各的 machineId —— 一组里可能混着几台开发机的会话。
function SessionRows({ sessions, list, rowProps, T }) {
  const { active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey } = list;
  // Event handlers read the latest committed dashboard state, including after a row bails out.
  const actions = useRef(callbacks);
  useLayoutEffect(() => { actions.current = callbacks; }, [callbacks]);
  return sessions.map((s) => {
    const machineId = s.machineId || 'local';
    const k = sessionKey(machineId, s.sessionId);
    return (
      <SessionItem compact={callbacks.compact}
        key={k} index={s.folderOrder} session={s} machineId={machineId} depth={0}
        selected={isSameSession(active, machineId, s.sessionId)} age={timeAgo(s.mtime)} {...rowProps}
        isOpened={openSessionKeys.has(k)}
        msgBadge={callbacks.messageBadges?.get(k)}
        taskIds={callbacks.sessionTasks?.get(k)} migrationBadge={callbacks.sessionMigrations?.get(k)}
        touchUi={callbacks.touchUi} actions={actions} canStop={!!callbacks.onStop} canClose={!!callbacks.onClose} openMenu={openMenu}
        filing={!!callbacks.folderPaths}
        editing={editingKey === `sess:${k}`}
        setEditingKey={setEditingKey} T={T}
      />
    );
  });
}

// 置顶组标题按钮：整条可点，折叠 / 展开下面的内容。
// highlighted：当前会话在这一组里。
function GroupToggle({ className, ariaLabel, title, collapsed, onToggle, contentId, highlighted, children, T }) {
  return (
    <button
      type="button"
      className={className}
      aria-label={ariaLabel}
      aria-expanded={!collapsed}
      aria-controls={contentId}
      onClick={onToggle}
      title={title}
      style={{
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 6px', flex: 1, minWidth: 0,
        minHeight: '34px', padding: '5px 6px', cursor: 'pointer', textAlign: 'left',
        background: highlighted ? T.accentDim : T.bgCard,
        border: `1px solid ${highlighted ? T.borderAccent : T.border}`,
        borderRadius: T.radiusSm, color: T.textSecondary, fontFamily: T.fontSans,
      }}
    >
      <Icon name="chevron-right" size={12} style={{ transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.12s' }} />
      {children}
    </button>
  );
}

// 会话总数在窄侧栏里先收窄（省略号，悬停看全文），让出位置给组名与「M 工作中」：英文的计数比中文宽一倍
const COUNT_TEXT = { flexShrink: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
// 组名至少留 7 个字符宽（workbox、gpubox1 这类常见长度能显示全），更长的再省略
const GROUP_NAME_MIN = '7ch';

// 管理员才用得到的转交对话框，按需加载，不占首屏
const SessionSharing = lazyPanel(() => import('./SessionSharing'));
const SessionTransfer = lazyPanel(() => import('./SessionTransfer'));
// 「文件」页签点开才用到
const FileBrowser = lazyPanel(() => import('./FileBrowser'));

// 分组标题右侧的计数：「N 会话」+ 有在跑的时「M 工作中」
// 管理员按人分组的组标题（OwnerGroup）也用它
function GroupCounts({ sessions, current = false, T }) {
  const t = useT();
  const total = t('sessions.groupSessions', { count: sessions.length });
  return (
    <>
      {current && <span className="group-detail" title={t('sessions.currentInPinned')} style={{ fontSize: '0.62rem', color: T.accent, flexShrink: 0 }}>{t('sessions.current')}</span>}
      <span title={total} style={{ ...COUNT_TEXT, fontSize: '0.7rem', color: T.textMuted }}>{total}</span>
      <FolderStatus counts={countSessionPhases(sessions)} />
    </>
  );
}

// 一个分组自己的右键菜单 + inline 改名状态（置顶组、项目文件夹、未归类列表各持有一份）。
function useGroupMenu() {
  const [menu, setMenu] = useState(null);             // { x, y, target }
  const [editingKey, setEditingKey] = useState(null); // 'sess:<sessionKey>' | 'folder:<id>'
  const openMenu = useCallback((e, target) => setMenu({ x: e.clientX, y: e.clientY, target }), []);
  return { menu, setMenu, openMenu, editingKey, setEditingKey };
}

/** 右键点的是会话时的菜单项（三个分组共用）。 */
function menuItemsForSession(callbacks, target, setEditingKey) {
  const { session, machineId } = target;
  return sessionMenuItems(callbacks, session, machineId, () => setEditingKey(`sess:${sessionKey(machineId, session.sessionId)}`));
}

function folderGroupMenu(menu, callbacks, setEditingKey, t) {
  const { target } = menu;
  if (target.type !== 'folder') return menuItemsForSession(callbacks, target, setEditingKey);
  return [
    ...(target.node.panel ? [{ label: t('project.title'), icon: 'folder-open', onClick: () => callbacks.onOpenProject(target.node.id) }] : []),
    { label: t(target.node.pinnedOrder === undefined ? 'sessions.pinFolder' : 'sessions.unpinFolder'), icon: 'pin', onClick: () => callbacks.onPinFolder(target.node.id, target.node.pinnedOrder === undefined) },
    { label: t('sessions.menuRename'), icon: 'pencil', onClick: () => setEditingKey(`folder:${target.node.id}`) },
    { label: t('sessions.launchInFolder'), icon: 'plus', onClick: () => callbacks.onLaunchFolder(target.node.id) },
    { label: t('sessions.menuNewSubfolder'), icon: 'folder-plus', onClick: () => callbacks.onStartCreateFolder(target.node.id) },
    // 自己和自己的子树不能选：放进去会成环
    ...moveToFolderItem(callbacks.folderPaths.filter(f => f.id !== target.node.id && !isDescendant(callbacks.folders, f.id, target.node.id)),
      target.node.parentId, id => { if (id !== target.node.parentId) callbacks.onMoveFolder(target.node.id, id); }),
    ...(target.node.parentId ? [{ label: t('sessions.menuMoveToTop'), icon: 'folder-out', onClick: () => callbacks.onMoveFolder(target.node.id, null) }] : []),
    null,
    { label: t('sessions.menuDeleteFolder'), icon: 'trash', danger: true, onClick: () => callbacks.confirm({
      title: t('sessions.menuDeleteFolder'), message: t('sessions.deleteFolderConfirm', { name: target.node.name }),
      confirmLabel: t('common.delete'), onConfirm: () => callbacks.onDeleteFolder(target.node.id),
    }) },
  ];
}

// 置顶组：文件夹子树在前，单独置顶的会话在后；没有置顶内容时不渲染。
function PinnedGroup({ sessions, folders, collapse, pinnedCollapse, active, openSessionKeys, callbacks }) {
  const T = useTheme();
  const t = useT();
  const contentId = useId();
  const [collapsed, changeCollapsed, storageFailed] = pinnedCollapse;
  const { menu, setMenu, openMenu, editingKey, setEditingKey } = useGroupMenu();
  const list = { active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey };
  const allSessions = [...sessionsInFolders(folders), ...sessions];
  const containsActive = allSessions.some(s => isSameSession(active, s.machineId, s.sessionId));

  return (
    <div style={{ marginBottom: '0.75rem' }}>
      <div style={{ display: 'flex', marginBottom: '4px' }}>
        <GroupToggle
          className="pinned-toggle"
          ariaLabel={t(collapsed ? 'sessions.expandPinned' : 'sessions.collapsePinned')}
          title={t('sessions.pinnedTitle')}
          collapsed={collapsed}
          onToggle={() => { changeCollapsed(!collapsed); setMenu(null); }}
          contentId={contentId} highlighted={containsActive} T={T}
        >
          <Icon name="pin" size={13} />
          <span style={{ flex: 1, minWidth: 0, fontSize: '0.75rem', fontWeight: 600 }}>{t('sessions.pinnedHeading')}</span>
          <GroupCounts sessions={allSessions} current={containsActive} T={T} />
        </GroupToggle>
      </div>
      <div id={contentId} hidden={collapsed}>
        {!collapsed && <div className="hare-expand">
          {folders.map(node => <FolderNode key={node.id} node={node} depth={0} collapse={collapse} list={list} T={T} />)}
          <SessionRows
            sessions={sessions} T={T}
            list={{ active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey }}
            rowProps={{ showMachine: true, pinned: true }}
          />
        </div>}
      </div>
      {storageFailed && <ErrorText compact>{t('dashboard.machinePreferenceFailed')}</ErrorText>}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={folderGroupMenu(menu, callbacks, setEditingKey, t)} onClose={() => setMenu(null)} />}
    </div>
  );
}

// 递归文件夹节点：可拖拽（改父级）、可作为放置目标、折叠/展开、右键菜单、inline 重命名。
// 文件夹不属于哪台开发机，里面的会话各带各的 machineId，行上标出机器名。
// list：所在分组的状态（active / openSessionKeys / callbacks / openMenu / editingKey / setEditingKey），原样透传给会话行
const FolderRow = memo(function FolderRow({ node, total, permission, question, done, working, idle, depth, collapsed, toggle, editing, setEditingKey, openMenu, onLaunchFolder, onStartCreateFolder, onOpenProject, onRenameFolder, setDropRef, T }) {
  const drag = useDraggable({ id: `f:${node.id}`, data: { kind: 'folder', id: node.id, pinned: node.pinnedOrder !== undefined } });
  const t = useT();
  // 搜索里点了这个文件夹：定位过来后亮一下
  const revealed = useContext(RevealContext) === node.id;

  return (
      <div
        ref={el => { drag.setNodeRef(el); setDropRef(el); }}
        {...drag.listeners}
        className="folder-row"
        data-folder-id={node.id}
        data-revealed={revealed || undefined}
        onKeyDown={activateRow}
        aria-label={t('sessions.folderAria', { name: node.name })}
        onClick={() => { if (!editing) toggle(node.id); }}
        onContextMenu={(e) => { e.preventDefault(); openMenu(e, { type: 'folder', node }); }}
        style={{
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: '4px',
          padding: '0.3rem 0.6rem', paddingLeft: `${0.6 + depth * 0.85}rem`,
          cursor: 'pointer', fontSize: '0.76rem', color: T.textSecondary,
          opacity: drag.isDragging ? 0.4 : 1,
          background: revealed ? T.accentDim : 'transparent', borderRadius: T.radiusSm, transition: 'background 0.4s',
          touchAction: DRAGGABLE_TOUCH_ACTION,
        }}
      >
        {/* 箭头折叠 / 展开；点名字打开项目面板（行上其余地方照旧折叠 / 展开） */}
        <button type="button" className="folder-toggle" aria-expanded={!collapsed}
          aria-label={t(collapsed ? 'sessions.expandFolder' : 'sessions.collapseFolder')} title={t(collapsed ? 'sessions.expandFolder' : 'sessions.collapseFolder')}
          onClick={e => { e.stopPropagation(); toggle(node.id); }}
          style={{ width: 16, flexShrink: 0, padding: 0, background: 'none', border: 0, cursor: 'pointer', color: T.textMuted, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
          <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={12} />
        </button>
        <Icon name={collapsed ? 'folder' : 'folder-open'} size={14} />
        {editing ? (
          <EditableText
            value={node.name}
            onSubmit={(v, prefilled) => { if (v.trim() !== prefilled) onRenameFolder(node.id, v); setEditingKey(null); }}
            onCancel={() => setEditingKey(null)}
            T={T}
          />
        ) : (
          // 旧 relay 下发的文件夹没有项目面板，点名字照旧折叠 / 展开
          <button type="button" className="folder-name" title={node.name}
            onClick={e => { e.stopPropagation(); if (node.panel) onOpenProject(node.id); else toggle(node.id); }} style={{ background: 'none', padding: 0, border: 0, textAlign: 'left', cursor: 'pointer', font: 'inherit', color: 'inherit', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>{node.name}</button>
        )}
        <TodoBadge panel={node.panel} />
        <button type="button" className="folder-launch" aria-label={t('sessions.launchInFolderButton')} title={t('sessions.launchInFolderButton')}
          onPointerDown={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()} onTouchStart={e => e.stopPropagation()}
          onKeyDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onLaunchFolder(node.id); }}
          style={{ background: 'none', border: 'none', color: T.accent, cursor: 'pointer', padding: 3, minWidth: T.controlSize, minHeight: T.controlSize, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: T.radiusSm }}><Icon name="plus" size={16} /></button>
        {node.panel && <button type="button" aria-label={t('project.title')} title={t('project.title')} onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onOpenProject(node.id); }} style={{ background: 'none', border: 'none', color: T.textSecondary, cursor: 'pointer', padding: 3 }}><Icon name="folder-open" size={14} /></button>}
        <FolderStatus counts={{ permission, question, done, working, idle }} />
        <span title={t('sessions.groupSessions', { count: total })} style={{ color: T.textMuted, fontSize: '0.7rem', flexShrink: 0 }}><Icon name="terminal" size={12} /> {total}</span>
        {/* 指到这一行时盖在最右边的会话数上（sidebar.css） */}
        <button type="button" className="folder-add" aria-label={t('sessions.menuNewSubfolder')} title={t('sessions.menuNewSubfolder')}
          onPointerDown={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onStartCreateFolder(node.id); }}
          style={{ background: T.bgCard, border: 'none', color: T.accent, cursor: 'pointer', padding: 3, height: T.controlSize, borderRadius: T.radiusSm }}><Icon name="folder-plus" size={14} /></button>
      </div>
  );
});

// 新建文件夹的命名行：回车才建（名字留空就用默认名），Esc 取消。
// 点到别处：起了名字就按这个名字建，没动过（还是默认名或空）就当取消 —— 连点「新建」时
// 按钮先抢走焦点，不这样的话每点一下都会用默认名建一个。
// 输入框被卸载时浏览器可能再补发一次 blur，done 保证一行最多建一个、取消后不会再建；
// 没发出去（断线，onCreateFolder 返回 false）时这一行还在，名字也在，可以再提交。
function DraftFolderRow({ parentId, depth, callbacks, T }) {
  const t = useT();
  const done = useRef(false);
  const finish = (fn) => { if (done.current) return; done.current = true; if (fn() === false) done.current = false; };
  const defaultName = t('sessions.newFolderName');
  return (
    <div className="folder-row folder-draft" style={{
      display: 'flex', alignItems: 'center', columnGap: '4px',
      padding: '0.3rem 0.6rem', paddingLeft: `${0.6 + depth * 0.85}rem`, fontSize: '0.76rem', color: T.textSecondary,
    }}>
      <span style={{ width: 12, flexShrink: 0 }} />
      <Icon name="folder" size={14} />
      <EditableText
        value={defaultName}
        ariaLabel={t('sessions.newFolderNameAria')}
        onSubmit={(v) => finish(() => callbacks.onCreateFolder(v, parentId))}
        onBlur={(v) => finish(() => (v.trim() && v.trim() !== defaultName
          ? callbacks.onCreateFolder(v, parentId) : callbacks.onCancelCreateFolder()))}
        onCancel={() => finish(() => callbacks.onCancelCreateFolder())}
        T={T}
      />
    </div>
  );
}

function FolderNode({ node, depth, collapse, list, T }) {
  const dropId = `drop-f:${node.id}`;
  const drop = useDroppable({ id: dropId, data: { kind: 'folder', folderId: node.id, pinned: node.pinnedOrder !== undefined } });
  const hinted = useDropHint(dropId);
  const collapsed = collapse.isCollapsed(node.id);
  const { callbacks, openMenu, editingKey, setEditingKey } = list;
  // 正在这个文件夹里新建子文件夹：折着也展开，命名框排在子文件夹最前面
  const drafting = callbacks.folderDraft?.parentId === node.id;
  return (
    // 放进去才整块高亮；排到前后只画插入线（插入线画在整个文件夹块的上下沿：排到后面是排在它整棵子树后面）
    <div className="folder-node" data-drop-hint={hinted || undefined} style={{ background: hinted === 'inside' ? T.accentDim : 'transparent', borderRadius: T.radiusSm, ...insertionLine(hinted, T) }}>
      <FolderRow node={node.folder} total={node.total} {...node.counts}
        depth={depth} collapsed={collapsed} toggle={collapse.toggle} T={T}
        editing={editingKey === `folder:${node.id}`} setEditingKey={setEditingKey} openMenu={openMenu}
        setDropRef={drop.setNodeRef} onLaunchFolder={callbacks.onLaunchFolder} onStartCreateFolder={callbacks.onStartCreateFolder}
        onOpenProject={callbacks.onOpenProject} onRenameFolder={callbacks.onRenameFolder} />
      {(!collapsed || drafting) && (
        // 文件夹内容区：左侧加一条竖线 + 左缩进，让「属于这个文件夹的东西」一眼可见层级。
        // 竖线缩进随 depth 递进对齐文件夹图标，子文件夹/会话自身 depth=0（缩进由这层容器提供）。
        <div className="hare-expand folder-children" style={{
          marginLeft: `${1.1 + depth * 0.85}rem`,
          borderLeft: `1px solid ${T.border}`,
          paddingLeft: '0.2rem',
        }}>
          {drafting && <DraftFolderRow parentId={node.id} depth={0} callbacks={callbacks} T={T} />}
          {node.children.map(child => (
            <FolderNode key={child.id} node={child} depth={0} collapse={collapse} list={list} T={T} />
          ))}
          <SessionRows sessions={node.sessions} list={list} rowProps={{ showMachine: true, inFolder: true }} T={T} />
        </div>
      )}
    </div>
  );
}

// 拖动时才挂出来的虚线放置条（「移出文件夹」「移到最外层」）。drop：useDroppable 的结果
function DropStrip({ drop, className, text, T }) {
  return (
    <div
      ref={drop.setNodeRef}
      className={className}
      style={{
        margin: '4px 0.3rem 2px', padding: '0.35rem 0.6rem', textAlign: 'center',
        border: `1px dashed ${drop.isOver ? T.accent : T.border}`, borderRadius: T.radiusSm,
        background: drop.isOver ? T.accentDim : 'transparent',
        color: drop.isOver ? T.accent : T.textMuted, fontSize: '0.68rem',
      }}
    >{text}</div>
  );
}

// 顶层文件夹：置顶组下面、未归类列表上面（数据与规则见 docs/session-folders.md）。
// 树是登录用户自己的、不挂在任何一台开发机下面，一个文件夹里可以放任意几台机器的会话；
// 没归进文件夹的会话仍在下面平铺显示。
//
// tree: all machines, in relay order.
// draggingFiled：正在拖一个已经在文件夹里的会话 —— 这时最下面多出一条「移出文件夹」的放置区
//   未归类列表也接受拖放；这条提示明确标出操作。
// draggingNested：正在拖一个嵌在别的文件夹里的文件夹 —— 这时最下面多出一条「移到最外层」的放置区。
//   根级没有别的放置办法：树把这一层占满了，文件夹节点又包住各自的全部后代，「根级空白处」实际上不存在
//   往最后一个文件夹下面拖不是落在它上面就是落到树外面。
function ProjectFolders({ tree, collapse, draggingFiled, draggingNested, active, openSessionKeys, callbacks }) {
  const T = useTheme();
  const t = useT();
  const { menu, setMenu, openMenu, editingKey, setEditingKey } = useGroupMenu();
  // 两条放置区只在拖到相应的东西时挂出来（draggingNested / draggingFiled）
  const rootDrop = useDroppable({ id: 'drop-project-root', data: { kind: 'root' } });
  const unfileDrop = useDroppable({ id: 'drop-unfile', data: { kind: 'unfile' } });
  const list = { active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey };

  return (
    <div className="project-folders" style={{ marginBottom: '0.75rem' }}>
      {tree.rootFolders.map(node => (
        <FolderNode key={node.id} node={node} depth={0} collapse={collapse} list={list} T={T} />
      ))}
      {callbacks.folderDraft?.parentId === null && <DraftFolderRow parentId={null} depth={0} callbacks={callbacks} T={T} />}
      {tree.rootFolders.length === 0 && tree.pinnedFolders.length === 0 && !callbacks.folderDraft && (
        <div className="project-empty" style={{ padding: '0.3rem 0.6rem', color: T.textMuted, fontSize: '0.7rem' }}>
          {t('sessions.projectsEmpty')}
          <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => callbacks.onStartCreateFolder(null)}
            style={{ marginLeft: '6px', background: T.bgCard, color: T.accent, border: `1px solid ${T.border}`, borderRadius: T.radiusSm, padding: '4px 6px', cursor: 'pointer' }}>
            {t('sessions.newFolder')}
          </button>
        </div>
      )}
      {draggingNested && <DropStrip drop={rootDrop} className="project-unnest" text={t('sessions.dropToRoot')} T={T} />}
      {draggingFiled && <DropStrip drop={unfileDrop} className="project-unfile" text={t('sessions.dropToUnfile')} T={T} />}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={folderGroupMenu(menu, callbacks, setEditingKey, t)} onClose={() => setMenu(null)} />}
    </div>
  );
}

// 未归类列表及其标题都是移出文件夹的放置目标。
function UnfiledList({ children, sessions }) {
  const T = useTheme();
  const t = useT();
  const drop = useDroppable({ id: 'drop-unfiled', data: { kind: 'unfile' } });
  return <section ref={drop.setNodeRef} className="unfiled-list" aria-label={t('sessions.unfiled')}
    style={{ background: drop.isOver ? T.bgHover : 'transparent', borderRadius: T.radiusSm, minHeight: '40px' }}>
    <div className="unfiled-title" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5, padding: '6px', color: T.textMuted, fontSize: '0.75rem', fontWeight: 600 }}>{t('sessions.unfiled')}<FolderStatus counts={countSessionPhases(sessions)} /></div>
    {children}
  </section>;
}

function FlatSessionRows({ sessions, active, openSessionKeys, callbacks, attention = false }) {
  const T = useTheme();
  const { menu, setMenu, openMenu, editingKey, setEditingKey } = useGroupMenu();
  return <>
    <SessionRows sessions={sessions} T={T} rowProps={{ showMachine: true, attention }}
      list={{ active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey }} />
    {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItemsForSession(callbacks, menu.target, setEditingKey)} onClose={() => setMenu(null)} />}
  </>;
}

// 管理员看全部会话时的一级分组：一个归属人一组，组内平铺会话
function OwnerGroup({ owner, isSelf, sessions, active, openSessionKeys, callbacks }) {
  const T = useTheme();
  const t = useT();
  const contentId = useId();
  const [collapsed, changeCollapsed, storageFailed] = useStoredCollapse(`ownerCollapsed:${owner}`);
  const unowned = owner === UNOWNED_OWNER_KEY;
  const label = unowned ? t('sessions.unowned') : isSelf ? t('sessions.ownerSelf', { owner }) : owner;
  const containsActive = sessions.some(s => active?.machineId === s.machineId && s.sessionId === active.sessionId);

  return (
    <div style={{ marginBottom: '0.75rem' }}>
      <button
        type="button"
        className="owner-toggle"
        aria-label={t(collapsed ? 'sessions.expandOwner' : 'sessions.collapseOwner', { owner: label })}
        aria-expanded={!collapsed}
        aria-controls={contentId}
        onClick={() => changeCollapsed(!collapsed)}
        title={unowned ? t('sessions.unownedTitle') : t('sessions.ownerSessionsTitle', { owner })}
        style={{
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 6px', width: '100%',
          minHeight: '30px', padding: '4px 6px', marginBottom: '4px',
          cursor: 'pointer', textAlign: 'left',
          background: 'none', border: 'none', borderBottom: `1px solid ${T.border}`,
          color: unowned ? T.warning : T.textPrimary, fontFamily: T.fontSans,
        }}
      >
        <Icon name="chevron-right" size={12} style={{ transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.12s' }} />
        <Icon name="user" size={13} />
        <span title={label} style={{ flex: 1, minWidth: GROUP_NAME_MIN, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '0.78rem', fontWeight: 700 }}>{label}</span>
        {collapsed && containsActive && <span title={t('sessions.currentInGroup')} style={{ fontSize: '0.62rem', color: T.accent, flexShrink: 0 }}>{t('sessions.current')}</span>}
        <GroupCounts sessions={sessions} T={T} />
      </button>
      <div id={contentId} hidden={collapsed} className="hare-expand" style={{ paddingLeft: '0.5rem' }}>
        {!collapsed && <FlatSessionRows sessions={sessions} active={active}
          openSessionKeys={openSessionKeys} callbacks={callbacks} />}
      </div>
      {storageFailed && <ErrorText compact>{t('dashboard.machinePreferenceFailed')}</ErrorText>}
    </div>
  );
}

// 「会话」页签。从上到下：置顶组 → 项目文件夹 → （管理员看全部时按人）→ 未归类平铺。
// projectFolders：这个人的文件夹树 [{ id, name, parentId }]；null = relay 不支持（旧版本），这一层与菜单里的文件夹项都不出现。
function RunningTab({ token, isAdmin, hasMachines, loading, query, onClearSearch, compact, onShare, onTransfer, activeSessions, projectFolders = null, openTerminals = [], active, selfUsername, onOpen, onStop, onClose, onRenameSession, onPinSession, onNeedsYouHidden, onMoveSession, onPinInFolder, onCreateFolder, folderDraft = null, onStartCreateFolder, onCancelCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, onPinFolder, onOpenProject, onLaunchFolder, messageBadges, onViewMessages, taskActions, migrationActions }) {
  // 触屏（没有悬停）：行上常驻停止按钮和「⋯」（SessionItem）
  const touchUi = useMediaQuery('(hover: none)');
  useSessionAgeClock(activeSessions);
  const T = useTheme();
  const t = useT();
  // 鼠标：移动 5px 即开拖（避免点击会话项 attach 终端被误判为拖拽）。
  const collapse = useFolderCollapse(PROJECT_FOLDERS_SCOPE);
  const pinnedCollapse = useStoredCollapse('pinnedCollapsed');
  const scrollerRef = useRef(null);
  // 搜索结果里点文件夹：回到树、展开它和上级（在置顶区就展开置顶区）、滚过去亮一下
  const { revealed, reveal } = useFolderReveal({
    folders: projectFolders, collapse, showPinned: () => pinnedCollapse[1](false), clearSearch: onClearSearch,
    searching: Boolean(query.trim()), scrollerRef,
  });
  // 触屏：长按 250ms 才开拖，之前划动超过 5px 取消拖拽还给
  // 浏览器滚动 —— 否则手机上整个会话列表都滑不动（见 dnd-activation.js）。
  const sensors = useSensors(
    useSensor(MouseSensor, mouseOptions),
    useSensor(TouchSensor, touchOptions),
  );
  // 正在拖的东西（drag 的 data）。只用来决定要不要露出「移出文件夹」的放置区
  const [dragging, setDragging] = useState(null);
  // 已打开会话的集合：来自浏览器 openTerminals，用于在会话列表里标记“已打开”。
  // 键带 machineId：两台机器上同名会话不能互相标成已打开（见 session-key.js）
  const openSessionKeys = useMemo(() => new Set(openTerminals.map(term => sessionKey(term.machineId, term.sessionId))), [openTerminals]);
  // 置顶的会话聚到最上面的置顶组（跨开发机），不在下面再出现一次
  const { pinned, rest } = useMemo(() => splitPinned(activeSessions), [activeSessions]);
  // 归进文件夹的在项目文件夹里（跨开发机），剩下没归类的按最近活动时间平铺
  const folders = projectFolders || [];
  const tree = useMemo(() => {
    const full = buildProjectTree(projectFolders, rest);
    return { ...full, ...splitPinnedFolders(full.rootFolders, projectFolders || [], pinned) };
  }, [projectFolders, rest, pinned]);
  const { pinnedFolders } = tree;
  const ownerGroups = groupRunningByOwner(tree.unfiled, selfUsername);
  const attention = useMemo(() => needsYouSessions(activeSessions, selfUsername), [activeSessions, selfUsername]);

  const dropPlacement = useRef('inside');
  const [hint, setHint] = useState(null);
  // 拖动期间跟踪哪些放置目标在滚动区可视范围外（offscreen-tracker.js），碰撞检测不去量它们
  const offscreen = useRef(null);
  // DndContext 每次渲染都跑一遍碰撞检测，一次移动会渲染两次（位移、落点各一次）。
  // 指针、放置目标集合、滚动位置都没变时直接用上次的结果，不再量一遍
  const lastCollision = useRef(null);
  const startTracking = () => { offscreen.current = createOffscreenTracker(scrollerRef.current); };
  const stopTracking = () => { offscreen.current?.disconnect(); offscreen.current = null; lastCollision.current = null; };
  const detectCollision = useCallback((args) => {
    const scrollTop = scrollerRef.current?.scrollTop;
    const last = lastCollision.current;
    if (last && last.containers === args.droppableContainers && last.scrollTop === scrollTop
      && last.x === args.pointerCoordinates?.x && last.y === args.pointerCoordinates?.y) return last.hits;
    // Mounting the move-out strip shifts the list without resizing it. Measure the
    // live nodes so hit testing and before/after placement use the visible layout.
    const tracker = offscreen.current;
    const droppableRects = new Map(args.droppableContainers
      .filter(c => c.node.current && !tracker?.isOffscreen(c.node.current))
      .map(c => [c.id, c.node.current.getBoundingClientRect()]));
    const hits = projectCollision({ ...args, droppableRects });
    if (hits.length) {
      const hit = args.droppableContainers.find(c => c.id === hits[0].id);
      const rect = droppableRects.get(hit.id);
      dropPlacement.current = placementAt(hit.data.current.kind, args.pointerCoordinates.y, rect);
    }
    lastCollision.current = { containers: args.droppableContainers, scrollTop, x: args.pointerCoordinates?.x, y: args.pointerCoordinates?.y, hits };
    return hits;
  }, []);
  // 碰撞检测里不能 setState（它在 dnd-kit 的渲染流程里跑）：移动之后再按它记下的落点更新提示，没变就不重渲染
  const updateHint = (event) => {
    const placement = event.over && dropHint(event.active.data.current, event.over.data.current, folders, dropPlacement.current);
    const next = placement ? { id: event.over.id, placement } : null;
    setHint(prev => (prev?.id === next?.id && prev?.placement === next?.placement ? prev : next));
  };
  const handleDragEnd = (event) => {
    stopTracking();
    setDragging(null);
    setHint(null);
    const action = resolveDrop(event.active.data.current, event.over?.data.current, folders, dropPlacement.current);
    if (action?.type === 'move_session') onMoveSession(action.machineId, action.sessionId, action.folderId, ...(action.position === undefined ? [] : [action.position]));
    else if (action?.type === 'pin_folder') onPinFolder(action.folderId, true, action.position);
    else if (action?.type === 'move_folder') onMoveFolder(action.folderId, action.parentId, ...(action.position === undefined ? [] : [action.position]));
  };

  // onClose：关闭已打开 Tab（不杀进程），随 callbacks 一路透传到 SessionItem
  // folderPaths：「移到文件夹」菜单的目标（带层级路径）；relay 不支持项目文件夹时为 null，菜单里没有这几项
  // messageBadges / onViewMessages：会话间消息（relay 不支持时都不给，行内没有徽标、菜单没有「查看消息」）
  // taskActions：任务看板（sessionTasks / isTaskWorker / onAssignTask / onToggleWorker / onOpenTask），relay 不支持时不给
  // migrationActions：跨机迁移（sessionMigrations / migrationFor / onMigrate），relay 不支持时不给
  const callbacks = {
    compact, touchUi, confirm: useConfirm(),
    onShare, onTransfer: isAdmin ? onTransfer : undefined, onOpen, onStop, onClose, onRenameSession, onPinSession, onNeedsYouHidden, onMoveSession, onPinInFolder, onCreateFolder, folderDraft, onCancelCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, onPinFolder,
    onOpenProject: useCommittedCallback(onOpenProject), onLaunchFolder: useCommittedCallback(onLaunchFolder), onStartCreateFolder: useCommittedCallback(onStartCreateFolder),
    folders: projectFolders,
    folderPaths: useMemo(() => projectFolders ? flattenFolderPaths(projectFolders) : null, [projectFolders]),
    messageBadges, onViewMessages, ...taskActions, ...migrationActions,
  };

  if (query.trim()) {
    const found = searchSessionsAndFolders(projectFolders, activeSessions, query);
    const folderHits = found.folderHits;
    const matches = found.sessions.sort(compareSessionActivity);
    return <div ref={scrollerRef} className="session-scroller" style={{ flex: 1, overflowY: 'auto', padding: '0.5rem' }}>
      {folderDraft && <DraftFolderRow parentId={folderDraft.parentId} depth={0} callbacks={callbacks} T={T} />}
      {folderHits.length > 0 && <FolderSearchResults hits={folderHits} onReveal={reveal} />}
      {matches.length > 0 && <>
        {folderHits.length > 0 && <SearchHeading>{t('sessions.searchSessionResults')}</SearchHeading>}
        <FlatSessionRows sessions={matches} active={active} openSessionKeys={openSessionKeys} callbacks={callbacks} />
      </>}
      {!folderHits.length && !matches.length && <EmptyState text={t('sessions.noMatches')} />}
    </div>;
  }

  return (
    <div ref={scrollerRef} className="session-scroller" style={{ flex: 1, overflowY: 'auto', padding: '0.5rem', background: T.bgPanel }}>
      <style>{`.folder-launch { opacity: 0; pointer-events: none; } .folder-row:hover .folder-launch, .folder-launch:focus-visible { opacity: 1; pointer-events: auto; } .folder-launch:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 1px; } .owner-toggle:hover { color: ${T.accent} !important; } .owner-toggle:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 2px; } .pinned-toggle:hover { border-color: ${T.accent} !important; } .pinned-toggle:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 2px; } .sess-item:hover { background: ${T.bgHover} !important; color: ${T.textPrimary} !important; }`}</style>
      <DndContext
        sensors={sensors}
        collisionDetection={detectCollision}
        onDragStart={(event) => { startTracking(); setDragging(event.active.data.current); }}
        onDragMove={updateHint}
        onDragOver={updateHint}
        onDragEnd={handleDragEnd}
        onDragCancel={() => { stopTracking(); setDragging(null); setHint(null); }}
      >
        <RevealContext.Provider value={revealed}><DropHintContext.Provider value={hint}>
          <NeedsYou count={attention.length}>
            <FlatSessionRows attention sessions={attention} active={active} openSessionKeys={openSessionKeys} callbacks={callbacks} />
          </NeedsYou>
          {activeSessions.length === 0 && (loading ? <SessionsLoading /> : <EmptySessions token={token} isAdmin={isAdmin} hasMachines={hasMachines} />)}
          {(pinned.length > 0 || pinnedFolders.length > 0) && (
            <PinnedGroup folders={pinnedFolders} sessions={pinned} collapse={collapse} pinnedCollapse={pinnedCollapse} active={active} openSessionKeys={openSessionKeys} callbacks={callbacks} />
          )}
          {projectFolders && (activeSessions.length > 0 || folders.length > 0 || folderDraft) && (
            <ProjectFolders
              tree={tree}
              collapse={collapse}
              draggingFiled={dragging?.kind === 'session' && dragging.folderId != null}
              draggingNested={dragging?.kind === 'folder' && folders.some(f => f.id === dragging.id && f.parentId != null)}
              active={active} openSessionKeys={openSessionKeys} callbacks={callbacks}
            />
          )}
          {activeSessions.length > 0 && <UnfiledList sessions={tree.unfiled}>
            {ownerGroups ? ownerGroups.map(g => (
              <OwnerGroup key={g.owner} owner={g.owner} isSelf={g.owner === selfUsername}
                sessions={g.sessions} active={active} openSessionKeys={openSessionKeys} callbacks={callbacks} />
            )) : <FlatSessionRows sessions={tree.unfiled} active={active}
              openSessionKeys={openSessionKeys} callbacks={callbacks} />}
          </UnfiledList>}
        </DropHintContext.Provider></RevealContext.Provider>
      </DndContext>
      {collapse.storageFailed && <ErrorText compact>{t('dashboard.machinePreferenceFailed')}</ErrorText>}
    </div>
  );
}

function EmptyState({ text }) {
  const T = useTheme();
  return (
    <div style={{ textAlign: 'center', padding: '1.5rem 0.5rem', color: T.textMuted, fontSize: '0.75rem' }}>
      {text}
    </div>
  );
}

// ── 主组件 ────────────────────────────────────────────────────
export default function SessionTabs({ compact = false, tab = 'running', onTabChange, token, isAdmin, selfUsername, activeSessions, projectFolders = /** @type {import('./useProjectFolders').ProjectFolder[] | null} */ (null), openTerminals, active, onOpen, onClose, onStop, onRenameSession, onPinSession, onNeedsYouHidden, onMoveSession, onPinInFolder, onCreateFolder, folderDraft, onStartCreateFolder, onCancelCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, onPinFolder, onOpenProject, onLaunchFolder, ws, machines, loading = false, onLaunch, onPreviewMd, messageBadges, onViewMessages, taskActions, migrationActions, machineSuggestion, onRequestMachineSuggestion }) {
  const T = useTheme();
  const t = useT();
  const [sharingSession, setSharingSession] = useState(null);
  const [transferSession, setTransferSession] = useState(null);
  const [query, setQuery] = useState('');

  const tabs = [
    { key: 'running', label: t('sessions.tabSessions'), count: activeSessions.length },
    { key: 'files',   label: t('sessions.tabFiles') },
  ];

  return (
    <div data-session-sidebar onKeyDown={e => handleSearchKey(e.nativeEvent, e.currentTarget)}
      style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <style>{`.tab-btn:hover { color: ${T.textPrimary} !important; }`}</style>
      <div style={{
        display: 'flex', gap: '2px',
        padding: '6px 8px',
        borderBottom: `1px solid ${T.border}`,
        flexShrink: 0,
      }}>
        {tabs.map(({ key, label, count }) => (
          <button
            key={key}
            className="tab-btn" title={count === undefined ? label : `${label} ${count}`} aria-label={count === undefined ? label : `${label} ${count}`}
            onClick={() => onTabChange(key)}
            aria-pressed={tab === key}
            style={{
              flex: 1, padding: '4px 0',
              background: tab === key ? T.bgHover : 'none',
              border: `1px solid ${tab === key ? T.border : 'transparent'}`,
              borderRadius: T.radiusSm,
              color: tab === key ? T.textPrimary : T.textMuted,
              cursor: 'pointer', fontSize: '0.72rem', fontWeight: tab === key ? 600 : 400,
              fontFamily: T.fontSans, transition: 'background-color 0.12s, border-color 0.12s, color 0.12s, opacity 0.12s, box-shadow 0.12s',
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px',
            }}
          >
            {label}
            {count > 0 && (
              <span style={{
                background: tab === key ? T.accentDim : 'rgba(128,128,128,0.12)',
                color: tab === key ? T.accent : T.textMuted,
                borderRadius: T.radiusPill,
                padding: '0 5px', fontSize: '0.62rem', fontWeight: 600,
              }}>{count}</span>
            )}
          </button>
        ))}
      </div>

      {tab !== 'files' && <div style={{ padding: '4px 8px' }}><SessionSearch query={query} onChange={setQuery} /></div>}
      {/* 窄窗口里侧栏带 transform：留在里面的 position: fixed 会被关在 280px 的抽屉里，所以挂到 body 上 */}
      {sharingSession && createPortal(<LazyPanel overlayZIndex={DIALOG_LAYER}><SessionSharing token={token} session={sharingSession} onClose={() => setSharingSession(null)} /></LazyPanel>, document.body)}
      {transferSession && createPortal(<LazyPanel overlayZIndex={DIALOG_LAYER}><SessionTransfer token={token} session={transferSession} onClose={() => setTransferSession(null)} /></LazyPanel>, document.body)}
      {tab === 'running' && <RunningTab token={token} isAdmin={isAdmin} hasMachines={Boolean(machines?.length)} loading={loading} query={query} onClearSearch={() => setQuery('')} compact={compact} onShare={setSharingSession} onTransfer={setTransferSession} activeSessions={activeSessions} projectFolders={projectFolders} openTerminals={openTerminals} active={active} selfUsername={selfUsername} onOpen={onOpen} onStop={onStop} onClose={onClose} onRenameSession={onRenameSession} onPinSession={onPinSession} onNeedsYouHidden={onNeedsYouHidden} onMoveSession={onMoveSession} onPinInFolder={onPinInFolder} onCreateFolder={onCreateFolder} folderDraft={folderDraft} onStartCreateFolder={onStartCreateFolder} onCancelCreateFolder={onCancelCreateFolder} onRenameFolder={onRenameFolder} onDeleteFolder={onDeleteFolder} onMoveFolder={onMoveFolder} onPinFolder={onPinFolder} onOpenProject={onOpenProject} onLaunchFolder={onLaunchFolder} messageBadges={messageBadges} onViewMessages={onViewMessages} taskActions={taskActions} migrationActions={migrationActions} />}
      {tab === 'files'   && <LazyPanel><FileBrowser ws={ws} machines={machines} activeSessions={activeSessions} onLaunch={onLaunch} onPreviewMd={onPreviewMd} machineSuggestion={machineSuggestion} onRequestMachineSuggestion={onRequestMachineSuggestion} /></LazyPanel>}
    </div>
  );
}
