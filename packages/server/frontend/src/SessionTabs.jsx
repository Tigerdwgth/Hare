import { useState, useRef, useEffect, useId } from 'react';
import { DndContext, useDraggable, useDroppable, MouseSensor, TouchSensor, useSensor, useSensors } from '@dnd-kit/core';
import { useTheme } from './theme';
import { SESSION_WORKING_LABEL, sessionLightStyle, sessionLightTitle } from './session-light';
import FileBrowser from './FileBrowser';
import { DEFAULT_LAUNCH_COMMAND } from './launch-config';
import { buildSessionTree, flattenFolderPaths, isDescendant, groupRunningByOwner, UNOWNED_OWNER_KEY } from './folder-tree';
import useFolderCollapse from './useFolderCollapse';
import useStoredCollapse from './useStoredCollapse';
import { splitPinned } from './session-pins';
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

// 任务看板（docs/agent-tasks.md 6.1）在会话右键菜单里的两项。relay 不支持任务时 onAssignTask 不给，一项都不出。
function taskMenuItems(callbacks, machineId, sessionId) {
  if (!callbacks.onAssignTask) return [];
  const on = callbacks.isTaskWorker(machineId, sessionId);
  return [
    { label: '📋 派任务给它…', onClick: () => callbacks.onAssignTask(machineId, sessionId) },
    { label: on ? '接活 ✓' : '接活', onClick: () => callbacks.onToggleWorker(machineId, sessionId, !on) },
  ];
}

// agent 跨机迁移（docs/agent-tasks.md 6.1）在会话右键菜单里的一项。relay 不支持迁移时 onMigrate 不给，这一项不出。
// 这个会话有没结束的迁移 →「迁移中…」打开同一个对话框看进度；否则能迁（三家 agent、绑定了对话、自己的）才给「迁移到…」。
function migrateMenuItems(callbacks, session, machineId) {
  if (!callbacks.onMigrate) return [];
  const sid = session.sessionId;
  const open = callbacks.migrationFor(machineId, sid);
  if (isOpenMigration(open)) return [{ label: '🚚 迁移中…', onClick: () => callbacks.onMigrate(machineId, sid, open.id) }];
  if (!canMigrate(session)) return [];
  return [{ label: '🚚 迁移到…', onClick: () => callbacks.onMigrate(machineId, sid, null) }];
}

// 状态灯旁的任务号：这个会话正在做的任务（进行中、认领者是它）。点一下在看板上打开那个任务。
function SessionTaskBadge({ taskIds, onOpenTask, T }) {
  if (!taskIds?.length) return null;
  const [first, ...rest] = taskIds;
  return (
    <span
      className="sess-task-badge"
      role="button"
      title={`正在做 ${taskIds.join('、')}（点击在看板上打开）`}
      onClick={e => { e.stopPropagation(); onOpenTask?.(first); }}
      onMouseDown={e => e.stopPropagation()}
      style={{
        color: T.accent, border: `1px solid ${T.borderAccent}`, borderRadius: '3px', padding: '0 3px',
        fontSize: '0.6rem', fontFamily: T.fontMono, flexShrink: 0, whiteSpace: 'nowrap', cursor: 'pointer',
      }}
    >{first}{rest.length > 0 ? ` +${rest.length}` : ''}</span>
  );
}

function timeAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - new Date(ts).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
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

// ── 会话 Tab：多级文件夹分组 + 重命名 + 拖拽 ────────────────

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

