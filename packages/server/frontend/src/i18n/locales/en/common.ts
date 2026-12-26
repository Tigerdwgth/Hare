// Common words used everywhere: the key set must match ../zh-CN/common.ts (checked by the type checker)
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/common';

const en: DomainShape<typeof zh> = {
  signInSaveFailed: 'Could not save your sign-in on this device. Free up browser storage and reload. {error}',
  invalidResponse: 'The server returned an invalid response.',
  invalidTabs: 'Invalid tab list',
  profileLoadFailed: 'Could not load your profile: {error}',
  tabReadFailed: 'Could not restore your terminal tabs: {error}',
  tabSaveFailed: 'Could not save your terminal tabs: {error}',
  reconnecting: 'Connection lost, reconnecting…',
  retryIn: 'Retrying in {seconds}s',
  reconnectNow: 'Reconnect now',
  // In the title line of a terminal: a screen reader announces the first half, not the countdown
  reconnectingNow: 'Reconnecting…',
  offline: 'Offline',
  offlineRetryIn: ', retrying in {seconds}s',
  connecting: 'Connecting…',
  ok: 'OK',
  cancel: 'Cancel',
  close: 'Close',
  save: 'Save',
  saving: 'Saving…',
  saved: 'Saved',
  saveFailed: 'Could not save',
  delete: 'Delete',
  edit: 'Edit',
  rename: 'Rename',
  retry: 'Retry',
  refresh: 'Refresh',
  loading: 'Loading…',
  processing: 'Working…',
  copy: 'Copy',
  copied: 'Copied',
  back: 'Back',
  more: 'More',
  none: 'None',
  unknown: 'Unknown',
  networkError: 'Could not reach the server',
  listSeparator: ', ',
};

export default en;
