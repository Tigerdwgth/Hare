import { useState, useRef, useEffect, useId } from 'react';
import { DndContext, useDraggable, useDroppable, MouseSensor, TouchSensor, useSensor, useSensors } from '@dnd-kit/core';
import { useTheme } from './theme';
import { sessionLightStyle, sessionLightTitle } from './session-light';
import FileBrowser from './FileBrowser';
import { DEFAULT_LAUNCH_COMMAND } from './launch-config';
import { buildProjectTree, flattenFolderPaths, resolveDrop, projectCollision, groupRunningByOwner, UNOWNED_OWNER_KEY } from './folder-tree';
import useFolderCollapse, { PROJECT_FOLDERS_SCOPE } from './useFolderCollapse';
import useStoredCollapse from './useStoredCollapse';
import { splitPinned, isPinned } from './session-pins';
import ContextMenu from './ContextMenu';
import { conversationMenuItems } from './session-conversation.js';
import SessionSharing from './SessionSharing';
import { MOUSE_DRAG_ACTIVATION, TOUCH_DRAG_ACTIVATION, DRAGGABLE_TOUCH_ACTION } from './dnd-activation';
import {
  getRunningSessionCommand,
  getRunningSessionDetail,
  getRunningSessionTitle,
  stripSessionPrefix,
  canStopSession,
} from './session-list-utils';
// 机器名显示用短名、完整名放 title（共用模块，开发机面板/机器下拉同一份）
import { shortMachineId } from './machine-name';
import { sessionKey, isSameSession } from './session-key';
import SessionMessageBadge from './SessionMessageBadge';
import MigrationBadge from './MigrationBadge';
import SessionGitChip from './SessionGitChip';
import { backendBadge } from './terminal-backend';
import { canMigrate, isOpenMigration } from './migrations';
import { useT } from './i18n/react';
import { Icon } from './icons';
// 组件外的菜单项构造函数在调用那一刻取词（调用它们的分组组件都经 useT 订阅了语言）
import { t as tNow, formatRelativeTime } from './i18n';

// 历史会话行的小按钮：图标 + 文字
const HIST_BTN_ROW = { display: 'inline-flex', alignItems: 'center', gap: '4px' };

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
    <span
      className="sess-task-badge"
      role="button"
      title={t('sessions.taskBadgeTitle', { tasks: taskIds.join(t('common.listSeparator')) })}
      onClick={e => { e.stopPropagation(); onOpenTask?.(first); }}
      onMouseDown={e => e.stopPropagation()}
      style={{
        color: T.accent, border: `1px solid ${T.borderAccent}`, borderRadius: '3px', padding: '0 3px',
        fontSize: '0.6rem', fontFamily: T.fontMono, flexShrink: 0, whiteSpace: 'nowrap', cursor: 'pointer',
      }}
    >{first}{rest.length > 0 ? ` +${rest.length}` : ''}</span>
  );
}

// 会话行右侧那一小列：刚刚 / 5m / 3h / 2d（英文 now / 5m / 3h / 2d）
function timeAgo(ts) {
  if (!ts) return '';
  return formatRelativeTime(new Date(ts).getTime(), { style: 'short' });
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

// 去除 sessionId 中的工具前缀（cc-、codex- 等）
// （终端类型徽章已移除：它常与真实打开的进程不符，且行内已有红绿灯状态点）

// ── 会话 Tab：置顶组 + 跨开发机的项目文件夹 + 按开发机分组；重命名 + 拖拽 ──

// inline 文本编辑（重命名会话/文件夹共用）
function EditableText({ value, onSubmit, onCancel, T }) {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) { ref.current.focus(); ref.current.select(); } }, []);
  return (
    <input
      ref={ref}
      defaultValue={value}
      onClick={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); onSubmit(e.currentTarget.value); }
        else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
      }}
      onBlur={e => onSubmit(e.currentTarget.value)}
      style={{
        flex: 1, minWidth: 0, fontSize: '0.78rem',
        background: T.bgBase, color: T.textPrimary,
        border: `1px solid ${T.accent}`, borderRadius: '4px',
        padding: '1px 4px', fontFamily: T.fontSans,
      }}
    />
  );
}

// 后端标记：zmx 会话在第二行（cwd 那一行）开头给一个小标签；tmux 会话什么都不显示。
// 放第二行而不是标题行：标题行已经挤着灯、任务、迁移、消息徽标，再加会把会话名挤没。
function SessionBackendBadge({ session, T }) {
  const badge = backendBadge(session);
  if (!badge) return null;
  return (
    <span
      className="sess-backend"
      title={badge.title}
      style={{
        color: T.textMuted, border: `1px solid ${T.border}`, borderRadius: '3px',
        padding: '0 3px', fontSize: '0.6rem', fontFamily: T.fontMono, flexShrink: 0, whiteSpace: 'nowrap',
      }}>{badge.label}</span>
  );
}

// 会话右键菜单：置顶组、项目文件夹、开发机分组三处共用同一份，只是「置顶 / 取消置顶」随会话当前的状态换。
// 文件夹那几项在 relay 支持项目文件夹时才有（callbacks.folderPaths 为 null = 旧 relay）：
// 文件夹树是这个人自己的、不分机器，所以哪台开发机上的会话、在不在置顶组里，都能直接挪。
function sessionMenuItems(callbacks, session, machineId, onRename) {
  const sid = session.sessionId;
  const items = [
    isPinned(session)
      ? { label: tNow('sessions.menuUnpin'), icon: 'pin-off', onClick: () => callbacks.onPinSession(machineId, sid, false) }
      : { label: tNow('sessions.menuPin'), icon: 'pin', onClick: () => callbacks.onPinSession(machineId, sid, true) },
    ...(callbacks.onViewMessages ? [{ label: tNow('sessions.menuViewMessages'), icon: 'mail', onClick: () => callbacks.onViewMessages(machineId, sid) }] : []),
    ...taskMenuItems(callbacks, machineId, sid),
    ...migrateMenuItems(callbacks, session, machineId),
    ...(session.canShare ? [{ label: tNow('sessions.menuShare'), icon: 'share', onClick: () => callbacks.onShare({ ...session, machineId }) }] : []),
    { label: tNow('sessions.menuRename'), icon: 'pencil', onClick: onRename },
    ...conversationMenuItems(session),
  ];
  if (!callbacks.folderPaths) return items;
  const filed = callbacks.folderPaths.some(f => f.id === session.folderId);
  const folderItems = [
    ...(filed ? [{ label: tNow('sessions.menuUnfile'), icon: 'folder-out', onClick: () => callbacks.onMoveSession(machineId, sid, null) }] : []),
    // 当前所在的文件夹用勾代替文件夹图标
    ...callbacks.folderPaths.map(f => ({
      label: f.label,
      icon: f.id === session.folderId ? 'check' : 'folder',
      onClick: () => callbacks.onMoveSession(machineId, sid, f.id),
    })),
  ];
  return folderItems.length ? [...items, null, ...folderItems] : items;
}

