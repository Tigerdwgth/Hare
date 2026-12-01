// 「dashboard」功能域的英文词条：键集合必须与 ../zh-CN/dashboard.ts 一致（类型检查会核对）
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/dashboard';

const en: DomainShape<typeof zh> = {
  expandSidebar: 'Expand sidebar',
  collapseSidebar: 'Collapse sidebar',
  messagesTitle: 'Messages between sessions (what agents send each other, read-only)',
  messages: 'Messages',
  messagesUnreadAria: { other: 'Messages, {count} unread' },
  changePassword: 'Change password',
  addUser: 'Add user',
  settingsTitle: 'Settings (account / appearance / notifications / machine load)',
  settings: 'Settings',
  machinesTitle: 'Dev machines (invite codes / revoke / trust shared accounts)',
  machines: 'Dev machines',
  logoutConfirm: 'Sign out? You will need your password next time.',
  logout: 'Sign out',
  machinePreferenceFailed: 'Could not read or save local preferences. Your selection still works for this visit. (PREFERENCE_STORAGE_FAILED)',
  pickMachine: 'Dev machine',
  allMachines: 'All dev machines',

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
  viewPreview: 'Preview',
  docs: 'Docs',
  docsClose: 'Close the docs panel',
  docsOpen: "Open the core docs of this session's project next to the terminal",
  docsNeedSession: 'Open a session first',
  docsResize: 'Drag to resize the docs panel',

  openSidebar: 'Open sidebar',

  hideOthersOnTitle: "Now: only my sessions. The server has stopped sending other users' session lists, terminal data and sounds (unowned sessions still show). Click to see all",
  hideOthersOffTitle: "Now: all sessions (admin view). Click to hide other users' sessions",
  onlyMine: 'Mine only',
  allSessions: 'All sessions',
  soundOnTitle: 'Sounds: on (only this browser on this machine). Click to mute',
  soundOffTitle: 'Sounds: off (only this browser on this machine). Click to turn on',
  toLight: 'Switch to light mode',
  toDark: 'Switch to dark mode',
  modelNeedsSession: 'Open a claude session first',
  modelOnlyClaude: 'Only claude sessions can switch models (this terminal runs {tool})',
  modelSwitch: 'Switch the model to {model} (sends /model {model} to the current terminal)',

  emptyTitle: 'Pick a session or start a new terminal',
  emptyHint: 'Choose one in the left panel, or open the "Files" tab',

  newBuild: 'A new version of the frontend is live',
  notConnected: 'Not connected to the server yet. Try again in a moment',
  renameFailed: 'Rename failed: {reason}',
  folderFailed: 'Folder action failed: {reason}',
  terminalFailed: 'Terminal action failed: {reason}',
  unknownError: 'unknown error',
  deleteSessionConfirm: 'Delete this session?',
  sessionGone: 'This session no longer exists',
  migratedNotListed: 'The new session is not in the list yet. Try again in a few seconds',
  passwordChanged: 'Password changed. Other devices need to sign in again',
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
