import { useT } from './i18n/react';
import type { PendingInputState } from './pending-input';
import { useTheme } from './theme';

/** 断线期间敲的字在等连接（pending-input.ts）：盖在终端左上角，不改终端高度。 */
export default function PendingInputNotice({ state, count }: { state: PendingInputState; count: number }) {
  const t = useT();
  const T = useTheme();
  if (state === 'empty') return null;
  const full = state === 'full';
  return <div role={full ? 'alert' : 'status'} className="pending-input-notice" style={{
    position: 'absolute', top: 8, left: 8, zIndex: 21, maxWidth: '80%', pointerEvents: 'none',
    background: T.termPanel, color: full ? T.termDanger : T.termText, border: `1px solid ${T.termBorder}`,
    borderRadius: T.radiusSm, padding: '4px 10px', fontSize: T.fontCaption, fontFamily: T.fontSans,
  }}>{full ? t('terminal.pendingInputFull') : t('terminal.pendingInput', { count })}</div>;
}
