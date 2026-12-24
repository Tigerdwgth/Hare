import { useEffect, useId, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { formatDateTime, formatList, formatRelativeTime } from './i18n';
import { useT, type TFunction } from './i18n/react';
import { Icon } from './icons';
import ProviderLogo from './ProviderLogo';
import { useTheme } from './theme';
import {
  providers, WEEK, MINUTE, DAY_MINUTES, untilReset, summaryWindow, level, percentText, windowName, errorText,
  type AccountQuota,
} from './account-quota';
import './account-quota.css';

type Position = 'left' | 'center' | 'right';
const POSITION_KEY = 'accountQuotaPosition';
const HIDDEN_KEY = 'accountQuotaHidden';

/** What this browser keeps out of sight: the whole bar, or single accounts. */
interface Hidden { bar: boolean; accounts: string[] }
const quotaKey = (account: AccountQuota) => JSON.stringify([account.provider, account.accountKey]);

function storedHidden(): Hidden {
  const saved = localStorage.getItem(HIDDEN_KEY);
  return saved ? JSON.parse(saved) : { bar: false, accounts: [] };
}

function storedPosition(): Position {
  const position = localStorage.getItem(POSITION_KEY);
  return position === 'left' || position === 'right' ? position : 'center';
}

function Meter({ percent }: { percent: number }) {
  return <span aria-hidden="true" className="quota-meter"><span style={{ width: percent + '%' }}/></span>;
}

const RING_RADIUS = 7.75;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

// 一圈是一天：着色的弧是不满一天的零头，中间是还剩的整天数。
function ResetRing({ resetsAt, now }: { resetsAt: number; now: number }) {
  const { days, rest } = untilReset(resetsAt, now);
  return <svg className="quota-ring" viewBox="0 0 20 20" aria-hidden="true">
    <circle className="quota-ring-track" cx="10" cy="10" r={RING_RADIUS}/>
    <circle className="quota-ring-arc" cx="10" cy="10" r={RING_RADIUS} transform="rotate(-90 10 10)"
      strokeDasharray={`${RING_LENGTH * rest / DAY_MINUTES} ${RING_LENGTH}`}/>
    <text x="10" y="10.5" textAnchor="middle" dominantBaseline="middle">{days}</text>
  </svg>;
}

function Summary({ account, now }: { account: AccountQuota; now: number }) {
  const t = useT();
  const w = summaryWindow(account.windows);
  const name = account.accountLabel, provider = t(`quota.${account.provider}`);
  const percent = w ? percentText(w.remainingPercent, t) : t('quota.unavailable');
  let description = t('quota.accountUnavailable', { provider, account: name });
  if (w) {
    description = t('quota.remaining', { provider, account: name, percent, window: windowName(w, t) });
    if (w.resetsAt !== null) description = t('quota.withReset', { text: description, reset: resetTime(w.resetsAt, now, t) });
  }
  return <span className="quota-segment" data-level={w && level(w.remainingPercent)} title={description}>
    <span className="quota-sr">{description}</span>
    <span className="quota-identity" aria-hidden="true">
      <ProviderLogo provider={account.provider} size={14}/>
      <span className="quota-short">{name.split('@')[0]}</span>
    </span>
    {w && w.minutes !== WEEK && <span className="quota-fallback" aria-hidden="true">{windowName(w, t)}</span>}
    {w ? <span className="quota-amount" aria-hidden="true">{percent}<Meter percent={w.remainingPercent}/></span>
      : <span className="quota-fallback" aria-hidden="true">{percent}</span>}
    {w && w.resetsAt !== null && <ResetRing resetsAt={w.resetsAt} now={now}/>}
  </span>;
}

function resetTime(at: number, now: number, t: TFunction) {
  const { minutes, days, rest } = untilReset(at, now);
  if (minutes === 0) return t('quota.resetDue');
  if (minutes < 60) return t('quota.resetsSoon', { minutes });
  if (days === 0) return t('quota.resets', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
  return t('quota.resetsDays', { days, hours: Math.floor(rest / 60) });
}

function creditsText(credits: NonNullable<AccountQuota['credits']>, t: TFunction) {
  if (credits.unlimited) return t('quota.unlimited');
  if (credits.balance !== null) return t('quota.creditBalance', { balance: credits.balance });
  return t(credits.hasCredits ? 'quota.creditsAvailable' : 'quota.noCredits');
}

function AccountDetails({ account, now, hidden, onToggle }: {
  account: AccountQuota; now: number; hidden: boolean; onToggle: () => void;
}) {
  const t = useT();
  const label = t(hidden ? 'quota.showAccount' : 'quota.hideAccount', { account: account.accountLabel });
  const toggle = <button type="button" className="quota-toggle" onClick={onToggle} aria-label={label} title={label}>
    <Icon name={hidden ? 'eye-off' : 'eye'} size={14}/>
  </button>;
  if (hidden) return <article className="quota-account" data-hidden="true">
    <div className="quota-account-heading"><h4>{account.accountLabel}</h4>{toggle}</div>
  </article>;
  const provider = t(`quota.${account.provider}`);
  const stale = now - account.fetchedAt > 15 * MINUTE;
  return <article className="quota-account">
    <div className="quota-account-heading"><h4>{account.accountLabel}</h4>
      {account.plan && <span className="quota-plan">{account.plan}</span>}
      {toggle}
    </div>
    <div className="quota-machines" title={t('quota.machines', { names: formatList(account.machines) })}>
      <Icon name="monitor" size={13}/><span className="quota-sr">{t('quota.machines', { names: formatList(account.machines) })}</span>
      <span aria-hidden="true">{account.machines.join(' · ')}</span>
    </div>
    <ul className="quota-windows">{account.windows.map(w => <li key={w.id} className="quota-window" data-level={level(w.remainingPercent)}>
      <span className="quota-window-name">{windowName(w, t)}</span>
      <strong className="quota-number">{percentText(w.remainingPercent, t)}</strong>
      <Meter percent={w.remainingPercent}/>
      {w.resetsAt === null ? <span className="quota-reset">{t(account.provider === 'agy' ? 'quota.notStarted' : 'quota.noReset')}</span>
        : <time className="quota-reset" dateTime={new Date(w.resetsAt).toISOString()} title={formatDateTime(w.resetsAt)}>{resetTime(w.resetsAt, now, t)}</time>}
    </li>)}</ul>
    {account.credits && <div className="quota-credits">{creditsText(account.credits, t)}</div>}
    <div className="quota-updated">
      <time title={formatDateTime(account.fetchedAt)} dateTime={new Date(account.fetchedAt).toISOString()}>
        {t('quota.updated', { time: formatRelativeTime(account.fetchedAt, { now }) })}
      </time>
      {stale && <span className="quota-stale"><Icon name="warning" size={12}/>{t('quota.stale')}</span>}
    </div>
    {account.errors.map(error => <p className="quota-error" key={error.machineId}>
      <Icon name="warning" size={14}/><span>{errorText(error, provider, t)}
        {error.retryAt !== undefined && ' ' + t('quota.retryAt', { time: formatDateTime(error.retryAt) })}</span>
    </p>)}
  </article>;
}

function QuotaPanel({ accounts, onRefresh, connected, refreshing, id, now, hidden, onHide }: Props & {
  id: string; now: number; hidden: Hidden; onHide: (next: Hidden) => void;
}) {
  const t = useT();
  return <section className="quota-panel" aria-label={t('quota.title')} id={id}>
    <header><h2>{t('quota.title')}</h2>
      <button type="button" disabled={!connected} aria-busy={refreshing} onClick={() => onRefresh(true)}>
        <Icon name="refresh" size={14}/>{t(refreshing ? 'quota.refreshing' : 'common.refresh')}
      </button>
      <button type="button" onClick={() => onHide({ ...hidden, bar: !hidden.bar })}>
        <Icon name={hidden.bar ? 'eye' : 'eye-off'} size={14}/>{t(hidden.bar ? 'quota.showBar' : 'quota.hideBar')}
      </button>
    </header>
    <div className="quota-body">{providers.map(provider => {
      const group = accounts.filter(account => account.provider === provider);
      return group.length > 0 && <section key={provider} className="quota-group">
        <h3><ProviderLogo provider={provider} size={15}/>{t(`quota.${provider}`)}</h3>
        {group.map(account => {
          const key = quotaKey(account), off = hidden.accounts.includes(key);
          return <AccountDetails key={key} account={account} now={now} hidden={off} onToggle={() => onHide({
            ...hidden, accounts: off ? hidden.accounts.filter(k => k !== key) : [...hidden.accounts, key],
          })}/>;
        })}
      </section>;
    })}</div>
  </section>;
}

function Summaries({ accounts, now }: { accounts: AccountQuota[]; now: number }) {
  const scroller = useRef<HTMLSpanElement>(null);
  const [more, setMore] = useState({ before: false, after: false });
  function measure() {
    const el = scroller.current!;
    const before = el.scrollLeft > 1, after = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setMore(m => m.before === before && m.after === after ? m : { before, after });
  }
  useEffect(() => {
    const el = scroller.current!;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    // The scrollbar is hidden, so a vertical wheel scrolls the strip sideways.
    const wheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => { observer.disconnect(); el.removeEventListener('wheel', wheel); };
  }, [accounts.length]);
  return <span className="quota-scroll" ref={scroller} onScroll={measure} data-more-before={more.before} data-more-after={more.after}>
    {accounts.map(a => <Summary key={quotaKey(a)} account={a} now={now}/>)}
  </span>;
}

export interface Props {
  accounts: AccountQuota[];
  connected: boolean;
  refreshing: boolean;
  onRefresh: (force?: boolean) => void;
  mobile?: boolean;
}

export default function FloatingQuota({ accounts, connected, refreshing, onRefresh, mobile = false }: Props) {
  const T = useTheme(), t = useT();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE);
    return () => window.clearInterval(timer);
  }, []);
  const [position, setPosition] = useState(storedPosition);
  const [hidden, setHidden] = useState(storedHidden);
  function hide(next: Hidden) {
    setHidden(next);
    localStorage.setItem(HIDDEN_KEY, JSON.stringify(next));
  }
  const shown = hidden.bar ? [] : accounts.filter(account => !hidden.accounts.includes(quotaKey(account)));
  const wrapper = useRef<HTMLDivElement>(null), strip = useRef<HTMLButtonElement>(null);
  const [dragStart, setDragStart] = useState<number | null>(null);
  const dragged = useRef(false);
  useEffect(() => {
    if (!open) return;
    function outside(e: globalThis.PointerEvent) {
      if (!wrapper.current!.contains(e.target as Node)) setOpen(false);
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        strip.current!.focus();
      }
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);

  function startDrag(e: PointerEvent<HTMLButtonElement>) {
    dragged.current = false;
    if (mobile || e.button !== 0 || e.pointerType === 'touch') return;
    setDragStart(e.clientX);
  }
  useEffect(() => {
    if (dragStart === null) return;
    const cancel = () => setDragStart(null);
    const finish = (e: globalThis.PointerEvent) => {
      cancel();
      if (Math.abs(e.clientX - dragStart) < 6) return;
      dragged.current = true;
      const area = wrapper.current!.getBoundingClientRect(), fraction = (e.clientX - area.left) / area.width;
      const next = fraction < 1/3 ? 'left' : fraction > 2/3 ? 'right' : 'center';
      setPosition(next);
      localStorage.setItem(POSITION_KEY, next);
    };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', cancel);
    return () => {
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', cancel);
    };
  }, [dragStart]);
  const colors = {
    '--quota-normal': T.success, '--quota-warning': T.warning, '--quota-surface': T.material,
    '--quota-border': T.borderHover, '--quota-shadow': T.shadow,
  } as CSSProperties;
  return <div className="account-quota" data-position={mobile ? 'center' : position} data-mobile={mobile} style={colors} ref={wrapper}>
    <button ref={strip} className="quota-strip" type="button" data-hidden={shown.length === 0}
      title={shown.length > 0 ? undefined : t('quota.title')} aria-expanded={open} aria-controls={open ? panelId : undefined}
      onPointerDown={startDrag}
      onClick={e => {
        if (e.detail !== 0 && dragged.current) return;
        if (!open) onRefresh();
        setOpen(!open);
      }}>
      <span className="quota-sr">{t('quota.title')}</span>
      {shown.length > 0 ? <>
        <Summaries accounts={shown} now={now}/>
        <span className="quota-chevron"><Icon name={open ? 'chevron-up' : 'chevron-down'} size={14}/></span>
      </> : <Icon name="chart" size={14}/>}
    </button>
    {open && <QuotaPanel accounts={accounts} connected={connected} refreshing={refreshing} onRefresh={onRefresh} id={panelId} now={now} hidden={hidden} onHide={hide}/>}
  </div>;
}
