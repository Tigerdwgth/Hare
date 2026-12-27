import { useFeishuProjectSelection } from '../feishu';
import SessionHarnessBadge from '../SessionHarnessBadge';
import { FolderNumbers, UnfiledHeading, waitingIn } from '../FolderNumbers';
import { UNFILED, UNFILED_FOLDER } from '../project/waiting';
import { lazyPanel, loadMachineLoad, prefetchChunk } from '../lazy-chunk';
import { LazyPanel } from '../LazyPanel';
import SessionSearch from '../SessionSearch';
import { searchSessionsAndFolders } from '../session-search';
import NewSessionPanel from '../NewSessionPanel';
import ErrorText from '../ErrorText';
import FolderLaunch, { DefaultFolderOption } from '../FolderLaunch';
import { useDefaultFolderChoice } from '../useDefaultFolderChoice';
import FolderSearchResults, { SearchHeading } from '../FolderSearchResults';
import { RevealContext, useFolderReveal } from '../folder-reveal';
import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useCommittedCallback } from '../useCommittedCallback';
import { useTheme } from '../theme';
import {
  buildSessionTree, splitPinnedFolders, sessionsInFolders,
  countSessionPhases, needsYouSessions, groupRunningByOwner, UNOWNED_OWNER_KEY, launchDefaultFolder,
} from '../folder-tree';
import useFolderCollapse, { PROJECT_FOLDERS_SCOPE } from '../useFolderCollapse';
import useStoredCollapse from '../useStoredCollapse';
import { shortMachineId } from '../machine-name';
import { sessionActions } from '../session-menu';
import { sessionKey } from '../session-key';
import { LazyListSheet } from './LazySheet';
import { comeBackTo, spotOf } from './list-place';
import SessionMessageBadge from '../SessionMessageBadge';
import { ShowBadge } from '../docs/ShowIndicators';
import MigrationBadge from '../MigrationBadge';
import SessionGitChip from '../SessionGitChip';
import { useMachineLoad } from '../machine-load-store';
import { AwayMachines, SessionLight, SessionName, NeedsYou, EmptySessions, SessionsLoading } from '../SessionListParts';
import { sessionLightTitle } from '../session-light';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import { FolderStatus } from '../FolderStatus';
import {
  getRunningSessionDetail, getRunningSessionTitle, getRunningSessionCommand, compareSessionActivity, distinctSessionTitles, sameNameMarks,
} from '../session-list-utils';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import { BackLayer } from '../back-stack';
import { PAGE_LAYER, SIDE_INSETS } from '../layers';
import { SessionAge } from '../SessionAge';

const FolderProjectPanel = lazyPanel(() => import('../FolderProjectPanel'));

// 手机版显示全部开发机的会话；新建时在共享表单选择机器，文件夹用菜单操作。

const ROW_MIN_HEIGHT = 56;   // 手指点得准的行高
// 会话多时只排版、绘制屏幕附近的行（contentVisibility）；滚出屏幕的行按记住的高度占位，没量过时按写在那里的高度，滚动条不跳。
// 那个高度不含内边距和边框：加上它们正好是一行的 48px，和写两行时的 70px
// 写成行内样式：手机入口没有自己的样式表，为两条规则多一次请求不划算
const INDENT_PX = 14;        // 每层缩进。手机屏窄，比桌面版小一档，免得深层会话只剩一条缝

