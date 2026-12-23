import AuthFrame from '../AuthFrame';
import { AccentStyle, useAccentState } from '../accent/react';
import { useT } from '../i18n/react';
import { ThemeContext, getTheme } from '../theme';

/** app 注入了桥却没有应答。不能改用浏览器的 localStorage 继续：那样票会悄悄留在网页的存储里。 */
export function BridgeFailure({ reason }: { reason: string }) {
  const t = useT();
  const theme = getTheme(localStorage.getItem('theme') !== 'light', useAccentState().value);
  return <ThemeContext.Provider value={theme}>
    <AccentStyle />
    <AuthFrame title={t('mobile.appNoReply')} error="">
      <p role="alert">{t('mobile.appNoReplyHint', { reason })}</p>
      <button type="button" className="auth-submit" onClick={() => location.reload()}>{t('common.retry')}</button>
    </AuthFrame>
  </ThemeContext.Provider>;
}