// 单个运行中会话项（可拖拽、右键菜单、inline 重命名），复用原两行 DOM 结构
// isOpened：该会话是否已在浏览器中打开（machineId + sessionId 在 openTerminals 里）
// onClose：关闭已打开的 Tab（只关 tab 不杀进程），仅对已打开会话显示 ✕
// scope：按归属人分组时的组名（null = 不分组）。拖拽 id 带上它，跨组拖放据此拒绝。
// onUnpin：给了就是「置顶组里的一行」—— 组里混着几台开发机的会话，所以行内标出是哪台机器，
//   多一个 📌 一点即取消置顶；并且不能拖（拖拽是往本机文件夹里放，置顶组不属于任何一台机器）。
// msgBadge：会话间消息徽标（未读数 / ⇄ 等回复 / ⏸ 排队），见 SessionMessageBadge.jsx
// taskIds / onOpenTask：它正在做的任务号（看板，relay 不支持时不给）
// migrationBadge / onOpenMigration：迁移标记（迁移中 / 迁入中 / 迁移失败 / 已迁到…），点它打开迁移对话框；relay 不支持时不给
function SessionItem({ session, machineId, scope = null, depth, active, isOpened, onOpen, onStop, onClose, onUnpin, openMenu, editing, onRename, onCancelEdit, msgBadge, taskIds, onOpenTask, migrationBadge, onOpenMigration, T }) {
  const drag = useDraggable({
    id: `${onUnpin ? 'pin' : 's'}:${scope ?? ''}:${machineId}:${session.sessionId}`,
    data: { kind: 'session', machineId, scope, id: session.sessionId },
    disabled: !!onUnpin,
  });
  const selected = active?.sessionId === session.sessionId && active?.machineId === machineId;
  // ■ 停止只在指针悬停这一行、或键盘焦点在这一行里时露出来：常驻时它紧挨 📌 / ✕，
  // 鼠标扫过去顺手一点就把进程杀了。别人共享进来的会话不给停止入口。
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const showStop = hovered || focused;
  return (
    <div
      ref={drag.setNodeRef}
      {...drag.listeners}
      {...drag.attributes}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}
      className="sess-item"
      onClick={() => { if (!editing) onOpen(machineId, session.sessionId, getRunningSessionCommand(session), session.cwd); }}
      onContextMenu={(e) => { e.preventDefault(); openMenu(e, { type: 'session', session }); }}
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
          <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: T.accent, flexShrink: 0 }} />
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
          <span style={{ color: T.warning, fontSize: '0.62rem', animation: 'pulse 1.5s infinite', flexShrink: 0 }}>恢复中…</span>
        )}
        {session.sharedBy && <span title={`由 ${session.sharedBy} 共享`} style={{ color: T.accent, fontSize: '0.62rem' }}>共享</span>}
        {/* 归属徽章：后端仅对 admin 下发 owner 字段。
            owner 为 null = 无主会话（仅 admin 可见），标成「无主」提示需要转交。
            已按归属人分组时组标题就是归属，不再逐行重复。 */}
        {scope == null && 'owner' in session && (
          <span
            title={session.owner ? `归属：${session.owner}` : '无主会话：仅管理员可见，建议转交给使用者'}
            style={{
              color: session.owner ? T.textMuted : T.warning,
              border: `1px solid ${session.owner ? T.border : T.warning}`,
              borderRadius: '3px', padding: '0 3px',
              fontSize: '0.6rem', flexShrink: 0, whiteSpace: 'nowrap',
            }}>{session.owner || '无主'}</span>
        )}
        <span style={{ color: T.textMuted, fontSize: '0.65rem', flexShrink: 0 }}>{timeAgo(session.mtime)}</span>
        {onUnpin && (
          <button
            onClick={e => { e.stopPropagation(); onUnpin(machineId, session.sessionId); }}
            onMouseDown={e => e.stopPropagation()}
            title="取消置顶"
            aria-label={`取消置顶 ${getRunningSessionTitle(session)}`}
            style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px', fontSize: '0.66rem', flexShrink: 0 }}>📌</button>
        )}
        {/* ✕ 仅对已打开会话显示：只关闭 Tab，不杀进程 */}
        {isOpened && onClose && (
          <button
            onClick={e => { e.stopPropagation(); onClose(machineId, session.sessionId); }}
            onMouseDown={e => e.stopPropagation()}
            title="关闭此 Tab（不杀进程）"
            style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', padding: '0 3px', fontSize: '0.7rem', flexShrink: 0 }}>✕</button>
        )}
        {/* ■ 停止此 session：真正杀进程。隐藏时用透明 + 不接指针（仍留在 Tab 序列里，键盘能走到它），
            点击区放大到 22px 见方，并与左边的 📌 / ✕ 隔开一段 */}
        {onStop && canStopSession(session) && (
          <button
            className="sess-stop"
            onClick={e => { e.stopPropagation(); onStop(machineId, session.sessionId); }}
            onMouseDown={e => e.stopPropagation()}
            title="停止此 session"
            aria-label={`停止 ${machineId}:${getRunningSessionTitle(session)}`}
            style={{
              background: 'none', border: 'none', color: T.danger, cursor: 'pointer',
              minWidth: '22px', minHeight: '22px', padding: '2px 5px', marginLeft: '4px',
              fontSize: '0.78rem', lineHeight: 1, flexShrink: 0, borderRadius: T.radiusSm,
              opacity: showStop ? 1 : 0, pointerEvents: showStop ? 'auto' : 'none',
              transition: 'opacity 0.12s',
            }}>■</button>
        )}
      </div>
      {/* 第二行：[机器名（置顶组）] [仓库 ⑂ 分支] [工作树] cwd。有 git 标记时允许换行：一行放不下，后面的整枚落到下一行
          （工作树标记常与 cwd 同一行），侧栏窄的时候分支 / 工作树名也看得全。没有标记的行与从前完全一样。 */}
      <div style={{ display: 'flex', flexWrap: session.git ? 'wrap' : 'nowrap', alignItems: 'center', gap: '2px 5px', minWidth: 0 }}>
        {onUnpin && (
          <span
            className="sess-machine"
            title={`开发机 ${machineId}`}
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

// 分组标题按钮（开发机组、置顶组共用）：整条可点，折叠 / 展开下面的内容。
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
      <span aria-hidden="true" style={{ flexShrink: 0, transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.12s' }}>▸</span>
      {children}
    </button>
  );
}

// 分组标题右侧的计数：「N 会话」+ 有在跑的时「M 工作中」
function GroupCounts({ sessions, T }) {
  const runningCount = sessions.filter(s => s.isRunning).length;
  return (
    <>
      <span style={{ fontSize: '0.65rem', color: T.textMuted, flexShrink: 0 }}>{sessions.length} 会话</span>
      {runningCount > 0 && <span style={{ fontSize: '0.62rem', color: T.working, flexShrink: 0 }}>{runningCount} {SESSION_WORKING_LABEL}</span>}
    </>
  );
}

// 置顶组：列表最上面，聚合各台开发机上被置顶的会话（数据与规则见 session-pins.js）。
// 没有置顶的会话时整组不渲染。
function PinnedGroup({ sessions, active, openSessionKeys, callbacks }) {
  const T = useTheme();
  const contentId = useId();
  const [collapsed, changeCollapsed] = useStoredCollapse('pinnedCollapsed');
  const [menu, setMenu] = useState(null);             // { x, y, target }
  const [editingKey, setEditingKey] = useState(null); // 正在改名的那一行的 sessionKey
  const containsActive = sessions.some(s => isSameSession(active, s.machineId, s.sessionId));

  const menuItems = () => {
    if (!menu) return [];
    const { session } = menu.target;
    return [
      { label: '取消置顶', onClick: () => callbacks.onPinSession(session.machineId, session.sessionId, false) },
      ...(callbacks.onViewMessages ? [{ label: '✉ 查看消息', onClick: () => callbacks.onViewMessages(session.machineId, session.sessionId) }] : []),
      ...taskMenuItems(callbacks, session.machineId, session.sessionId),
      ...migrateMenuItems(callbacks, session, session.machineId),
      ...(session.canShare ? [{ label: '共享窗口…', onClick: () => callbacks.onShare(session) }] : []),
      { label: '✎ 重命名', onClick: () => setEditingKey(sessionKey(session.machineId, session.sessionId)) },
      ...conversationMenuItems(session),
    ];
  };

  return (
    <div style={{ marginBottom: '0.75rem' }}>
      <div style={{ display: 'flex', marginBottom: '4px' }}>
        <GroupToggle
          className="pinned-toggle"
          ariaLabel={`${collapsed ? '展开' : '收起'}置顶`}
          title="置顶的会话（可来自不同开发机）"
          collapsed={collapsed}
          onToggle={() => { changeCollapsed(!collapsed); setMenu(null); }}
          contentId={contentId} highlighted={containsActive} T={T}
        >
          <span aria-hidden="true" style={{ flexShrink: 0, fontSize: '0.7rem' }}>📌</span>
          <span style={{ flex: 1, minWidth: 0, fontSize: '0.75rem', fontWeight: 600 }}>置顶</span>
          {containsActive && <span title="当前会话在置顶组里" style={{ fontSize: '0.62rem', color: T.accent, flexShrink: 0 }}>当前</span>}
          <GroupCounts sessions={sessions} T={T} />
        </GroupToggle>
      </div>
      <div id={contentId} hidden={collapsed}>
        {!collapsed && <div className="hare-expand">
          {sessions.map((s) => {
            const k = sessionKey(s.machineId, s.sessionId);
            return (
              <SessionItem
                key={k} session={s} machineId={s.machineId} depth={0} active={active}
                isOpened={openSessionKeys.has(k)}
                onOpen={callbacks.onOpen} onStop={callbacks.onStop} onClose={callbacks.onClose}
                onUnpin={(mid, sid) => callbacks.onPinSession(mid, sid, false)}
                msgBadge={callbacks.messageBadges?.get(k)}
                taskIds={callbacks.sessionTasks?.get(k)} onOpenTask={callbacks.onOpenTask}
                migrationBadge={callbacks.sessionMigrations?.get(k)} onOpenMigration={callbacks.onMigrate}
                openMenu={(e, target) => setMenu({ x: e.clientX, y: e.clientY, target })}
                editing={editingKey === k}
                onRename={(v) => { callbacks.onRenameSession(s.machineId, s.sessionId, v); setEditingKey(null); }}
                onCancelEdit={() => setEditingKey(null)} T={T}
              />
            );
          })}
        </div>}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems()} onClose={() => setMenu(null)} />}
    </div>
  );
}

