// 终端上方一行横幅的样子（ReconnectBanner、SessionEndedBanner）
import type { CSSProperties } from 'react';
import type { useTheme } from './theme';

export const barStyle = (T: ReturnType<typeof useTheme>): CSSProperties => ({
  flexShrink: 0, background: T.bgCard, color: T.textPrimary, borderBottom: `1px solid ${T.border}`,
  display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '7px 12px', fontSize: T.fontCaption,
});
export const actionStyle = (T: ReturnType<typeof useTheme>): CSSProperties => ({
  marginLeft: 'auto', background: T.accentDim, color: T.accent, border: `1px solid ${T.borderAccent}`,
  borderRadius: T.radiusSm, padding: '2px 10px', font: 'inherit', fontWeight: 600, cursor: 'pointer',
});
export const dotStyle = (T: ReturnType<typeof useTheme>): CSSProperties => ({ background: T.textMuted, width: 8, height: 8, borderRadius: '50%' });