const FolderRow = memo(function FolderRow({ node, total, permission, question, done, working, idle, waiting, depth, collapsed, onToggle, onOpen, onMenu, onLaunch, T }) {
  const t = useT();
  // 搜索里点了这个文件夹：定位过来后亮一下
  const revealed = useContext(RevealContext) === node.id;
  return (
    <div
      onClick={() => onToggle(node.id)}
      aria-label={t('sessions.folderAria', { name: node.name })}
      data-folder-id={node.id}
      data-row={node.id}
      data-revealed={revealed || undefined}
      style={{
        display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: '8px',
        minHeight: 52, padding: `4px 4px 4px ${12 + depth * INDENT_PX}px`,
        borderBottom: `1px solid ${T.border}`,
        background: revealed ? T.accentDim : T.bgCard, transition: 'background 0.4s',
      }}
    >
      {/* 有项目页时点名字打开它，箭头（44px）折叠 / 展开；旧 relay 整行都是折叠 / 展开。行上其余地方一直是折叠 / 展开 */}
      <button type="button" aria-expanded={!collapsed} aria-label={t(collapsed ? 'sessions.expandFolder' : 'sessions.collapseFolder')}
        style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, width: 44, height: 44, margin: '0 0 0 -8px', padding: 0, border: 0, background: 'none', color: T.textSecondary }}>
        <Icon name="chevron-right" size={14} style={{ color: T.textMuted, transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.12s' }} />
        <Icon name={collapsed ? 'folder' : 'folder-open'} size={18} />
      </button>
      <button type="button" aria-label={t('sessions.folderAria', { name: node.name })}
        onClick={onOpen && (e => { e.stopPropagation(); onOpen(node.id); })} style={{
        flex: 1, minWidth: 0, height: 44, padding: 0, border: 0, background: 'none', textAlign: 'left',
        color: T.textPrimary, fontSize: T.fontBody, fontWeight: 600, fontFamily: T.fontSans,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>{node.name}</button>
      <FolderNumbers panel={node.panel} counts={{ permission, question, done, working, idle }} total={total} waiting={waiting} />
      <button type="button" aria-label={t('sessions.launchInFolderButton')} title={t('sessions.launchInFolderButton')}
        onClick={e => { e.stopPropagation(); onLaunch(node.id); }}
        style={{ minWidth: 44, minHeight: 44, flexShrink: 0, background: 'none', border: 'none', color: T.accent, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><Icon name="plus" size={20} /></button>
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

const ROW_BUTTON = {
  minWidth: 44, minHeight: 44, flexShrink: 0, background: 'none', border: 'none',
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
};

// machineLabel：置顶组、项目文件夹里的行要标出会话在哪台开发机上（里面混着几台机器的会话）
// needsYou：「需要你」里的行只占一行，和桌面一样：灯、名字、有才出现的标记，再是等什么或者多久以前。其余在悬停提示和 ⋯ 里
// mark：needsYou 的行与别的会话重名时跟在名字后面的灰字（sameNameMarks）。migrationBadge：迁移状态（只读，手机上不发起迁移）
const SessionRow = memo(function SessionRow({ session, name, mark, row, needsYou, machineId, machineLabel, depth, inFolder = false, isOpen, isActive, onOpen, onCloseTab, onMenu, msgBadge, onViewMessages, migrationBadge, T }) {
  const t = useT();
  const phase = effectiveSessionPhase(session);
  const detail = getRunningSessionDetail(session);
  const fullName = mark ? `${name} · ${mark}` : name;
  const age = <span style={{ flexShrink: 0, marginLeft: 8, color: T.textMuted, fontSize: T.fontCaption }}><SessionAge mtime={session.mtime} /></span>;
  const stopping = session.stopping && <span className="sess-stopping" role="status" style={{ flexShrink: 0, color: T.danger, fontSize: T.fontCaption }}>{t('sessions.stopping')}</span>;
  const badges = <>
    {session.sharedBy && <span style={{ color: T.accent }}>{t('sessions.sharedBadge')}</span>}
    <ShowBadge session={session} />
    <SessionMessageBadge badge={msgBadge} size="md" onOpen={() => onViewMessages(machineId, session.sessionId)} />
    <MigrationBadge badge={migrationBadge} size="md" />
    {session.autoSpawned && <span style={{ color: T.accent }}>{t('tasks.autoWorker')}</span>}
  </>;
  const waits = phase === 'permission' || phase === 'question';
  return (
    <div className="mobile-session-row" data-row={row}
      onClick={() => onOpen(machineId, session.sessionId, getRunningSessionCommand(session), session.cwd)}
      style={{
        minHeight: needsYou ? 48 : ROW_MIN_HEIGHT, padding: `${needsYou ? '1px 4px 2px' : '3px 4px 7px'} ${12 + depth * INDENT_PX}px`,
        borderBottom: `1px solid ${T.border}`,
        background: isActive ? T.accentDim : (isOpen ? T.bgCard : 'transparent'),
        borderLeft: `3px solid ${isActive ? T.accent : 'transparent'}`,
        contentVisibility: 'auto', containIntrinsicBlockSize: `auto ${needsYou ? 44 : 59}px`,
      }}>
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <button type="button" aria-label={fullName} aria-current={isActive || undefined} title={`${fullName}\n${detail}`} style={{
          flex: needsYou ? '1 1000000 auto' : 1, display: 'flex', alignItems: 'center', gap: 6, minWidth: needsYou ? '6em' : 0, minHeight: 44, border: 0, padding: 0,
          textAlign: 'left', background: 'none', color: T.textPrimary, font: 'inherit', fontWeight: 600,
        }}>
          <SessionLight phase={phase} />
          <span className="sess-name" style={{ minWidth: 0 }}><SessionName name={name} mark={mark} /></span>
          {session.folderPinned && inFolder && (
            <span role="img" title={t('sessions.pinnedInFolder')} aria-label={t('sessions.pinnedInFolder')} data-folder-pinned
              style={{ color: T.textMuted, flexShrink: 0, display: 'inline-flex' }}><Icon name="pin" size={12} /></span>
          )}
        </button>
        {needsYou && <span className="mobile-sess-badges">{badges}</span>}
        {needsYou && stopping || (needsYou && waits ? <span className="mobile-sess-waits" style={{ color: T.danger, fontSize: T.fontCaption }}>{sessionLightTitle(phase)}</span> : age)}
        {isOpen && (
          <button type="button" title={t('mobile.closeTabKeepProcess')} aria-label={t('mobile.closeTab')}
            onClick={(e) => { e.stopPropagation(); onCloseTab(machineId, session.sessionId); }}
            style={{ ...ROW_BUTTON, color: T.textMuted }}><Icon name="close" size={17} /></button>
        )}
        {/* 「停止会话」挪进了这个面板：它会杀掉里面跑的进程，不该在手指常扫过的行尾
            放一个一碰就中的按钮。「移动到文件夹」也在这里。 */}
        <button type="button" aria-label={t('mobile.sessionActionsAria')}
          onClick={(e) => { e.stopPropagation(); onMenu(session); }}
          style={{ ...ROW_BUTTON, color: T.textMuted }}><Icon name="more" size={20} /></button>
      </div>
      {!needsYou && <div className="mobile-sess-meta" style={{ display: 'flex', alignItems: 'center',
        gap: '3px 8px', flexWrap: 'wrap', minWidth: 0, fontSize: T.fontCaption, color: T.textSecondary }}>
        {stopping}
        {phase !== 'idle' && <span>{sessionLightTitle(phase)}</span>}
        {badges}
        {machineLabel && <span title={t('mobile.machineTitle', { machineId })}>{machineLabel}</span>}
        <SessionHarnessBadge session={session} />
        {/* 有仓库就不写路径：仓库名和分支更认得出来，路径在悬停提示和 ⋯ 里 */}
        {session.git ? <SessionGitChip session={session} size="md" /> : <span title={detail} dir="rtl" style={{ flex: '1 1 8ch', minWidth: 0, textAlign: 'left', color: T.textMuted,
          fontFamily: T.fontMono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <bdi>{detail}</bdi>
        </span>}
      </div>}
    </div>
  );
});

// 新建会话面板：默认归到当前选中会话所在的文件夹（可以取消勾选），与桌面的新建会话对话框一致。只决定归类、不改目录。
function NewSessionWithFolder({ defaultFolder, onCreate, ...panel }) {
  const { fileInto, setFileInto, target } = useDefaultFolderChoice(defaultFolder);
  return <div style={{ padding: '8px 12px' }}>
    {defaultFolder && <DefaultFolderOption folder={defaultFolder} checked={fileInto} onChange={setFileInto} />}
    <NewSessionPanel {...panel} onCreate={(mid, cwd, command) => (target ? onCreate(mid, cwd, command, target) : onCreate(mid, cwd, command))} />
  </div>;
}

function LoadButton({ loads, onClick, style }) {
  const t = useT();
  if (!useMachineLoad(loads).available) return null;
  return <button aria-label={t('settings.tabLoad')} onClick={onClick} style={style}><Icon name="monitor" size={15} /></button>;
}

const MachineLoadRow = lazyPanel(loadMachineLoad);
prefetchChunk(loadMachineLoad);
function MachineLoadRows({ loads, machines, onClose }) {
  const { byMachine } = useMachineLoad(loads);
  return <LazyPanel onClose={onClose}>{machines.map(m => <MachineLoadRow key={m.machineId} machineId={m.machineId} entry={byMachine[m.machineId]} />)}</LazyPanel>;
}

export default function MobileSessionList({
  token, isAdmin, selfUsername,
  // 项目页（src/project/page-source.ts）：relay 不支持时都没有，点文件夹名照旧折叠。returnTo：列表一出来就打开的那一页
  page, waiting, returnTo,
  // 上次收起时停在哪儿（list-place.ts 的 createListPlace）：抽屉每次打开都重新画一遍列表
  place,
  machines, machineLoad,
  // 还没收到第一份开发机列表（首屏握手中）：显示「连接中」而不是空态
  loading = false,
  // 会话不在列表里的开发机：不在线，或者连上了还没报来
  awayMachines = [],
  sessions, openSessionKeys, activeSessionKey,
  // 置顶的会话（来自所有开发机，已按置顶先后排好）；sessions 里不含它们
  pinnedSessions = [], onPinSession, onNeedsYouHidden,
  onOpen, onCloseTab, onStop, onCreate, onRenameSession, onTitleSource,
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
  // 列表顶上展开着什么：'new' 新建会话，'load' 开发机负载
  const [panel, setPanel] = useState(null);
  const allSessions = useMemo(() => [...pinnedSessions, ...folderSessions, ...sessions], [sessions, pinnedSessions, folderSessions]);
  const names = useMemo(() => distinctSessionTitles(allSessions), [allSessions]);
  const marks = useMemo(() => sameNameMarks(allSessions), [allSessions]);
  const attention = useMemo(() => needsYouSessions(allSessions, selfUsername), [allSessions, selfUsername]);
  const needed = attention.map(s => `${sessionKey(s.machineId, s.sessionId)} ${s.statusAt}`);
  const [start] = useState(() => place.start(needed));
  const [query, setQuery] = useState(start.query);
  const searching = Boolean(query.trim());
  const { panelHistories, projectId, initialDocumentId, initialUrl, setProjectId } = useFeishuProjectSelection(returnTo);
  const project = projectId === UNFILED ? page && UNFILED_FOLDER : folders && folders.find(f => f.id === projectId && f.panel);
  const projectPage = useMemo(() => page && { ...page, openFolder: setProjectId }, [page, setProjectId]);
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

  // 新建、负载或搜索占用列表之前停在哪儿
  const before = useRef(start.list);
  function togglePanel(next) {
    if (!panel && !searching) before.current = spotOf(scrollerRef.current);
    setPanel(panel === next ? null : next);
  }
  function search(text) {
    if (!panel && !searching) before.current = spotOf(scrollerRef.current);
    setQuery(text);
  }
  // 表单、负载和搜索结果都从头看起；收起或清空后回到原处。点了结果里的文件夹时，useFolderReveal 会滚到那个文件夹
  const wasTaken = useRef(false);
  useLayoutEffect(() => {
    const taken = Boolean(panel) || searching;
    if (taken) scrollerRef.current.scrollTop = 0;
    else if (wasTaken.current && !revealed) comeBackTo(scrollerRef.current, before.current);
    wasTaken.current = taken;
  }, [panel, query]); // eslint-disable-line react-hooks/exhaustive-deps
  const leave = useCommittedCallback(() => {
    const here = spotOf(scrollerRef.current);
    place.leave({ query: searching ? query : '', results: here, list: panel || searching ? before.current : here, needed });
  });
  useLayoutEffect(() => {
    place.shown();
    if (start.spot) comeBackTo(scrollerRef.current, start.spot);
    return leave;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const filed = [...folderSessions, ...pinnedSessions];
  const pinnedContents = [...sessionsInFolders(pinnedFolders), ...pinnedSessions];

  const sortedSessions = useMemo(() => [...sessions].sort(compareSessionActivity), [sessions]);
  const ownerSections = useMemo(() => groupRunningByOwner(sortedSessions, selfUsername), [sortedSessions, selfUsername]);

  // ── 会话行的 ⋯ ──
  const openSessionMenu = useCallback(session => {
    setSheet({ kind: 'session', session });
  }, []);
  const openFolderMenu = useCallback((node, total) => setSheet({ kind: 'folder', node, total }), []);
  const openRow = useCommittedCallback(onOpen);
  // 会话的 ⋯：与桌面右键菜单共用的那一段（session-menu.ts），只有手机版有的在 ListSheet.jsx 里接上
  const sharedItems = session => sessionActions(session, {
    filed: Boolean(folders?.some(f => f.id === session.folderId)), onTitleSource, onPinSession, onNeedsYouHidden, onPinInFolder, onViewMessages,
    isTaskWorker: taskActions?.isWorker, onAssignTask: taskActions?.onAssignTask, onToggleWorker: taskActions?.onToggleWorker,
    onRename: () => setSheet({ kind: 'rename-session', session }),
    onShare: () => setSheet({ kind: 'share', session }),
    onTransfer: isAdmin ? () => setSheet({ kind: 'transfer', session }) : undefined,
  });
  const closeRowTab = useCommittedCallback(onCloseTab);
  const viewRowMessages = useCommittedCallback(onViewMessages);

  // ── 递归渲染一层 ──
  // 文件夹里的会话来自不同开发机，每行标出机器短名
  function renderFolder(node, depth) {
    const collapsed = isCollapsed(node.id);
    const rows = [
      <FolderRow
        key={`f:${node.id}`}
        node={node.folder} total={node.total} {...node.counts} depth={depth} collapsed={collapsed}
        waiting={waitingIn(node, waiting, collapsed)}
        onToggle={toggle}
        onOpen={page && setProjectId}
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
          color: T.textMuted, fontSize: T.fontCaption,
          borderBottom: `1px solid ${T.border}`,
        }}>{t('mobile.emptyFolder')}</div>
      );
    }
    return rows;
  }

  function renderSession(s, depth, machineLabel, inFolder = false, needsYou = false) {
    const key = sessionKey(s.machineId, s.sessionId);
    return (
      <SessionRow
        key={key}
        session={s}
        row={needsYou ? `! ${key}` : key}
        needsYou={needsYou}
        name={needsYou ? getRunningSessionTitle(s) : names.get(key)}
        mark={needsYou ? marks.get(key) : undefined}
        machineId={s.machineId}
        machineLabel={machineLabel}
        depth={depth}
        inFolder={inFolder}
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
    <div className="mobile-session-list" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, background: T.bgPanel }}>


      <div style={{
        display: 'flex', alignItems: 'center', gap: '6px',
        padding: '8px 12px', borderBottom: `1px solid ${T.border}`, flexShrink: 0,
      }}>
        <span style={{
          flex: 1, minWidth: 0, fontSize: T.fontCaption, fontWeight: 600, color: T.textMuted,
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
            fontSize: T.fontCaption, lineHeight: '14px',
          }}>{unreadMessages > 99 ? '99+' : unreadMessages}</span>}
        </button>}
        {machineLoad && <LoadButton loads={machineLoad} onClick={() => togglePanel('load')} style={headerBtn()} />}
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
          onClick={() => togglePanel('new')}
          disabled={machines.length === 0}
          aria-expanded={panel === 'new'}
          style={headerBtn({ color: T.accent, background: T.accentDim })}
        ><Icon name={panel === 'new' ? 'chevron-up' : 'plus'} size={15} />{panel === 'new' ? t('mobile.collapseNewSession') : t('mobile.newSessionButton')}</button>
      </div>

      <div style={{ padding: '8px 12px', flexShrink: 0 }}>
        {(storageFailed || pinStorageFailed) && <ErrorText compact>{t('dashboard.machinePreferenceFailed')}</ErrorText>}
        <SessionSearch query={query} onChange={search} />
      </div>
      <div ref={scrollerRef} style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', paddingBottom: 'var(--safe-bottom)' }}>
      <RevealContext.Provider value={revealed}>

      {panel === 'load' && <div aria-label={t('settings.tabLoad')} style={{ padding: 12 }}>
        {rebalance}
        <MachineLoadRows loads={machineLoad} machines={machines} onClose={() => setPanel(null)} />
      </div>}
      {panel === 'new' && (
        <NewSessionWithFolder
          machines={machines}
          sessions={[...sessions, ...pinnedSessions, ...folderSessions]}
          defaultFolder={launchDefaultFolder(folders, allSessions.find(s => sessionKey(s.machineId, s.sessionId) === activeSessionKey))}
          onCancel={() => setPanel(null)}
          onCreate={onCreate}
          T={T}
        />
      )}

      {matches ? <>
        {folderHits.length > 0 && <FolderSearchResults hits={folderHits} onReveal={reveal} touch />}
        {folderHits.length > 0 && matches.length > 0 && <SearchHeading>{t('sessions.searchSessionResults')}</SearchHeading>}
        {matches.map(s => renderSession(s, 0, shortMachineId(s.machineId)))}
        {matches.length === 0 && folderHits.length === 0 && <p role="status" style={{ textAlign: 'center', color: T.textSecondary }}>{t('sessions.noMatches')}</p>}
        {matches.length === 0 && folderHits.length === 0 && <AwayMachines away={awayMachines} machines={machines} />}
      </> : <>
        <NeedsYou count={attention.length}>
          {attention.map(s => renderSession(s, 0, undefined, false, true))}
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
                color: T.textPrimary, fontSize: T.fontBody, fontWeight: 600, fontFamily: T.fontSans,
              }}
            >
              <Icon name="chevron-right" size={14} style={{
                color: T.textMuted, transform: pinnedCollapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.12s',
              }} />
              <Icon name="pin" size={18} style={{ color: T.textSecondary }} />
              <span style={{ flex: 1, minWidth: 0 }}>{t('sessions.pinnedHeading')}</span>
              <span style={{ color: T.textMuted, fontSize: T.fontCaption }}>{t('sessions.groupSessions', { count: pinnedContents.length })}</span>
              <FolderStatus counts={countSessionPhases(pinnedContents)} />
            </button>
            {!pinnedCollapsed && pinnedFolders.flatMap(node => renderFolder(node, 1))}
            {!pinnedCollapsed && pinnedSessions.map(s => renderSession(s, 1, shortMachineId(s.machineId)))}
          </>
        )}
        {foldersAvailable && (
          <>
            {rootFolders.flatMap(node => renderFolder(node, 0))}
            {folders.length === 0 && allSessions.length > 0 && <div className="project-empty" style={{ padding: '8px 12px', color: T.textMuted, fontSize: T.fontCaption }}>
              {t('sessions.projectsEmpty')}
              <button type="button" onClick={() => setSheet({ kind: 'create-folder', parentId: null })} style={headerBtn({ marginLeft: '6px' })}>
                {t('sessions.newFolder')}
              </button>
            </div>}
            {/* 未归类会话也显示所有开发机，每行标出机器短名 */}
            {(sessions.length > 0 || waiting?.has(null)) && <div className="machine-section" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5,
              minHeight: page && 44, padding: '6px 12px', borderBottom: `1px solid ${T.border}`,
              color: T.textMuted, fontSize: T.fontCaption, fontFamily: T.fontSans,
            }}><UnfiledHeading counts={countSessionPhases(sessions)} waiting={waiting && (waiting.get(null) ?? 0)} onOpen={() => setProjectId(UNFILED)} /></div>}
          </>
        )}
        {ownerSections ? ownerSections.flatMap(sec => [
          <div key={`o:${sec.owner}`} style={{
            display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px',
            padding: '8px 12px', background: T.bgCard,
            borderBottom: `1px solid ${T.border}`,
            color: sec.owner === UNOWNED_OWNER_KEY ? T.warning : T.textPrimary,
            fontSize: T.fontCaption, fontWeight: 700, fontFamily: T.fontSans,
          }}>
            <Icon name="user" size={15} />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {sec.owner === UNOWNED_OWNER_KEY ? t('sessions.unowned') : sec.owner === selfUsername ? t('sessions.ownerSelf', { owner: sec.owner }) : sec.owner}
            </span>
            <span style={{ fontSize: T.fontCaption, fontWeight: 400, color: T.textMuted }}>{t('sessions.groupSessions', { count: sec.sessions.length })}</span>
            <FolderStatus counts={countSessionPhases(sec.sessions)} />
          </div>,
          ...sec.sessions.map(s => renderSession(s, 0, shortMachineId(s.machineId))),
        ]) : sortedSessions.map(s => renderSession(s, 0, shortMachineId(s.machineId)))}
        <AwayMachines away={awayMachines} machines={machines} />
      </>}
      </RevealContext.Provider>
      </div>

      {/* 列表画在抽屉里时，抽屉自己是一层（z-index 46），里面的 z-index 再大也在额度条下面：整页的东西挂到 body 上 */}
      {project && createPortal(<div data-project-page style={{
        color: T.textPrimary, fontFamily: T.fontSans,
        position: 'fixed', inset: 0, zIndex: PAGE_LAYER, display: 'flex', height: 'var(--app-height, 100dvh)',
        padding: SIDE_INSETS, background: T.bgBase,
      }}>
        <BackLayer onBack={() => setProjectId(null)} />
        <LazyPanel onClose={() => setProjectId(null)}>
          <FolderProjectPanel key={project.id} page={projectPage} panelHistories={panelHistories} initialDocumentId={initialDocumentId} initialUrl={initialUrl} folder={project} token={token} mobile onLaunch={() => setLaunchFolder(project.id)} onClose={() => setProjectId(null)} />
        </LazyPanel>
      </div>, document.body)}
      {launchFolder && createPortal(<FolderLaunch folderId={launchFolder} machines={machines} sessions={filed} onClose={() => setLaunchFolder(null)} onLaunch={(mid, cwd, command, fid) => onCreate(mid, cwd, command, fid)} />, document.body)}
      {sheet && <LazyListSheet
        sheet={sheet} setSheet={setSheet} sharedItems={sheet.kind === 'session' && sharedItems(sheet.session)} token={token} folders={folders} sessions={filed}
        openSessionKeys={openSessionKeys} messageBadges={messageBadges} taskActions={taskActions}
        onOpenProject={setProjectId} onLaunch={setLaunchFolder}
        {...{ onCloseTab, onStop, onRenameSession, onMoveSession, onCreateFolder, onRenameFolder, onDeleteFolder, onMoveFolder,
          onPinFolder, onViewDocs, onRecentShow }}
      />}
    </div>
  );
}
