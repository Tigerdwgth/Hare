import AccountQuotaBar from '../AccountQuota';
import { useReadSessionCompletion } from '../useReadSessionCompletion';
import { hasSavedTabs, useOpenTerminals } from '../useOpenTerminals';
import ReconnectBanner from '../ReconnectBanner';
import ConfirmDialog from '../ConfirmDialog';
import ErrorText from '../ErrorText';
import { ConfirmContext } from '../useConfirm';
import { PAGE_LAYER, SIDE_INSETS } from '../layers';
import { useAccountProfile } from '../useAccountProfile';
import { FolderDocsProvider } from '../docs/FolderDocsProvider';
import { launchSession } from '../launch-session';
import NoticeStack from '../NoticeStack';
import { DefaultMachineProvider } from '../DefaultMachine';
import MobileHeader from './MobileHeader';
import { useDocumentTitle } from '../useDocumentTitle';
import { FeishuEnabled, returningProject } from '../feishu';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from '../theme';
import { createSessionId, getLaunchCommand } from '../launch-config';
import {
  saveLastDir,
  MOBILE_OPEN_KEY, MOBILE_ACTIVE_KEY, MOBILE_ACTIVE_MACHINE_KEY,
} from '../machine-prefs';
import { getRunningSessionTitle, getRunningSessionCommand, stopSessionPrompt } from '../session-list-utils';
import { sessionKey, isSameSession, renameOpenTerminals } from '../session-key';
import { splitPinned } from '../session-pins';
import { buildProjectTree, needsYouSessions } from '../folder-tree';
import { useAttentionFavicon } from '../useAttentionFavicon';
import useRelay from '../useRelay';
import MobileSessionList from './MobileSessionList';
import { composerSession, useTerminalLink } from '../composer-session';
import { createDraftStore } from '../composer-drafts';
import RebalanceSuggestions from '../RebalanceSuggestions';
import { AccountLanguageSync } from '../account-language-sync';
import { AccountAccentSync } from '../account-accent-sync';
import { lazyPanel, loadSessionDocuments, prefetchChunk } from '../lazy-chunk';
import { LazyDialog, LazyPage, LazyPanel } from '../LazyPanel';
import { useDeepLinkOpen } from '../deep-link';
import QuestionCards from '../QuestionCards';
import { useQuestionDock } from './question-dock';
import { createListPlace } from './list-place';
import { followKeyboard } from './keyboard-focus';
import { createLastViewed } from '../last-viewed';
import { useDocClient } from '../docs/doc-client';
import { useSessionShow } from '../docs/useSessionShow';
import { SessionShowProvider, ShowBanner } from '../docs/ShowIndicators';
import { useDocTabs } from '../docs/doc-tabs';
import { insertPathIntoSession } from '../docs/insert-path';
import { useT } from '../i18n/react';
import { BackLayer } from '../back-stack';
import { nativeApp } from '../native/app';
import { DIRECT_FEATURE, directUrlsOf } from '../direct-urls';
import { useProjectPage } from '../project/page-source';

// 会话间消息的整页与底部面板：只在点开时才用到，懒加载（同桌面版的面板）
const loadMobileTerminal = () => import('./MobileTerminal');
const MobileTerminal = lazyPanel(loadMobileTerminal);
// 首个终端不等点开才下载终端分块（xterm 在里面）：上次开着终端就马上拉，否则空闲时拉
prefetchChunk(loadMobileTerminal, hasSavedTabs(MOBILE_OPEN_KEY));
const loadMessages = () => import('./MobileMessages');
const MobileMessagesPage = lazyPanel(loadMessages);
const MobileSessionMessagesSheet = lazyPanel(() => loadMessages().then(m => ({ default: m.MobileSessionMessagesSheet })));
// 用量与任务看板均在打开时加载。
const MobileUsage = lazyPanel(() => import('./MobileUsage'));
const MobileTasksSheet = lazyPanel(() => import('./MobileTasks'));
const MigrateDialog = lazyPanel(() => import('../MigrateDialog'));
// 项目文档（清单 + 查看器，带 markdown 解析与代码高亮）：只在会话 ⋯ 里点开时才用到
const MobileDocsSheet = lazyPanel(loadSessionDocuments);
const SettingsModal = lazyPanel(() => import('../SettingsModal'));
// 从设置里打开的对话框，盖在设置上面
const SETTINGS_DIALOGS = {
  password: lazyPanel(() => import('../ChangePasswordModal')),
  addUser: lazyPanel(() => import('../AddUser')),
  machines: lazyPanel(() => import('../MachinesPanel')),
};

