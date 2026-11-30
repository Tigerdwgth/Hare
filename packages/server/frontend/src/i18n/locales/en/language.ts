// Language choice and switching: the key set must match ../zh-CN/language.ts
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/language';

const en: DomainShape<typeof zh> = {
  chooseTitle: 'Choose your language · 选择界面语言',
  chooseHint: 'You can change it at any time in Settings.',
  label: 'Language',
  switchTo: 'Change language',
  savedToAccount: 'Saved to your account: it follows you to other devices.',
  deviceOnly: 'This relay version cannot store the language in your account yet; it is remembered on this device only.',
  saveFailed: 'Could not save it to your account, so it applies to this device only: {error}',
};

export default en;
