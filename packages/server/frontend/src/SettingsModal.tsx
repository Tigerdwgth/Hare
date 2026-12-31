import { useDialogFocus, useOverlayClose } from './useDialogFocus';
import { DIALOG_LAYER, OVERLAY, PAGE_LAYER, SIDE_INSETS } from './layers';
import { DefaultMachineSetting } from './DefaultMachine';
import WorkerSettings from './WorkerSettings';
import { useContext, useState } from 'react';
import FeishuSettings from './FeishuSync';
import { FeishuEnabled } from './feishu';
import { useTheme } from './theme';
import { MachineLoadRow } from './MachineLoad';
import { useMachineLoad, type MachineLoadStore } from './machine-load-store';
import { ProfileEditor } from './ProfileEditor';
import NotificationSettings from './NotificationSettings';
import { LanguageSetting } from './LanguagePicker';
import { AccentSetting, QuotaBarSetting, ThemeModeSetting } from './AppearanceSettings';
import SegmentSetting from './SegmentSetting';
import { Icon } from './icons';
import { nativeApp } from './native/app';
import { setSoundEnabled } from './sound';
import { useSoundEnabled } from './useSoundEnabled';
import { useT } from './i18n/react';
import type { PlainMessageKey } from './i18n';
import type { Profile } from './profile';

// 「设置」：桌面版是侧栏齿轮打开的面板（DesktopSettings），手机版是点头像或「⋯ → 设置」打开的整页，两边同一套页签。
// 桌面版多两样（desktop）：会话标签位置、手机版的二维码；在 Hare app 里多一个「切换服务器」。页签：
//
// 账号 —— 头像、昵称（ProfileEditor）、登录账号、修改密码、退出登录。切到别的页签时它留着不卸载：写了一半的昵称还在。
//   原来是侧栏顶部常驻的头像行 + 一个单独的「个人信息」弹窗，2026-11-29 用户要求都收进设置。
//   profile 还没拉回来时调用方传 whoami 给的用户名顶上，头像自然是默认那只兔子。
//
// 外观 —— 深色 / 浅色、会话标签位置、额度条、界面语言、强调色（docs/appearance.md）。都是点了立即生效，语言与强调色跟着账号走。
//
// 通知 —— 提示音，以及这台设备的系统推送、飞书群机器人、推哪几种（NotificationSettings）。切到这页才挂载：
//   它一挂载就去读 /api/notify，不该每次开设置都读一遍。
//
// 开发机负载（docs/machine-load-and-migration.md 6.1）—— 每台机器一行 CPU / 内存 / GPU 小条与「跑 / 闲 / 等」数。
//   原来常驻在侧栏顶部、机器下拉的上面，机器一多就占掉半屏会话列表（2026-11-29 用户要求挪进设置）。
//   同时展示所有在线机器的负载。
//   loads：负载的存放处，自己订阅。旧 relay 不带负载字段（available 为假）时给一句说明，不画空行。
//
// 手机 —— 手机版地址的二维码（PhoneSetting）。
//
// 管理 —— 只有管理员有：看不看别人的会话、添加用户、开发机。
type SettingsTab = 'account' | 'appearance' | 'notify' | 'load' | 'phone' | 'feishu' | 'admin';
const TABS: ReadonlyArray<readonly [SettingsTab, PlainMessageKey]> = [
  ['account', 'settings.tabAccount'], ['appearance', 'settings.tabAppearance'], ['notify', 'settings.tabNotify'], ['load', 'settings.tabLoad'],
  ['phone', 'settings.tabPhone'],
];

interface SettingsModalProps {
  rebalance?: React.ReactNode;
  token: string;
  /** 还没拉回来时调用方给 { username }（whoami 的用户名），头像自然是默认那只兔子 */
  profile: Profile;
  /** 保存成功后服务端返回的新资料 */
  onProfileSaved: (profile: Profile) => void;
  onChangePassword: () => void;
  onLogout: () => void;
  /** 管理员才给 */
  admin?: {
    /** 正在看所有人的会话 */
    showsOthers: boolean;
    onToggleOthers: () => void;
    onAddUser: () => void;
    onMachines: () => void;
  };
  /** 在线的开发机 */
  machines: ReadonlyArray<{ machineId: string }>;
  loads: MachineLoadStore;
  /** 当前是不是深色主题，以及切换它 */
  isDark: boolean;
  onToggleTheme: () => void;
  onClose: () => void;
  /** 桌面版才有的两样。不给就是手机版：铺满屏幕的一页 */
  desktop?: { sessionTabs: React.ReactNode; phone: React.ReactNode };
  /** 写着有没有没保存的改动（或正在保存），外面据此决定能不能替用户收起它 */
  dirtyRef?: React.RefObject<boolean>;
}

