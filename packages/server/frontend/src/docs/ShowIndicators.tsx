import { useEffect } from 'react';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import { useShow, type ShowSession } from './useSessionShow';
import './session-show.css';

export function ShowBadge({ session }: {session: ShowSession}) {
  const show = useShow(), t = useT();
  const item = show?.pending(session)?.item;
  return item && <span className="show-badge" data-show-badge title={t('docs.showPending', {title:item.title})}
    aria-label={t('docs.showPending', {title:item.title})}><Icon name="board" size={14} /></span>;
}
export function ShowBanner({ current }: {current: ShowSession | null}) {
  const show = useShow()!, t = useT();
  const banner = show.banner, acknowledge = show.acknowledge;
  const visible = !!banner && !!current && current.machineId === banner.machineId && current.sessionId === banner.sessionId;
  useEffect(() => {
    if (visible && banner.presentationId) acknowledge(banner, banner.presentationId, false);
  }, [visible, banner, acknowledge]);
  return visible && <div role="status" className="show-banner" data-show-banner>
    <Icon name="board" /><strong>{t('docs.showBanner', {title:banner.item.title})}</strong>
    <button onClick={() => show.navigate(banner, banner)}>{t('docs.showOpen')}</button>
    <button aria-label={t('common.close')} onClick={() => show.setBanner(null)}><Icon name="close" /></button>
  </div>;
}
