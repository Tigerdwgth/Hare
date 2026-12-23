// Notification settings: Web Push on this device, the Feishu group bot, which events to send.
// The key set must match ../zh-CN/notify.ts
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/notify';

const en: DomainShape<typeof zh> = {
  title: 'Notifications',
  loading: 'Loading…',
  intro: 'Get notified when your session needs your confirmation, finishes, or an agent asks you something. Notifications name the session only, never the conversation.',
  deviceLabel: 'System notifications on this device',
  pushOn: 'On',
  pushOff: 'Off',
  sendTest: 'Send a test',
  pushTestSent: 'Sent. Watch for the system notification.',
  turnOn: 'Turn on',
  turnedOn: 'Turned on',
  turnOff: 'Turn off',
  turnedOff: 'Turned off',
  devices: { one: '{count} device has notifications on', other: '{count} devices have notifications on' },
  feishuLabel: 'Feishu group bot',
  feishuConfigured: 'Configured (…{tail}{signed})',
  feishuSigned: ', signed',
  feishuTestSent: 'Sent to the Feishu group',
  remove: 'Remove',
  removed: 'Removed',
  feishuHowTo: 'In the Feishu group, open Settings → Bots → Add Bot → "Custom Bot" and copy the webhook URL. Turning on "Signature verification" is recommended; enter its secret below.',
  webhookAria: 'Feishu webhook',
  secretAria: 'Feishu signing secret',
  secretPlaceholder: 'Signing secret (optional)',
  feishuSaved: 'Saved. Send a test to check it.',
  kindsLabel: 'Notify me when',
  errorSeparator: '; ',
  requestFailedHttp: 'Request failed (HTTP {status})',
  permissionDenied: 'Notification permission was denied. Turn it on in the system settings.',
  permissionNotGranted: 'Notifications were not allowed',
  signOutPushTimeout: "Notifications on this device could not be turned off in time, so it may still get the previous account's notifications",
  pushInsecure: 'Open this page over https to turn on push notifications',
  pushIosBrowser: 'On iPhone, first tap Share → Add to Home Screen in Safari, then open the page from the Home Screen icon to turn on push notifications',
  pushNoApi: 'This browser does not support web push',
  appSettings: 'Open the app\'s notification settings',
  appNoPush: 'This app cannot send system notifications yet. For now, the Feishu group bot below can remind you.',
};

export default en;
