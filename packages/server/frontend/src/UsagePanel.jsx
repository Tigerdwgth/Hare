import { useEffect, useState } from 'react';
import { useTheme } from './theme';
import ErrorText from './ErrorText';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';
import { shortMachineId } from './machine-name';
import { UsageTrend, usageColor } from './UsageTrend';
import { Icon } from './icons';
import './UsagePanel.css';

const HARNESSES = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };
const DIMENSIONS = { machine: 'usage.byMachine', user: 'usage.byUser', harness: 'usage.byHarness', model: 'usage.byModel' };
export function localDaysAgo(days) {
  const d = new Date(); d.setDate(d.getDate() - days + 1);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
const cost = n => `USD ${(n ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tokens = n => `${((n ?? 0) / 1e9).toFixed(2)}B tokens`;

/** @param {{ token: string, isAdmin: boolean, selfUsername: string, onlineMachines?: {machineId: string}[] }} props */
export default function UsagePanel({ token, isAdmin, selfUsername, onlineMachines = [] }) {
  const T = useTheme(), t = useT();
  const [range, setRange] = useState('30');
  const [customSince, setCustomSince] = useState(localDaysAgo(30));
  const [customUntil, setCustomUntil] = useState(localDaysAgo(1));
  const [scopeAll, setScopeAll] = useState(true);
  const [groupBy, setGroupBy] = useState('machine');
  const [selected, setSelected] = useState([]);
  const [expanded, setExpanded] = useState(null);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const days = range === 'custom' || range === 'all' ? null : range;
  const since = range === 'custom' ? customSince : '';
  const until = range === 'custom' ? customUntil : '';
  const invalidDates = range === 'custom' && (!since || !until || since > until);
  useEffect(() => {
    let cancelled = false;
    // 上一次的结果留着、变淡，等新的到了再换：一清空，机器的勾选框也跟着没了，没法接着勾下一台
    setError(null); setLoading(!invalidDates);
    if (invalidDates) { setData(null); return; }
    async function load() {
      try {
        const qs = new URLSearchParams({ groupBy });
        if (days) qs.set('days', days);
        if (since) qs.set('since', since);
        if (until) qs.set('until', until);
        for (const id of selected) qs.append('machineId', id);
        if (isAdmin && !scopeAll) qs.set('username', selfUsername);
        const res = await fetch(`/api/usage/summary?${qs}`, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) throw new Error(describeServerMessage(await res.json(), `HTTP ${res.status}`));
        const result = await res.json();
        if (!cancelled) setData({ ...result, groupBy, days });
      } catch (e) { if (!cancelled) { setData(null); setError(e.message); } }
      finally { if (!cancelled) setLoading(false); }
    }
    load();
    return () => { cancelled = true; };
  }, [token, days, since, until, invalidDates, groupBy, selected, isAdmin, scopeAll, selfUsername, revision]);
  const machineName = id => shortMachineId(id);
  const label = key => data.groupBy === 'machine' ? machineName(key) : data.groupBy === 'harness' ? HARNESSES[key] : key;
  const online = id => onlineMachines.some(m => m.machineId === id);
  const status = id => <span className="usage-status" title={t(online(id) ? 'usage.online' : 'usage.offline')}>
    <i style={{ background: online(id) ? T.success : T.textMuted }} />{t(online(id) ? 'usage.online' : 'usage.offline')}</span>;
  function breakdown(title, rows, name) {
    return <section><h3>{title}</h3>{rows.map(r => <div className="usage-breakdown" key={name(r)}><span>{name(r)}</span><span>{cost(r.costUSD)}<small>{tokens(r.totalTokens)}</small></span></div>)}</section>;
  }
  return <div className="usage-panel" style={{ '--usage-card': T.bgCard, '--usage-border': T.border, '--usage-muted': T.textSecondary, '--usage-hover': T.bgHover, '--usage-accent': T.accent, background: T.bgBase, color: T.textPrimary, fontFamily: T.fontSans }}>
    <header><div><h2>{t('dashboard.viewUsage')}</h2><p>{t('usage.subtitle')}</p></div><button onClick={() => setRevision(v => v+1)}>{t('usage.refresh')}</button></header>
    <div className="usage-toolbar">
      <div className="usage-switch" role="group" aria-label={t('usage.grouping')}>{Object.entries(DIMENSIONS).map(([key, text]) => <button key={key} aria-pressed={groupBy === key} onClick={() => { setGroupBy(key); setExpanded(null); }}>{t(text)}</button>)}</div>
      <div className="usage-switch" role="group" aria-label={t('usage.range')}>{[['1','usage.today'],['7','usage.last7Days'],['30','usage.last30Days'],['all','usage.allTime'],['custom','usage.custom']].map(([key,text]) => <button key={key} aria-pressed={range === key} onClick={() => setRange(key)}>{t(text)}</button>)}</div>
      {range === 'custom' && <div className="usage-custom"><label>{t('usage.since')}<input type="date" value={customSince} onChange={e => setCustomSince(e.target.value)} /></label><label>{t('usage.until')}<input type="date" value={customUntil} onChange={e => setCustomUntil(e.target.value)} /></label></div>}
      <div className="usage-filterline"><details className="usage-filter"><summary>{t('usage.machines')} · {selected.length ? t('usage.selectedMachines', { count: selected.length }) : t('usage.allMachines')}</summary>
        <button onClick={() => setSelected([])}>{t('usage.allMachines')}</button>
        {data && data.availableMachines.map(({ machineId }) => <label key={machineId} title={machineId}><input type="checkbox" checked={selected.includes(machineId)} onChange={e => setSelected(ids => e.target.checked ? [...ids,machineId] : ids.filter(id => id !== machineId))} />{machineName(machineId)}</label>)}
      </details>{isAdmin && <button title={t(scopeAll ? 'usage.scopeAllTitle' : 'usage.scopeSelfTitle')} aria-pressed={scopeAll} onClick={() => { setScopeAll(v => !v); setSelected([]); }}>{t(scopeAll ? 'usage.scopeAll' : 'usage.scopeSelf')}</button>}</div>
    </div>
    {invalidDates && <ErrorText>{t('usage.invalidDates')}</ErrorText>}
    {error && <ErrorText>{t('usage.loadFailed', { error })}</ErrorText>}
    {loading && !data && <p role="status">{t('common.loading')}</p>}
    {data && <div className="usage-results" aria-busy={loading}>
      <div className="usage-overview">
        {[[t('usage.totalCost'), cost(data.totals.costUSD), data.days && data.until ? (data.since === data.until ? data.until : `${data.since} – ${data.until}`) : t('usage.selectedRange')], [t('usage.totalTokens'), tokens(data.totals.totalTokens), t('usage.tokenBreakdown', { output: tokens(data.totals.outputTokens), cacheRead: tokens(data.totals.cacheReadTokens) })],
          [t('usage.topMachine'), data.byMachine.length ? machineName(data.byMachine[0].machineId) : '—', data.byMachine.length ? cost(data.byMachine[0].costUSD) : '—'],
          [t('usage.topHarness'), data.byAgent.length ? HARNESSES[data.byAgent[0].agent] : '—', data.byAgent.length ? cost(data.byAgent[0].costUSD) : '—']].map(([title,value,sub]) => <article key={title}><h3>{title}</h3><strong>{value}</strong><small>{sub}</small></article>)}
      </div>
      {!data.groups.length ? <p className="usage-empty">{t.rich('usage.empty', { command: <code>hare --usage-report</code> })}</p> : <>
        <section className="usage-chart"><h3>{t('usage.daily')}</h3><UsageTrend rows={data.trend} keys={data.groups.map(r => r.key)} label={label} since={data.since} until={data.until} /></section>
        <h3>{t(DIMENSIONS[data.groupBy])}</h3>
        <div className="usage-rows">{data.groups.map((row, index) => {
          const share = data.totals.costUSD > 0 ? row.costUSD / data.totals.costUSD * 100 : 0;
          const isMachine = data.groupBy === 'machine';
          const isOpen = expanded === row.key;
          return <article className="usage-row" key={row.key}>
            <div className="usage-row-main">
              <div className="usage-row-name">{isMachine ? <button className="usage-expand" aria-expanded={isOpen} onClick={() => setExpanded(isOpen ? null : row.key)} title={row.key}><Icon name={isOpen ? 'chevron-down' : 'chevron-right'} size={14} /> {label(row.key)}</button> : <strong title={row.key}>{label(row.key)}</strong>}{isMachine && status(row.key)}</div>
              <strong>{cost(row.costUSD)}</strong><span className="usage-tokens">{tokens(row.totalTokens)}</span>
              <div className="usage-share"><div><i style={{ width: `${share}%`, background: usageColor(index) }} /></div><span>{share.toFixed(1)}%</span></div>
            </div>
            {isMachine && isOpen && <div className="usage-detail">
              <div className="usage-splits">{breakdown(t('usage.byHarness'), data.machineHarnesses.filter(r => r.machine_id === row.key), r => HARNESSES[r.agent])}{breakdown(t('usage.byModel'), data.machineModels.filter(r => r.machine_id === row.key), r => r.model)}</div>
              <h3>{t('usage.daily')}</h3><UsageTrend rows={data.machineDates.filter(r => r.machine_id === row.key).map(r => ({ ...r, key: r.agent }))} keys={data.machineHarnesses.filter(r => r.machine_id === row.key).map(r => r.agent)} label={key => HARNESSES[key]} since={data.since} until={data.until} />
            </div>}
          </article>;
        })}</div>
      </>}
    </div>}
  </div>;
}
