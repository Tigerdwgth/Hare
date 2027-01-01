import AccountQuotaBar from '../AccountQuota';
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
import MobileHalfHeader from './MobileHalfHeader';
import { bringBehind, docsIn, DRAWER, leaveTerminal, openProject, projectFromColumn, projectIn, renameDocs, roomForHalves, shutDrawer, shutDrawers, uncover, useOnTablet, useRoomForHalves, useTabletHalves, viewPage } from './tablet-halves';
import { useListColumn } from './list-column';
import MobileProject from './MobileProject';
import * as split from '../split/halves';
import { Beside } from '../split/beside';
import { HalfPlace } from '../split/half-place';
import { SIDES } from '../split/side';
import '../split/session-drag';   // 平板的落点（TabletSplit，横着才加载）和桌面版都用它：放进两个入口共用的那块，不然自己又成一个小文件
import { usePairs, useTabletSplit } from './useTabletSplit';
import { useDocumentTitle } from '../useDocumentTitle';
import { useCommittedCallback } from '../useCommittedCallback';
import { FeishuEnabled, returningProject } from '../feishu';
import { Activity, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from '../theme';
import { createSessionId, getLaunchCommand } from '../launch-config';
import { saveLastDir, MOBILE_OPEN_KEY } from '../machine-prefs';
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
import { lazyPanel, loadFolderLaunch, loadSessionDocuments, loadTabletHeader, loadTabletKeys, prefetchChunk } from '../lazy-chunk';
import { LazyDialog, LazyPage, LazyPanel } from '../LazyPanel';
import { useDeepLinkOpen } from '../deep-link';
import { createListPlace } from './list-place';
import { followKeyboard } from './keyboard-focus';
import { createLastViewed } from '../last-viewed';
import { useDocClient } from '../docs/doc-client';
import { useSessionShow } from '../docs/useSessionShow';
import { SessionShowProvider, ShowBanner } from '../docs/ShowIndicators';
import { useDocTabs } from '../docs/doc-tabs';
import { insertPathIntoSession } from '../docs/insert-path';
import { useT } from '../i18n/react';
import { BackLayer, leavePreviews, usePreviewing } from '../back-stack';
import { nativeApp } from '../native/app';
import { DIRECT_FEATURE, directUrlsOf } from '../direct-urls';
import { useProjectPage } from '../project/page-source';
import { UNFILED, UNFILED_FOLDER } from '../project/waiting';

const loadMobileTerminal = () => import('./MobileTerminal');
const MobileTerminal = lazyPanel(loadMobileTerminal);
// 首个终端不等点开才下载终端分块（xterm 在里面）：上次开着终端就马上拉，否则空闲时拉
prefetchChunk(loadMobileTerminal, hasSavedTabs(MOBILE_OPEN_KEY));
// 用量在打开时加载。
const MobileUsage = lazyPanel(() => import('./MobileUsage'));
const MobileSettings = lazyPanel(() => import('./MobileSettings'));
const MigrateDialog = lazyPanel(() => import('../MigrateDialog'));
// 项目文档（清单 + 查看器，带 markdown 解析与代码高亮）：只在会话 ⋯ 里点开时才用到
const MobileDocsSheet = lazyPanel(loadSessionDocuments);
// 平板左右分屏时浮在两半上面的分隔条和落点：横着拿才加载
const TabletSplit = lazyPanel(() => import('./TabletSplit'));
const TabletHeader = lazyPanel(loadTabletHeader), TabletKeys = lazyPanel(loadTabletKeys);
const FolderLaunch = lazyPanel(loadFolderLaunch);
prefetchChunk(loadFolderLaunch);

// 手机版主界面。两种形态：
//  · 一个终端都没开 → 会话列表铺满整屏（手机上「先选会话」就是首页）
//  · 有终端 → 终端铺满，会话列表变成从左侧划出的抽屉
// 打开过的终端露过面之后一直挂载（只有当前那个 display:flex），切回来时 xterm 的内容还在；
// 刷新后恢复的标签在第一次露面前不挂载（MountWhenShown），启动时只建当前那一个 xterm；
// 隐藏的面板量不到尺寸，所以它们既不会开 PTY 也不会参与尺寸协商（见 MobileTerminal）。
//
// 大平板上列表不用划出来，一直站在左边一列（list-column.ts），右边是终端。
//
// 平板横着时可以左右分屏（docs/split-view.md）：每一半就是一台手机，上面两种形态各自一份。终端仍在同一个列表里平铺，
// 只告诉它在哪一半，挪了位置的 xterm 会丢滚动和焦点。

// 手机版自己的打开列表。不与桌面版共用 'openTerminals' —— 同一个浏览器里两个页面
// 各管各的标签，手机上随手关一个不该把桌面的工作区也改了。
// 键名定义在 machine-prefs.js（退出登录时要一并清掉）。
const OPEN_KEY = MOBILE_OPEN_KEY;
/** 打开一个列表里的会话要用的那几样 */
const terminalOf = session => [session.machineId, session.sessionId, getRunningSessionCommand(session), session.cwd];
/** 打开一个会话的文档页要的那几样。目录优先用它所在 git 工作区的顶层，开发机还会按它再算一遍项目根 */
const docsPage = ({ machineId, sessionId, git, cwd }) => ({ machineId, sessionId, cwd: git?.root || cwd || '' });

export default function MobileShell({ token, onLogout, onAuthFailed, onTokenRenewed, isDark, onToggleTheme }) {
  const T = useTheme();
  const t = useT();
  const { tabs: openTerminals, setTabs: setOpenTerminals, error: tabError } = useOpenTerminals(OPEN_KEY);
  // 屏幕上的一半或左右两半：各是哪个会话、被什么盖着（tablet-halves.ts）。手机上永远只有一半
  // tablet：每一半的整页都在自己的框里。折叠屏合着打开的，展开、横过来才有；再合上也不改回去：挪了框的整页会重新加载
  const roomy = useRoomForHalves(), onTablet = useOnTablet(), [tablet, setTablet] = useState(onTablet);
  if (roomy && !tablet) setTablet(true);
  const [halves, setHalves] = useTabletHalves(openTerminals);
  const pairs = usePairs(tablet);
  const [busyLists, setBusyLists] = useState(0);   // 几份会话列表正填着东西
  const splitShown = roomy && split.isSplit(halves), column = useListColumn(splitShown, busyLists > 0);
  useLayoutEffect(() => { if (column.shown) setHalves(shutDrawers); }, [column.shown, halves, setHalves]);
  // 个人信息（昵称 / 头像）。和桌面版同一个接口、同一套设置，改完两边一致。
  const { profile, setProfile, error: profileError } = useAccountProfile(token);
  // 设置：'page' 是它本身，或者从它里面打开的那个对话框（MobileSettings.jsx）
  const [settings, setSettings] = useState(() => new URLSearchParams(location.search).has('feishu') && !returningProject() ? 'page' : null);
  const [usageOpen, setUsageOpen] = useState(false);
  const [migrateTarget, setMigrateTarget] = useState(null);
  const [menuOf, setMenuOf] = useState(null);                   // 哪一半顶栏的 ⋯ 开着
  const [expanded, setExpanded] = useState(false);              // 横屏时收成一行的顶栏点开了。分着屏时两条并排，一起
  // 从哪个项目页来到这个终端 { half, folderId, left }：打开会话列表或按返回键先回到那一页，用一次就忘掉，之后照常是列表。left：离开时它在哪一半
  const [returnTo, setReturnTo] = useState(null);
  const [launching, setLaunching] = useState(null);             // 正在哪个文件夹里新建会话 { half, folderId }
  const [panelHistories] = useState(() => ({ a: new Map(), b: new Map() }));   // 项目页里看到哪份文档：关掉再打开还是它，列表收起了就忘掉
  const [listPlaces] = useState(() => ({ a: createListPlace(), b: createListPlace(), column: createListPlace() }));   // 会话列表收起时停在哪儿
  // 应用内确认框（与桌面版同一个组件）：{ title, message, confirmLabel, onConfirm }；里面的组件用 useConfirm() 打开它
  const [confirming, setConfirming] = useState(null);
  const profileDirtyRef = useRef(false);                        // 设置里的昵称、头像有没保存的改动

  /**
   * 收起所有盖住终端的页面（抽屉和文档页由打开会话的那一步收起）。设置里的昵称、头像有没保存的改动时留着它，关掉就丢了。
   * id：会话打开在这一半里，另一半开着的菜单、正填着的新建会话不动。
   */
  function closeOverlays(id) {
    const elsewhere = half => splitShown && half !== id;
    setMenuOf(now => elsewhere(now) ? now : null);
    setReturnTo(now => now && elsewhere(now.half) ? now : null);
    setUsageOpen(false);
    setMigrateTarget(null);
    setLaunching(now => now && elsewhere(now.half) ? now : null);
    setConfirming(null);
    setSettings(now => now && profileDirtyRef.current ? 'page' : null);
  }

  // 关闭一个标签（不杀进程）。relay 判定归属被拒时（pty_error）也走这里，
  // 而那是个 ws 回调，拿到的是首次渲染的旧闭包 —— 所以读的是 ref 而不是 state。
  // 关掉的正好是当前那个时，回到上次看的那个还在跑的（都不在就第一个），别让界面空在那儿。
  const launchFolders = useRef(new Map());
  const [drafts] = useState(createDraftStore);   // 输入框里没发出去的字，跟着会话改名走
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
    pairs.current?.unpair({ machineId, sessionId });
    const next = lastViewed.latest(remaining.filter(t => activeSessionsRef.current.some(s => isSameSession(s, t.machineId, t.sessionId)))) ?? remaining[0];
    setHalves(now => leaveTerminal(now, { machineId, sessionId }, next ? { machineId: next.machineId, sessionId: next.sessionId } : null, roomForHalves()));
  }, []);

  // 会话改名成功后 sessionId 会变（sessionId 就是开发机上的会话名）。开着的标签
  // 必须跟着换名字，否则它指着一个已经不存在的名字：手机一切后台就重连，重连时
  // 那个标签会照旧名发 open_terminal，开发机找不到就**新建**一个空会话。
  // 与 closeTab 同理，这是 ws 回调里调的，读 ref 而不是 state。
  // 规则与桌面版共用（session-key.js 的 renameOpenTerminals）。
  const docTabs = useDocTabs();
  const handleSessionRenamed = useCallback((machineId, oldSessionId, newSessionId) => {
    if (!oldSessionId || !newSessionId || oldSessionId === newSessionId) return;
    drafts.rename(machineId, oldSessionId, newSessionId);
    lastViewed.rename(machineId, oldSessionId, newSessionId);
    setOpenTerminals(renameOpenTerminals(openTerminalsRef.current, machineId, oldSessionId, newSessionId));
    setHalves(now => renameDocs(split.rename(now, machineId, oldSessionId, newSessionId), machineId, oldSessionId, newSessionId));
    docTabs.move(sessionKey(machineId, oldSessionId), sessionKey(machineId, newSessionId));
    pairs.current?.rename(machineId, oldSessionId, newSessionId);
  }, []);

  const {
    ws, wsReady, connection, isStopping, send, machineSnapshot, machines: onlineMachines, shownSessions: activeSessions, awayMachines, reportedMachines, hasReported, stopSession, username, isAdmin, relayFeatures, publicHttpsOrigin, hideOthers, toggleHideOthers, migrations, machineLoad,
    accounts, refreshQuota, quotaRefreshing, projectFolders, notices, dismiss, notify,
    renameSession, setTitleSource, pinSession, setNeedsYouHidden,
  } = useRelay(token, {
    onAuthFailed,
    onCloseSession: closeTab,
    onSessionRenamed: handleSessionRenamed,
    onSignedIn: whoami => nativeApp?.signedIn(whoami),
  });
  const relayHas = feature => Array.isArray(relayFeatures) && relayFeatures.includes(feature);
  useLayoutEffect(() => followKeyboard(), []);   // 第一次画之前就知道屏幕矮不矮

  useEffect(() => {
    activeSessionsRef.current = activeSessions;
    for (const s of activeSessions) launchFolders.current.delete(sessionKey(s.machineId, s.sessionId));
  }, [activeSessions]);

  // 读文档清单 / 正文 / 文档里的图片（与桌面版共用 docs/doc-client.js）；重连换了连接就换一个
  const docClient = useDocClient(ws);

  // 深链接 /m?open=<machineId::sessionId>：会话出现就切过去，等不到就提示一句（规则与桌面版共用，见 deep-link.js）
  useDeepLinkOpen({
    activeSessions, onlineMachines, ready: wsReady,
    onOpen: s => openTerminal(terminalOf(s)),
    notify, dismiss,
  });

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

  const listed = ref => ref && activeSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
  const folderOf = ({ folderId }) => folderId === UNFILED ? UNFILED_FOLDER : projectFolders.folders?.find(({ id, panel }) => id === folderId && panel);
  /** 用量、迁移、设置、放大的图和附件的预览盖着两半 */
  const previewing = usePreviewing(), away = usageOpen || !!migrateTarget || !!settings || previewing;
  /** 每一半。seen：画在屏幕上。竖着、放不下时只有键盘所在的那一半 */
  const each = halves.shown.map(({ id, session: ref, docs: cover }, i) => {
    const over = column.shown && cover === DRAWER ? null : cover;
    const terminal = (ref && openTerminals.find(t => isSameSession(t, ref.machineId, ref.sessionId))) ?? null, active = id === halves.active, seen = splitShown || active;
    // 项目在别处删掉了、刚打开页面时还没报来：那一页画不出来，露出下面的
    const docs = docsIn({ docs: over }), opened = projectIn({ docs: over }), folder = opened && folderOf(opened), project = folder ? opened : null;
    return {
      id, seen, deleted: !!opened && !folder && projectFolders.folders !== null, active, terminal, docs, project, folder, session: listed(terminal), side: splitShown ? SIDES[i] : undefined,
      // 从列表打开的项目页盖在列表上面：列表还在，关掉那一页就是它。列表站在左边那一列时，每一半里就没有自己的了
      drawerOpen: !column.shown && (over === DRAWER || !!opened?.list) && !!terminal, listShown: !column.shown && !terminal && !(docs ?? project)?.own,
      key: terminal && sessionKey(terminal.machineId, terminal.sessionId),
      vacant: !terminal && !docs && !project,   // 空着的，或者只有列表
      reading: seen && !over && !away,
    };
  });
  const onScreen = each.filter(half => half.seen), current = onScreen.find(half => half.active);
  /** 对调时网页里的元素不挪位置：挪过的 iframe 会重新加载，列表会回到顶上。在左在右只看 data-side */
  const inPlace = each.sort((a, b) => a.id.localeCompare(b.id));
  const seenKeys = [...onScreen].sort((a, b) => Number(a.active) - Number(b.active)).flatMap(half => half.key ?? []).join('\n');
  useEffect(() => { for (const key of seenKeys.split('\n')) if (key) lastViewed.see(key); }, [seenKeys, lastViewed]);
  const deleted = each.find(half => half.deleted)?.id;
  useLayoutEffect(() => { if (deleted) showTerminal(deleted); }, [deleted]);
  const listBack = returnTo && onScreen.some(half => half.id === returnTo.half && half.vacant);
  useLayoutEffect(() => { if (listBack) openDrawer(returnTo.half); }, [listBack]);   // 会话停了，露出来的是列表，或者空着
  // 那一半收起了，或者那一页又在屏幕上了：不用再回去
  const noReturn = returnTo && (!halves.shown.some(half => half.id === returnTo.half) || onScreen.some(half => half.project?.folderId === returnTo.folderId));
  useEffect(() => { if (noReturn) setReturnTo(null); }, [noReturn]);
  const browsing = each.filter(half => column.shown || half.drawerOpen || half.listShown || half.project).map(half => half.id).join();
  useEffect(() => { for (const id in panelHistories) if (!browsing.includes(id)) panelHistories[id].clear(); }, [browsing, panelHistories]);
  const menuGone = menuOf && !onScreen.some(half => half.id === menuOf);   // 它那一半收起了，或者转成竖着没画出来：下次有这一半时不能自己又弹出来
  useEffect(() => { if (menuGone) setMenuOf(null); }, [menuGone]);

  /**
   * 打开会话的终端。into：放在哪一半（从那一半的列表里点的）；不给就是它已经在的那一半，否则当前这一半。
   * place：放哪儿的规则，split.beside 是「分屏打开」。照常打开、又没分着屏时，配成一对的两个一起打开（放得下两半才带上另一个）。
   */
  function selectTerminal([machineId, sessionId, command, cwd, folderId], into, place) {
    for (const list of Object.values(listPlaces)) list.sessionOpened();
    if (folderId) launchFolders.current.set(sessionKey(machineId, sessionId), folderId);
    const ref = { machineId, sessionId }, pair = roomy && place === split.open && !split.isSplit(halves) ? pairs.current?.mateOf(ref) : undefined, mate = listed(pair?.mate);
    const wanted = [[machineId, sessionId, command, cwd], ...mate ? [terminalOf(mate)] : []];
    setOpenTerminals(prev => wanted.reduce((tabs, [machineId, sessionId, command, cwd]) => (
      tabs.some(t => isSameSession(t, machineId, sessionId)) ? tabs : [...tabs, { machineId, sessionId, cwd, command: getLaunchCommand(command) }]
    ), prev));
    setHalves(now => {
      const opened = place(shutDrawer(now, splitShown ? into : now.active), ref, into);
      return mate ? split.open(split.drop(opened, pair.mate, pair.onLeft ? split.LEFT : split.RIGHT), ref) : opened;
    });
  }

  /** 打开会话，收起盖住它的页面：通知、深链接里点会话时，也许正开着一页。返回它在哪一半里 */
  function openTerminal(terminal, into, place = split.open) {
    const [machineId, sessionId] = terminal, ref = { machineId, sessionId }, at = split.halfOf(place(halves, ref, into), ref).id;
    selectTerminal(terminal, into, place);
    closeOverlays(at);
    if (place !== split.openLater) leavePreviews();   // 等了几秒才起来的会话，不打断正看着的图
    return at;
  }
  // 会话起来要等几秒，人也许已经去用另一半、收起了分屏：按那时的样子放
  const openCreated = useCommittedCallback((terminal, into) => openTerminal(terminal, into, split.openLater));

  /** 项目页、迁移里点会话名 = 打开那个会话的终端。会话不在列表里就说一声，留在原处。 */
  function openListed(ref, missing = 'dashboard.sessionGone', open = openTerminal) {
    const found = listed(ref);
    if (found) open(terminalOf(found));
    else notify(t(missing), 'error');
  }

  async function createSession(into, machineId, cwd, command, folderId) {
    const launchCommand = getLaunchCommand(command);
    const sessionId = createSessionId(launchCommand);
    await launchSession(ws, { machineId, sessionId, command: launchCommand, cwd, folderId });
    saveLastDir(machineId, cwd);
    openCreated([machineId, sessionId, launchCommand, cwd, folderId], into);
  }

  // ── 左右分屏（平板横着）──
  const openDocs = (id, docs) => startSplit(now => viewPage(now, id, docs, roomy));
  const viewProject = (id, folderId) => setHalves(now => openProject(now, id, folderId));
  /** 打开这一半的会话列表；从项目页来的，先回到那一页：离开时它在没画出来的那一半里，还开着就换过去 */
  function openDrawer(id) {
    if (returnTo?.half !== id) { setHalves(now => split.cover(now, id, DRAWER)); return; }
    setReturnTo(null);
    setHalves(now => projectIn(now.shown.find(half => half.id === returnTo.left))?.folderId === returnTo.folderId ? split.activate(now, returnTo.left) : openProject(now, id, returnTo.folderId));
  }
  /** 收起盖着这一半的抽屉、文档页或项目页 */
  const showTerminal = id => setHalves(now => uncover(now, id));
  /** 看见的是抽屉，一下就收起。它上面也许还记着一张画不出来的项目页：刚刷新，项目还没报来 */
  const closeDrawer = id => setHalves(now => shutDrawer(now, id));
  /** 开始分屏、打开文档或项目：盖着终端的用量、这一半的 ⋯ 菜单收起来。它们开着时，左边那一列会话列表照样能点 */
  function startSplit(change) {
    setUsageOpen(false);
    setMenuOf(now => splitShown && now !== halves.active ? now : null);
    setHalves(change);
  }
  /** 看得见的终端，被文档页、项目页盖着的不算 */
  const terminalsSeen = onScreen.map(half => half.docs || half.project ? null : half.terminal);
  const { activation, frameRefs, placeOf, swapHalves, closeHalf, typeHere } = useTabletSplit({ tablet, splitShown, halves, setHalves, onScreen, pairs });
  /** ⌘K：会话列表不在眼前，让它露出来 */
  function showList(half) {
    setUsageOpen(false);
    if (column.fits) { column.toggle(); return; }
    // 竖着，看的是自己占一半的文档、项目页：它留着，列表盖在没画出来的那个会话上
    const behind = !half.terminal && !half.listShown && each.find(other => other.terminal && !other.seen);
    setHalves(now => behind ? split.activate(split.cover(now, behind.id, DRAWER), behind.id) : split.cover(now, half.id, half.terminal ? DRAWER : null));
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

  const { offline } = useTerminalLink(null, activeSessions, machineSnapshot, connection, reportedMachines);
  /** 盖着这一半的那一页叫什么 */
  const pageTitle = ({ docs, folder }) => docs ? t('dashboard.docs') : folder ? folder.name || t('sessions.unfiled') : undefined;
  const titleView = usageOpen ? t('dashboard.viewUsage') : pageTitle(current);
  const titleOf = ({ session, terminal }) => session ? getRunningSessionTitle(session) : terminal ? terminal.sessionId : 'Hare';
  // 终端直连（direct-terminal.ts）：relay 会签票时才试；开发机开没开看 machine_list 里的 direct
  const directEnabled = relayHas(DIRECT_FEATURE);
  const sessionShow = useSessionShow({ client: docClient, docTabs, enabled: relayHas('show/1'),
    username, sessions: activeSessions, covers: () => true, current: onScreen.flatMap(half => half.reading && half.session ? half.session : []),
    // 键盘所在的那一半排最后（useSessionShow.ts）
    viewing: [...onScreen].sort((a, b) => Number(a.active) - Number(b.active)).flatMap(half => half.docs ?? (half.reading && half.session ? half.session : [])),
    onOpen: ref => openDocs(split.halfOf(halves, ref)?.id ?? halves.active, docsPage(listed(ref) ?? ref)), onError: message => notify(message, 'error') });
  // 标签页标题前的 (N) 和图标上的圆点（与桌面版同一规则）
  const waitingCount = useMemo(() => needsYouSessions(activeSessions, username).length, [activeSessions, username]);
  useDocumentTitle(current.drawerOpen ? null : current.session, titleView, waitingCount);
  useAttentionFavicon(waitingCount > 0);

  const rebalance = migrations.available && <RebalanceSuggestions loads={machineLoad} onPick={setMigrateTarget} />;
  const { page, waiting } = useProjectPage(relayFeatures, {
    username, reported: reportedMachines,
    // 分着屏时在另一半打开，项目页留着；没分屏、或者要看的就是这一页下面那个时，项目页让位，按返回再回来
    openSession: (ref, folderId) => {
      const beside = splitShown && !isSameSession(current.terminal, ref.machineId, ref.sessionId);
      openListed(ref, undefined, terminal => {
        const at = openTerminal(terminal, beside ? split.otherHalf(halves).id : splitShown ? current.id : undefined);
        if (!beside) setReturnTo({ half: at, folderId, left: current.id });
      });
    },
    openFolder: folderId => setHalves(now => openProject(now, now.active, folderId)),
  }, activeSessions, projectFolders.folders);
  const sessionListProps = {
    page, waiting,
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
    onCloseTab: closeTab,
    onStop: handleStop,
    onRenameSession: renameSession,
    onTitleSource: setTitleSource,
    // 项目文件夹：登录用户自己的一棵树，跨开发机（relay 的 session-folders.mts）；relay 不支持时 folders 为 null
    folders: projectFolders.folders,
    folderSessions: projectTree.shown,
    ...projectFolders.actions,
    // 跨机迁移只读：会话行上的迁移状态（迁移中 → 目标机 / 已迁到 …）；relay 不支持时不给
    migrationBadges: migrations.available ? migrations.sessionBadges : undefined,
    splitWith: roomy && (splitShown || current.terminal) ? {
      onScreen: ref => onScreen.some(half => isSameSession(half.terminal, ref.machineId, ref.sessionId)),
      open: session => openTerminal(terminalOf(session), undefined, split.beside),
      swap: splitShown ? swapHalves : undefined,
    } : undefined,
  };
  /**
   * 每一半各有一份会话列表：点的会话、打开的文档都放在这一半里。竖着时只画一半，点的正在没露面的那一半里：换到它，不对调。
   * 站在左边那一列里的（standing）管当前那一半；点的会话已经在另一半里，就是换到那一半，不对调。
   * 从那一列里新建的放进空着的那一半，没有就是当前这一半：开始时就定下来，起来之前人也许去用另一半了。
   */
  const listOf = ({ id, key }, { standing, ...listProps }) => {
    const target = (standing && onScreen.find(half => half.vacant)?.id) || id;
    return <Beside.Provider value={onScreen.find(half => half.id !== id)?.key ?? null}><MobileSessionList {...sessionListProps} token={token} standing={standing}
      activeSessionKey={key} onLaunch={folderId => setLaunching({ half: target, folderId })} {...listProps} onBusy={busy => setBusyLists(n => n + (busy ? 1 : -1))}
      onOpen={(...terminal) => openTerminal(terminal, splitShown && !standing ? id : undefined)} onCreate={(...launch) => createSession(target, ...launch)}
      onViewDocs={session => openDocs(id, docsPage(session))}
      onRecentShow={sessionShow.enabled ? ({ machineId, sessionId, cwd }) => {
        docTabs.select(sessionKey(machineId, sessionId), null);
        openDocs(id, { machineId, sessionId, cwd, recent: true });
      } : undefined} /></Beside.Provider>;
  };
  // 提示排在顶栏、额度条、断线说明的下面。左边有那一列时，右边那一块里的都在设置、迁移这些盖满整个窗口的下面：它们开着时放到外面来
  const noticeStack = <NoticeStack notices={notices} onDismiss={dismiss} mobile />, noticesOutside = column.shown && (settings || migrateTarget || confirming || launching || previewing);
  const pageOf = ({ id, docs, project, folder }) => project ? <MobileProject folder={folder} initialVisit={project.visit} page={page} token={token} panelHistories={panelHistories[id]}
    onClose={() => showTerminal(id)} onLaunch={folderId => setLaunching({ half: id, folderId })} /> : docs && <LazyPage onBack={() => showTerminal(id)} style={{ background: T.bgBase }}>
    <MobileDocsSheet
      mobile visible recent={docs.recent}
      key={sessionKey(docs.machineId, docs.sessionId)}
      client={docClient}
      session={docs}
      cwd={docs.cwd}
      onInsertPath={(path) => {
        const sent = insertPathIntoSession(send, docs, path), session = listed(docs);
        if (!sent) notify(t('mobile.notConnectedRetry'), 'error');
        // 没在看的会话开发机那边没有 PTY，路径只留几秒：把它的终端打开，文档页还留在前面
        else if (session) selectTerminal(terminalOf(session), id, (now, ref) => bringBehind(now, id, ref, roomy));
        return sent;
      }}
      onClose={() => showTerminal(id)}
    />
  </LazyPage>;

  return (
    <ConfirmContext.Provider value={setConfirming}>
    <DefaultMachineProvider onlineMachines={machineSnapshot} token={token} profile={profile} onSaved={setProfile}>
    <FeishuEnabled.Provider value={relayHas('feishu-doc-sync/1')}>
    <SessionShowProvider value={sessionShow}><FolderDocsProvider value={{client:docClient, token, folders:projectFolders.folders, machines:onlineMachines, sessions:activeSessions, features:relayFeatures, publicHttpsOrigin, isAdmin}}>
    <div {...activation} className="mobile-shell" style={{ background: T.bgBase, color: T.textPrimary, fontFamily: T.fontSans }}>
      {(column.shown || column.aside) && <Activity mode={column.shown ? 'visible' : 'hidden'}>
        <div className="mobile-column">{listOf(current, { standing: true, place: listPlaces.column, onOpenProject: folderId => startSplit(now => projectFromColumn(now, folderId, roomy)) })}</div>
      </Activity>}
      <div className="mobile-stage">
      <div className="mobile-heads">{onScreen.map(half => <HalfPlace.Provider key={half.id} value={placeOf(half.id)}>
        <MobileHalfHeader title={titleOf(half)} terminal={half.terminal} session={half.session}
          sessions={activeSessions} machines={machineSnapshot} connection={connection} reported={reportedMachines}
          reading={half.reading} send={send}
          profile={profile || { username }} isDark={isDark}
          menuOpen={menuOf === half.id} onMenu={open => setMenuOf(open ? half.id : null)} expanded={expanded} onExpand={setExpanded}
          onDrawer={() => { if (column.fits && !half.drawerOpen) { column.toggle(); return; } setUsageOpen(false); if (half.drawerOpen) (half.project ? showTerminal : closeDrawer)(half.id); else if (half.terminal) openDrawer(half.id); }}
          onSettings={() => setSettings('page')} onTheme={onToggleTheme}
          onUsage={() => { if (!splitShown) showTerminal(half.id); setUsageOpen(true); }}
          onSplit={roomy && !splitShown && half.terminal ? () => startSplit(split.split) : undefined}
          half={splitShown ? { side: half.side, quiet: !half.active, tall: onScreen.some(shown => !shown.terminal), onSwap: swapHalves, onClose: () => closeHalf(half.id) } : undefined}
        >{onTablet && half.terminal && <LazyPanel frame={() => null}><TabletHeader id={half.id} halves={halves} roomy={roomy} onPage={startSplit}
          docs={docsPage(half.session ?? half.terminal)} folder={page && half.session?.folderId ? folderOf(half.session) : undefined}
          sessions={activeSessions} username={username} onScreen={terminalsSeen} onOpen={session => openTerminal(terminalOf(session), splitShown && !split.halfOf(halves, session) ? half.id : undefined)} /></LazyPanel>}</MobileHalfHeader>
      </HalfPlace.Provider>)}</div>
      <AccountQuotaBar accounts={accounts} connected={wsReady} refreshing={quotaRefreshing} mobile onRefresh={refreshQuota}/>

      {offline && onScreen.every(half => !half.terminal) && <ReconnectBanner {...offline} />}
      {tabError && <ErrorText>{tabError}</ErrorText>}
      {profileError && <ErrorText>{t('common.profileLoadFailed', { error: profileError })}</ErrorText>}
      {!noticesOutside && noticeStack}

      <div className="mobile-content">
        {openTerminals.length > 0 && <LazyPanel>{openTerminals.map(t => {
          const key = sessionKey(t.machineId, t.sessionId), half = onScreen.find(shown => shown.key === key);
          return <HalfPlace.Provider key={key} value={half ? placeOf(half.id) : null}>
            <MobileTerminal
              {...composerSession(t, activeSessions, machineSnapshot, wsReady, reportedMachines)}
              machineId={t.machineId}
              sessionId={t.sessionId}
              drafts={drafts}
              command={t.command}
              folderId={launchFolders.current.get(key)}
              cwd={t.cwd}
              directUrls={directEnabled ? directUrlsOf(machineSnapshot, t.machineId) : undefined}
              ws={ws}
              visible={!!half}
              side={half?.side}
              besideList={column.shown}
              onClose={closeTab}
            />
          </HalfPlace.Provider>;
        })}</LazyPanel>}

        {/* 列表铺满一半，或者从左边划出来盖着终端：是同一份，下面的会话停了它不重来。没画出来的那一半（竖着时）藏着，转回来还是原样 */}
        {inPlace.map(half => <HalfPlace.Provider key={half.id} value={placeOf(half.id)}><Activity mode={half.seen ? 'visible' : 'hidden'}>
          {(half.drawerOpen || half.listShown) && <div className="mobile-side" data-side={half.side}>
            {half.drawerOpen && <BackLayer onBack={() => closeDrawer(half.id)} />}
            {half.drawerOpen && <div className="mobile-scrim" onClick={() => closeDrawer(half.id)} style={{ background: T.scrim }} />}
            <div className="mobile-list" data-drawer={half.drawerOpen} style={{ boxShadow: T.shadow }}>{listOf(half, { place: listPlaces[half.id], onOpenProject: folderId => viewProject(half.id, folderId) })}</div>
          </div>}
          {column.shown && !half.terminal && <div className="mobile-side" data-side={half.side}><p className="mobile-empty">{t('split.emptyHint')}</p></div>}
          {returnTo?.half === half.id && half.reading && <BackLayer onBack={() => openDrawer(half.id)} />}
          <ShowBanner current={half.reading ? half.session ?? null : null} side={half.side} />
        </Activity></HalfPlace.Provider>)}

        {usageOpen && <div className="mobile-usage" style={{ background: T.bgBase }}>
          <BackLayer onBack={() => setUsageOpen(false)} />
          <LazyPanel onClose={() => setUsageOpen(false)}>
            <MobileUsage token={token} isAdmin={isAdmin} selfUsername={username} onlineMachines={onlineMachines} onClose={() => setUsageOpen(false)} />
          </LazyPanel>
        </div>}

      </div>

      {tablet ? inPlace.map(half => <HalfPlace.Provider key={half.id} value={placeOf(half.id)}>
        {/* 底部面板是列表挂进这个框里的（InHalf.tsx），Activity 藏不到它们，连框一起藏 */}
        <div className="mobile-half" data-side={half.side} style={half.seen ? undefined : { display: 'none' }} ref={frameRefs[half.id]}><Activity mode={half.seen ? 'visible' : 'hidden'}>{pageOf(half)}</Activity></div>
      </HalfPlace.Provider>) : pageOf(current)}
      {onTablet && <LazyPanel frame={() => null}><TabletKeys current={current} seen={onScreen} tabs={openTerminals} standing={column.shown} fits={column.fits}
        sessions={activeSessions} username={username} onScreen={onScreen.map(half => half.reading ? half.terminal : null)}
        onOpen={ref => { const session = listed(ref); openTerminal(session ? terminalOf(session) : [ref.machineId, ref.sessionId]); }}
        onShowList={showList} onCloseList={current.drawerOpen && !current.project && !away ? () => closeDrawer(current.id) : undefined} onTypeHere={typeHere} /></LazyPanel>}
      {roomy && <LazyPanel frame={() => null}><TabletSplit split={splitShown} sessions={halves.shown.map(half => half.session)} notify={notify}
        heads={onScreen.flatMap(half => splitShown || half.terminal ? { ref: half.docs || half.project ? null : half.terminal, title: pageTitle(half) ?? titleOf(half), side: half.side } : [])}
        onClose={side => closeHalf(halves.shown[side].id)}
        onDrop={(ref, side) => {
          if (ref && !openTerminals.some(t => isSameSession(t, ref.machineId, ref.sessionId))) return;   // 拖着的时候它在别处停掉了
          (splitShown ? setHalves : startSplit)(now => ref ? split.drop(now, ref, side) : split.swap(now));
        }} /></LazyPanel>}

      </div>
      {noticesOutside && <div className="mobile-notices">{noticeStack}</div>}

      {migrateTarget && <LazyPage onBack={() => setMigrateTarget(null)} style={{ zIndex: 90, padding: SIDE_INSETS, background: T.bgPanel }}>
        <MigrateDialog session={activeSessions.find(s => isSameSession(s, migrateTarget.machineId, migrateTarget.sessionId)) ?? migrateTarget}
          migrations={migrations} initialTarget={migrateTarget.to} onClose={() => setMigrateTarget(null)}
          onOpenSession={ref => openListed(ref, 'dashboard.migratedNotListed')} />
      </LazyPage>}
      {/* app 只认一个正在看的会话：键盘所在的那一半，它被盖住时是另一半 */}
      {nativeApp && <nativeApp.Layer terminal={(current.reading ? current : onScreen.find(half => half.reading && half.terminal))?.terminal ?? null}
        sessions={machineSnapshot && activeSessions} drafts={drafts} onOpen={(...terminal) => openTerminal(terminal)} />}

      {/* 界面语言跟着账号走（与桌面版同一个组件，docs/i18n.md） */}
      <AccountLanguageSync token={token} profile={profile} onProfileSaved={setProfile} />
      <AccountAccentSync token={token} profile={profile} onProfileSaved={setProfile} />

      {launching && <LazyDialog dialog={FolderLaunch} folderId={launching.folderId} machines={onlineMachines} sessions={[...projectTree.shown, ...pinnedSessions]}
        onClose={() => setLaunching(null)} onLaunch={(...launch) => createSession(launching.half, ...launch)} />}
      {confirming && <ConfirmDialog {...confirming} onClose={() => setConfirming(null)} />}

      {settings && <LazyPanel overlayZIndex={PAGE_LAYER} onClose={() => setSettings(null)}><MobileSettings
        open={settings} onOpen={setSettings}
        token={token}
        profile={profile || { username }}
        dirtyRef={profileDirtyRef}
        onProfileSaved={setProfile}
        // 改密码会让所有旧票作废；服务端给当前设备补发了新票，存下它，本设备不掉线。
        onPasswordChanged={(renewedToken) => { onTokenRenewed(renewedToken); notify(t('dashboard.passwordChanged')); }}
        onLogout={() => setConfirming({
          title: t('dashboard.logout'), message: t('dashboard.logoutConfirm'), confirmLabel: t('dashboard.logout'), onConfirm: onLogout,
        })}
        admin={isAdmin ? { showsOthers: !hideOthers, onToggleOthers: toggleHideOthers } : undefined}
        machines={onlineMachines} loads={machineLoad} rebalance={rebalance}
        isDark={isDark} onToggleTheme={onToggleTheme}
      /></LazyPanel>}

    </div>
    </FolderDocsProvider></SessionShowProvider>
    </FeishuEnabled.Provider>
    </DefaultMachineProvider>
    </ConfirmContext.Provider>
  );
}