// 单个运行中会话项（可拖拽、右键菜单、inline 重命名），复用原两行 DOM 结构
// isOpened：该会话是否已在浏览器中打开（machineId + sessionId 在 openTerminals 里）
// onClose：关闭已打开的 Tab（只关 tab 不杀进程），仅对已打开会话显示关闭按钮
// scope：按归属人分组时的组名（null = 不分组）。已按人分组的行不再重复归属徽章。
// showMachine：行内标出会话在哪台开发机上 —— 置顶组、项目文件夹里混着几台机器的会话，要标；开发机分组里不用。
// onUnpin marks a pinned row. Filing it also removes the pin so the destination is visible.
// filing：能不能拖去归类。relay 不支持项目文件夹（旧版本）时为假 —— 旧 relay 下发的 folderId 是开发机上的旧归类，
//   拖到开发机分组上就会发出 move_session(folderId:null)，旧 daemon 随即把磁盘上的旧归类删掉。
// msgBadge：会话间消息徽标（未读数 / ⇄ 等回复 / ⏸ 排队），见 SessionMessageBadge.jsx
// taskIds / onOpenTask：它正在做的任务号（看板，relay 不支持时不给）
// migrationBadge / onOpenMigration：迁移标记（迁移中 / 迁入中 / 迁移失败 / 已迁到…），点它打开迁移对话框；relay 不支持时不给
function SessionItem({ session, machineId, index, scope = null, showMachine = false, depth, active, isOpened, onOpen, onStop, onClose, onUnpin, filing = true, openMenu, editing, onRename, onCancelEdit, msgBadge, taskIds, onOpenTask, migrationBadge, onOpenMigration, T }) {
  const drag = useDraggable({
    id: `${onUnpin ? 'pin' : 's'}:${machineId}:${session.sessionId}`,
    data: { kind: 'session', machineId, id: session.sessionId, folderId: session.folderId ?? null, index, pinned: !!onUnpin },
    disabled: !filing,
  });
  const drop = useDroppable({ id: `drop-s:${machineId}:${session.sessionId}`, disabled: !filing || !!onUnpin || !session.folderId, data: { kind: 'session', machineId, id: session.sessionId, folderId: session.folderId, index } });
  const t = useT();
  const selected = active?.sessionId === session.sessionId && active?.machineId === machineId;
  // 停止按钮只在指针悬停这一行、或键盘焦点在这一行里时露出来：常驻时它紧挨取消置顶 / 关闭，
  // 鼠标扫过去顺手一点就把进程杀了。别人共享进来的会话不给停止入口。
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const showStop = hovered || focused;
  return (
    <div
      ref={el => { drag.setNodeRef(el); drop.setNodeRef(el); }}
      {...drag.listeners}
      {...drag.attributes}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}
      className="sess-item"
      onClick={() => { if (!editing) onOpen(machineId, session.sessionId, getRunningSessionCommand(session), session.cwd); }}
      onContextMenu={(e) => { e.preventDefault(); openMenu(e, { type: 'session', session, machineId }); }}
      style={{
        ...itemStyle(T, selected),
        // 已打开但未选中时给一个微亮底色，强调“已打开”状态
        ...(isOpened && !selected ? { background: T.accentDim } : {}),
        flexDirection: 'column', alignItems: 'stretch', gap: '2px',
        padding: '0.4rem 0.6rem', paddingLeft: `${0.6 + depth * 0.85}rem`,
        opacity: drag.isDragging ? 0.4 : 1,
        touchAction: DRAGGABLE_TOUCH_ACTION,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
        {/* 已打开标记：左侧高亮小圆点 */}
        {isOpened && (
          <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: T.accentFill, flexShrink: 0 }} />
        )}
        <span
          title={sessionLightTitle(session.isRunning, session.askOpen)}
          style={{
            width: '7px', height: '7px', borderRadius: '50%', flexShrink: 0,
            ...sessionLightStyle(T, session.isRunning, 4, session.askOpen),
          }}
        />
        <SessionTaskBadge taskIds={taskIds} onOpenTask={onOpenTask} T={T} />
        <MigrationBadge badge={migrationBadge} onClick={onOpenMigration ? (id) => onOpenMigration(machineId, session.sessionId, id) : undefined} />
        <SessionMessageBadge badge={msgBadge} />
        {editing ? (
          <EditableText value={getRunningSessionTitle(session)} onSubmit={onRename} onCancel={onCancelEdit} T={T} />
        ) : (
          <span style={{ color: T.textPrimary, fontSize: '0.78rem', fontWeight: 500, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {getRunningSessionTitle(session)}
          </span>
        )}
        {session._optimistic && (
          <span style={{ color: T.warning, fontSize: '0.62rem', animation: 'pulse 1.5s infinite', flexShrink: 0 }}>{t('sessions.restoring')}</span>
        )}
        {session.sharedBy && <span title={t('sessions.sharedBy', { user: session.sharedBy })} style={{ color: T.accent, fontSize: '0.62rem', flexShrink: 0, whiteSpace: 'nowrap' }}>{t('sessions.sharedBadge')}</span>}
        {/* 归属徽章：后端仅对 admin 下发 owner 字段。
            owner 为 null = 无主会话（仅 admin 可见），标成「无主」提示需要转交。
            已按归属人分组时组标题就是归属，不再逐行重复。 */}
        {scope == null && 'owner' in session && (
          <span
            title={session.owner ? t('sessions.ownerTitle', { owner: session.owner }) : t('sessions.unownedTitle')}
            style={{
              color: session.owner ? T.textMuted : T.warning,
              border: `1px solid ${session.owner ? T.border : T.warning}`,
              borderRadius: '3px', padding: '0 3px',
              fontSize: '0.6rem', flexShrink: 0, whiteSpace: 'nowrap',
            }}>{session.owner || t('sessions.unowned')}</span>
        )}
        <span style={{ color: T.textMuted, fontSize: '0.65rem', flexShrink: 0 }}>{timeAgo(session.mtime)}</span>
        {onUnpin && (
          <button
            onClick={e => { e.stopPropagation(); onUnpin(machineId, session.sessionId); }}
            onMouseDown={e => e.stopPropagation()}
            title={t('sessions.unpinTitle')}
            aria-label={t('sessions.unpinAria', { title: getRunningSessionTitle(session) })}
            style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', padding: '0 2px', flexShrink: 0, display: 'inline-flex', alignItems: 'center' }}><Icon name="pin-off" size={12} /></button>
        )}
        {/* 关闭（仅对已打开会话显示）：只关闭 Tab，不杀进程 */}
        {isOpened && onClose && (
          <button
            onClick={e => { e.stopPropagation(); onClose(machineId, session.sessionId); }}
            onMouseDown={e => e.stopPropagation()}
            title={t('sessions.closeTabTitle')} aria-label={t('sessions.closeTabTitle')}
            style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', padding: '0 3px', flexShrink: 0, display: 'inline-flex', alignItems: 'center' }}><Icon name="close" size={12} /></button>
        )}
        {/* 停止此 session：真正杀进程。隐藏时用透明 + 不接指针（仍留在 Tab 序列里，键盘能走到它），
            点击区放大到 22px 见方，并与左边的取消置顶 / 关闭隔开一段 */}
        {onStop && canStopSession(session) && (
          <button
            className="sess-stop"
            onClick={e => { e.stopPropagation(); onStop(machineId, session.sessionId); }}
            onMouseDown={e => e.stopPropagation()}
            title={t('sessions.stopTitle')}
            aria-label={t('sessions.stopAria', { target: `${machineId}:${getRunningSessionTitle(session)}` })}
            style={{
              background: 'none', border: 'none', color: T.danger, cursor: 'pointer',
              minWidth: '22px', minHeight: '22px', padding: '2px 5px', marginLeft: '4px',
              lineHeight: 1, flexShrink: 0, borderRadius: T.radiusSm,
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              opacity: showStop ? 1 : 0, pointerEvents: showStop ? 'auto' : 'none',
              transition: 'opacity 0.12s',
            }}><Icon name="stop" size={12} /></button>
        )}
      </div>
      {/* 第二行：[机器名（置顶组 / 项目文件夹）] [仓库 ⑂ 分支] [工作树] cwd。有 git 标记时允许换行：一行放不下，后面的整枚落到下一行
          （工作树标记常与 cwd 同一行），侧栏窄的时候分支 / 工作树名也看得全。没有标记的行与从前完全一样。 */}
      <div style={{ display: 'flex', flexWrap: session.git ? 'wrap' : 'nowrap', alignItems: 'center', gap: '2px 5px', minWidth: 0 }}>
        {showMachine && (
          <span
            className="sess-machine"
            title={t('sessions.machineChipTitle', { machine: machineId })}
            style={{
              color: T.textSecondary, border: `1px solid ${T.border}`, borderRadius: '3px',
              padding: '0 3px', fontSize: '0.6rem', fontFamily: T.fontSans, flexShrink: 0, whiteSpace: 'nowrap',
            }}>{shortMachineId(machineId)}</span>
        )}
        <SessionBackendBadge session={session} T={T} />
        <SessionGitChip session={session} />
        <div
          className="sess-cwd"
          title={getRunningSessionDetail(session)}
          style={{ flex: session.git ? '1 1 3.5rem' : 1, minWidth: 0, color: T.textMuted, fontSize: '0.68rem', fontFamily: T.fontMono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {getRunningSessionDetail(session) || stripSessionPrefix(session.sessionId)}
        </div>
      </div>
    </div>
  );
}

// 一组会话行。置顶组、文件夹、开发机分组都渲染同一个 SessionItem，差别只在 rowProps
// （scope / showMachine / onUnpin）。list 是所在分组的状态：{ active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey }。
// 会话各带各的 machineId —— 一组里可能混着几台开发机的会话。
function SessionRows({ sessions, list, rowProps, T }) {
  const { active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey } = list;
  return sessions.map((s) => {
    const machineId = s.machineId || 'local';
    const k = sessionKey(machineId, s.sessionId);
    return (
      <SessionItem
        key={k} index={s.folderOrder} session={s} machineId={machineId} depth={0} active={active} {...rowProps}
        isOpened={openSessionKeys.has(k)}
        msgBadge={callbacks.messageBadges?.get(k)}
        taskIds={callbacks.sessionTasks?.get(k)} onOpenTask={callbacks.onOpenTask}
        migrationBadge={callbacks.sessionMigrations?.get(k)} onOpenMigration={callbacks.onMigrate}
        onOpen={callbacks.onOpen} onStop={callbacks.onStop} onClose={callbacks.onClose} openMenu={openMenu}
        filing={!!callbacks.folderPaths}
        editing={editingKey === `sess:${k}`}
        onRename={(v) => { callbacks.onRenameSession(machineId, s.sessionId, v); setEditingKey(null); }}
        onCancelEdit={() => setEditingKey(null)} T={T}
      />
    );
  });
}

// 分组标题按钮（开发机组、置顶组、项目文件夹共用）：整条可点，折叠 / 展开下面的内容。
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
        display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0,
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

// 分组标题右侧的计数：「N 会话」+ 有在跑的时「M 工作中」
// 管理员按人分组的组标题（OwnerGroup）也用它
function GroupCounts({ sessions, T }) {
  const t = useT();
  const runningCount = sessions.filter(s => s.isRunning).length;
  const total = t('sessions.groupSessions', { count: sessions.length });
  return (
    <>
      <span title={total} style={{ ...COUNT_TEXT, fontSize: '0.65rem', color: T.textMuted }}>{total}</span>
      {runningCount > 0 && <span style={{ fontSize: '0.62rem', color: T.working, flexShrink: 0, whiteSpace: 'nowrap' }}>{t('sessions.groupWorking', { count: runningCount })}</span>}
    </>
  );
}

// 一个分组自己的右键菜单 + inline 改名状态（置顶组、项目文件夹、开发机分组各持有一份）。
function useGroupMenu() {
  const [menu, setMenu] = useState(null);             // { x, y, target }
  const [editingKey, setEditingKey] = useState(null); // 'sess:<sessionKey>' | 'folder:<id>'
  const openMenu = (e, target) => setMenu({ x: e.clientX, y: e.clientY, target });
  return { menu, setMenu, openMenu, editingKey, setEditingKey };
}

/** 右键点的是会话时的菜单项（三个分组共用）。 */
function menuItemsForSession(callbacks, target, setEditingKey) {
  const { session, machineId } = target;
  return sessionMenuItems(callbacks, session, machineId, () => setEditingKey(`sess:${sessionKey(machineId, session.sessionId)}`));
}

// 置顶组：列表最上面，聚合各台开发机上被置顶的会话（数据与规则见 session-pins.js）。
// 没有置顶的会话时整组不渲染。
function PinnedGroup({ sessions, active, openSessionKeys, callbacks }) {
  const T = useTheme();
  const t = useT();
  const contentId = useId();
  const [collapsed, changeCollapsed] = useStoredCollapse('pinnedCollapsed');
  const { menu, setMenu, openMenu, editingKey, setEditingKey } = useGroupMenu();
  const containsActive = sessions.some(s => isSameSession(active, s.machineId, s.sessionId));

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
          {containsActive && <span title={t('sessions.currentInPinned')} style={{ fontSize: '0.62rem', color: T.accent, flexShrink: 0 }}>{t('sessions.current')}</span>}
          <GroupCounts sessions={sessions} T={T} />
        </GroupToggle>
      </div>
      <div id={contentId} hidden={collapsed}>
        {!collapsed && <div className="hare-expand">
          <SessionRows
            sessions={sessions} T={T}
            list={{ active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey }}
            rowProps={{ showMachine: true, onUnpin: (mid, sid) => callbacks.onPinSession(mid, sid, false) }}
          />
        </div>}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItemsForSession(callbacks, menu.target, setEditingKey)} onClose={() => setMenu(null)} />}
    </div>
  );
}

