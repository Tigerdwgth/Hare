import { useDialogFocus } from './useDialogFocus';
import { useConfirm } from './useConfirm';
import { OVERLAY, PAGE_LAYER, SIDE_INSETS } from './layers';
import { Icon } from './icons';
import { DefaultMachineSetting } from './DefaultMachine';
import FeishuSettings from './FeishuSync';
import { useEffect, useRef, useState } from 'react';
import { useTheme, makeInputBase } from './theme';
import Avatar from './Avatar';
import NotificationSettings from './NotificationSettings';
import WorkerSettings from './WorkerSettings';
import { LanguageSetting } from './LanguagePicker';
import { AccentSetting } from './AppearanceSettings';
import { nativeApp } from './native/app';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';
import {
  NICKNAME_MAX_LENGTH, ACCEPTED_SOURCE_TYPES,
  checkNickname, fileToAvatarDataUrl, usesDefaultAvatar,
} from './profile';

/**
 * 改自己的昵称和头像的那张表单。两处用：手机版的个人信息整页（下面的 ProfileModal），
 * 和桌面版「设置 → 账号」（SettingsModal，直接嵌在面板里，2026-11-29 用户要求把账号放进设置）。
 *
 * 只提交**改动过**的字段 —— 服务端把「没传」和「传了 null」当两件事（前者不动、
 * 后者清空回落默认），只改昵称时不该把几十 KB 的头像原样再传一遍，更不该误清。
 *
 * 「改动过」= 用户动过这个字段，不是「和挂载那一刻的 profile 不一样」。桌面版在 /api/me 回来之前
 * 就能打开设置，那时 profile 只有用户名；原来挂载时把它拷进草稿，真资料晚到后空昵称 / 没头像
 * 被当成用户的改动，只改昵称保存也会带上 avatar:null 把头像清掉（2026-11-30 修）。
 * 现在没动过的字段不留草稿，显示和比较都跟着最新的 profile 走。
 *
 * onClose：整页里给，保存后关掉它。嵌在设置里不给，保存后留在原地。
 * dirtyRef：整页里给，写着有没有没保存的改动（或正在保存），外面据此决定能不能替用户收起它。
 * onBusyChange：处理图片 / 保存期间为真，整页据此不让关掉。
 *
 * @param {object} props
 * @param {string} props.token
 * @param {import('./profile').Profile | null} props.profile
 * @param {(profile: import('./profile').Profile) => void} [props.onSaved]
 * @param {() => void} [props.onClose]
 * @param {(busy: boolean) => void} [props.onBusyChange]
 * @param {import('react').RefObject<boolean>} [props.dirtyRef]
 */
