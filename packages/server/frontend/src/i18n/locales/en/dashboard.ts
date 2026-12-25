// 「dashboard」功能域的英文词条：键集合必须与 ../zh-CN/dashboard.ts 一致（类型检查会核对）
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/dashboard';

const en: DomainShape<typeof zh> = {
  launchPending: 'Starting…',
  sessionStopped: 'Session stopped',
  sessionRenamed: 'Session renamed',
  sessionMoved: 'Session moved',
  messagingFailed: 'Message action failed: {reason}',
  migrationFailed: 'Migration failed: {reason}',
  launchOffline: 'Dev machine {name} is offline',
  launchTimeout: 'Dev machine {name} did not respond. The session may not have started. You can try again.',
  expandSidebar: 'Expand sidebar',
  collapseSidebar: 'Collapse sidebar',
  messagesTitle: 'Messages between sessions (what agents send each other)',
  messages: 'Messages',
  messagesUnreadAria: { other: 'Messages, {count} unread' },
  addUser: 'Add user',
  settings: 'Settings',
  machines: 'Dev machines',
  logoutConfirm: 'Sign out? You will need your password next time.',
  logout: 'Sign out',
  machinePreferenceFailed: 'Could not read or save local preferences. Your selection still works for this visit. (PREFERENCE_STORAGE_FAILED)',
  pickMachine: 'Dev machine',

  railExpandTo: 'Expand the sidebar: {name}',
  railMessages: 'Inbox',
  railMessagesUnread: { other: 'Messages between sessions ({count} unread)' },
  railMessagesTitle: 'Messages between sessions',

  viewSwitch: 'Views',
  viewTerminal: 'Terminal',
  viewTerminalRail: 'Term',
  viewPixel: 'Pixel',
  viewUsage: 'Usage',
  viewTasks: 'Tasks',
  docs: 'Docs',
  docsClose: 'Hide side panel',
  docsOpen: 'Open documents, boards and project folders beside the terminal',
  docsNeedSession: 'Open a session first',
  docsResize: 'Drag to resize, double-click for half width',
  docsPanelResize: 'Document panel width: drag or use the Left/Right arrow keys',
  sidebarResize: 'Sidebar width: drag or use the Left/Right arrow keys, double-click to reset',

  openSidebar: 'Open sidebar',

  awaitingSession: 'Connecting to session',
  modelSwitch: 'Switch to {model} (interrupts with Ctrl+C first)',
  modelInterruptTitle: 'Interrupt it first?',
  modelInterrupt: 'It is working. Switching to {model} interrupts it first.',
  modelInterruptButton: 'Interrupt and switch',

  emptyTitle: 'Select or start a session',
  emptyHint: 'Choose a session on the left or start one from Files',
  emptyHintTabs: 'Choose a session from the tabs above',

  newBuild: 'A new version of the frontend is live',
  notConnected: 'Not connected to the server yet. Try again in a moment',
  renameFailed: 'Rename failed: {reason}',
  folderFailed: 'Folder action failed: {reason}',
  terminalFailed: 'Terminal action failed: {reason}',
  unknownError: 'unknown error',
  sessionGone: 'This session no longer exists',
  migratedNotListed: 'The new session is not in the list yet. Try again in a few seconds',
  passwordChanged: 'Password changed. Other devices need to sign in again',
  deepLinkSearching: 'Looking for session "{session}" on {machine}…',
  deepLinkNoSession: 'Session "{session}" not found: it may have been closed, or it is not yours',
  deepLinkOffline: 'Dev machine "{machine}" is offline, so session "{session}" cannot be opened',
  noticeDismissTitle: 'Click to dismiss',
  noticeCloseAria: 'Dismiss notice',
  noticeCloseTitle: 'Dismiss',

  staleBuild: 'This page has been updated on the server; this tab is still on the old version',
  reloadPage: 'Page updated, click to reload',
  chunkLoadFailed: 'Could not load a lazy-loaded chunk: {reason}',
};

export default en;
