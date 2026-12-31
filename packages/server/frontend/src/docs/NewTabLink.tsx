import type { ReactNode } from 'react';
import { nativeApp } from '../native/app';

/**
 * 在新标签页打开正在看的文档。relay 自己的页面（/?…）在 iOS 版里不给：app 会把它开在 Safari 视图里，
 * 那里没有登录票，只会看到登录页。
 */
export function NewTabLink({ url, label, children }: { url: string; label: string; children: ReactNode }) {
  if (nativeApp?.platform === 'ios' && url.startsWith('/?')) return null;
  return <a href={url} target="_blank" rel="noopener noreferrer" title={label} aria-label={label}>{children}</a>;
}