export function ProfileEditor({ token, profile, onSaved, onClose, onBusyChange, dirtyRef }) {
  const T = useTheme();
  const t = useT();
  const inputBase = makeInputBase(T);
  const fileRef = useRef(null);

  // 草稿只记用户动过的字段；undefined = 没动过（见文件头的说明）
  const [nicknameDraft, setNickname] = useState(undefined);
  const [avatarDraft, setAvatar] = useState(undefined);
  const savedNickname = profile?.nickname || '';
  const savedAvatar = profile?.avatar || null;
  const nickname = nicknameDraft ?? savedNickname;
  const avatar = avatarDraft === undefined ? savedAvatar : avatarDraft;
  const [error, setError] = useState('');
  const [busy, setBusyState] = useState(false);
  const setBusy = (v) => { setBusyState(v); onBusyChange?.(v); };
  const [saved, setSaved] = useState(false);
  const [dragging, setDragging] = useState(false);

  const draft = { username: profile?.username, nickname, avatar };
  const nicknameError = checkNickname(nickname);
  const nicknameLength = Array.from(nickname.trim()).length;
  const dirty = (nickname.trim() !== savedNickname) || (avatar !== savedAvatar);
  useEffect(() => {
    if (!dirtyRef) return undefined;
    dirtyRef.current = dirty || busy;
    return () => { dirtyRef.current = false; };
  }, [dirtyRef, dirty, busy]);

  async function pickImage(file) {
    if (!file) return;
    setError('');
    setBusy(true);
    try {
      setAvatar(await fileToAvatarDataUrl(file));
    } catch (e) {
      // 解码/压缩失败必须说出来：这一步没有任何视觉反馈，静默失败等于「点了没反应」
      setError(e.message || t('profile.imageProcessFailed'));
    } finally {
      setBusy(false);
    }
  }

  function onDrop(e) {
    e.preventDefault();
    setDragging(false);
    pickImage(e.dataTransfer?.files?.[0]);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (nicknameError) { setError(nicknameError); return; }

    const patch = {};
    if (nickname.trim() !== savedNickname) patch.nickname = nickname.trim() || null;
    if (avatar !== savedAvatar) patch.avatar = avatar;
    if (!Object.keys(patch).length) { onClose?.(); return; }

    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) { setError(describeServerMessage(data, t('common.saveFailed'))); return; }
      onSaved?.(data);
      // 保存的内容已经成了新的 profile：草稿作废，之后再有资料更新照样跟得上
      setNickname(undefined);
      setAvatar(undefined);
      if (onClose) onClose();
      else setSaved(true);
    } catch {
      setError(t('common.networkError'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
        {error && (
          <div role="alert" className="form-error">{error}</div>
        )}

        <form onSubmit={handleSubmit}>
          {/* 头像：大图预览 + 点击/拖入换图 */}
          <button type="button" disabled={busy}
            onClick={() => !busy && fileRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            title={t('profile.pickImageTitle')}
            style={{
              width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.6rem',
              padding: '1rem', marginBottom: '1.1rem',
              border: `1px dashed ${dragging ? T.accent : T.border}`,
              background: dragging ? T.accentDim : 'transparent',
              borderRadius: T.radiusMd, cursor: busy ? 'wait' : 'pointer',
              transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
            }}
          >
            <Avatar profile={draft} size={88} radius="50%" style={{ border: `1px solid ${T.border}` }} />
            <span style={{ fontSize: '0.75rem', color: T.textMuted }}>
              {t('profile.pickImageHint')}
            </span>
          </button>

          <input
            ref={fileRef}
            type="file"
            accept={ACCEPTED_SOURCE_TYPES.join(',')}
            onChange={(e) => { pickImage(e.target.files?.[0]); e.target.value = ''; }}
            style={{ display: 'none' }}
          />

          <button
            type="button"
            onClick={() => setAvatar(null)}
            disabled={busy || usesDefaultAvatar(draft)}
            style={{
              width: '100%', padding: '0.4rem', marginBottom: '1.1rem',
              background: 'none', color: T.textSecondary,
              border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
              fontSize: '0.78rem', fontFamily: T.fontSans,
              cursor: usesDefaultAvatar(draft) ? 'not-allowed' : 'pointer',
              opacity: usesDefaultAvatar(draft) ? 0.5 : 1,
            }}
          >{t('profile.resetAvatar')}</button>

          <div style={{ marginBottom: '1.25rem' }}>
            <label
              htmlFor="profile-nickname"
              style={{
                display: 'flex', justifyContent: 'space-between',
                color: T.textSecondary, fontSize: '0.8rem', marginBottom: '0.35rem',
              }}
            >
              <span>{t('profile.nickname')}</span>
              <span style={{ color: nicknameLength > NICKNAME_MAX_LENGTH ? T.danger : T.textMuted }}>
                {nicknameLength}/{NICKNAME_MAX_LENGTH}
              </span>
            </label>
            <input
              id="profile-nickname"
              name="nickname"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder={profile?.username || ''}
              autoComplete="nickname"
              style={inputBase}
            />
            <div style={{ marginTop: '0.35rem', fontSize: T.fontCaption, color: T.textMuted }}>
              {t('profile.nicknameEmptyHint', { username: profile?.username || '' })}
            </div>
          </div>

          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button
              type="submit"
              disabled={busy || !!nicknameError || !dirty}
              style={{
                flex: 1, padding: '0.5rem',
                background: (busy || nicknameError || !dirty) ? T.bgHover : T.accentFill,
                color: (busy || nicknameError || !dirty) ? T.textMuted : T.onAccent, border: 'none', borderRadius: T.radiusSm,
                cursor: (busy || nicknameError || !dirty) ? 'not-allowed' : 'pointer',
                fontSize: '0.875rem', fontWeight: 600, fontFamily: T.fontSans,
                opacity: busy ? 0.7 : 1,
              }}
            >{busy ? t('common.processing') : (saved && !dirty ? t('common.saved') : t('common.save'))}</button>
          </div>
        </form>
    </>
  );
}

/** 手机版的个人信息整页：表单 + 界面语言 + 通知设置。标题和关闭按钮固定在顶上，滚到哪儿都能关。 */
export default function ProfileModal({ token, profile, onClose, onSaved, onLogout, dirtyRef }) {
  const T = useTheme();
  const t = useT();
  const [busy, setBusy] = useState(false);
  const dialogRef = useDialogFocus(() => { if (!busy) onClose(); });
  const confirm = useConfirm();

  return (
    <div
      className="hare-fade" ref={dialogRef} role="dialog" aria-modal="true" aria-label={t('profile.title')}
      style={{
        ...OVERLAY, zIndex: PAGE_LAYER, padding: SIDE_INSETS,
        display: 'flex', flexDirection: 'column',
        background: T.bgPanel, color: T.textPrimary, fontFamily: T.fontSans,
      }}
    >
      <header className="page-header" style={{ display: 'flex', alignItems: 'center', flexShrink: 0, borderBottom: `1px solid ${T.border}` }}>
        <h3 className="page-title" style={{ flex: 1, marginBlock: 0, paddingLeft: 20, fontSize: T.fontTitle }}>{t('profile.title')}</h3>
        <button type="button" onClick={onClose} disabled={busy} aria-label={t('common.close')} style={{
          width: 44, height: 44, padding: 0, display: 'grid', placeItems: 'center', background: 'none', border: 0, color: T.textSecondary,
        }}><Icon name="close" size={18} /></button>
      </header>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '1.25rem 1.5rem calc(1.25rem + var(--safe-bottom))' }}>
        <ProfileEditor token={token} profile={profile} onSaved={onSaved} onClose={onClose} onBusyChange={setBusy} dirtyRef={dirtyRef} />

        <div style={{ margin: '1.1rem 0', paddingTop: '0.9rem', borderTop: `1px solid ${T.border}` }}>
          <LanguageSetting token={token} profile={profile} onProfileSaved={onSaved} />
        </div>
        <div style={{ margin: '1.1rem 0', paddingTop: '0.9rem', borderTop: `1px solid ${T.border}` }}>
          <AccentSetting token={token} profile={profile} onProfileSaved={onSaved} />
        </div>
        <DefaultMachineSetting />
        {profile && <WorkerSettings token={token} profile={profile} onSaved={onSaved} />}
        <NotificationSettings token={token} />
        <FeishuSettings token={token} />

        {/* 昵称可以随便改，用户名不能 —— 登录时要填的是它，这里得留个地方看得到 */}
        <div style={{ marginTop: '1rem', fontSize: T.fontCaption, color: T.textMuted, textAlign: 'center' }}>
          {t('profile.signInAccount', { username: profile?.username || '' })}
        </div>
        {nativeApp?.can('servers.open') && <button type="button" onClick={() => nativeApp.tell('servers.open', {})} style={{
          width: '100%', minHeight: 44, marginTop: '0.75rem', background: 'none', color: T.textPrimary,
          border: `1px solid ${T.border}`, borderRadius: T.radiusSm, fontSize: '0.875rem', fontFamily: T.fontSans,
        }}>{t('profile.switchServer')}</button>}
        <button type="button" onClick={() => confirm({
          title: t('dashboard.logout'), message: t('dashboard.logoutConfirm'), confirmLabel: t('dashboard.logout'), onConfirm: onLogout,
        })} style={{
          width: '100%', minHeight: 44, marginTop: '0.75rem', background: 'none', color: T.danger,
          border: `1px solid ${T.border}`, borderRadius: T.radiusSm, fontSize: '0.875rem', fontFamily: T.fontSans,
        }}>{t('dashboard.logout')}</button>
      </div>
    </div>
  );
}
