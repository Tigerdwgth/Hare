import { useState } from 'react';
import { useTheme } from './theme';
import { LOCALES, LOCALE_NAMES, chooseLocale, type Locale } from './i18n';
import { useLocaleState, useT } from './i18n/react';
import { accountSupportsLanguage } from './i18n/account';
import { LanguageChoice, pushToAccount, type AccountProps } from './account-language-sync';

// 界面语言的入口（docs/i18n.md 第 4 节）：
//   FirstRunLanguage —— 登录页上第一次打开时的选择（谁都没选过才出现）；
//   LanguageSwitch / LanguageSetting —— 随时切换（登录页角落、设置、手机版个人信息）。
// 登录后把账号里的偏好与本机对一遍在 account-language-sync.tsx。

const OTHER: Readonly<Record<Locale, Locale>> = { 'zh-CN': 'en', en: 'zh-CN' };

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
      <LanguageChoice autoFocus preselected={locale} onChoose={chooseLocale} />
    </section>
  );
}

/** 不显眼的切换：一个写着另一种语言名字的小按钮（登录页角落）。只改本机，登录后由 AccountLanguageSync 写进账号。 */
export function LanguageSwitch() {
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
        cursor: 'pointer', padding: '3px 8px', fontSize: '0.75rem', fontFamily: T.fontSans,
      }}
    >{LOCALE_NAMES[other]}</button>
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
        <div role="radiogroup" aria-labelledby="hare-language-label" className="hare-segment">
          {LOCALES.map((l) => (
            <button
              key={l} type="button" role="radio" aria-checked={l === locale} lang={l} data-locale={l}
              onClick={() => pick(l)}

            >{LOCALE_NAMES[l]}</button>
          ))}
        </div>
      </div>
      {noteText && <div role="status" style={{ marginTop: '0.35rem', fontSize: T.fontCaption, color: T.textMuted }}>{noteText}</div>}
    </div>
  );
}
