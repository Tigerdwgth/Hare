// 语言偏好跟着账号走：登录后拿 /api/me 的 language 与本机状态对一遍（优先级见 ./store.ts 顶部）。
// 「账号 ＞ 设备 ＞ 没选过」的规则和强调色共用一份（../account-preference.ts），这里只多一条：谁都没选过时要请用户选一次。
import { isLocale, type Locale } from './types';
import type { LocaleState } from './store';
import { accountSupports, patchProfile, resolveAccountPreference } from '../account-preference';

export interface AccountLocaleDecision {
  /** 改用账号里的这个语言 */
  apply?: Locale;
  /** 把这个语言写进账号（回填 / 登录前刚选过） */
  push?: Locale;
  /** 谁都没选过：请用户选一次 */
  ask: boolean;
}

/**
 * profileLanguage：/api/me 的 language 字段。
 *   undefined = 字段不存在（relay 是还不认语言偏好的旧版本）：只能按本机来，也不能往上写；
 *   null / 不认识的值 = 账号里没存过。
 */
export function resolveAccountLocale(profileLanguage: unknown, state: LocaleState): AccountLocaleDecision {
  const source = state.source === 'guess' ? 'unset' : state.source;
  const decision = resolveAccountPreference(profileLanguage, { value: state.locale, source, pendingPush: state.pendingPush }, isLocale);
  return { ...decision, ask: source === 'unset' && decision.apply === undefined && decision.push === undefined };
}

/** relay 认不认账号里的语言偏好：/api/me 回来的资料里有没有 language 这个字段。 */
export function accountSupportsLanguage(profile: object | null | undefined): boolean {
  return accountSupports(profile, 'language');
}

/** 把语言写进账号（PATCH /api/profile）。成功返回服务端的新资料，失败抛出带服务端说明的错误。 */
export function saveAccountLanguage<P extends object>(token: string, locale: Locale): Promise<P> {
  return patchProfile<P>(token, { language: locale });
}
