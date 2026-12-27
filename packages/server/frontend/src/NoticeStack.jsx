import { useTheme } from './theme';
import { useT } from './i18n/react';
import { Icon } from './icons';

// 行内提示的容器：点哪条关哪条。
//
// 桌面在右下角自下往上堆，不盖住正在出字的区域。手机上那里是输入框和按键，所以从顶栏下面往下堆：
// 调用处放在顶栏后面，它自己不占高度。都不拦截鼠标 —— 容器 pointerEvents:none，只有提示本身能点，否则它会把下面的
// 终端点击吃掉。

export default function NoticeStack({ notices, onDismiss, mobile = false }) {
  const T = useTheme();
  const t = useT();
  if (!notices?.length) return null;

  return (
    <div
      style={{
        display: 'flex', flexDirection: 'column', gap: '8px', pointerEvents: 'none', zIndex: 1300,
        ...(mobile ? { position: 'relative', height: 0, top: '8px', padding: '0 14px', alignItems: 'center' }
          : { position: 'fixed', right: '14px', bottom: '14px', maxWidth: 'min(420px, 60vw)', alignItems: 'flex-end' }),
      }}
    >
      {notices.map(n => {
        const error = n.kind === 'error';
        // 常驻提示（如「有新版本」）不整块可点：它带一个动作按钮和一个 ✕，
        // 整块可点会让「我只是想读完」变成「手一抖就刷新了」
        const wholeBlockDismisses = !n.sticky;
        return (
          <div
            key={n.id}
            className={mobile ? 'hare-fade' : 'hare-slide-in-right'}
            role="status"
            onClick={wholeBlockDismisses ? () => onDismiss(n.id) : undefined}
            tabIndex={wholeBlockDismisses ? 0 : undefined}
            onKeyDown={wholeBlockDismisses ? e => {
              if (e.currentTarget === e.target && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onDismiss(n.id); }
            } : undefined}
            title={wholeBlockDismisses ? t('dashboard.noticeDismissTitle') : undefined}
            style={{
              flexShrink: 0, pointerEvents: 'auto', cursor: wholeBlockDismisses ? 'pointer' : 'default',
              display: 'flex', alignItems: 'center', gap: '10px',
              padding: '8px 12px', borderRadius: T.radiusSm,
              background: T.material, backdropFilter: 'blur(16px)',
              border: `1px solid ${error ? T.danger : T.border}`,
              color: error ? T.danger : T.textPrimary,
              fontSize: '0.8rem', fontFamily: T.fontSans, lineHeight: 1.45,
              boxShadow: T.shadow,
              wordBreak: 'break-word',
            }}
          >
            <span>{n.text}</span>
            {n.onAction && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); n.onAction(); }}
                style={{
                  flexShrink: 0, padding: '3px 10px', borderRadius: T.radiusSm,
                  border: `1px solid ${T.borderAccent}`, background: 'transparent',
                  color: T.accent, fontSize: T.fontCaption, cursor: 'pointer', fontFamily: T.fontSans,
                }}
              >{n.actionLabel || t('common.ok')}</button>
            )}
            {n.sticky && (
              <button
                type="button"
                aria-label={t('dashboard.noticeCloseAria')}
                title={t('dashboard.noticeCloseTitle')}
                onClick={(e) => { e.stopPropagation(); onDismiss(n.id); }}
                style={{
                  flexShrink: 0, background: 'none', border: 'none',
                  color: T.textMuted, cursor: 'pointer', padding: '0 2px', display: 'inline-flex',
                }}
              ><Icon name="close" size={14} /></button>
            )}
          </div>
        );
      })}
    </div>
  );
}
