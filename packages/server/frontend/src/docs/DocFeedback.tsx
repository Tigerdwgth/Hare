import type { ReactNode } from 'react';
import { useT } from '../i18n/react';
import './folder-document.css';

/** 正在读：正文上沿一条细线。旧内容照样看得见；很快就回来的不显示（样式里的延迟）。 */
export function DocProgress({ busy }: { busy: boolean }) {
  return busy ? <div className="doc-progress" role="progressbar" aria-busy="true" /> : null;
}

export function DocError({ children, compact, onRetry }: { children: ReactNode; compact?: boolean; onRetry: () => void }) {
  const t = useT();
  return <div className="doc-error" data-compact={compact}>
    <span role="alert">{children}</span>
    <button type="button" onClick={onRetry}>{t('common.retry')}</button>
  </div>;
}
