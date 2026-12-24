// Appearance: theme and accent color. The key set must match ../zh-CN/appearance.ts
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/appearance';

const en: DomainShape<typeof zh> = {
  themeLabel: 'Theme',
  themeDark: 'Dark',
  themeLight: 'Light',
  tabsLabel: 'Session tabs',
  tabsLeft: 'Left',
  tabsTop: 'Top',
  accentLabel: 'Accent color',
  accentHint: 'Used for buttons, selections, links and focus rings. Click one and the whole interface switches right away.',
  presets: 'Preset accent colors',
  presetBrand: 'Brand orange',
  presetIndigo: 'Indigo',
  presetSky: 'Sky',
  presetTeal: 'Teal',
  presetGreen: 'Green',
  presetRose: 'Rose',
  presetAmber: 'Amber',
  presetGraphite: 'Graphite',
  brandNote: 'Matches the Hare logo',
  defaultNote: 'Default',
  custom: 'Custom',
  customPicker: 'Pick an accent color',
  customHex: 'Accent color as a hex value',
  invalidHex: '"{value}" is not a color. Write it as #rrggbb (for example #ca4d25)',
  adjustedDark: 'Adjusted for readability: in the dark theme, text uses {fg} and buttons use {fill}',
  adjustedLight: 'Adjusted for readability: in the light theme, text uses {fg} and buttons use {fill}',
  reset: 'Reset to default',
  savedToAccount: 'Saved to your account, so it follows you to other devices.',
  deviceOnly: 'This relay version cannot store the accent color in your account yet; it is remembered on this device only.',
  saveFailed: 'Could not save to your account; it applies on this device only: {error}',
};

export default en;
