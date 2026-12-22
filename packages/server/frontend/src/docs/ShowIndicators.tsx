import { useT } from '../i18n/react';
import { Icon } from '../icons';
import type { ReactNode } from 'react';
import { SessionShow, ShowStoreContext, usePendingShow, useShow, type ShowSession, type useSessionShow } from './useSessionShow';
import './session-show.css';

export function SessionShowProvider({ value, children }: { value: ReturnType<typeof useSessionShow>; children: ReactNode }) {
  return <SessionShow.Provider value={value}><ShowStoreContext.Provider value={value.store}>{children}</ShowStoreContext.Provider></SessionShow.Provider>;
}
export function ShowBadge({ session }: {session: ShowSession}) {
  const t = useT();
  const item = usePendingShow(session)?.item;
  return item && <span className="show-badge" data-show-badge title={t('docs.showPending', {title:item.title})}
    aria-label={t('docs.showPending', {title:item.title})}><Icon name="board" size={14} /></span>;
}
export function ShowBanner({ current }: {current: ShowSession | null}) {
  const show = useShow()!, t = useT();
  const banner = show.banner;
  const visible = !!banner && !!current && current.machineId === banner.machineId && current.sessionId === banner.sessionId;
  return visible && <div role="status" className="show-banner" data-show-banner>
    <Icon name="board" /><strong>{t('docs.showBanner', {title:banner.item.title})}</strong>
    <button onClick={() => show.navigate(banner, banner)}>{t('docs.showOpen')}</button>
    <button aria-label={t('common.close')} onClick={() => {
      show.acknowledge(banner, banner.presentationId, false);
      show.setBanner(null);
    }}><Icon name="close" /></button>
  </div>;
}
