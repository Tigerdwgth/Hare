import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTheme } from './theme';
import {
  LOCALES, LOCALE_NAMES, chooseLocale, applyAccountLocale, markLocalePushed, getLocaleState, type Locale,
} from './i18n';
import { useLocaleState, useT } from './i18n/react';
import { accountSupportsLanguage, resolveAccountLocale, saveAccountLanguage } from './i18n/account';
import type { Profile } from './profile';
import { Icon } from './icons';

// 界面语言的三处入口（docs/i18n.md 第 4 节）：
//   FirstRunLanguage —— 登录页上第一次打开时的选择（谁都没选过才出现）；
//   AccountLanguageSync —— 登录后把账号里的偏好与本机对一遍，账号和本机都没有时弹一次同样的选择；
//   LanguageSwitch / LanguageSetting —— 随时切换（登录页角落、设置、手机版个人信息）。

const OTHER: Readonly<Record<Locale, Locale>> = { 'zh-CN': 'en', en: 'zh-CN' };

/** 两个大按钮，每个用它自己的语言写；preselected 那个高亮并获得焦点（回车即确认）。 */
export function LanguageChoice({ preselected, onChoose }: { preselected: Locale; onChoose: (locale: Locale) => void }) {
  const T = useTheme();
  return (
    <div role="group" style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
      {LOCALES.map((locale) => {
        const on = locale === preselected;
        return (
          <button
            key={locale} type="button" lang={locale} data-locale={locale} aria-pressed={on}
            autoFocus={on}
            onClick={() => onChoose(locale)}
            style={{
              width: '100%', minHeight: '44px', padding: '0.55rem 0.9rem', textAlign: 'left',
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem',
              background: on ? T.accentDim : T.bgHover, color: T.textPrimary,
              border: `1px solid ${on ? T.borderAccent : T.border}`, borderRadius: T.radiusSm,
              fontSize: '0.9rem', fontWeight: on ? 600 : 500, fontFamily: T.fontSans, cursor: 'pointer',
            }}
          >
            <span>{LOCALE_NAMES[locale]}</span>
            {on && <Icon name="check" size={16} style={{ color: T.accent }} />}
          </button>
        );
      })}
    </div>
  );
}

/** 第一次打开、谁都没选过时，登录页上先问语言：一步，点一下就进登录表单。 */
export function FirstRunLanguage() {
  const T = useTheme();
  const t = useT();
  const { locale } = useLocaleState();
  return (
    <section aria-labelledby="hare-first-language" data-testid="first-run-language">
      <div id="hare-first-language" style={{ color: T.textPrimary, fontSize: '0.9rem', fontWeight: 600, marginBottom: '0.35rem' }}>
        {t('language.chooseTitle')}
      </div>
      <div style={{ color: T.textMuted, fontSize: '0.75rem', marginBottom: '0.9rem' }}>{t('language.chooseHint')}</div>
      <LanguageChoice preselected={locale} onChoose={chooseLocale} />
    </section>
  );
}

/** 不显眼的切换：一个写着另一种语言名字的小按钮（登录页角落）。只改本机，登录后由 AccountLanguageSync 写进账号。 */
export function LanguageSwitch({ style }: { style?: CSSProperties }) {
  const T = useTheme();
  const t = useT();
  const { locale } = useLocaleState();
  const other = OTHER[locale];
  return (
    <button
      type="button" lang={other} onClick={() => chooseLocale(other)}
      title={t('language.switchTo')} aria-label={`${t('language.switchTo')}: ${LOCALE_NAMES[other]}`}
      style={{
        background: 'none', border: `1px solid ${T.border}`, color: T.textMuted, borderRadius: T.radiusSm,
        cursor: 'pointer', padding: '3px 8px', fontSize: '0.75rem', fontFamily: T.fontSans, ...style,
      }}
    >{LOCALE_NAMES[other]}</button>
  );
}

interface AccountProps {
  token: string;
  /** /api/me 的结果；还没回来时为 null */
  profile: Profile | null;
  onProfileSaved: (profile: Profile) => void;
}

/** 写进账号；成功后 markLocalePushed 再把新资料交给调用方（顺序不能反：新资料会触发 AccountLanguageSync 再对一遍）。 */
async function pushToAccount(token: string, locale: Locale, onProfileSaved: (profile: Profile) => void): Promise<void> {
  const saved = await saveAccountLanguage<Profile>(token, locale);
  if (getLocaleState().locale === locale) markLocalePushed();
  onProfileSaved(saved);
}

/**
 * 登录后对一遍语言偏好（Dashboard 与手机版 MobileShell 各挂一个）：
 * 账号里有 → 用账号的；本机选过而账号没有 → 回填进账号；都没有 → 弹一次选择，选完写进账号。
 * 弹出的选择框点遮罩或按 Esc 等于确认当前高亮的那个：不让人卡在这一步。
 */
