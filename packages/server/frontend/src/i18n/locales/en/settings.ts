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
  loadHint: 'Current load on all online dev machines.',
  noLoad: 'No load data: this version of the Dashboard does not report dev machine load yet.',
};

export default en;
