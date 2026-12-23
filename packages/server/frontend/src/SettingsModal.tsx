import { useDialogFocus, useOverlayClose } from './useDialogFocus';
import { DIALOG_LAYER } from './layers';
import { DefaultMachineSetting } from './DefaultMachine';
import WorkerSettings from './WorkerSettings';
import { useContext, useState } from 'react';
import FeishuSettings from './FeishuSync';
import { FeishuEnabled } from './feishu';
import { useTheme } from './theme';
import { MachineLoadRow } from './MachineLoad';
import { ProfileEditor } from './ProfileModal';
import NotificationSettings from './NotificationSettings';
import { LanguageSetting } from './LanguagePicker';
import { AccentSetting, ThemeModeSetting } from './AppearanceSettings';
import { useT } from './i18n/react';
import type { PlainMessageKey } from './i18n';
import type { Profile } from './profile';

// 「设置」面板（侧栏的齿轮按钮）。四个页签：
//
// 账号 —— 头像、昵称（ProfileEditor，和手机版个人信息弹窗同一张表单）、登录账号、修改密码入口。
//   原来是侧栏顶部常驻的头像行 + 一个单独的「个人信息」弹窗，2026-11-29 用户要求都收进设置。
//   profile 还没拉回来时调用方传 whoami 给的用户名顶上，头像自然是默认那只兔子。
//
// 外观 —— 深色 / 浅色、界面语言、强调色（docs/appearance.md）。都是点了立即生效，语言与强调色跟着账号走。
//
// 通知 —— 这台设备的系统推送、飞书群机器人、推哪几种（NotificationSettings）。切到这页才挂载：
//   它一挂载就去读 /api/notify，不该每次开设置都读一遍。
//
// 开发机负载（docs/agent-tasks.md 6.1）—— 每台机器一行 CPU / 内存 / GPU 小条与「跑 / 闲 / 等」数。
//   原来常驻在侧栏顶部、机器下拉的上面，机器一多就占掉半屏会话列表（2026-11-29 用户要求挪进设置）。
//   同时展示所有在线机器的负载。
//   loads：useMachineLoad 的结果。旧 relay 不带负载字段（available 为假）时给一句说明，不画空行。
type SettingsTab = 'account' | 'appearance' | 'notify' | 'load' | 'feishu';
const TABS: ReadonlyArray<readonly [SettingsTab, PlainMessageKey]> = [
  ['account', 'settings.tabAccount'], ['appearance', 'settings.tabAppearance'], ['notify', 'settings.tabNotify'], ['load', 'settings.tabLoad'],
];

/** 一台机器的负载（machine-load.js 归并 machine_list / machine_stats 得到；stats、load 原样交给 MachineLoadRow 去画）。 */
export interface MachineLoadEntry {
  stats: object | null;
  load: object | null;
}

/** useMachineLoad 的结果。available 为假 = relay 不上报负载。 */
export interface MachineLoads {
  available: boolean;
  byMachine: Readonly<Record<string, MachineLoadEntry | undefined>>;
}

interface SettingsModalProps {
  rebalance?: React.ReactNode;
  token: string;
  /** 还没拉回来时调用方给 { username }（whoami 的用户名），头像自然是默认那只兔子 */
  profile: Profile;
  /** 保存成功后服务端返回的新资料 */
  onProfileSaved: (profile: Profile) => void;
  onChangePassword: () => void;
  /** 在线的开发机 */
  machines: ReadonlyArray<{ machineId: string }>;
  loads: MachineLoads;
  /** 当前是不是深色主题，以及切换它（和顶栏的主题按钮同一份状态） */
  isDark: boolean;
  onToggleTheme: () => void;
  onClose: () => void;
}

