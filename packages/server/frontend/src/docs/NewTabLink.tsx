import type { ReactNode } from 'react';
import { nativeApp } from '../native/app';

/**
 * 这个地址在 iOS 版里不给打开：它是 relay 自己的页面，app 会把它开在 Safari 视图里，那里没有登录票，只会看到登录页。
 * /preview/ 下的看板不算，它的凭据在地址里。
 */
export function opensSignedOut(address: string): boolean {
  const url = new URL(address, location.origin);
  return nativeApp?.platform === 'ios' && url.origin === location.origin && !url.pathname.startsWith('/preview/');
}

/** 在新标签页打开正在看的文档。 */
export function NewTabLink({ url, label, children }: { url: string; label: string; children: ReactNode }) {
  if (opensSignedOut(url)) return null;
  return <a href={url} target="_blank" rel="noopener noreferrer" title={label} aria-label={label}>{children}</a>;
}
