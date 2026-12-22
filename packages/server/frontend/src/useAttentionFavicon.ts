import { useEffect } from 'react';

/** 和 favicon.svg 同一只兔子，右上角多一个圆点（public/favicon-alert.svg） */
const ALERT_ICON = 'favicon-alert.svg';

/**
 * 有会话在等你（需要你处理）时，标签页图标换成带圆点的那张；没有了换回原样。桌面版与手机版共用。
 * index.html / mobile.html 里两个 rel=icon（.ico 与 .svg）都换：浏览器挑哪个都能看到圆点。
 * 圆点图与原图在同一目录，按原链接解析地址，部署在子路径下也对。
 */
export function useAttentionFavicon(on: boolean): void {
  useEffect(() => {
    if (!on) return undefined;
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];
    const saved = links.map(link => ({ link, href: link.getAttribute('href'), type: link.getAttribute('type') }));
    for (const link of links) {
      link.href = new URL(ALERT_ICON, link.href).href;
      link.type = 'image/svg+xml';
    }
    return () => {
      for (const { link, href, type } of saved) {
        if (href === null) link.removeAttribute('href');
        else link.setAttribute('href', href);
        if (type === null) link.removeAttribute('type');
        else link.setAttribute('type', type);
      }
    };
  }, [on]);
}
