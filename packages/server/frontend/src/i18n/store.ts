// 当前界面语言：一份全局状态，组件经 useSyncExternalStore 订阅（./react.tsx），
// 非组件代码（工具函数、ws 回执处理）直接 getLocale() / t()。
//
// 语言从哪来、谁说了算（docs/i18n.md 第 3 节）：
//   账号里存的偏好（/api/me 的 language，换设备也一样）
//   ＞ 这台设备记住的选择（localStorage 'hare:locale'，登录前也要用）
//   ＞ 都没有 = 「还没选过」：先按 navigator.languages 猜一个用着，并请用户选一次。
//
// 例外：在登录页上（还不知道是哪个账号时）明确点过的选择记为 pendingPush，登录后写进账号，
// 不会被账号里的旧值盖掉 —— 否则「刚在登录页换成英文，一登录又变回中文」。
import { hasCatalog, loadCatalog } from './catalog';
import { isLocale, type Locale } from './types';

export const LOCALE_STORAGE_KEY = 'hare:locale';

/**
 * - account：来自账号里存的偏好
 * - device：这台设备上记住的选择（本次或以前选的）
 * - guess：谁都没选过，按浏览器语言猜的 —— 这时要请用户选一次
 */
export type LocaleSource = 'account' | 'device' | 'guess';

export interface LocaleState {
  readonly locale: Locale;
  readonly source: LocaleSource;
  /** 用户这次打开页面后在登录前 / 账号同步前明确选过，账号同步时要把它写进账号 */
  readonly pendingPush: boolean;
}

/** 两种语言各自的名字，永远用它自己的语言写（选语言的人还不一定读得懂另一种）。 */
// i18n-allow: 语言的自称，不随界面语言变
export const LOCALE_NAMES: Readonly<Record<Locale, string>> = { 'zh-CN': '简体中文', en: 'English' };

/** 按浏览器的语言列表猜：先出现中文就中文，先出现英文就英文；都没有用英文（别的语言的用户读英文的概率更大）。 */
export function guessLocale(languages: readonly string[] | undefined): Locale {
  for (const tag of languages || []) {
    const lower = tag.toLowerCase();
    if (lower === 'zh' || lower.startsWith('zh-')) return 'zh-CN';
    if (lower === 'en' || lower.startsWith('en-')) return 'en';
  }
  return 'en';
}

function readStored(): Locale | null {
  try {
    const value = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocale(value) ? value : null;
  } catch {
    return null;   // 隐私模式 / 被策略禁用：记不住，每次按「没选过」处理
  }
}

function writeStored(locale: Locale): void {
  try { window.localStorage.setItem(LOCALE_STORAGE_KEY, locale); } catch { /* 同上：记不住也照常切换 */ }
}

function browserLanguages(): readonly string[] {
  const nav = window.navigator;
  return nav.languages?.length ? nav.languages : [nav.language];
}

let state: LocaleState = initialState();
const listeners = new Set<() => void>();

function initialState(): LocaleState {
  const stored = readStored();
  return stored
    ? { locale: stored, source: 'device', pendingPush: false }
    : { locale: guessLocale(browserLanguages()), source: 'guess', pendingPush: false };
}

function setState(next: LocaleState): void {
  if (next.locale === state.locale && next.source === state.source && next.pendingPush === state.pendingPush) return;
  state = next;
  document.documentElement.lang = next.locale;
  for (const listener of listeners) listener();
}

// 换到一种还没加载词条的语言：先把它的分块拉下来再切，界面不会出现键名。
// 改动按调用顺序排队（之后的「已写进账号」等改动排在切换之后），词条已加载时当场生效、和以前一样是同步的。
// 不返回 Promise：调用方（含测试里的 act(() => chooseLocale(...))）都按同步调用写。
const updates: Array<(current: LocaleState) => LocaleState> = [];
let waiting = false;
function update(change: (current: LocaleState) => LocaleState): void {
  updates.push(change);
  drain();
}
function drain(): void {
  while (!waiting && updates.length) {
    const next = updates[0](state);
    if (!hasCatalog(next.locale)) {
      waiting = true;
      loadCatalog(next.locale).then(() => { waiting = false; drain(); }, (error: unknown) => {
        waiting = false;
        updates.shift();   // 拉不到就不切，留在当前语言；错误照常抛出
        drain();
        throw error;
      });
      return;
    }
    updates.shift();
    setState(next);
  }
}

export function getLocale(): Locale {
  return state.locale;
}

export function getLocaleState(): LocaleState {
  return state;
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 用户明确选了一种语言（首次选择框、登录页的切换、设置里的切换）：生效（词条要先下载时等它到）并记在这台设备上。 */
export function chooseLocale(locale: Locale): void {
  writeStored(locale);
  update(() => ({ locale, source: 'device', pendingPush: true }));
}

/** 账号里存的偏好：它优先于设备上的记忆，同时也记到设备上（下次登录前就是这个语言）。 */
export function applyAccountLocale(locale: Locale): void {
  writeStored(locale);
  update(() => ({ locale, source: 'account', pendingPush: false }));
}

/** 当前语言已经写进账号了。 */
export function markLocalePushed(): void {
  update(current => ({ ...current, source: 'account', pendingPush: false }));
}

/**
 * 按存储与浏览器语言重新确定当前语言（页面启动时做一次；测试里用它模拟「第一次打开」）。
 * 只读不写：没选过时不往存储里写猜出来的值，用户选了才写。
 */
export function bootLocale(): LocaleState {
  state = initialState();
  document.documentElement.lang = state.locale;
  for (const listener of listeners) listener();
  return state;
}

document.documentElement.lang = state.locale;

// 另一个标签页里换了语言：这里跟着换（storage 事件只在别的标签页触发，自己写的不会回来）
window.addEventListener('storage', (event) => {
  if (event.key !== LOCALE_STORAGE_KEY || !isLocale(event.newValue)) return;
  const locale = event.newValue;
  update(() => ({ locale, source: 'device', pendingPush: false }));
});