// 递归文件夹节点：可拖拽（改父级）、可作为放置目标、折叠/展开、右键菜单、inline 重命名。
// 文件夹不属于哪台开发机，里面的会话各带各的 machineId，行上标出机器名。
// list：所在分组的状态（active / openSessionKeys / callbacks / openMenu / editingKey / setEditingKey），原样透传给会话行
function FolderNode({ node, depth, collapse, list, T }) {
  const drop = useDroppable({ id: `drop-f:${node.id}`, data: { kind: 'folder', folderId: node.id } });
  const drag = useDraggable({ id: `f:${node.id}`, data: { kind: 'folder', id: node.id } });
  const t = useT();
  const { callbacks, openMenu, editingKey, setEditingKey } = list;
  const collapsed = collapse.isCollapsed(node.id);
  const editing = editingKey === `folder:${node.id}`;
  const count = node.sessions.length + node.children.length;

  return (
    <div className="folder-node" style={{ background: drop.isOver ? T.accentDim : 'transparent', borderRadius: T.radiusSm }}>
      <div
        ref={el => { drag.setNodeRef(el); drop.setNodeRef(el); }}
        {...drag.listeners}
        {...drag.attributes}
        className="folder-row"
        aria-label={t('sessions.folderAria', { name: node.name })}
        onClick={() => { if (!editing) collapse.toggle(node.id); }}
        onContextMenu={(e) => { e.preventDefault(); openMenu(e, { type: 'folder', node }); }}
        style={{
          display: 'flex', alignItems: 'center', gap: '4px',
          padding: '0.3rem 0.6rem', paddingLeft: `${0.6 + depth * 0.85}rem`,
          cursor: 'pointer', fontSize: '0.76rem', color: T.textSecondary,
          opacity: drag.isDragging ? 0.4 : 1,
          touchAction: DRAGGABLE_TOUCH_ACTION,
        }}
      >
        <span style={{ width: 12, flexShrink: 0, color: T.textMuted, display: 'inline-flex' }}><Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={12} /></span>
        <Icon name={collapsed ? 'folder' : 'folder-open'} size={14} />
        {editing ? (
          <EditableText
            value={node.name}
            onSubmit={(v) => { callbacks.onRenameFolder(node.id, v); setEditingKey(null); }}
            onCancel={() => setEditingKey(null)}
            T={T}
          />
        ) : (
          <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>{node.name}</span>
        )}
        {count > 0 && <span style={{ color: T.textMuted, fontSize: '0.62rem', flexShrink: 0 }}>{count}</span>}
      </div>
      {!collapsed && (
        // 文件夹内容区：左侧加一条竖线 + 左缩进，让「属于这个文件夹的东西」一眼可见层级。
        // 竖线缩进随 depth 递进对齐文件夹图标，子文件夹/会话自身 depth=0（缩进由这层容器提供）。
        <div className="hare-expand" style={{
          marginLeft: `${1.1 + depth * 0.85}rem`,
          borderLeft: `1px solid ${T.border}`,
          paddingLeft: '0.2rem',
        }}>
          {node.children.map(child => (
            <FolderNode key={child.id} node={child} depth={0} collapse={collapse} list={list} T={T} />
          ))}
          <SessionRows sessions={node.sessions} list={list} rowProps={{ showMachine: true }} T={T} />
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

// 项目文件夹：置顶组下面、开发机分组上面的一层（数据与规则见 docs/session-folders.md）。
// 树是登录用户自己的、不挂在任何一台开发机下面，一个文件夹里可以放任意几台机器的会话；
// 没归进文件夹的会话仍在下面按开发机显示。
//
// tree: all machines, in relay order.
// draggingFiled：正在拖一个已经在文件夹里的会话 —— 这时最下面多出一条「移出文件夹」的放置区
//   （下面的开发机分组同样能接，但会话全在文件夹里时一个开发机分组都没有，得有个固定的地方）。
// draggingNested：正在拖一个嵌在别的文件夹里的文件夹 —— 这时最下面多出一条「移到最外层」的放置区。
//   根级没有别的放置办法：树把这一层占满了，文件夹节点又包住各自的全部后代，「根级空白处」实际上不存在
//   （按真实布局只剩底部 2px，往最后一个文件夹下面拖不是落在它上面就是落到树外面）。
function ProjectFolderGroup({ tree, draggingFiled, draggingNested, active, openSessionKeys, callbacks }) {
  const T = useTheme();
  const t = useT();
  const contentId = useId();
  const collapse = useFolderCollapse(PROJECT_FOLDERS_SCOPE);
  const [collapsed, storeCollapsed] = useStoredCollapse('projectFoldersCollapsed');
  const { menu, setMenu, openMenu, editingKey, setEditingKey } = useGroupMenu();
  const changeCollapsed = (next) => { storeCollapsed(next); setMenu(null); };
  // 两条放置区只在拖到相应的东西时挂出来（draggingNested / draggingFiled）
  const rootDrop = useDroppable({ id: 'drop-project-root', data: { kind: 'root' } });
  const unfileDrop = useDroppable({ id: 'drop-unfile', data: { kind: 'unfile' } });
  const containsActive = tree.shown.some(s => isSameSession(active, s.machineId, s.sessionId));
  const list = { active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey };

  const menuItems = () => {
    if (!menu) return [];
    const { target } = menu;
    if (target.type !== 'folder') return menuItemsForSession(callbacks, target, setEditingKey);
    return [
      { label: t('sessions.menuRename'), icon: 'pencil', onClick: () => setEditingKey(`folder:${target.node.id}`) },
      { label: t('sessions.launchInFolder'), icon: 'plus', onClick: () => callbacks.onLaunchFolder(target.node.id) },
      { label: t('sessions.menuNewSubfolder'), icon: 'folder-plus', onClick: () => callbacks.onCreateFolder(t('sessions.newFolderName'), target.node.id) },
      null,
      { label: t('sessions.menuDeleteFolder'), icon: 'trash', danger: true, onClick: () => {
        if (confirm(t('sessions.deleteFolderConfirm'))) callbacks.onDeleteFolder(target.node.id);
      } },
    ];
  };

  return (
    <div style={{ marginBottom: '0.75rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '4px' }}>
        <GroupToggle
          className="project-toggle"
          ariaLabel={t(collapsed ? 'sessions.expandProjects' : 'sessions.collapseProjects')}
          title={t('sessions.projectsTitle')}
          collapsed={collapsed}
          onToggle={() => changeCollapsed(!collapsed)}
          contentId={contentId} highlighted={containsActive} T={T}
        >
          <Icon name="folder" size={13} />
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '0.75rem', fontWeight: 600 }}>{t('sessions.projectsHeading')}</span>
          {containsActive && <span title={t('sessions.currentInProjects')} style={{ fontSize: '0.62rem', color: T.accent, flexShrink: 0 }}>{t('sessions.current')}</span>}
          <GroupCounts sessions={tree.shown} T={T} />
        </GroupToggle>
        <button
          type="button"
          className="folder-add-btn"
          onClick={() => { changeCollapsed(false); callbacks.onCreateFolder(t('sessions.newFolderName'), null); }}
          title={t('sessions.newFolder')}
          aria-label={t('sessions.newFolder')}
          style={{ background: 'none', border: `1px solid ${T.border}`, color: T.textMuted, borderRadius: '4px', cursor: 'pointer', padding: '0 7px', minHeight: '34px', flexShrink: 0, display: 'inline-flex', alignItems: 'center' }}
        >
          <Icon name="folder-plus" size={15} />
        </button>
      </div>
      <div id={contentId} hidden={collapsed}>
        {!collapsed && <div className="hare-expand" style={{ borderRadius: T.radiusSm, paddingBottom: '2px', minHeight: '8px' }}>
          {tree.rootFolders.map(node => (
            <FolderNode key={node.id} node={node} depth={0} collapse={collapse} list={list} T={T} />
          ))}
          {tree.rootFolders.length === 0 && (
            <div className="project-empty" style={{ padding: '0.3rem 0.6rem', color: T.textMuted, fontSize: '0.7rem' }}>
              {t('sessions.projectsEmpty')}
            </div>
          )}
          {draggingNested && <DropStrip drop={rootDrop} className="project-unnest" text={t('sessions.dropToRoot')} T={T} />}
          {draggingFiled && <DropStrip drop={unfileDrop} className="project-unfile" text={t('sessions.dropToUnfile')} T={T} />}
        </div>}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems()} onClose={() => setMenu(null)} />}
    </div>
  );
}

// 单台机器的运行中分组：这台机器上没归进文件夹的会话 + 右键菜单。
// 整组是一个放置目标：把文件夹里的会话拖到任何一个开发机分组上 = 移出文件夹（它随后出现在自己那台机器的分组里）。
function MachineRunningGroup({ machineId, scope = null, sessions, active, openSessionKeys, callbacks }) {
  const T = useTheme();
  const t = useT();
  const contentId = useId();
  const [collapsed, storeCollapsed] = useStoredCollapse(
    scope == null ? `machineCollapsed:${machineId}` : `machineCollapsed:${scope}:${machineId}`
  );
  const { menu, setMenu, openMenu, editingKey, setEditingKey } = useGroupMenu();
  const changeCollapsed = (next) => {
    storeCollapsed(next);
    setMenu(null);
  };
  const containsActive = active?.machineId === machineId && sessions.some(s => s.sessionId === active.sessionId);
  const unfileDrop = useDroppable({ id: `drop-machine:${scope ?? ''}:${machineId}`, data: { kind: 'unfile' } });

  return (
    <div ref={unfileDrop.setNodeRef} style={{ marginBottom: '0.75rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '4px' }}>
        <GroupToggle
          className="machine-toggle"
          ariaLabel={t(collapsed ? 'sessions.expandMachine' : 'sessions.collapseMachine', { machine: machineId })}
          title={machineId}
          collapsed={collapsed}
          onToggle={() => changeCollapsed(!collapsed)}
          contentId={contentId} highlighted={containsActive} T={T}
        >
          <span style={{ flex: 1, minWidth: GROUP_NAME_MIN, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '0.75rem', fontWeight: 600 }}>{shortMachineId(machineId)}</span>
          {containsActive && <span title={t('sessions.currentMachineTitle')} style={{ fontSize: '0.62rem', color: T.accent, flexShrink: 0 }}>{t('sessions.current')}</span>}
          <GroupCounts sessions={sessions} T={T} />
        </GroupToggle>
      </div>
      <div id={contentId} hidden={collapsed}>
        {!collapsed && <div className="hare-expand" style={{ background: unfileDrop.isOver ? T.bgHover : 'transparent', borderRadius: T.radiusSm, paddingBottom: '2px', minHeight: '8px' }}>
          <SessionRows
            sessions={sessions} T={T} rowProps={{ scope }}
            list={{ active, openSessionKeys, callbacks, openMenu, editingKey, setEditingKey }}
          />
        </div>}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItemsForSession(callbacks, menu.target, setEditingKey)} onClose={() => setMenu(null)} />}
    </div>
  );
}

// 管理员看全部会话时的一级分组：一个归属人一组，组内再按开发机分
function OwnerGroup({ owner, isSelf, machines, active, openSessionKeys, callbacks }) {
  const T = useTheme();
  const t = useT();
  const contentId = useId();
  const [collapsed, changeCollapsed] = useStoredCollapse(`ownerCollapsed:${owner}`);
  const unowned = owner === UNOWNED_OWNER_KEY;
  const label = unowned ? t('sessions.unowned') : isSelf ? t('sessions.ownerSelf', { owner }) : owner;
  const all = machines.flatMap(m => m.sessions);
  const containsActive = machines.some(m => active?.machineId === m.machineId && m.sessions.some(s => s.sessionId === active.sessionId));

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
          display: 'flex', alignItems: 'center', gap: '6px', width: '100%',
          minHeight: '30px', padding: '4px 6px', marginBottom: '4px',
          cursor: 'pointer', textAlign: 'left',
          background: 'none', border: 'none', borderBottom: `1px solid ${T.border}`,
          color: unowned ? T.warning : T.textPrimary, fontFamily: T.fontSans,
        }}
      >
        <Icon name="chevron-right" size={12} style={{ transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.12s' }} />
        <Icon name="user" size={13} />
        <span style={{ flex: 1, minWidth: GROUP_NAME_MIN, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '0.78rem', fontWeight: 700 }}>{label}</span>
        {collapsed && containsActive && <span title={t('sessions.currentInGroup')} style={{ fontSize: '0.62rem', color: T.accent, flexShrink: 0 }}>{t('sessions.current')}</span>}
        <GroupCounts sessions={all} T={T} />
      </button>
      <div id={contentId} hidden={collapsed} className="hare-expand" style={{ paddingLeft: '0.5rem' }}>
        {!collapsed && machines.map(m => (
          <MachineRunningGroup
            key={m.machineId} machineId={m.machineId} scope={owner}
            sessions={m.sessions} active={active}
            openSessionKeys={openSessionKeys} callbacks={callbacks}
          />
        ))}
      </div>
    </div>
  );
}

// 「会话」页签。从上到下：置顶组 → 项目文件夹 → （管理员看全部时按人）→ 按开发机。
// projectFolders：这个人的文件夹树 [{ id, name, parentId }]；null = relay 不支持（旧版本），这一层与菜单里的文件夹项都不出现。
function RunningTab({ onShare, activeSessions, projectFolders = null, openTerminals = [], active, selfUsername, onOpen, onStop, onClose, onRenameSession, onPinSession, onMoveSession, onCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, onLaunchFolder, messageBadges, onViewMessages, taskActions, migrationActions }) {
  const T = useTheme();
  const t = useT();
  // 鼠标：移动 5px 即开拖（避免点击会话项 attach 终端被误判为拖拽）。
  // 触屏：长按 250ms 才开拖，之前划动超过 5px 取消拖拽还给
  // 浏览器滚动 —— 否则手机上整个会话列表都滑不动（见 dnd-activation.js）。
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: MOUSE_DRAG_ACTIVATION }),
    useSensor(TouchSensor, { activationConstraint: TOUCH_DRAG_ACTIVATION }),
  );
  // 正在拖的东西（drag 的 data）。只用来决定要不要露出「移出文件夹」的放置区
  const [dragging, setDragging] = useState(null);
  // 已打开会话的集合：来自浏览器 openTerminals，用于在会话列表里标记“已打开”。
  // 键带 machineId：两台机器上同名 tmux 会话不能互相标成已打开（见 session-key.js）
  const openSessionKeys = new Set(openTerminals.map(term => sessionKey(term.machineId, term.sessionId)));
  // 置顶的会话聚到最上面的置顶组（跨开发机），不在下面再出现一次
  const { pinned, rest } = splitPinned(activeSessions);
  // 归进文件夹的在项目文件夹里（跨开发机），剩下没归类的才按开发机显示
  const folders = projectFolders || [];
  const tree = buildProjectTree(folders, rest);
  const byMachine = tree.unfiled.reduce((acc, s) => {
    const mid = s.machineId || 'local';
    (acc[mid] = acc[mid] || []).push(s);
    return acc;
  }, {});
  // 管理员看全部会话：先按人分组再按机器（不需要分组时为 null，见 groupRunningByOwner）
  const ownerGroups = groupRunningByOwner(tree.unfiled, selfUsername);

  const dropPlacement = useRef('inside');
  const detectCollision = (args) => {
    const hits = projectCollision(args);
    if (hits.length) {
      const hit = args.droppableContainers.find(c => c.id === hits[0].id);
      const rect = args.droppableRects.get(hit.id);
      const fraction = (args.pointerCoordinates.y - rect.top) / rect.height;
      dropPlacement.current = hit.data.current.kind === 'folder'
        ? (fraction < 0.25 ? 'before' : fraction > 0.75 ? 'after' : 'inside')
        : (fraction < 0.5 ? 'before' : 'after');
    }
    return hits;
  };
  const handleDragEnd = (event) => {
    setDragging(null);
    const action = resolveDrop(event.active.data.current, event.over?.data.current, folders, dropPlacement.current);
    if (action?.type === 'move_session') onMoveSession(action.machineId, action.sessionId, action.folderId, ...(action.position === undefined ? [] : [action.position]));
    else if (action?.type === 'move_folder') onMoveFolder(action.folderId, action.parentId, ...(action.position === undefined ? [] : [action.position]));
  };

  // onClose：关闭已打开 Tab（不杀进程），随 callbacks 一路透传到 SessionItem
  // folderPaths：「移到文件夹」菜单的目标（带层级路径）；relay 不支持项目文件夹时为 null，菜单里没有这几项
  // messageBadges / onViewMessages：会话间消息（relay 不支持时都不给，行内没有徽标、菜单没有「查看消息」）
  // taskActions：任务看板（sessionTasks / isTaskWorker / onAssignTask / onToggleWorker / onOpenTask），relay 不支持时不给
  // migrationActions：跨机迁移（sessionMigrations / migrationFor / onMigrate），relay 不支持时不给
  const callbacks = {
    onShare, onOpen, onStop, onClose, onRenameSession, onPinSession, onMoveSession, onCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, onLaunchFolder,
    folderPaths: projectFolders ? flattenFolderPaths(projectFolders) : null,
    messageBadges, onViewMessages, ...taskActions, ...migrationActions,
  };

  return (
    <div style={{ flex: 1, overflowY: 'auto', padding: '0.5rem' }}>
      <style>{`.owner-toggle:hover { color: ${T.accent} !important; } .owner-toggle:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 2px; } .machine-toggle:hover, .pinned-toggle:hover, .project-toggle:hover { border-color: ${T.accent} !important; } .machine-toggle:focus-visible, .pinned-toggle:focus-visible, .project-toggle:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 2px; } .sess-item:hover { background: ${T.bgHover} !important; color: ${T.textPrimary} !important; }`}</style>
      <DndContext
        sensors={sensors}
        collisionDetection={detectCollision}
        onDragStart={(event) => setDragging(event.active.data.current)}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setDragging(null)}
      >
        {pinned.length > 0 && (
          <PinnedGroup sessions={pinned} active={active} openSessionKeys={openSessionKeys} callbacks={callbacks} />
        )}
        {projectFolders && (
          <ProjectFolderGroup
            tree={tree}
            draggingFiled={dragging?.kind === 'session' && dragging.folderId != null}
            draggingNested={dragging?.kind === 'folder' && folders.some(f => f.id === dragging.id && f.parentId != null)}
            active={active} openSessionKeys={openSessionKeys} callbacks={callbacks}
          />
        )}
        {ownerGroups ? ownerGroups.map(g => (
          <OwnerGroup
            key={g.owner} owner={g.owner} isSelf={g.owner === selfUsername}
            machines={g.machines} active={active}
            openSessionKeys={openSessionKeys} callbacks={callbacks}
          />
        )) : Object.entries(byMachine).map(([machineId, sess]) => (
          <MachineRunningGroup
            key={machineId} machineId={machineId} sessions={sess} active={active}
            openSessionKeys={openSessionKeys} callbacks={callbacks}
          />
        ))}
      </DndContext>
      {activeSessions.length === 0 && <EmptyState text={t('sessions.noRunning')} />}
    </div>
  );
}