// 递归文件夹节点：可拖拽（改父级）、可作为放置目标、折叠/展开、右键菜单、inline 重命名
// openSessionKeys：已打开会话的 sessionKey 集合（Set，见 session-key.js），用于标记“已打开”状态并透传给 SessionItem
// 同一个文件夹可能作为祖先同时出现在几个人的分组里，dnd id 必须带 scope 才不撞
function FolderNode({ node, machineId, scope = null, depth, active, openSessionKeys, collapse, callbacks, openMenu, editingKey, setEditingKey, T }) {
  const drop = useDroppable({ id: `drop-f:${scope ?? ''}:${machineId}:${node.id}`, data: { machineId, scope, folderId: node.id } });
  const drag = useDraggable({ id: `f:${scope ?? ''}:${machineId}:${node.id}`, data: { kind: 'folder', machineId, scope, id: node.id } });
  const collapsed = collapse.isCollapsed(node.id);
  const editing = editingKey === `folder:${node.id}`;
  const count = node.sessions.length + node.children.length;

  return (
    <div ref={drop.setNodeRef} style={{ background: drop.isOver ? T.accentDim : 'transparent', borderRadius: T.radiusSm }}>
      <div
        ref={drag.setNodeRef}
        {...drag.listeners}
        {...drag.attributes}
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
        <span style={{ width: 12, flexShrink: 0, color: T.textMuted, fontSize: '0.7rem' }}>{collapsed ? '▸' : '▾'}</span>
        <span style={{ flexShrink: 0 }}>📁</span>
        {editing ? (
          <EditableText
            value={node.name}
            onSubmit={(v) => { callbacks.onRenameFolder(machineId, node.id, v); setEditingKey(null); }}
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
            <FolderNode
              key={child.id} node={child} machineId={machineId} scope={scope} depth={0} active={active}
              openSessionKeys={openSessionKeys}
              collapse={collapse} callbacks={callbacks} openMenu={openMenu}
              editingKey={editingKey} setEditingKey={setEditingKey} T={T}
            />
          ))}
          {node.sessions.map(s => (
            <SessionItem
              key={s.sessionId} session={s} machineId={machineId} scope={scope} depth={0} active={active}
              isOpened={openSessionKeys.has(sessionKey(machineId, s.sessionId))}
              msgBadge={callbacks.messageBadges?.get(sessionKey(machineId, s.sessionId))}
              taskIds={callbacks.sessionTasks?.get(sessionKey(machineId, s.sessionId))} onOpenTask={callbacks.onOpenTask}
              migrationBadge={callbacks.sessionMigrations?.get(sessionKey(machineId, s.sessionId))} onOpenMigration={callbacks.onMigrate}
              onOpen={callbacks.onOpen} onStop={callbacks.onStop} onClose={callbacks.onClose} openMenu={openMenu}
              editing={editingKey === `sess:${s.sessionId}`}
              onRename={(v) => { callbacks.onRenameSession(machineId, s.sessionId, v); setEditingKey(null); }}
              onCancelEdit={() => setEditingKey(null)} T={T}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// 单台机器的运行中分组：文件夹树 + 根级会话 + 右键菜单
// allowCreateFolder：新建的文件夹归当前登录用户，放在别人的分组里建会「跑」到自己组，所以那里不给建
function MachineRunningGroup({ machineId, scope = null, sessions, folders, active, openSessionKeys, callbacks, allowCreateFolder = true }) {
  const T = useTheme();
  const collapse = useFolderCollapse(machineId);
  const contentId = useId();
  const [collapsed, storeCollapsed] = useStoredCollapse(
    scope == null ? `machineCollapsed:${machineId}` : `machineCollapsed:${scope}:${machineId}`
  );
  const changeCollapsed = (next) => {
    storeCollapsed(next);
    setMenu(null);
  };
  const containsActive = active?.machineId === machineId && sessions.some(s => s.sessionId === active.sessionId);
  const [menu, setMenu] = useState(null);          // { x, y, target }
  const [editingKey, setEditingKey] = useState(null); // 'sess:<id>' | 'folder:<id>'
  const { rootFolders, rootSessions } = buildSessionTree(folders, sessions);
  const rootDrop = useDroppable({ id: `drop-root:${scope ?? ''}:${machineId}`, data: { machineId, scope, folderId: null }, disabled: collapsed });

  const openMenu = (e, target) => setMenu({ x: e.clientX, y: e.clientY, target });

  const menuItems = () => {
    if (!menu) return [];
    const { target } = menu;
    if (target.type === 'folder') {
      return [
        { label: '✎ 重命名', onClick: () => setEditingKey(`folder:${target.node.id}`) },
        ...(allowCreateFolder ? [{ label: '＋ 新建子文件夹', onClick: () => callbacks.onCreateFolder(machineId, '新文件夹', target.node.id) }] : []),
        null,
        { label: '🗑 删除文件夹', danger: true, onClick: () => {
          if (confirm('删除该文件夹？里面的会话和子文件夹会移到上一级')) callbacks.onDeleteFolder(machineId, target.node.id);
        } },
      ];
    }
    const sid = target.session.sessionId;
    return [
      { label: '📌 置顶', onClick: () => callbacks.onPinSession(machineId, sid, true) },
      ...(callbacks.onViewMessages ? [{ label: '✉ 查看消息', onClick: () => callbacks.onViewMessages(machineId, sid) }] : []),
      ...taskMenuItems(callbacks, machineId, sid),
      ...migrateMenuItems(callbacks, target.session, machineId),
      ...(target.session.canShare ? [{ label: '共享窗口…', onClick: () => callbacks.onShare({ ...target.session, machineId }) }] : []),
      { label: '✎ 重命名', onClick: () => setEditingKey(`sess:${sid}`) },
      ...conversationMenuItems(target.session),
      null,
      { label: '↳ 移动到根目录', onClick: () => callbacks.onMoveSession(machineId, sid, null) },
      ...flattenFolderPaths(folders).map(f => ({
        label: `📁 ${f.label}`, onClick: () => callbacks.onMoveSession(machineId, sid, f.id),
      })),
    ];
  };

  return (
    <div style={{ marginBottom: '0.75rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '4px' }}>
        <GroupToggle
          className="machine-toggle"
          ariaLabel={`${collapsed ? '展开' : '收起'}开发机 ${machineId}`}
          title={machineId}
          collapsed={collapsed}
          onToggle={() => changeCollapsed(!collapsed)}
          contentId={contentId} highlighted={containsActive} T={T}
        >
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '0.75rem', fontWeight: 600 }}>{shortMachineId(machineId)}</span>
          {containsActive && <span title="当前会话所在开发机" style={{ fontSize: '0.62rem', color: T.accent, flexShrink: 0 }}>当前</span>}
          <GroupCounts sessions={sessions} T={T} />
        </GroupToggle>
        {allowCreateFolder && (
        <button
          type="button"
          className="folder-add-btn"
          onClick={() => { changeCollapsed(false); callbacks.onCreateFolder(machineId, '新文件夹', null); }}
          title="新建文件夹"
          aria-label={`在 ${machineId} 新建文件夹`}
          style={{ background: 'none', border: `1px solid ${T.border}`, color: T.textMuted, borderRadius: '4px', cursor: 'pointer', padding: '0 6px', minHeight: '34px', flexShrink: 0, fontSize: '0.68rem' }}
        >＋📁</button>
        )}
      </div>
      <div id={contentId} hidden={collapsed}>
        {!collapsed && <div ref={rootDrop.setNodeRef} className="hare-expand" style={{ background: rootDrop.isOver ? T.bgHover : 'transparent', borderRadius: T.radiusSm, paddingBottom: '2px', minHeight: '8px' }}>
          {rootFolders.map(node => (
            <FolderNode
              key={node.id} node={node} machineId={machineId} scope={scope} depth={0} active={active}
              openSessionKeys={openSessionKeys}
              collapse={collapse} callbacks={callbacks} openMenu={openMenu}
              editingKey={editingKey} setEditingKey={setEditingKey} T={T}
            />
          ))}
          {rootSessions.map(s => (
            <SessionItem
              key={s.sessionId} session={s} machineId={machineId} scope={scope} depth={0} active={active}
              isOpened={openSessionKeys.has(sessionKey(machineId, s.sessionId))}
              msgBadge={callbacks.messageBadges?.get(sessionKey(machineId, s.sessionId))}
              taskIds={callbacks.sessionTasks?.get(sessionKey(machineId, s.sessionId))} onOpenTask={callbacks.onOpenTask}
              migrationBadge={callbacks.sessionMigrations?.get(sessionKey(machineId, s.sessionId))} onOpenMigration={callbacks.onMigrate}
              onOpen={callbacks.onOpen} onStop={callbacks.onStop} onClose={callbacks.onClose} openMenu={openMenu}
              editing={editingKey === `sess:${s.sessionId}`}
              onRename={(v) => { callbacks.onRenameSession(machineId, s.sessionId, v); setEditingKey(null); }}
              onCancelEdit={() => setEditingKey(null)} T={T}
            />
          ))}
        </div>}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems()} onClose={() => setMenu(null)} />}
    </div>
  );
}

// 管理员看全部会话时的一级分组：一个归属人一组，组内再按开发机分
function OwnerGroup({ owner, isSelf, machines, active, openSessionKeys, callbacks }) {
  const T = useTheme();
  const contentId = useId();
  const [collapsed, changeCollapsed] = useStoredCollapse(`ownerCollapsed:${owner}`);
  const unowned = owner === UNOWNED_OWNER_KEY;
  const label = unowned ? '无主' : isSelf ? `${owner}（我）` : owner;
  const all = machines.flatMap(m => m.sessions);
  const runningCount = all.filter(s => s.isRunning).length;
  const containsActive = machines.some(m => active?.machineId === m.machineId && m.sessions.some(s => s.sessionId === active.sessionId));

  return (
    <div style={{ marginBottom: '0.75rem' }}>
      <button
        type="button"
        className="owner-toggle"
        aria-label={`${collapsed ? '展开' : '收起'}用户 ${label}`}
        aria-expanded={!collapsed}
        aria-controls={contentId}
        onClick={() => changeCollapsed(!collapsed)}
        title={unowned ? '无主会话：仅管理员可见，建议转交给使用者' : `${owner} 的会话`}
        style={{
          display: 'flex', alignItems: 'center', gap: '6px', width: '100%',
          minHeight: '30px', padding: '4px 6px', marginBottom: '4px',
          cursor: 'pointer', textAlign: 'left',
          background: 'none', border: 'none', borderBottom: `1px solid ${T.border}`,
          color: unowned ? T.warning : T.textPrimary, fontFamily: T.fontSans,
        }}
      >
        <span aria-hidden="true" style={{ flexShrink: 0, transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.12s' }}>▸</span>
        <span aria-hidden="true" style={{ flexShrink: 0 }}>👤</span>
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '0.78rem', fontWeight: 700 }}>{label}</span>
        {collapsed && containsActive && <span title="当前会话在这组里" style={{ fontSize: '0.62rem', color: T.accent, flexShrink: 0 }}>当前</span>}
        <span style={{ fontSize: '0.65rem', color: T.textMuted, flexShrink: 0 }}>{all.length} 会话</span>
        {runningCount > 0 && <span style={{ fontSize: '0.62rem', color: T.working, flexShrink: 0 }}>{runningCount} {SESSION_WORKING_LABEL}</span>}
      </button>
      <div id={contentId} hidden={collapsed} className="hare-expand" style={{ paddingLeft: '0.5rem' }}>
        {!collapsed && machines.map(m => (
          <MachineRunningGroup
            key={m.machineId} machineId={m.machineId} scope={owner}
            sessions={m.sessions} folders={m.folders} active={active}
            openSessionKeys={openSessionKeys} callbacks={callbacks}
            allowCreateFolder={isSelf}
          />
        ))}
      </div>
    </div>
  );
}

function RunningTab({ onShare, activeSessions, foldersByMachine, openTerminals = [], active, selfUsername, onOpen, onStop, onClose, onRenameSession, onPinSession, onMoveSession, onCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, messageBadges, onViewMessages, taskActions, migrationActions }) {
  const T = useTheme();
  // 鼠标：移动 5px 即开拖（避免点击会话项 attach 终端被误判为拖拽）。
  // 触屏：长按 250ms 才开拖，之前划动超过 5px 取消拖拽还给
  // 浏览器滚动 —— 否则手机上整个会话列表都滑不动（见 dnd-activation.js）。
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: MOUSE_DRAG_ACTIVATION }),
    useSensor(TouchSensor, { activationConstraint: TOUCH_DRAG_ACTIVATION }),
  );
  // 已打开会话的集合：来自浏览器 openTerminals，用于在会话列表里标记“已打开”。
  // 键带 machineId：两台机器上同名 tmux 会话不能互相标成已打开（见 session-key.js）
  const openSessionKeys = new Set(openTerminals.map(t => sessionKey(t.machineId, t.sessionId)));
  // 置顶的会话聚到最上面的置顶组（跨开发机），不在下面的开发机分组里再出现一次
  const { pinned, rest } = splitPinned(activeSessions);
  const byMachine = rest.reduce((acc, s) => {
    const mid = s.machineId || 'local';
    (acc[mid] = acc[mid] || []).push(s);
    return acc;
  }, {});
  // 管理员看全部会话：先按人分组再按机器（不需要分组时为 null，见 groupRunningByOwner）
  const ownerGroups = groupRunningByOwner(rest, foldersByMachine, selfUsername);

  const handleDragEnd = (event) => {
    const { active: a, over } = event;
    if (!over) return;
    const ad = a.data.current, od = over.data.current;
    if (!ad || !od || ad.machineId !== od.machineId) return; // 跨机器禁止移动
    if (ad.scope !== od.scope) return;                       // 跨归属人分组禁止移动
    const target = od.folderId; // null = 根
    if (ad.kind === 'session') {
      onMoveSession(ad.machineId, ad.id, target);
    } else if (ad.kind === 'folder') {
      if (ad.id === target) return;                           // 拖到自身
      const folders = foldersByMachine[ad.machineId] || [];
      if (target && isDescendant(folders, target, ad.id)) return; // 不能拖进自己的子树
      onMoveFolder(ad.machineId, ad.id, target);
    }
  };

  // onClose：关闭已打开 Tab（不杀进程），随 callbacks 一路透传到 SessionItem
  // messageBadges / onViewMessages：会话间消息（relay 不支持时都不给，行内没有徽标、菜单没有「查看消息」）
  // taskActions：任务看板（sessionTasks / isTaskWorker / onAssignTask / onToggleWorker / onOpenTask），relay 不支持时不给
  // migrationActions：跨机迁移（sessionMigrations / migrationFor / onMigrate），relay 不支持时不给
  const callbacks = { onShare, onOpen, onStop, onClose, onRenameSession, onPinSession, onMoveSession, onCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, messageBadges, onViewMessages, ...taskActions, ...migrationActions };

  return (
    <div style={{ flex: 1, overflowY: 'auto', padding: '0.5rem' }}>
      <style>{`.owner-toggle:hover { color: ${T.accent} !important; } .owner-toggle:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 2px; } .machine-toggle:hover, .pinned-toggle:hover { border-color: ${T.accent} !important; } .machine-toggle:focus-visible, .pinned-toggle:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 2px; } .sess-item:hover { background: ${T.bgHover} !important; color: ${T.textPrimary} !important; }`}</style>
      <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
        {pinned.length > 0 && (
          <PinnedGroup sessions={pinned} active={active} openSessionKeys={openSessionKeys} callbacks={callbacks} />
        )}
        {ownerGroups ? ownerGroups.map(g => (
          <OwnerGroup
            key={g.owner} owner={g.owner} isSelf={g.owner === selfUsername}
            machines={g.machines} active={active}
            openSessionKeys={openSessionKeys} callbacks={callbacks}
          />
        )) : Object.entries(byMachine).map(([machineId, sess]) => (
          <MachineRunningGroup
            key={machineId} machineId={machineId} sessions={sess}
            folders={foldersByMachine[machineId] || []} active={active}
            openSessionKeys={openSessionKeys} callbacks={callbacks}
          />
        ))}
      </DndContext>
      {activeSessions.length === 0 && <EmptyState text="无运行中 session" />}
    </div>
  );
}

