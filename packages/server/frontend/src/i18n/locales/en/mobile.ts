// 「mobile」功能域的英文词条：键集合必须与 ../zh-CN/mobile.ts 一致（类型检查会核对）
// 手机屏窄：按钮、角标、键盘条上的字选短词，长说明放 title / hint。
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/mobile';

const en: DomainShape<typeof zh> = {
  // ── top bar & connection ──
  sessionList: 'Sessions',
  nextWaiting: { other: 'Go to the next session that needs you ({count})' },
  projectPage: 'Project {name}',
  toggleTheme: 'Toggle theme',
  tapToReconnect: 'Tap to reconnect',
  notConnectedRetry: 'Not connected to the server yet. Try again shortly.',

  // ── inside the Hare app (native/) ──
  appNoReply: 'The Hare app did not respond',
  appNoReplyHint: 'The app keeps your sign-in, so Hare cannot continue without it. Try again; if that does not help, close the app and open it again. ({reason})',
  appTicketNotSaved: 'The app could not save your sign-in. You will need to sign in again next time. ({error})',
  shareTitle: 'Send to which session?',
  shareHint: 'Text goes into the input box, files to the dev machine. Nothing is sent for you.',
  shareReadFailed: 'Could not read the shared content. Pick the session again. ({error})',
  appTicketNotCleared: 'You are signed out, but the app still holds your sign-in. Open the app again and sign out once more. ({error})',

  // ── session list ──
  noOnlineMachines: 'No dev machines online',
  launchCommand: 'Launch command',
  workDirLabel: 'Working directory (absolute path on the dev machine)',
  launchHere: 'Launch here',
  folderActionsAria: 'Folder actions: {name}',
  machineTitle: 'Dev machine {machineId}',
  closeTabKeepProcess: 'Close tab (process keeps running)',
  closeTab: 'Close tab',
  sessionActionsAria: 'Session actions',
  sessionsHeader: 'Sessions {count}',
  newSessionButton: 'New',
  collapseNewSession: 'Hide',
  expandPinned: 'Expand Pinned',
  collapsePinned: 'Collapse Pinned',
  emptyFolder: 'Empty folder — tap "Session actions" at the end of a session row and choose "Move to folder" to add one',

  // ── session ⋯ sheet ──
  pinHint: 'Stays on top on every dev machine',
  unpinHint: 'Back to its dev machine\'s list',
  moveToFolderEllipsis: 'Move to folder…',
  projectDocs: 'Project docs',
  projectDocsHint: 'README, CLAUDE.md, docs/ of its project',
  stopSession: 'Stop session',
  stopSessionHint: 'End programs running in this session',

  // ── folder ⋯ sheet, target picker, prompt sheets ──
  newSubfolder: 'New subfolder inside',
  moveToEllipsis: 'Move to…',
  deleteFolderHint: 'Contents move up one level',
  folderSessionCount: { one: '{count} session', other: '{count} sessions' },
  leaveFolder: 'No folder (back to the unfiled list)',
  moveFolderTo: 'Move folder to',
  topLevel: 'Top level',
  createInside: 'Inside "{name}"',
  createAtTop: 'At the top level; sessions from any dev machine can go in',
  folderName: 'Folder name',
  createConfirm: 'Create',
  renameSession: 'Rename session',
  sessionIdLabel: 'Session ID {name}',
  sessionName: 'Session name',
  renameFolder: 'Rename folder',

  // ── key bar ──
  keyUp: 'Up arrow',
  keyDown: 'Down arrow',
  keyLeft: 'Left arrow',
  keyRight: 'Right arrow',
  keyShiftLeft: 'Shift+Left arrow (answers Codex questions)',
  ctrlCTitle: 'Ctrl+C (interrupt the current command)',
  resumeTitle: 'Continue: send "continue" + Enter to the terminal',
  keyClipboardFiles: 'Clipboard and files',
  imageKey: 'Image',
  imageTitle: 'Pick a photo, upload it to this dev machine, and type its path into the terminal',
  copyTitle: 'Copy the selection, or the terminal contents if nothing is selected',
  copyCommandTitle: 'Long-press a command, then copy it as a single line',
  pasteTitle: 'Paste clipboard contents into the terminal',
  directKey: 'Direct',
  directHint: 'Every key goes to the terminal',
  directOnTitle: 'Keys go straight to the terminal. Tap to use the input box.',
  directOffTitle: 'Using the input box. Tap to send each key straight to the terminal.',

  // ── terminal ──
  uploadWaiting: 'Will upload {name} once connected…',
  emptySelection: 'Nothing to copy here',
  dropToUpload: 'Drop to upload to this dev machine',
  copyBlockedTitle: 'Automatic copying is blocked',
  copyBlockedHint: 'Touch and hold the text below, select it, and tap Copy.',
  copyTextAria: 'Text to copy',
  pasteBlockedTitle: 'The clipboard cannot be read',
  pasteBlockedHint: 'Touch and hold the box to paste, then tap Send to terminal.',
  pasteTextAria: 'Text to paste into the terminal',
  sendToTerminal: 'Send to terminal',
  composerDirect: 'Keys go to the terminal',
  copiedSelection: 'Selection copied',
  copiedTerminal: 'Terminal contents copied',
  selectCommandFirst: 'Long-press any line of a command to select it, then tap "Copy cmd"',
  copiedCommand: 'Command copied',

  // ── questions ──
  hideHeader: 'Collapse header',
  showHeader: 'Expand header',

  // ── project docs ──
  docsBackToList: '‹ List',
  closeDocs: 'Close project docs',
  docsLoading: 'Loading the docs list…',
  docsListFailed: 'Couldn\'t load the docs list: {error}',
};

export default en;