// 手机版主界面。两种形态：
//  · 一个终端都没开 → 会话列表铺满整屏（手机上「先选会话」就是首页）
//  · 有终端 → 终端铺满，会话列表变成从左侧划出的抽屉
// 打开过的终端露过面之后一直挂载（只有当前那个 display:flex），切回来时 xterm 的内容还在；
// 刷新后恢复的标签在第一次露面前不挂载（MountWhenShown），启动时只建当前那一个 xterm；
// 隐藏的面板量不到尺寸，所以它们既不会开 PTY 也不会参与尺寸协商（见 MobileTerminal）。

// 手机版自己的打开列表。不与桌面版共用 'openTerminals' —— 同一个浏览器里两个页面
// 各管各的标签，手机上随手关一个不该把桌面的工作区也改了。
// 键名定义在 machine-prefs.js（退出登录时要一并清掉）。
const OPEN_KEY = MOBILE_OPEN_KEY;
const ACTIVE_KEY = MOBILE_ACTIVE_KEY;
// 当前会话所在的机器。sessionId 在两台机器上可能重名，光记 sessionId 认不准是哪一个
// （见 session-key.js）；分开存是为了不动 ACTIVE_KEY 的旧格式。
const ACTIVE_MACHINE_KEY = MOBILE_ACTIVE_MACHINE_KEY;
/** 外壳里的一层铺到屏幕两边：外壳的左右让出了摄像头 */
const EDGE_TO_EDGE = '0 calc(-1 * var(--safe-right)) 0 calc(-1 * var(--safe-left))';

/** 读回上次的当前会话 { machineId, sessionId }。旧版只存了 sessionId：按它在打开列表里找回机器。 */
function readActive(openTerminals) {
  const sessionId = localStorage.getItem(ACTIVE_KEY);
  if (!sessionId) return null;
  const machineId = localStorage.getItem(ACTIVE_MACHINE_KEY)
    ?? openTerminals.find(t => t.sessionId === sessionId)?.machineId;
  return machineId ? { machineId, sessionId } : null;
}

