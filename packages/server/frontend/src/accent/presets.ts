// 强调色的预设与「一个强调色选择」的形状。
//
// 选择（AccentChoice）是预设名或 '#rrggbb'，原样存进账号（users.accent）与本机（localStorage 'hare:accent'）。
// 服务端的校验在 packages/server/profile-rules.js（ACCENT_PRESETS 要与这里的 id 一致，tests/accent-server.test.ts 对拍）。
import { isHex6 } from './color';
import type { ThemeMode } from './derive';

export interface AccentPreset {
  readonly id: string;
  /** 基准色；按主题分开给的（品牌橙）深色主题用杏橙、浅色用陶橙，与标志的两版一致（docs/brand/README.md） */
  readonly base: string | { readonly dark: string; readonly light: string };
}

// 顺序就是设置里的排列：品牌橙排第一（与标志同色，最显眼的位置），默认的靛蓝紧随其后
export const ACCENT_PRESETS = [
  { id: 'brand', base: { dark: '#ffab7d', light: '#ca4d25' } },
  { id: 'indigo', base: '#6366f1' },
  { id: 'sky', base: '#0ea5e9' },
  { id: 'teal', base: '#14b8a6' },
  { id: 'green', base: '#16a34a' },
  { id: 'rose', base: '#e11d48' },
  { id: 'amber', base: '#d97706' },
  { id: 'graphite', base: '#64748b' },
] as const satisfies readonly AccentPreset[];

export type AccentPresetId = (typeof ACCENT_PRESETS)[number]['id'];
export type AccentChoice = AccentPresetId | string;

export const ACCENT_PRESET_IDS: readonly AccentPresetId[] = ACCENT_PRESETS.map((p) => p.id);

/** 默认强调色：一直以来的靛蓝（不替用户改） */
export const DEFAULT_ACCENT: AccentPresetId = 'indigo';

export function isAccentPresetId(value: unknown): value is AccentPresetId {
  return typeof value === 'string' && (ACCENT_PRESET_IDS as readonly string[]).includes(value);
}

/** 合法的强调色选择：预设名，或小写的 '#rrggbb' */
export function isAccentChoice(value: unknown): value is AccentChoice {
  return isAccentPresetId(value) || (isHex6(value) && value === value.toLowerCase());
}

/** 选择 → 这个主题下的基准色 */
export function accentBase(choice: AccentChoice, mode: ThemeMode): string {
  const preset = ACCENT_PRESETS.find((p) => p.id === choice);
  if (!preset) return choice;
  return typeof preset.base === 'string' ? preset.base : preset.base[mode];
}