export default function SettingsModal({
  token, profile, onProfileSaved, onChangePassword, onLogout, admin,
  machines, loads, isDark, onToggleTheme, onClose, rebalance, desktop, dirtyRef,
}: SettingsModalProps) {
  const mobile = !desktop;
  const feishu = useContext(FeishuEnabled);
  const [busy, setBusy] = useState(false);   // 正在保存昵称、头像：关掉就不知道存没存上
  const close = () => { if (!busy) onClose(); };
  const dialogRef = useDialogFocus(close);
  const overlayClose = useOverlayClose(close);
  const T = useTheme();
  const t = useT();
  const soundOn = useSoundEnabled();
  const tabs = [...TABS.filter(([key]) => !(mobile && key === 'phone')), ...feishu ? [['feishu', 'feishu.title'] as const] : [], ...admin ? [['admin', 'settings.tabAdmin'] as const] : []];
  const button = {
    display: 'inline-flex', alignItems: 'center', gap: '6px', minHeight: mobile ? 44 : 30, padding: '5px 12px', borderRadius: T.radiusSm,
    border: `1px solid ${T.border}`, background: T.bgHover, color: T.textPrimary, fontSize: T.fontCaption, cursor: 'pointer',
  };
  const [tab, setTab] = useState<SettingsTab>(new URLSearchParams(location.search).has('feishu') ? 'feishu' : 'account');

  return (
    <div
      className="hare-fade"
      ref={dialogRef} role="dialog" aria-modal="true"
      aria-label={t('settings.title')}
      {...!mobile && overlayClose}
      style={mobile ? { ...OVERLAY, zIndex: PAGE_LAYER, padding: SIDE_INSETS, display: 'flex', flexDirection: 'column', background: T.bgPanel } : {
        position: 'fixed', inset: 0, background: T.scrim, backdropFilter: 'blur(4px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: DIALOG_LAYER, padding: '16px',
      }}
    >
      <div className={mobile ? undefined : 'hare-pop'} style={{
        ...mobile ? { flex: 1, minHeight: 0 } : {
          background: T.material, backdropFilter: 'blur(16px)', boxShadow: T.shadow, border: `1px solid ${T.border}`, borderRadius: T.radiusLg,
          width: 'min(560px, 100%)', height: 'min(640px, 86vh)',
        },
        display: 'flex', flexDirection: 'column', color: T.textPrimary, fontFamily: T.fontSans,
      }}>
        {mobile ? <header className="page-header" style={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
          <h3 className="page-title" style={{ flex: 1, marginBlock: 0, paddingLeft: 20, fontSize: T.fontTitle }}>{t('settings.title')}</h3>
          <button type="button" onClick={close} disabled={busy} aria-label={t('common.close')} style={{
            width: 44, height: 44, padding: 0, display: 'grid', placeItems: 'center', background: 'none', border: 0, color: T.textSecondary,
          }}><Icon name="close" size={18} /></button>
        </header> : <div style={{ display: 'flex', alignItems: 'center', padding: '14px 20px 10px' }}>
          <strong style={{ flex: 1, fontSize: T.fontTitle }}>{t('settings.title')}</strong>
          <button
            type="button" onClick={close} disabled={busy}
            style={{
              minHeight: '30px', padding: '5px 12px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
              background: 'transparent', color: T.textSecondary, fontSize: T.fontCaption, cursor: 'pointer',
            }}
          >{t('common.close')}</button>
        </div>}

        <div role="tablist" aria-label={t('settings.tabs')} style={{ display: 'flex', gap: '4px', padding: '0 20px', overflowX: 'auto', whiteSpace: 'nowrap', borderBottom: `1px solid ${T.border}` }}>
          {tabs.map(([key, label]) => (
            <button
              key={key} type="button" role="tab" aria-selected={tab === key}
              onClick={() => setTab(key)}
              style={{
                flexShrink: 0, minHeight: mobile ? 44 : undefined, padding: '7px 12px', background: 'none', border: 'none', cursor: 'pointer',
                borderBottom: `2px solid ${tab === key ? T.accent : 'transparent'}`, marginBottom: '-1px',
                color: tab === key ? T.textPrimary : T.textMuted,
                fontSize: '0.82rem', fontWeight: tab === key ? 600 : 500, fontFamily: T.fontSans,
              }}
            >{t(label)}</button>
          ))}
        </div>

        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: mobile ? '16px 20px calc(18px + var(--safe-bottom))' : '16px 20px 18px' }}>
          <section hidden={tab !== 'account'} aria-label={t('settings.tabAccount')} style={{ maxWidth: '380px', margin: '0 auto' }}>
            <ProfileEditor token={token} profile={profile} onSaved={onProfileSaved} onBusyChange={setBusy} dirtyRef={dirtyRef} />
            <DefaultMachineSetting />
            <WorkerSettings token={token} profile={profile} onSaved={onProfileSaved} />
            <div style={{
              display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap',
              marginTop: '1.1rem', paddingTop: '0.9rem', borderTop: `1px solid ${T.border}`,
            }}>
              {/* 昵称可以随便改，用户名不能 —— 登录时要填的是它 */}
              <span style={{ flex: '1 1 8rem', minWidth: 0, fontSize: T.fontCaption, color: T.textMuted }}>{t('settings.signInAccount', { username: profile.username })}</span>
              <button
                type="button" onClick={onChangePassword} style={button}
              ><Icon name="key" size={14} />{t('settings.changePassword')}</button>
              <button type="button" onClick={onLogout} style={{ ...button, background: 'none', color: T.danger }}
              ><Icon name="power" size={14} />{t('dashboard.logout')}</button>
              {nativeApp?.can('servers.open') && <button type="button" onClick={() => nativeApp!.tell('servers.open', {})} style={button}
              ><Icon name="swap" size={14} />{t('profile.switchServer')}</button>}
            </div>
          </section>

          {tab === 'appearance' && (
            <section aria-label={t('settings.tabAppearance')} style={{ maxWidth: '380px', margin: '0 auto' }}>
              <ThemeModeSetting isDark={isDark} onToggleTheme={onToggleTheme} />
              {desktop?.sessionTabs}
              <QuotaBarSetting />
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
              <SegmentSetting name="sound" label={t('settings.sound')} hint={t('settings.soundHint')} value={soundOn} onChange={setSoundEnabled} options={[
                { value: true, label: t('settings.on'), icon: 'bell' },
                { value: false, label: t('settings.off'), icon: 'bell-off' },
              ]} />
              <NotificationSettings token={token} />
            </section>
          )}

          {tab === 'phone' && desktop && (
            <section aria-label={t('settings.tabPhone')} style={{ maxWidth: '380px', margin: '0 auto' }}>
              {desktop.phone}
            </section>
          )}

          {tab === 'admin' && admin && (
            <section aria-label={t('settings.tabAdmin')} style={{ maxWidth: '380px', margin: '0 auto' }}>
              <SegmentSetting name="sessions-shown" label={t('settings.sessionsShown')} hint={t('settings.sessionsShownHint')}
                value={admin.showsOthers} onChange={admin.onToggleOthers} options={[
                  { value: false, label: t('settings.onlyMine'), icon: 'eye-off' },
                  { value: true, label: t('settings.everyone'), icon: 'users' },
                ]} />
              {([['machines', 'machinesHint', 'monitor', admin.onMachines], ['addUser', 'addUserHint', 'user-plus', admin.onAddUser]] as const)
                // iOS 版不能建账号，见 docs/mobile-apps.md 第 7 节
                .filter(([label]) => label !== 'addUser' || nativeApp?.platform !== 'ios').map(([label, hint, icon, open]) => (
                <div key={label} className="setting-row">
                  <div style={{ flex: '1 1 9rem', minWidth: 0 }}>
                    <div style={{ fontSize: '0.8rem', color: T.textSecondary }}>{t(`settings.${label}`)}</div>
                    <div style={{ marginTop: 2, fontSize: T.fontCaption, color: T.textMuted }}>{t(`settings.${hint}`)}</div>
                  </div>
                  <button type="button" onClick={open} style={button}><Icon name={icon} size={14} />{t(`settings.${label}Open`)}</button>
                </div>
              ))}
            </section>
          )}

          {tab === 'feishu' && <FeishuSettings token={token} />}
          {tab === 'load' && (
            <section aria-label={t('settings.tabLoad')}>
              {rebalance}
              <MachineLoadList machines={machines} loads={loads} />
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

function MachineLoadList({ machines, loads }: Pick<SettingsModalProps, 'machines' | 'loads'>) {
  const T = useTheme();
  const t = useT();
  const { available, byMachine } = useMachineLoad(loads);
  const hasLoad = available && machines.length > 0;
  return <>
    <div style={{ fontSize: T.fontCaption, color: T.textMuted, marginBottom: '0.6rem' }}>
      {hasLoad ? t('settings.loadHint') : t('settings.noLoad')}
    </div>
    {hasLoad && machines.map(m => <MachineLoadRow key={m.machineId} machineId={m.machineId} entry={byMachine[m.machineId]} />)}
  </>;
}