export default function SettingsModal({
  token, profile, onProfileSaved, onChangePassword,
  machines, loads, isDark, onToggleTheme, onClose, rebalance,
}: SettingsModalProps) {
  const feishu = useContext(FeishuEnabled);
  const dialogRef = useDialogFocus(onClose);
  const T = useTheme();
  const t = useT();
  const [tab, setTab] = useState<SettingsTab>(new URLSearchParams(location.search).has('feishu') ? 'feishu' : 'account');
  const hasLoad = loads.available && machines.length > 0;

  return (
    <div
      className="hare-fade"
      ref={dialogRef} role="dialog" aria-modal="true"
      aria-label={t('settings.title')}
      {...useOverlayClose(onClose)}
      style={{
        position: 'fixed', inset: 0, background: T.scrim, backdropFilter: 'blur(4px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: DIALOG_LAYER, padding: '16px',
      }}
    >
      <div className="hare-pop" style={{
        background: T.material, backdropFilter: 'blur(16px)', boxShadow: T.shadow, border: `1px solid ${T.border}`, borderRadius: T.radiusLg,
        width: 'min(560px, 100%)', height: 'min(640px, 86vh)', display: 'flex', flexDirection: 'column',
        color: T.textPrimary, fontFamily: T.fontSans,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', padding: '14px 20px 10px' }}>
          <strong style={{ flex: 1, fontSize: '0.95rem' }}>{t('settings.title')}</strong>
          <button
            type="button" onClick={onClose}
            style={{
              minHeight: '30px', padding: '5px 12px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
              background: 'transparent', color: T.textSecondary, fontSize: '0.78rem', cursor: 'pointer',
            }}
          >{t('common.close')}</button>
        </div>

        <div role="tablist" aria-label={t('settings.tabs')} style={{ display: 'flex', gap: '4px', padding: '0 20px', overflowX: 'auto', whiteSpace: 'nowrap', borderBottom: `1px solid ${T.border}` }}>
          {(feishu ? [...TABS, ['feishu', 'feishu.title'] as const] : TABS).map(([key, label]) => (
            <button
              key={key} type="button" role="tab" aria-selected={tab === key}
              onClick={() => setTab(key)}
              style={{
                padding: '7px 12px', background: 'none', border: 'none', cursor: 'pointer',
                borderBottom: `2px solid ${tab === key ? T.accent : 'transparent'}`, marginBottom: '-1px',
                color: tab === key ? T.textPrimary : T.textMuted,
                fontSize: '0.82rem', fontWeight: tab === key ? 600 : 500, fontFamily: T.fontSans,
              }}
            >{t(label)}</button>
          ))}
        </div>

        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '16px 20px 18px' }}>
          {tab === 'account' && (
            <section aria-label={t('settings.tabAccount')} style={{ maxWidth: '380px', margin: '0 auto' }}>
              <ProfileEditor token={token} profile={profile} onSaved={onProfileSaved} />
              <DefaultMachineSetting />
              <WorkerSettings token={token} profile={profile} onSaved={onProfileSaved} />
              <div style={{
                display: 'flex', alignItems: 'center', gap: '0.6rem',
                marginTop: '1.1rem', paddingTop: '0.9rem', borderTop: `1px solid ${T.border}`,
              }}>
                {/* 昵称可以随便改，用户名不能 —— 登录时要填的是它 */}
                <span style={{ flex: 1, minWidth: 0, fontSize: '0.78rem', color: T.textMuted }}>{t('settings.signInAccount', { username: profile.username })}</span>
                <button
                  type="button" onClick={onChangePassword}
                  style={{
                    minHeight: '30px', padding: '5px 12px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
                    background: T.bgHover, color: T.textPrimary, fontSize: '0.78rem', cursor: 'pointer',
                  }}
                >{t('settings.changePassword')}</button>
              </div>
            </section>
          )}

          {tab === 'appearance' && (
            <section aria-label={t('settings.tabAppearance')} style={{ maxWidth: '380px', margin: '0 auto' }}>
              <ThemeModeSetting isDark={isDark} onToggleTheme={onToggleTheme} />
              <div style={{ marginTop: '1.1rem', paddingTop: '0.9rem', borderTop: `1px solid ${T.border}` }}>
                <LanguageSetting token={token} profile={profile} onProfileSaved={onProfileSaved} />
              </div>
              <div style={{ marginTop: '1.1rem', paddingTop: '0.9rem', borderTop: `1px solid ${T.border}` }}>
                <AccentSetting token={token} profile={profile} onProfileSaved={onProfileSaved} />
              </div>
            </section>
          )}

          {tab === 'notify' && (
            <section aria-label={t('settings.tabNotify')} style={{ maxWidth: '380px', margin: '0 auto' }}>
              <NotificationSettings token={token} />
            </section>
          )}

          {tab === 'feishu' && <FeishuSettings token={token} />}
          {tab === 'load' && (
            <section aria-label={t('settings.tabLoad')}>
              {rebalance}
              <div style={{ fontSize: T.fontCaption, color: T.textMuted, marginBottom: '0.6rem' }}>
                {hasLoad ? t('settings.loadHint') : t('settings.noLoad')}
              </div>
              {hasLoad && machines.map(m => (
                <MachineLoadRow
                  key={m.machineId} machineId={m.machineId} entry={loads.byMachine[m.machineId]}
                />
              ))}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
