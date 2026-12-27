import { useEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { useT } from '../i18n/react';
import { useTheme } from '../theme';
import ErrorText from '../ErrorText';
import { MobileSheetShell } from './MobileSheet';

// 浏览器不让自动复制 / 读剪贴板时的两个面板：把文字摊出来自己长按拷贝；给个输入框自己长按粘贴。

/** 必须是真 textarea，并把长按菜单和选择显式开回来：终端容器上那两条会掐掉 iOS 的选择菜单。 */
function ClipboardText({ label, value, onChange, inputRef }: {
  label: string; value: string; onChange?: (value: string) => void; inputRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const T = useTheme();
  const style: CSSProperties = {
    display: 'block', width: '100%', height: 'calc(var(--app-height) * 0.28)', resize: 'none', padding: 10,
    background: T.bgInput, color: T.textPrimary, border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
    fontSize: 16, fontFamily: T.fontMono,
    WebkitTouchCallout: 'default', WebkitUserSelect: 'text', userSelect: 'text', touchAction: 'auto',
  };
  return <textarea ref={inputRef} aria-label={label} value={value} readOnly={!onChange} style={style}
    onChange={onChange && (e => onChange(e.target.value))} />;
}

/** 怎么操作要看得全：面板自己的副标题只有一行，放不下会省略 */
function Hint({ children }: { children: string }) {
  const T = useTheme();
  return <p style={{ margin: '0 0 10px', color: T.textSecondary, fontSize: T.fontCaption, fontFamily: T.fontSans }}>{children}</p>;
}

export function CopySheet({ text, onClose }: { text: string; onClose: () => void }) {
  const t = useT();
  return <MobileSheetShell title={t('mobile.copyBlockedTitle')} onClose={onClose}>
    <div style={{ padding: '0 16px 8px' }}>
      <Hint>{t('mobile.copyBlockedHint')}</Hint>
      <ClipboardText label={t('mobile.copyTextAria')} value={text} />
    </div>
  </MobileSheetShell>;
}

/** @param props.error 上一次没发出去的原因；框里的文字留着，可以再点发送 */
export function PasteSheet({ value, error, onChange, onSend, onClose }: {
  value: string; error?: string; onChange: (value: string) => void; onSend: () => void; onClose: () => void;
}) {
  const t = useT();
  const T = useTheme();
  const input = useRef<HTMLTextAreaElement>(null);
  // 不用 autoFocus：它早于面板记下「打开前的焦点」，关掉时就还不回去了
  useEffect(() => { input.current!.focus(); }, []);
  const button: CSSProperties = { flex: 1, minHeight: 46, borderRadius: T.radiusSm, fontSize: T.fontBody, fontFamily: T.fontSans };
  return <MobileSheetShell title={t('mobile.pasteBlockedTitle')} onClose={onClose} closeButton={false}>
    <div style={{ padding: '0 16px 8px' }}>
      <Hint>{t('mobile.pasteBlockedHint')}</Hint>
      <ClipboardText label={t('mobile.pasteTextAria')} value={value} onChange={onChange} inputRef={input} />
      {error && <ErrorText>{error}</ErrorText>}
      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        <button type="button" onClick={onClose}
          style={{ ...button, border: `1px solid ${T.border}`, background: 'transparent', color: T.textSecondary }}>{t('common.cancel')}</button>
        <button type="button" onClick={onSend} disabled={!value} style={{
          ...button, border: 'none', fontWeight: 600, background: value ? T.accentFill : T.bgHover, color: value ? T.onAccent : T.textMuted,
        }}>{t('mobile.sendToTerminal')}</button>
      </div>
    </div>
  </MobileSheetShell>;
}
