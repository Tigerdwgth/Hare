// The Settings panel: the key set must match ../zh-CN/settings.ts
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/settings';

const en: DomainShape<typeof zh> = {
  defaultMachine: 'Default machine for new sessions',
  noDefaultMachine: 'Not set (first online machine)',
  machineDefault: 'Default',
  setDefaultMachine: 'Set as default',
  defaultMachineOffline: 'Default machine {name} is offline',
  machineOnline: 'Online',
  machineOffline: 'Offline',
  machineLoadFailed: 'Could not load machines: {error}',
  machineSaveFailed: 'Could not save default machine: {error}',

  title: 'Settings',
  tabs: 'Settings sections',
  tabAccount: 'Account',
  tabAppearance: 'Appearance',
  tabNotify: 'Notifications',
  tabLoad: 'Machine load',
  tabPhone: 'Phone',
  tabAdmin: 'Admin',
  on: 'On',
  off: 'Off',
  sound: 'Sounds',
  soundHint: 'Plays a sound when a session finishes or needs you. Only on this device.',
  sessionsShown: 'Sessions shown',
  sessionsShownHint: "“Only mine” hides other people's sessions. Applies to this device.",
  onlyMine: 'Only mine',
  everyone: "Everyone's",
  machines: 'Dev machines',
  machinesHint: 'Issue invite codes, revoke machines, trust shared accounts.',
  machinesOpen: 'Manage machines',
  addUser: 'Users',
  addUserHint: 'Create an account for someone new.',
  addUserOpen: 'Add user',
  phoneHint: "Scan with your phone's camera to open Hare in its browser, then sign in with the same account. The phone must be able to reach this address.",
  phoneQr: 'QR code of {address}',
  phoneQrFailed: 'Could not draw the QR code. Reload this page, or type the address below into the phone. ({reason})',
  phoneLocalhost: 'This page was opened at a local address ({host}) that your phone cannot reach. Open it at an address the phone can reach, and a QR code appears here.',
  signInAccount: 'Signed in as {username}',
  changePassword: 'Change password',
  loadHint: 'Current load on all online dev machines.',
  noLoad: 'No load data: this version of the Dashboard does not report dev machine load yet.',
  // Sessions that sessions start themselves with hare_spawn (WorkerSettings)
  spawned: 'Sessions started by sessions',
  spawnedAgent: 'Agent when none is asked for',
  spawnedLimit: 'How many at a time (0: none may be started)',
  allowAgentMigration: 'Allow agents to migrate my idle sessions',
};

export default en;