// ── 历史 Tab ──────────────────────────────────────────────────
function HistoryTab({ historySessions, active, onOpen, onLaunch, onDelete }) {
  const T = useTheme();
  // 选中的机器：只显示这台的历史，避免所有机器堆一起要往下翻。null = 还没选/默认第一台
  const [selectedMachine, setSelectedMachine] = useState(null);

  const byMachine = historySessions.reduce((acc, s) => {
    const mid = s.machineId || 'local';
    (acc[mid] = acc[mid] || []).push(s);
    return acc;
  }, {});

  const machineIds = Object.keys(byMachine);
  // 默认选第一台机器（机器列表变化时若当前选中的已不存在，回落到第一台）
  const curMachine = (selectedMachine && byMachine[selectedMachine]) ? selectedMachine : machineIds[0];

  const renderSession = (s) => (
    <div
      key={s.sessionId}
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
          {s.timestamp?.slice(0, 10)}
        </span>
      </div>
      {s.summary ? (
        <div style={{ color: T.textMuted, fontSize: '0.68rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {s.summary}
        </div>
      ) : (
        <span style={{ background: T.bgHover, color: T.textMuted, borderRadius: T.radiusPill, padding: '1px 6px', fontSize: '0.6rem' }}>空会话</span>
      )}
      <div className="hist-actions" style={{ display: 'flex', gap: '4px', marginTop: '3px' }}>
        {(!s.tool || s.tool === 'claude') && <>
          <button
            className="hist-btn"
            title="在此目录启动 codex"
            // 新建 = 一个全新的会话，必须新起 sessionId（走 onLaunch → createSessionId）。
            // 借用这条历史的 Claude UUID 的话：这个 UUID 已经被恢复过（tmux 里有 cc-<uuid>）时
            // 开发机会直接 attach 到那个 claude，而不是起 codex；标签也会和「↩ 恢复」撞成同一个。
            onClick={e => { e.stopPropagation(); onLaunch(s.cwd, DEFAULT_LAUNCH_COMMAND, s.machineId || 'local'); }}
            style={{
              background: T.bgCard, border: `1px solid ${T.border}`,
              color: T.success, borderRadius: '4px',
              cursor: 'pointer', padding: '1px 7px', fontSize: '0.7rem',
              fontFamily: T.fontSans, transition: 'background 0.12s',
            }}>▶ 新建</button>
          <button
            className="hist-btn"
            title={`claude --resume ${s.sessionId}`}
            onClick={e => { e.stopPropagation(); onOpen(s.machineId || 'local', s.sessionId, ['claude', '--resume', s.sessionId], s.cwd); }}
            style={{
              background: T.bgCard, border: `1px solid ${T.border}`,
              color: T.accent, borderRadius: '4px',
              cursor: 'pointer', padding: '1px 7px', fontSize: '0.7rem',
              fontFamily: T.fontSans, transition: 'background 0.12s',
            }}>↩ 恢复</button>
        </>}
        {onDelete && (
        <button
          className="hist-btn"
          title="删除此 session"
          onClick={e => { e.stopPropagation(); onDelete(s.machineId || 'local', s.sessionId); }}
          style={{
            background: T.bgCard, border: `1px solid ${T.border}`,
            color: T.danger, borderRadius: '4px',
            cursor: 'pointer', padding: '1px 7px', fontSize: '0.7rem',
            fontFamily: T.fontSans, transition: 'background 0.12s',
          }}>✕ 删除</button>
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
      {/* 机器选择器：一排芯片，选中某台才显示它的历史，不用往下翻 */}
      {machineIds.length > 1 && (
        <div style={{
          display: 'flex', gap: '4px', flexWrap: 'wrap',
          padding: '6px 8px', borderBottom: `1px solid ${T.border}`, flexShrink: 0,
        }}>
          {machineIds.map(mid => {
            const sel = mid === curMachine;
            return (
              <button
                key={mid}
                className="mach-chip"
                onClick={() => setSelectedMachine(mid)}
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
                {shortMachineId(mid)}
                <span style={{
                  background: sel ? T.accent : 'rgba(128,128,128,0.18)',
                  color: sel ? T.bgBase : T.textMuted,
                  borderRadius: T.radiusPill, padding: '0 5px', fontSize: '0.58rem', fontWeight: 600,
                }}>{byMachine[mid].length}</span>
              </button>
            );
          })}
        </div>
      )}
      <div style={{ flex: 1, overflowY: 'auto', padding: '0.5rem' }}>
        {curMachine && byMachine[curMachine]?.map(renderSession)}
        {historySessions.length === 0 && <EmptyState text="无历史 session" />}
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
export default function SessionTabs({ token, selfUsername, sessions, activeSessions, foldersByMachine = {}, historySessions, openTerminals, active, onOpen, onClose, onDelete, onStop, onRenameSession, onPinSession, onMoveSession, onCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder, ws, machineId, machines, onLaunch, onPreviewMd, onSelectMachine, messageBadges, onViewMessages, taskActions, migrationActions, machineSuggestion, onRequestMachineSuggestion }) {
  const T = useTheme();
  // 默认进「会话」Tab（原“运行中”，已合并“已打开”）
  const [tab, setTab] = useState('running');
  const [sharingSession, setSharingSession] = useState(null);

  const tabs = [
    { key: 'running', label: '会话', count: activeSessions.length },
    { key: 'history', label: '历史', count: historySessions.length },
    { key: 'files',   label: '目录' },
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
      {tab === 'running' && <RunningTab onShare={setSharingSession} activeSessions={activeSessions} foldersByMachine={foldersByMachine} openTerminals={openTerminals} active={active} selfUsername={selfUsername} onOpen={onOpen} onStop={onStop} onClose={onClose} onRenameSession={onRenameSession} onPinSession={onPinSession} onMoveSession={onMoveSession} onCreateFolder={onCreateFolder} onRenameFolder={onRenameFolder} onDeleteFolder={onDeleteFolder} onMoveFolder={onMoveFolder} messageBadges={messageBadges} onViewMessages={onViewMessages} taskActions={taskActions} migrationActions={migrationActions} />}
      {tab === 'history' && <HistoryTab historySessions={historySessions} active={active} onOpen={onOpen} onLaunch={onLaunch} onDelete={onDelete} />}
      {tab === 'files'   && <FileBrowser ws={ws} machineId={machineId} machines={machines} historySessions={historySessions} onLaunch={onLaunch} onPreviewMd={onPreviewMd} onSelectMachine={onSelectMachine} machineSuggestion={machineSuggestion} onRequestMachineSuggestion={onRequestMachineSuggestion} />}
    </div>
  );
}
