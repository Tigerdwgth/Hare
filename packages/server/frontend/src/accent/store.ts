// 当前强调色：一份全局状态（和界面语言同一套做法，见 src/i18n/store.ts），App / MobileApp 订阅它算主题。
//
// 从哪来、谁说了算（docs/appearance.md）：
//   账号里存的（/api/me 的 accent，换设备也一样）
//   ＞ 这台设备记住的（localStorage 'hare:accent'，登录前 / 登录页也用它，登录后不会闪一下换色）
//   ＞ 默认（靛蓝）。
// 在登录前、账号同步前明确选过的记为 pendingPush，登录后写进账号、不被账号里的旧值盖掉。
import type { PreferenceState } from '../account-preference';
import { DEFAULT_ACCENT, isAccentChoice, type AccentChoice } from './presets';

export const ACCENT_STORAGE_KEY = 'hare:accent';

export type AccentState = PreferenceState<AccentChoice>;

function readStored(): AccentChoice | null {
  try {
    const value = window.localStorage.getItem(ACCENT_STORAGE_KEY);
    return isAccentChoice(value) ? value : null;
  } catch {
    return null;   // 隐私模式 / 存储被禁用：记不住，按默认来
  }
}

function writeStored(choice: AccentChoice): void {
  try { window.localStorage.setItem(ACCENT_STORAGE_KEY, choice); } catch { /* 同上：记不住也照常换色 */ }
}

function initialState(): AccentState {
  const stored = readStored();
  return stored
    ? { value: stored, source: 'device', pendingPush: false }
    : { value: DEFAULT_ACCENT, source: 'unset', pendingPush: false };
}

let state: AccentState = initialState();
const listeners = new Set<() => void>();

function setState(next: AccentState): void {
  if (next.value === state.value && next.source === state.source && next.pendingPush === state.pendingPush) return;
  state = next;
  for (const listener of listeners) listener();
}

export function getAccentState(): AccentState {
  return state;
}

export function subscribeAccent(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 用户明确选了（预设、取色器、十六进制、恢复默认）：立即生效并记在这台设备上。 */
export function chooseAccent(choice: AccentChoice): void {
  writeStored(choice);
  setState({ value: choice, source: 'device', pendingPush: true });
}

/** 账号里存的：优先于设备上的记忆，同时记到设备上（下次登录前就是这个颜色）。 */
export function applyAccountAccent(choice: AccentChoice): void {
  writeStored(choice);
  setState({ value: choice, source: 'account', pendingPush: false });
}

/** 已经写进账号了。 */
export function markAccentPushed(): void {
  setState({ ...state, source: 'account', pendingPush: false });
}

/** 按存储重新确定（测试里模拟「重新打开页面」）。 */
export function bootAccent(): AccentState {
  state = initialState();
  for (const listener of listeners) listener();
  return state;
}

// 另一个标签页换了强调色：这里跟着换
window.addEventListener('storage', (event) => {
  if (event.key !== ACCENT_STORAGE_KEY || !isAccentChoice(event.newValue)) return;
  setState({ value: event.newValue, source: 'device', pendingPush: false });
});