export function AccountLanguageSync({ token, profile, onProfileSaved }: AccountProps) {
  const T = useTheme();
  const t = useT();
  const localeState = useLocaleState();
  const { locale } = localeState;
  const supported = accountSupportsLanguage(profile);
  const serverLanguage = supported ? profile?.language : undefined;
  // 要不要问：直接由「账号里的值 + 本机状态」推出来。选完 source 变成 device / account，自然就不问了
  const asking = !!profile && resolveAccountLocale(serverLanguage, localeState).ask;
  const latest = useRef(onProfileSaved);
  useEffect(() => { latest.current = onProfileSaved; }, [onProfileSaved]);

  // 账号资料到了（或换了）时对一遍：用账号的、或者回填进账号。只在资料变化时做，不跟着本机状态反复触发
  useEffect(() => {
    if (!profile) return;
    const decision = resolveAccountLocale(serverLanguage, getLocaleState());
    if (decision.apply) applyAccountLocale(decision.apply);
    if (decision.push) pushToAccount(token, decision.push, latest.current).catch(() => { /* 下次打开再回填；本机照常用 */ });
  }, [token, profile, serverLanguage]);

  const choose = useCallback((next: Locale) => {
    chooseLocale(next);
    if (supported) pushToAccount(token, next, latest.current).catch(() => { /* 同上 */ });
  }, [token, supported]);

  useEffect(() => {
    if (!asking) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') choose(getLocaleState().locale); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [asking, choose]);

  if (!asking) return null;
  return (
    <div
      className="hare-fade" role="dialog" aria-modal="true" aria-labelledby="hare-account-language"
      data-testid="first-run-language"
      onClick={(e) => e.target === e.currentTarget && choose(locale)}
      style={{
        position: 'fixed', inset: 0, zIndex: 1100, background: 'rgba(0,0,0,0.55)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px',
      }}
    >
      <div className="hare-pop" style={{
        width: 'min(320px, 100%)', background: T.bgCard, border: `1px solid ${T.border}`, borderRadius: T.radiusLg,
        padding: '1.25rem', fontFamily: T.fontSans, boxShadow: '0 24px 64px rgba(0,0,0,0.5)',
      }}>
        <div id="hare-account-language" style={{ color: T.textPrimary, fontSize: '0.9rem', fontWeight: 600, marginBottom: '0.35rem' }}>
          {t('language.chooseTitle')}
        </div>
        <div style={{ color: T.textMuted, fontSize: '0.75rem', marginBottom: '0.9rem' }}>{t('language.chooseHint')}</div>
        <LanguageChoice preselected={locale} onChoose={choose} />
      </div>
    </div>
  );
}

/** 设置里的一行：界面语言 [简体中文][English]。账号支持时同时写进账号，并说明存在了哪里。 */
export function LanguageSetting({ token, profile, onProfileSaved }: AccountProps) {
  const T = useTheme();
  const t = useT();
  const { locale } = useLocaleState();
  const [note, setNote] = useState<string | null>(null);
  const supported = accountSupportsLanguage(profile);

  function pick(next: Locale) {
    if (next === locale) return;
    chooseLocale(next);
    if (!supported) { setNote('deviceOnly'); return; }
    setNote(null);
    pushToAccount(token, next, onProfileSaved)
      .then(() => setNote('savedToAccount'))
      .catch((e: Error) => setNote(`error:${e.message}`));
  }

  const noteText = note === null ? null
    : note === 'savedToAccount' ? t('language.savedToAccount')
      : note === 'deviceOnly' ? t('language.deviceOnly')
        : t('language.saveFailed', { error: note.slice('error:'.length) });

  return (
    <div data-testid="language-setting">
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
        <span id="hare-language-label" style={{ flex: 1, minWidth: 0, fontSize: '0.8rem', color: T.textSecondary }}>{t('language.label')}</span>
        <div role="radiogroup" aria-labelledby="hare-language-label" style={{ display: 'flex', border: `1px solid ${T.border}`, borderRadius: T.radiusSm, overflow: 'hidden' }}>
          {LOCALES.map((l) => (
            <button
              key={l} type="button" role="radio" aria-checked={l === locale} lang={l} data-locale={l}
              onClick={() => pick(l)}
              style={{
                padding: '5px 12px', minHeight: '30px', border: 'none', cursor: 'pointer',
                background: l === locale ? T.accentFill : 'transparent', color: l === locale ? T.onAccent : T.textSecondary,
                fontSize: '0.78rem', fontWeight: l === locale ? 600 : 500, fontFamily: T.fontSans,
              }}
            >{LOCALE_NAMES[l]}</button>
          ))}
        </div>
      </div>
      {noteText && <div role="status" style={{ marginTop: '0.35rem', fontSize: '0.72rem', color: T.textMuted }}>{noteText}</div>}
    </div>
  );
}
