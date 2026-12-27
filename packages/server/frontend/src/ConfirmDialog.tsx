import { useId } from 'react';
import { useT } from './i18n/react';
import { useTheme } from './theme';
import { useDialogFocus } from './useDialogFocus';
import { OVERLAY } from './layers';

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
}

/**
 * 应用内确认框，替代 window.confirm（原生框会卡住整个页面、样式和主题都跟不上，手机上还常被浏览器拦掉）。
 * 组件里用 useConfirm() 打开它。焦点进来先落在「取消」上：误按回车不会把进程杀了；Esc、点遮罩都算取消，关掉后焦点回到原处。
 */
export default function ConfirmDialog({ title, message, confirmLabel, onConfirm, onClose }: ConfirmRequest & { onClose: () => void }) {
  const ref = useDialogFocus(onClose);
  const T = useTheme();
  const t = useT();
  const id = useId();
  const button = { flex: 1, minHeight: T.dialogButton, padding: '4px 8px', borderRadius: T.radiusSm, cursor: 'pointer', fontSize: T.fontBody, fontFamily: 'inherit' };
  return <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-message`}
    className="hare-fade" onClick={onClose} style={{
      ...OVERLAY, background: T.scrim, display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1100, padding: 16,
    }}>
    <div className="hare-pop" onClick={e => e.stopPropagation()} style={{
      background: T.material, backdropFilter: 'blur(16px)', border: `1px solid ${T.border}`, borderRadius: T.radiusLg,
      padding: '1.25rem', width: '100%', maxWidth: 400, boxShadow: T.shadow,
    }}>
      <h3 id={`${id}-title`} style={{ margin: '0 0 0.6rem', color: T.textPrimary, fontSize: T.fontTitle }}>{title}</h3>
      <p id={`${id}-message`} style={{ margin: '0 0 1.1rem', color: T.textSecondary, fontSize: T.fontBody, lineHeight: 1.5, overflowWrap: 'anywhere', whiteSpace: 'pre-line' }}>{message}</p>
      <div style={{ display: 'flex', gap: '0.5rem' }}>
        <button type="button" onClick={onClose} style={{ ...button, background: T.bgHover, color: T.textPrimary, border: `1px solid ${T.border}` }}>
          {t('common.cancel')}
        </button>
        <button type="button" onClick={() => { onClose(); onConfirm(); }} style={{ ...button, background: T.danger, color: T.bgPanel, border: 'none', fontWeight: 600 }}>
          {confirmLabel}
        </button>
      </div>
    </div>
  </div>;
}
