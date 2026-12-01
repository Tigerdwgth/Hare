import { describeServerMessage } from './i18n/server-errors';
// 账号偏好的写回共用 patchProfile；默认开发机直接使用账号值，不回填浏览器记忆。
// 界面语言、强调色的账号 / 设备协调规则：
// 账号里存的 ＞ 这台设备记住的 ＞ 默认 / 没选过；登录前刚选过的（pendingPush）登录后写进账号、不被账号里的旧值盖掉。
// 各偏好自己的全局状态在 src/i18n/store.ts、src/accent/store.ts，这里只管「拿 /api/me 的值和本机状态对一遍」与写回账号。

/**
 * - account：来自账号里存的
 * - device：这台设备上记住的（本次或以前选的）
 * - unset：谁都没选过（语言是「按浏览器语言猜的」，强调色是默认值）
 */
export type PreferenceSource = 'account' | 'device' | 'unset';

export interface PreferenceState<V> {
  readonly value: V;
  readonly source: PreferenceSource;
  /** 这次打开页面后、账号同步前明确选过：同步时要写进账号 */
  readonly pendingPush: boolean;
}

export interface PreferenceDecision<V> {
  /** 改用账号里的这个值 */
  apply?: V;
  /** 把这个值写进账号（回填 / 登录前刚选过） */
  push?: V;
}

/**
 * profileValue：/api/me 里这个偏好的字段。
 *   undefined = 字段不存在（relay 是还不认它的旧版本）：只能按本机来，也不能往上写；
 *   null / 不认识的值 = 账号里没存过。
 */
export function resolveAccountPreference<V>(
  profileValue: unknown,
  state: PreferenceState<V>,
  isValue: (value: unknown) => value is V,
): PreferenceDecision<V> {
  if (profileValue === undefined) return {};
  if (state.pendingPush) return { push: state.value };
  if (isValue(profileValue)) {
    return profileValue === state.value && state.source === 'account' ? {} : { apply: profileValue };
  }
  return state.source === 'unset' ? {} : { push: state.value };
}

/** relay 认不认账号里的这个偏好：/api/me 回来的资料里有没有这个字段。 */
export function accountSupports(profile: object | null | undefined, field: string): boolean {
  return !!profile && field in profile;
}

/** 改自己的资料（PATCH /api/profile）。成功返回服务端的新资料，失败抛出带服务端说明的错误。 */
export async function patchProfile<P extends object>(token: string, patch: Readonly<Record<string, unknown>>): Promise<P> {
  const res = await fetch('/api/profile', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(patch),
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
    throw new Error(describeServerMessage(data && typeof data === 'object' ? data : null, message));
  }
  return data as P;
}