// ── 历史 Tab ──────────────────────────────────────────────────
function HistoryTab({ historySessions, active, onOpen, onLaunch, onDelete }) {
  const T = useTheme();
  const t = useT();
  const [historyMachine, setHistoryMachine] = useState('');

  const byMachine = historySessions.reduce((acc, s) => {
    const mid = s.machineId || 'local';
    (acc[mid] = acc[mid] || []).push(s);
    return acc;
  }, {});

  const machineIds = Object.keys(byMachine);
  const curMachine = byMachine[historyMachine] ? historyMachine : '';
  const visibleHistory = curMachine ? byMachine[curMachine] : historySessions;

  const renderSession = (s) => (
    <div
      key={sessionKey(s.machineId, s.sessionId)}
      className="hist-item"
      style={{
        ...itemStyle(T, isSameSession(active, s.machineId || 'local', s.sessionId)),
        flexDirection: 'column', alignItems: 'stretch', gap: '2px',
        padding: '0.4rem 0.6rem',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
        <span style={{ color: T.textPrimary, fontSize: '0.78rem', fontWeight: 500, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {s.cwd?.split('/').pop() || '/'}
        </span>
        {s.gitBranch && (
          <span style={{
            background: T.accentDim, color: T.accent,
            borderRadius: T.radiusPill, padding: '1px 6px',
            fontSize: '0.62rem', fontWeight: 500, flexShrink: 0,
          }}>{s.gitBranch}</span>
        )}
        <span style={{ color: T.textMuted, fontSize: '0.62rem', flexShrink: 0 }}>
          <span title={s.machineId}>{shortMachineId(s.machineId)}</span> · {s.timestamp?.slice(0, 10)}
        </span>
      </div>
      {s.summary ? (
        <div style={{ color: T.textMuted, fontSize: '0.68rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {s.summary}
        </div>
      ) : (
        <span style={{ background: T.bgHover, color: T.textMuted, borderRadius: T.radiusPill, padding: '1px 6px', fontSize: '0.6rem' }}>{t('sessions.emptySession')}</span>
      )}
      <div className="hist-actions" style={{ display: 'flex', gap: '4px', marginTop: '3px' }}>
        {(!s.tool || s.tool === 'claude') && <>
          <button
            className="hist-btn"
            title={t('sessions.launchCodexTitle')}
            // 新建 = 一个全新的会话，必须新起 sessionId（走 onLaunch → createSessionId）。
            // 借用这条历史的 Claude UUID 的话：这个 UUID 已经被恢复过（tmux 里有 cc-<uuid>）时
            // 开发机会直接 attach 到那个 claude，而不是起 codex；标签也会和「恢复」撞成同一个。
            onClick={e => { e.stopPropagation(); onLaunch(s.cwd, DEFAULT_LAUNCH_COMMAND, s.machineId || 'local'); }}
            style={{
              background: T.bgCard, border: `1px solid ${T.border}`,
              color: T.success, borderRadius: '4px',
              cursor: 'pointer', padding: '1px 7px', fontSize: '0.7rem',
              fontFamily: T.fontSans, transition: 'background 0.12s', ...HIST_BTN_ROW,
            }}><Icon name="play" size={11} />{t('sessions.historyNew')}</button>
          <button
            className="hist-btn"
            title={`claude --resume ${s.sessionId}`}
            onClick={e => { e.stopPropagation(); onOpen(s.machineId || 'local', s.sessionId, ['claude', '--resume', s.sessionId], s.cwd); }}
            style={{
              background: T.bgCard, border: `1px solid ${T.border}`,
              color: T.accent, borderRadius: '4px',
              cursor: 'pointer', padding: '1px 7px', fontSize: '0.7rem',
              fontFamily: T.fontSans, transition: 'background 0.12s', ...HIST_BTN_ROW,
            }}><Icon name="restore" size={11} />{t('sessions.historyResume')}</button>
        </>}
        {onDelete && (
        <button
          className="hist-btn"
          title={t('sessions.historyDeleteTitle')}
          onClick={e => { e.stopPropagation(); onDelete(s.machineId || 'local', s.sessionId); }}
          style={{
            background: T.bgCard, border: `1px solid ${T.border}`,
            color: T.danger, borderRadius: '4px',
            cursor: 'pointer', padding: '1px 7px', fontSize: '0.7rem',
            fontFamily: T.fontSans, transition: 'background 0.12s', ...HIST_BTN_ROW,
          }}><Icon name="trash" size={11} />{t('sessions.historyDelete')}</button>
        )}
      </div>
    </div>
  );

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <style>{`
        .hist-item:hover { background: ${T.bgHover} !important; }
        .hist-actions { opacity: 0; transition: opacity 0.15s; }
        .hist-item:hover .hist-actions { opacity: 1 !important; }
        .hist-btn:hover { background: ${T.bgBase} !important; }
        .mach-chip:hover { border-color: ${T.accent} !important; }
      `}</style>
      {/* 筛选仅影响历史；默认看全部机器。 */}
      {machineIds.length > 0 && (
        <div style={{
          display: 'flex', gap: '4px', flexWrap: 'wrap',
          padding: '6px 8px', borderBottom: `1px solid ${T.border}`, flexShrink: 0,
        }}>
          {['', ...machineIds].map(mid => {
            const sel = mid === curMachine;
            return (
              <button
                key={mid}
                className="mach-chip"
                onClick={() => setHistoryMachine(mid)}
                aria-pressed={sel}
                title={mid}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: '4px',
                  padding: '3px 9px', borderRadius: T.radiusPill,
                  background: sel ? T.accentDim : 'transparent',
                  border: `1px solid ${sel ? T.accent : T.border}`,
                  color: sel ? T.accent : T.textMuted,
                  cursor: 'pointer', fontSize: '0.68rem', fontWeight: sel ? 600 : 400,
                  fontFamily: T.fontSans, transition: 'background-color 0.12s, border-color 0.12s, color 0.12s, opacity 0.12s, box-shadow 0.12s',
                  maxWidth: '160px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}
              >
                {mid ? shortMachineId(mid) : t('dashboard.allMachines')}
                <span style={{
                  background: sel ? T.accentFill : 'rgba(128,128,128,0.18)',
                  color: sel ? T.onAccent : T.textMuted,
                  borderRadius: T.radiusPill, padding: '0 5px', fontSize: '0.58rem', fontWeight: 600,
                }}>{mid ? byMachine[mid].length : historySessions.length}</span>
              </button>
            );
          })}
        </div>
      )}
      <div style={{ flex: 1, overflowY: 'auto', padding: '0.5rem' }}>
        {visibleHistory.map(renderSession)}
        {historySessions.length === 0 && <EmptyState text={t('sessions.noHistory')} />}
      </div>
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
export default function SessionTabs({ initialTab = 'running', token, selfUsername, activeSessions, projectFolders = /** @type {import('./useProjectFolders').ProjectFolder[] | null} */ (null), historySessions, openTerminals, active, onOpen, onClose, onDelete, onStop, onRenameSession, onPinSession, onMoveSession, onCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, onLaunchFolder, ws, machines, onLaunch, onPreviewMd, messageBadges, onViewMessages, taskActions, migrationActions, machineSuggestion, onRequestMachineSuggestion }) {
  const T = useTheme();
  const t = useT();
  // 默认进「会话」Tab（原“运行中”，已合并“已打开”）；从折叠的窄条点进来时由 initialTab 指定
  const [tab, setTab] = useState(initialTab);
  const [sharingSession, setSharingSession] = useState(null);

  const tabs = [
    { key: 'running', label: t('sessions.tabSessions'), count: activeSessions.length },
    { key: 'history', label: t('sessions.tabHistory'), count: historySessions.length },
    { key: 'files',   label: t('sessions.tabFiles') },
  ];

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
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
            className="tab-btn"
            onClick={() => setTab(key)}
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

      {sharingSession && <SessionSharing token={token} session={sharingSession} onClose={() => setSharingSession(null)} />}
      {tab === 'running' && <RunningTab onShare={setSharingSession} activeSessions={activeSessions} projectFolders={projectFolders} openTerminals={openTerminals} active={active} selfUsername={selfUsername} onOpen={onOpen} onStop={onStop} onClose={onClose} onRenameSession={onRenameSession} onPinSession={onPinSession} onMoveSession={onMoveSession} onCreateFolder={onCreateFolder} onRenameFolder={onRenameFolder} onDeleteFolder={onDeleteFolder} onMoveFolder={onMoveFolder} onLaunchFolder={onLaunchFolder} messageBadges={messageBadges} onViewMessages={onViewMessages} taskActions={taskActions} migrationActions={migrationActions} />}
      {tab === 'history' && <HistoryTab historySessions={historySessions} active={active} onOpen={onOpen} onLaunch={onLaunch} onDelete={onDelete} />}
      {tab === 'files'   && <FileBrowser ws={ws} machines={machines} historySessions={historySessions} onLaunch={onLaunch} onPreviewMd={onPreviewMd} machineSuggestion={machineSuggestion} onRequestMachineSuggestion={onRequestMachineSuggestion} />}
    </div>
  );
}
