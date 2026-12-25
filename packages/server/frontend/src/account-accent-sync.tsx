import { useEffect, useRef } from 'react';
import { applyAccountAccent, getAccentState, markAccentPushed } from './accent/store';
import { isAccentChoice, type AccentChoice } from './accent/presets';
import { accountSupports, patchProfile, resolveAccountPreference } from './account-preference';
import type { Profile } from './profile';

// 强调色与账号的对照（docs/appearance.md）。单独一个文件：两个页面一打开就要它，而设置里的选色界面点开才下载。

export interface AccountProps {
  token: string;
  /** /api/me 的结果；还没回来时为 null（或只有用户名的占位） */
  profile: Profile | null;
  onProfileSaved: (profile: Profile) => void;
}

/** 写进账号；成功后先 markAccentPushed 再交出新资料（新资料会触发 AccountAccentSync 再对一遍）。 */
export async function pushAccent(token: string, choice: AccentChoice, onProfileSaved: (profile: Profile) => void): Promise<void> {
  const saved = await patchProfile<Profile>(token, { accent: choice });
  if (getAccentState().value === choice) markAccentPushed();
  onProfileSaved(saved);
}

/**
 * 登录后对一遍强调色（Dashboard 与手机版 MobileShell 各挂一个）：
 * 账号里有 → 用账号的；本机选过而账号没有 → 回填进账号；都没有 → 默认，什么也不写。旧 relay（没有 accent 字段）只按本机来。
 */
export function AccountAccentSync({ token, profile, onProfileSaved }: AccountProps) {
  const latest = useRef(onProfileSaved);
  useEffect(() => { latest.current = onProfileSaved; }, [onProfileSaved]);
  // 同一个值已经在往上写了：资料先回来一份旧的（别的字段的保存）时不重复写
  const inFlight = useRef<AccentChoice | null>(null);
  const serverAccent = accountSupports(profile, 'accent') ? profile?.accent : undefined;

  useEffect(() => {
    if (!profile) return;
    const decision = resolveAccountPreference(serverAccent, getAccentState(), isAccentChoice);
    if (decision.apply) applyAccountAccent(decision.apply);
    const push = decision.push;
    if (push && inFlight.current !== push) {
      inFlight.current = push;
      pushAccent(token, push, latest.current)
        .catch(() => { /* 下次打开再回填；本机照常用 */ })
        .finally(() => { if (inFlight.current === push) inFlight.current = null; });
    }
  }, [token, profile, serverAccent]);

  return null;
}