export default function MobileShell({ token, onLogout, onAuthFailed, onTokenRenewed, isDark, onToggleTheme }) {
  const T = useTheme();
  const t = useT();
  const { tabs: openTerminals, setTabs: setOpenTerminals, error: tabError } = useOpenTerminals(OPEN_KEY);
  // 当前会话 { machineId, sessionId } | null。一律按 machineId + sessionId 认（见 session-key.js）
  const [active, setActive] = useState(() => readActive(openTerminals));
  const [drawerOpen, setDrawerOpen] = useState(() => openTerminals.length > 0 && !!(returningProject() || history.state?.folderDocument));
  // 个人信息（昵称 / 头像）。和桌面版同一个接口、同一套设置，改完两边一致。
  const { profile, setProfile, error: profileError } = useAccountProfile(token);
  const [settingsOpen, setSettingsOpen] = useState(() => new URLSearchParams(location.search).has('feishu') && !returningProject());
  // 会话间消息：整页（顶栏的消息按钮）与某个会话的底部面板（⋯ →「消息」）
  const [messagesOpen, setMessagesOpen] = useState(false);
  const [messageSession, setMessageSession] = useState(null);   // { machineId, sessionId } | null
  const [usageOpen, setUsageOpen] = useState(false);
  const [migrateTarget, setMigrateTarget] = useState(null);
  const [tasksOpen, setTasksOpen] = useState(false);            // 任务看板底部面板
  const [taskAssignTarget, setTaskAssignTarget] = useState(null);   // 会话 ⋯「派任务给它…」的会话 { machineId, sessionId }
  const [docsSession, setDocsSession] = useState(null);         // 会话 ⋯「项目文档」的会话 { machineId, sessionId, cwd }
  const [menuOpen, setMenuOpen] = useState(false);              // 顶栏 ⋯
  // 从哪个项目页来到这个终端：打开会话列表或按返回键先回到那一页。列表一画出来就用掉了，之后照常是列表
  const [returnTo, setReturnTo] = useState(null);
  const [listPlace] = useState(createListPlace);                // 会话列表收起时停在哪儿
  useEffect(() => { if (drawerOpen || !openTerminals.length) setReturnTo(null); }, [drawerOpen, openTerminals.length]);
  // 应用内确认框（与桌面版同一个组件）：{ title, message, confirmLabel, onConfirm }；里面的组件用 useConfirm() 打开它
  const [confirming, setConfirming] = useState(null);
  const [settingsDialog, setSettingsDialog] = useState(null);   // SETTINGS_DIALOGS 里开着的那个
  const profileDirtyRef = useRef(false);                        // 设置里的昵称、头像有没保存的改动

  /** 收起所有盖住终端的页面。设置里的昵称、头像有没保存的改动时留着它，关掉就丢了。 */
  function closeOverlays() {
    setDrawerOpen(false);
    setUsageOpen(false);
    setMessagesOpen(false);
    setMessageSession(null);
    setTasksOpen(false);
    setTaskAssignTarget(null);
    setDocsSession(null);
    setMigrateTarget(null);
    setMenuOpen(false);
    setConfirming(null);
    setReturnTo(null);
    setSettingsDialog(null);
    if (!profileDirtyRef.current) setSettingsOpen(false);
  }

  function closeTasks() {
    setTasksOpen(false);
    setTaskAssignTarget(null);
  }

  // 关闭一个标签（不杀进程）。relay 判定归属被拒时（pty_error）也走这里，
  // 而那是个 ws 回调，拿到的是首次渲染的旧闭包 —— 所以读的是 ref 而不是 state。
  // 关掉的正好是当前那个时，回到上次看的那个还在跑的（都不在就第一个），别让界面空在那儿。
  const launchFolders = useRef(new Map());
  const [drafts] = useState(createDraftStore);   // 输入框里没发出去的字，跟着会话改名走
  const [groupDraft] = useState(() => ({ current: { to: '@pinned', text: '' } }));   // 消息页里写了一半的群发
  const [written] = useState(() => new Map());   // 问题 id → 写了一半的回答：换个会话看看再回来还在
  const [lastViewed] = useState(createLastViewed);
  const openTerminalsRef = useRef(openTerminals);
  useEffect(() => { openTerminalsRef.current = openTerminals; }, [openTerminals]);
  const activeSessionsRef = useRef([]);

  const closeTab = useCallback((machineId, sessionId) => {
    launchFolders.current.delete(sessionKey(machineId, sessionId));
    drafts.drop(machineId, sessionId);
    const remaining = openTerminalsRef.current.filter(t => !isSameSession(t, machineId, sessionId));
    openTerminalsRef.current = remaining;
    setOpenTerminals(remaining);
    const next = lastViewed.latest(remaining.filter(t => activeSessionsRef.current.some(s => isSameSession(s, t.machineId, t.sessionId)))) ?? remaining[0];
    setActive(cur => (!isSameSession(cur, machineId, sessionId) ? cur
      : (next ? { machineId: next.machineId, sessionId: next.sessionId } : null)));
  }, []);

  // 会话改名成功后 sessionId 会变（sessionId 就是开发机上的会话名）。开着的标签
  // 必须跟着换名字，否则它指着一个已经不存在的名字：手机一切后台就重连，重连时
  // 那个标签会照旧名发 open_terminal，开发机找不到就**新建**一个空会话。
  // 与 closeTab 同理，这是 ws 回调里调的，读 ref 而不是 state。
  // 规则与桌面版共用（session-key.js 的 renameOpenTerminals）。
  const handleSessionRenamed = useCallback((machineId, oldSessionId, newSessionId) => {
    if (!oldSessionId || !newSessionId || oldSessionId === newSessionId) return;
    drafts.rename(machineId, oldSessionId, newSessionId);
    lastViewed.rename(machineId, oldSessionId, newSessionId);
    setOpenTerminals(renameOpenTerminals(openTerminalsRef.current, machineId, oldSessionId, newSessionId));
    setActive(cur => (isSameSession(cur, machineId, oldSessionId) ? { machineId, sessionId: newSessionId } : cur));
  }, []);

  const {
    ws, wsReady, connection, isStopping, send, machineSnapshot, machines: onlineMachines, shownSessions: activeSessions, awayMachines, reportedMachines, hasReported, stopSession, username, isAdmin, relayFeatures, publicHttpsOrigin, hideOthers, toggleHideOthers, messaging, tasks, migrations, machineLoad,
    accounts, refreshQuota, quotaRefreshing, projectFolders, notices, dismiss, notify,
    renameSession, setTitleSource, pinSession, setNeedsYouHidden,
  } = useRelay(token, {
    onAuthFailed,
    onCloseSession: closeTab,
    onSessionRenamed: handleSessionRenamed,
    onSignedIn: whoami => nativeApp?.signedIn(whoami),
  });
  const relayHas = feature => Array.isArray(relayFeatures) && relayFeatures.includes(feature);
  useEffect(() => followKeyboard(), []);

  useEffect(() => {
    activeSessionsRef.current = activeSessions;
    for (const s of activeSessions) launchFolders.current.delete(sessionKey(s.machineId, s.sessionId));
  }, [activeSessions]);

  // 读文档清单 / 正文 / 文档里的图片（与桌面版共用 docs/doc-client.js）；重连换了连接就换一个
  const docClient = useDocClient(ws);

  // 深链接 /m?open=<machineId::sessionId>：会话出现就切过去，等不到就提示一句（规则与桌面版共用，见 deep-link.js）
  useDeepLinkOpen({
    activeSessions, onlineMachines, ready: wsReady,
    onOpen: (s) => openTerminal(s.machineId, s.sessionId, getRunningSessionCommand(s), s.cwd),
    notify, dismiss,
  });
  useEffect(() => {
    if (active) {
      localStorage.setItem(ACTIVE_KEY, active.sessionId);
      localStorage.setItem(ACTIVE_MACHINE_KEY, active.machineId);
    } else {
      localStorage.removeItem(ACTIVE_KEY);
      localStorage.removeItem(ACTIVE_MACHINE_KEY);
    }
  }, [active]);

  const { pinned: pinnedSessions, rest: unpinnedSessions } = useMemo(
    () => splitPinned(activeSessions),
    [activeSessions]
  );

  // 项目文件夹与未归类列表都包含全部开发机。
  const projectTree = useMemo(
    () => buildProjectTree(projectFolders.folders, unpinnedSessions),
    [projectFolders.folders, unpinnedSessions]
  );

  const openSessionKeys = useMemo(
    () => new Set(openTerminals.map(t => sessionKey(t.machineId, t.sessionId))),
    [openTerminals]
  );

  // 真正显示哪个终端。localStorage 里记的那个可能已经不在列表里了（上次在别处关掉的），
  // 硬按它渲染会得到「有终端却一个都不可见」的白屏 —— 落回第一个。
  const activeTerminal = useMemo(() => (
    openTerminals.find(t => isSameSession(t, active?.machineId, active?.sessionId)) || openTerminals[0] || null
  ), [openTerminals, active]);
  const visibleKey = activeTerminal ? sessionKey(activeTerminal.machineId, activeTerminal.sessionId) : null;
  useEffect(() => { if (visibleKey) lastViewed.see(visibleKey); }, [visibleKey, lastViewed]);
  const { area: questionArea, ...questionDock } = useQuestionDock(messaging.questions, activeTerminal);
  /** 点数字是要看问题：盖着它的抽屉、用量页或消息页先收起来 */
  function openQuestions() {
    if (!usageOpen && !messagesOpen && !(drawerOpen && openTerminals.length)) { questionDock.toggle(); return; }
    setDrawerOpen(false);
    setUsageOpen(false);
    setMessagesOpen(false);
    questionDock.open();
  }

  function selectTerminal(machineId, sessionId, command, cwd, folderId) {
    listPlace.sessionOpened();
    const launchCommand = getLaunchCommand(command);
    if (folderId) launchFolders.current.set(sessionKey(machineId, sessionId), folderId);
    setOpenTerminals(prev => (
      prev.some(t => isSameSession(t, machineId, sessionId))
        ? prev
        : [...prev, { machineId, sessionId, cwd, command: launchCommand }]
    ));
    setActive({ machineId, sessionId });
  }

  function openTerminal(...terminal) {
    selectTerminal(...terminal);
    closeOverlays();   // 通知、深链接、消息里点会话时，正开着的那一页会盖住它
  }

  function selectSession(ref) {
    const found = activeSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
    if (found) selectTerminal(found.machineId, found.sessionId, getRunningSessionCommand(found), found.cwd);
    return found;
  }

  /** 消息、问题、任务、迁移里点会话名 = 打开那个会话的终端。会话不在列表里就说一声，留在原处。 */
  function openSessionFromMessage(ref, missing = 'dashboard.sessionGone') {
    const found = selectSession(ref);
    if (found) closeOverlays();
    else notify(t(missing), 'error');
    return found;
  }

  async function createSession(machineId, cwd, command, folderId) {
    const launchCommand = getLaunchCommand(command);
    const sessionId = createSessionId(launchCommand);
    await launchSession(ws, { machineId, sessionId, command: launchCommand, cwd, folderId });
    saveLastDir(machineId, cwd);
    openTerminal(machineId, sessionId, launchCommand, cwd, folderId);
  }

  function handleStop(machineId, sessionId) {
    if (isStopping(machineId, sessionId)) return;
    if (!hasReported(machineId)) { notify(t('mobile.notConnectedRetry'), 'error'); return; }
    // 与桌面版同一句确认语：写明机器、会话名与在跑的工具
    const session = activeSessions.find(s => isSameSession(s, machineId, sessionId));
    setConfirming({
      title: t('sessions.stopConfirmTitle'),
      message: stopSessionPrompt(machineId, session, sessionId),
      confirmLabel: t('sessions.stopConfirmButton'),
      onConfirm: () => stopSession(machineId, sessionId),
    });
  }

  const activeSession = activeTerminal
    && activeSessions.find(s => isSameSession(s, activeTerminal.machineId, activeTerminal.sessionId));
  const title = activeSession
    ? getRunningSessionTitle(activeSession)
    : (activeTerminal ? activeTerminal.sessionId : 'Hare');

  const link = useTerminalLink(activeTerminal, activeSessions, machineSnapshot, connection, reportedMachines);
  const titleView = usageOpen ? t('dashboard.viewUsage') : docsSession ? t('dashboard.docs')
    : tasksOpen ? t('dashboard.viewTasks')
      : messageSession || messagesOpen ? t('dashboard.messages') : undefined;
  const readingTerminal = !drawerOpen && !titleView && !migrateTarget && !settingsOpen;
  useReadSessionCompletion(activeSession, readingTerminal && link.connected, send);
  const docTabs = useDocTabs();
  // 终端直连（direct-terminal.ts）：relay 会签票时才试；开发机开没开看 machine_list 里的 direct
  const directEnabled = relayHas(DIRECT_FEATURE);
  const sessionShow = useSessionShow({ client: docClient, docTabs, enabled: relayHas('show/1'),
    username, sessions: activeSessions, mobile: true, current: readingTerminal ? activeSession : null,
    viewing: docsSession || (readingTerminal ? activeSession : null),
    onOpen: ref => {
      const session = activeSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
      setDocsSession({ ...ref, cwd: session?.git?.root || session?.cwd || '' });
    }, onError: message => notify(message, 'error') });
  // 标签页标题前的 (N) 和图标上的圆点（与桌面版同一规则）
  const waitingCount = useMemo(() => needsYouSessions(activeSessions, username).length, [activeSessions, username]);
  useDocumentTitle(drawerOpen ? null : activeSession, titleView, waitingCount);
  useAttentionFavicon(waitingCount > 0);

  const rebalance = migrations.available && <RebalanceSuggestions loads={machineLoad} onPick={setMigrateTarget} />;
  const { page, waiting } = useProjectPage(relayFeatures, {
    username, tasks, messaging, reported: reportedMachines,
    openSession: (ref, folderId) => { if (openSessionFromMessage(ref)) setReturnTo(folderId); },
  }, activeSessions, projectFolders.folders);
  const sessionListProps = {
    page, waiting, returnTo, place: listPlace,
    onRecentShow: sessionShow.enabled ? session => { setDrawerOpen(false); docTabs.select(sessionKey(session.machineId, session.sessionId), null); setDocsSession({...session,recent:true}); } : undefined,
    isAdmin,
    rebalance,
    selfUsername: username,
    machines: onlineMachines,
    loading: machineSnapshot === null,
    awayMachines,
    machineLoad,
    sessions: projectTree.unfiled,
    pinnedSessions,
    onPinSession: pinSession,
    onNeedsYouHidden: setNeedsYouHidden,
    openSessionKeys,
    activeSessionKey: visibleKey,
    onOpen: openTerminal,
    onCloseTab: closeTab,
    onStop: handleStop,
    onCreate: createSession,
    onRenameSession: renameSession,
    onTitleSource: setTitleSource,
    // 项目文件夹：登录用户自己的一棵树，跨开发机（relay 的 session-folders.mts）；relay 不支持时 folders 为 null
    folders: projectFolders.folders,
    folderSessions: projectTree.shown,
    onMoveSession: projectFolders.moveSession,
    onPinInFolder: projectFolders.pinInFolder,
    onCreateFolder: projectFolders.createFolder,
    onRenameFolder: projectFolders.renameFolder,
    onDeleteFolder: projectFolders.deleteFolder,
    onMoveFolder: projectFolders.moveFolder,
    onPinFolder: projectFolders.pinFolder,
    // 跨机迁移只读：会话行上的迁移状态（迁移中 → 目标机 / 已迁到 …）；relay 不支持时不给
    migrationBadges: migrations.available ? migrations.sessionBadges : undefined,
    // relay 不支持会话间消息时都不给：列表里没有徽标，⋯ 里没有「消息」
    onViewAllMessages: messaging.available
      ? () => { setUsageOpen(false); setDrawerOpen(false); setMessagesOpen(true); }
      : undefined,
    unreadMessages: messaging.unreadTotal,
    messageBadges: messaging.available ? messaging.badges : undefined,
    onViewMessages: messaging.available
      ? (machineId, sessionId) => { setDrawerOpen(false); setMessageSession({ machineId, sessionId }); }
      : undefined,
    // 任务看板：⋯ 里「派任务给它… / 接活」；relay 不支持任务时不给
    taskActions: tasks.available ? {
      isWorker: tasks.isWorker,
      onToggleWorker: tasks.setWorker,
      onAssignTask: (machineId, sessionId) => { setDrawerOpen(false); setTaskAssignTarget({ machineId, sessionId }); setTasksOpen(true); },
    } : undefined,
    // ⋯ 里的「项目文档」。目录优先用会话所在 git 工作区的顶层，开发机还会按它再算一遍项目根
    onViewDocs: (session) => {
      setDrawerOpen(false);
      setDocsSession({ machineId: session.machineId, sessionId: session.sessionId, cwd: session.git?.root || session.cwd || '' });
    },
  };

  // 盖住列表 / 终端、留着顶栏的整页。横屏时和下面那一层一样铺到屏幕两边，摄像头由它自己让
  const belowHeader = { position: 'absolute', height: 'auto', inset: EDGE_TO_EDGE, padding: SIDE_INSETS, background: T.bgBase };

  return (
    <ConfirmContext.Provider value={setConfirming}>
    <DefaultMachineProvider onlineMachines={machineSnapshot} token={token} profile={profile} onSaved={setProfile}>
    <FeishuEnabled.Provider value={relayHas('feishu-doc-sync/1')}>
    <SessionShowProvider value={sessionShow}><FolderDocsProvider value={{client:docClient, token, folders:projectFolders.folders, machines:onlineMachines, sessions:activeSessions, features:relayFeatures, publicHttpsOrigin, isAdmin}}>
    <div style={{
      display: 'flex', flexDirection: 'column',
      height: 'var(--app-height)', width: '100%', overflow: 'hidden',
      background: T.bgBase, color: T.textPrimary, fontFamily: T.fontSans,
      // 横屏时的左右耳朵：内容不能压到物理边缘之外。顶边由顶栏自己让（mobile.html），它的底色铺到屏幕边
      paddingLeft: 'var(--safe-left)',
      paddingRight: 'var(--safe-right)',
    }}>
      <MobileHeader title={title} machineId={activeTerminal?.machineId} session={activeSession} link={link}
        profile={profile || { username }} isDark={isDark} questions={messaging.questions.length}
        collapsed={!questionDock.shown.length} unseen={questionDock.unseen} onQuestions={openQuestions}
        menuOpen={menuOpen} onMenu={setMenuOpen}
        onDrawer={() => { setUsageOpen(false); setDrawerOpen(v => !v); }}
        onSettings={() => setSettingsOpen(true)} onTheme={onToggleTheme}
        onUsage={() => { setDrawerOpen(false); setUsageOpen(true); }}
        onBoard={tasks.available ? () => { setUsageOpen(false); setDrawerOpen(false); setTasksOpen(true); } : undefined}
      />
      <AccountQuotaBar accounts={accounts} connected={wsReady} refreshing={quotaRefreshing} mobile onRefresh={refreshQuota}/>

      {!activeTerminal && link.offline && <ReconnectBanner {...link.offline} />}
      {tabError && <ErrorText>{tabError}</ErrorText>}
      {profileError && <ErrorText>{t('common.profileLoadFailed', { error: profileError })}</ErrorText>}
      <NoticeStack notices={notices} onDismiss={dismiss} mobile />

      <div style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>
        {questionDock.shown.length > 0 && <section ref={questionArea} onScroll={questionDock.look} data-question-dock aria-label={t('messages.pendingQuestions', { count: questionDock.shown.length })} style={{
          flex: '0 999 auto', minHeight: 0, overflowY: 'auto',
          display: 'grid', gap: 8, borderBottom: `1px solid ${T.border}`, background: T.bgPanel,
        }}>
          <QuestionCards questions={questionDock.shown} written={written} answering={messaging.answering} onAnswer={messaging.answerQuestion}
            sessionLabel={messaging.questionLabel} onOpenSession={ref => { if (openSessionFromMessage(ref)) questionDock.fold(); }}
          />
        </section>}
        {openTerminals.length === 0 ? (
          <MobileSessionList {...sessionListProps} token={token} />
        ) : (
          <LazyPanel>{openTerminals.map(t => (
            <MobileTerminal
              {...composerSession(t, activeSessions, machineSnapshot, wsReady, reportedMachines)}
              key={sessionKey(t.machineId, t.sessionId)}
              machineId={t.machineId}
              sessionId={t.sessionId}
              drafts={drafts}
              command={t.command}
              folderId={launchFolders.current.get(sessionKey(t.machineId, t.sessionId))}
              cwd={t.cwd}
              directUrls={directEnabled ? directUrlsOf(machineSnapshot, t.machineId) : undefined}
              ws={ws}
              visible={sessionKey(t.machineId, t.sessionId) === visibleKey}
              onClose={closeTab}
            />
          ))}</LazyPanel>
        )}

        {returnTo && readingTerminal && <BackLayer onBack={() => setDrawerOpen(true)} />}
        {drawerOpen && openTerminals.length > 0 && (
          <>
            <BackLayer onBack={() => setDrawerOpen(false)} />
            <div
              onClick={() => setDrawerOpen(false)}
              style={{ position: 'absolute', inset: EDGE_TO_EDGE, background: T.scrim, zIndex: 45 }}
            />
            <div style={{
              position: 'absolute', top: 0, bottom: 0, left: 0, zIndex: 46,
              width: 'min(86%, 360px)', '--list-right': '0px',   // 列表的右边是终端，不是屏幕边
              boxShadow: T.shadow,
              display: 'flex', flexDirection: 'column',
            }}>
              <MobileSessionList {...sessionListProps} token={token} />
            </div>
          </>
        )}

        {usageOpen && <LazyPage onBack={() => setUsageOpen(false)} style={{ ...belowHeader, zIndex: 46, padding: '0 var(--safe-right) var(--safe-bottom) var(--safe-left)' }}>
          <MobileUsage token={token} isAdmin={isAdmin} selfUsername={username} onlineMachines={onlineMachines} onClose={() => setUsageOpen(false)} />
        </LazyPage>}

        {/* 会话间消息整页：盖在列表 / 终端上面（终端保持挂载，不量尺寸、不 resize） */}
        {messagesOpen && messaging.available && (
          <LazyPage onBack={() => setMessagesOpen(false)} style={{ ...belowHeader, zIndex: 45 }}>
            <MobileMessagesPage
              groupSend={{ draft: groupDraft, token, folders: projectFolders.folders, sessions: activeSessions, notify }}
              threads={messaging.threads}
              hasMore={messaging.hasMore}
              sessionLabel={messaging.sessionLabel}
              canSee={messaging.canSee}
              onSeen={messaging.markSeen}
              onOpenSession={openSessionFromMessage}
              onClose={() => setMessagesOpen(false)}
            />
          </LazyPage>
        )}
      </div>

      <ShowBanner current={readingTerminal ? activeSession : null} />
      {messageSession && messaging.available && (
        <LazyPage onBack={() => setMessageSession(null)}>
          <MobileSessionMessagesSheet
            session={messageSession}
            threads={messaging.threads}
            sessionLabel={messaging.sessionLabel}
            onSeen={messaging.markSeen}
            onOpenSession={openSessionFromMessage}
            onClose={() => setMessageSession(null)}
          />
        </LazyPage>
      )}

      {tasksOpen && tasks.available && (
        <LazyPage onBack={closeTasks}>
          <MobileTasksSheet
            rebalance={rebalance}
            tasks={tasks} username={username} activeSessions={activeSessions}
            assignTarget={taskAssignTarget} onAssignTargetDone={() => setTaskAssignTarget(null)}
            onOpenSession={openSessionFromMessage}
            onClose={closeTasks}
          />
        </LazyPage>
      )}

      {migrateTarget && <LazyPage onBack={() => setMigrateTarget(null)} style={{ zIndex: 90, padding: SIDE_INSETS, background: T.bgPanel }}>
        <MigrateDialog session={tasks.findSession(migrateTarget) ?? migrateTarget}
          migrations={migrations} initialTarget={migrateTarget.to} onClose={() => setMigrateTarget(null)}
          onOpenSession={ref => openSessionFromMessage(ref, 'dashboard.migratedNotListed')} />
      </LazyPage>}
      {docsSession && (
        <LazyPage onBack={() => setDocsSession(null)} style={{ background: T.bgBase }}>
          <MobileDocsSheet
            mobile visible recent={docsSession.recent}
            key={sessionKey(docsSession.machineId, docsSession.sessionId)}
            client={docClient}
            session={docsSession}
            cwd={docsSession.cwd}
            onInsertPath={(path) => {
              const sent = insertPathIntoSession(send, docsSession, path);
              if (!sent) notify(t('mobile.notConnectedRetry'), 'error');
              // 没在看的会话开发机那边没有 PTY，路径只留几秒：在文档页下面把它的终端打开
              else selectSession(docsSession);
              return sent;
            }}
            onClose={() => setDocsSession(null)}
          />
        </LazyPage>
      )}

      {nativeApp && <nativeApp.Layer terminal={readingTerminal ? activeTerminal : null} sessions={machineSnapshot && activeSessions} drafts={drafts} onOpen={openTerminal} />}

      {/* 界面语言跟着账号走（与桌面版同一个组件，docs/i18n.md） */}
      <AccountLanguageSync token={token} profile={profile} onProfileSaved={setProfile} />
      <AccountAccentSync token={token} profile={profile} onProfileSaved={setProfile} />

      {confirming && <ConfirmDialog {...confirming} onClose={() => setConfirming(null)} />}

      {settingsOpen && (
        <LazyPanel overlayZIndex={PAGE_LAYER} onClose={() => setSettingsOpen(false)}>
          <SettingsModal
            token={token}
            profile={profile || { username }}
            dirtyRef={profileDirtyRef}
            onProfileSaved={setProfile}
            onChangePassword={() => setSettingsDialog('password')}
            onLogout={() => setConfirming({
              title: t('dashboard.logout'), message: t('dashboard.logoutConfirm'), confirmLabel: t('dashboard.logout'), onConfirm: onLogout,
            })}
            admin={isAdmin ? {
              showsOthers: !hideOthers, onToggleOthers: toggleHideOthers,
              onAddUser: () => setSettingsDialog('addUser'), onMachines: () => setSettingsDialog('machines'),
            } : undefined}
            machines={onlineMachines} loads={machineLoad} rebalance={rebalance}
            isDark={isDark} onToggleTheme={onToggleTheme}
            onClose={() => setSettingsOpen(false)}
          />
        </LazyPanel>
      )}
      {settingsDialog && (
        <LazyDialog dialog={SETTINGS_DIALOGS[settingsDialog]} token={token} rebalance={rebalance} onClose={() => setSettingsDialog(null)}
          onSuccess={(renewedToken) => {
            // 改密码会让所有旧票作废；服务端给当前设备补发了新票，存下它，本设备不掉线。
            setSettingsDialog(null);
            onTokenRenewed(renewedToken);
            notify(t('dashboard.passwordChanged'));
          }}
        />
      )}

    </div>
    </FolderDocsProvider></SessionShowProvider>
    </FeishuEnabled.Provider>
    </DefaultMachineProvider>
    </ConfirmContext.Provider>
  );
}
