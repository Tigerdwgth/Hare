import { useEffect, useRef, useState } from 'react';
import { useTheme } from './theme';
import { useT } from './i18n/react';
export type TrendRow = { date: string; key: string; costUSD: number };
// Okabe–Ito palette. Numbered legend and segment labels also identify each series.
const COLORS = ['#0072b2', '#e69f00', '#009e73', '#cc79a7', '#56b4e9', '#d55e00', '#8b8497'];
export const usageColor = (index: number) => COLORS[index % COLORS.length];
export function UsageTrend({ rows, keys, label, since, until }: {
  rows: TrendRow[]; keys: string[]; label: (key: string) => string; since: string; until: string;
}) {
  const T = useTheme();
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  useEffect(() => {
    const observer = new ResizeObserver(entries => {
      const measured = entries[0].contentRect.width;
      if (measured > 0) setWidth(measured);
    });
    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  if (!rows.length) return null;
  const start = since || rows[0].date;
  const end = until || rows[rows.length - 1].date;
  const dates: string[] = [];
  const cursor = new Date(`${start}T12:00:00`);
  while (true) {
    const date = `${cursor.getFullYear()}-${String(cursor.getMonth()+1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
    if (date > end) break;
    dates.push(date); cursor.setDate(cursor.getDate()+1);
  }
  const values = new Map<string, Map<string, number>>();
  for (const row of rows) {
    if (!values.has(row.date)) values.set(row.date, new Map());
    values.get(row.date)!.set(row.key, row.costUSD);
  }
  const max = Math.max(0, ...dates.map(date => [...(values.get(date)?.values() ?? [])].reduce((sum, n) => sum+n, 0)));
  const height = 200, plot = 140, step = (width - 70) / dates.length;
  return <div className="usage-trend" ref={ref}>
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={t('usage.daily')}>
      <text x="0" y="14" fill={T.textSecondary} fontSize="12">USD {max.toFixed(2)}</text>
      <line x1="54" x2={width-10} y1="164" y2="164" stroke={T.border} />
      {dates.map((date, i) => {
        let bottom = 164;
        return <g key={date}>{keys.map((key, j) => {
          const value = values.get(date)?.get(key) ?? 0;
          const h = max > 0 ? value / max * plot : 0;
          bottom -= h;
          return <rect key={key} x={56+i*step} y={bottom} width={Math.max(1, step*.72)} height={h} fill={usageColor(j)} stroke={T.bgCard} strokeWidth=".5" tabIndex={value > 0 ? 0 : undefined} aria-label={`${date} · ${label(key)} · USD ${value.toFixed(2)}`}>
            <title>{`${date} · ${j+1}. ${label(key)} · USD ${value.toFixed(2)}`}</title>
          </rect>;
        })}{(i === 0 || i === dates.length-1 || (dates.length > 5 && i === Math.floor(dates.length/2))) &&
          <text x={56+i*step} y="186" textAnchor={i === dates.length-1 ? 'end' : 'start'} fill={T.textSecondary} fontSize="12">{date.slice(5)}</text>}
        </g>;
      })}
    </svg>
    <div className="usage-legend">{keys.map((key, i) => <span key={key}><i style={{ background: usageColor(i) }} />{i+1}. {label(key)}</span>)}</div>
  </div>;
}
