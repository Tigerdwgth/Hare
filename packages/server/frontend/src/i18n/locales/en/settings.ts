// The Settings panel: the key set must match ../zh-CN/settings.ts
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/settings';

const en: DomainShape<typeof zh> = {
  title: 'Settings',
  tabs: 'Settings sections',
  tabAccount: 'Account',
  tabAppearance: 'Appearance',
  tabNotify: 'Notifications',
  tabLoad: 'Machine load',
  signInAccount: 'Signed in as {username}',
  changePassword: 'Change password',
  loadHint: 'Click a machine to show only its sessions in the sidebar; pick "All dev machines" in the sidebar drop-down to see everything again.',
  noLoad: 'No load data: this version of the Dashboard does not report dev machine load yet.',
};

export default en;
