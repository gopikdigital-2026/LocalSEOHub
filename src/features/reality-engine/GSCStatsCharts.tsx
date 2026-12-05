import { useState } from 'react';
import { MousePointerClick, Eye, Percent, ListOrdered } from 'lucide-react';
import {
  type GSCDailyPoint, type GSCTopEntry, type GSCTotals,
  formatGSCCount, formatGSCCtr, formatGSCDate, formatGSCPosition, gscRangeDays,
} from './gscStats';

type Lang = 'es' | 'en';

const COPY = {
  es: {
    clicks: 'Clics orgánicos', impressions: 'Impresiones', ctr: 'CTR medio', position: 'Posición media',
    clicksHint: 'Veces que alguien hizo clic en tu web desde Google.',
    impressionsHint: 'Veces que tu web apareció en resultados de Google.',
    ctrHint: 'Clics divididos entre impresiones del periodo.',
    positionHint: 'Puesto medio en Google, ponderado por impresiones.',
    chartTitle: 'Evolución diaria',
    chartScales: 'Cada serie usa su propia escala.',
    max: 'máx.',
    noActivity: 'sin actividad registrada en Google',
    day: (date: string, c: string, i: string) => `${date}: ${c} clics · ${i} impresiones`,
    queries: 'Principales consultas', pages: 'Principales páginas',
    query: 'Consulta', page: 'Página', clicksCol: 'Clics', impr: 'Impr.', pos: 'Posición',
    noQueries: 'Google no ha devuelto consultas para este periodo. Las búsquedas muy poco frecuentes se ocultan por privacidad.',
    noPages: 'Google no ha devuelto páginas para este periodo.',
  },
  en: {
    clicks: 'Organic clicks', impressions: 'Impressions', ctr: 'Average CTR', position: 'Average position',
    clicksHint: 'Times someone clicked through to your website from Google.',
    impressionsHint: 'Times your website appeared in Google results.',
    ctrHint: 'Clicks divided by impressions for the period.',
    positionHint: 'Average rank on Google, weighted by impressions.',
    chartTitle: 'Daily trend',
    chartScales: 'Each series uses its own scale.',
    max: 'max',
    noActivity: 'no activity recorded by Google',
    day: (date: string, c: string, i: string) => `${date}: ${c} clicks · ${i} impressions`,
    queries: 'Top queries', pages: 'Top pages',
    query: 'Query', page: 'Page', clicksCol: 'Clicks', impr: 'Impr.', pos: 'Position',
    noQueries: 'Google returned no queries for this period. Very rare searches are hidden for privacy.',
    noPages: 'Google returned no pages for this period.',
  },
};

export function GSCKpis({ totals, lang }: { totals: GSCTotals; lang: Lang }) {
  const t = COPY[lang];
  const items = [
    { label: t.clicks, value: formatGSCCount(totals.clicks, lang), hint: t.clicksHint, Icon: MousePointerClick, tone: 'text-v2-primary-600 bg-v2-primary-50' },
    { label: t.impressions, value: formatGSCCount(totals.impressions, lang), hint: t.impressionsHint, Icon: Eye, tone: 'text-v2-secondary-600 bg-v2-secondary-50' },
    { label: t.ctr, value: formatGSCCtr(totals.ctr, lang), hint: t.ctrHint, Icon: Percent, tone: 'text-v2-accent-700 bg-v2-accent-50' },
    { label: t.position, value: formatGSCPosition(totals.position, lang), hint: t.positionHint, Icon: ListOrdered, tone: 'text-v2-warning-700 bg-v2-warning-50' },
  ];
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      {items.map(({ label, value, hint, Icon, tone }) => (
        <div key={label} className="rounded-v2-xl border border-v2-border bg-white p-4 transition-shadow hover:shadow-v2-sm" title={hint}>
          <div className="flex items-center gap-2">
            <span className={`w-7 h-7 rounded-v2-md flex items-center justify-center shrink-0 ${tone}`}><Icon size={14} /></span>
            <span className="text-[11px] font-medium text-v2-text-secondary leading-tight">{label}</span>
          </div>
          <p className="mt-3 text-v2-2xl font-bold text-v2-text-primary tabular-nums tracking-tight" data-testid={`kpi-${label}`}>{value}</p>
          <p className="mt-1 text-[11px] text-v2-text-tertiary leading-snug hidden sm:block">{hint}</p>
        </div>
      ))}
    </div>
  );
}

export function GSCDailyChart({ daily, rangeStart, rangeEnd, lang }: {
  daily: GSCDailyPoint[];
  rangeStart: string;
  rangeEnd: string;
  lang: Lang;
}) {
  const t = COPY[lang];
  const [active, setActive] = useState<number | null>(null);
  const days = gscRangeDays(rangeStart, rangeEnd);
  const byDate = new Map(daily.map((d) => [d.date, d]));
  const points = days.map((date) => byDate.get(date) ?? null);
  const maxImpressions = Math.max(1, ...daily.map((d) => d.impressions));
  const maxClicks = Math.max(1, ...daily.map((d) => d.clicks));
  const n = days.length;
  const clickY = (c: number) => 96 - (c / maxClicks) * 90;

  const segments: string[] = [];
  let current: string[] = [];
  points.forEach((p, i) => {
    if (p) current.push(`${i + 0.5},${clickY(p.clicks)}`);
    else if (current.length) { segments.push(current.join(' ')); current = []; }
  });
  if (current.length) segments.push(current.join(' '));

  const activePoint = active !== null ? points[active] : null;
  const caption = active === null ? null
    : activePoint ? t.day(formatGSCDate(days[active], lang), formatGSCCount(activePoint.clicks, lang), formatGSCCount(activePoint.impressions, lang))
    : `${formatGSCDate(days[active], lang)}: ${t.noActivity}`;

  return (
    <div className="rounded-v2-xl border border-v2-border bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h3 className="text-v2-sm font-semibold text-v2-text-primary">{t.chartTitle}</h3>
        <div className="flex items-center gap-3 text-[11px] text-v2-text-secondary">
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-v2-secondary-300" />{t.impressions} ({t.max} {formatGSCCount(maxImpressions, lang)})</span>
          <span className="flex items-center gap-1.5"><span className="w-3 h-0.5 rounded-full bg-v2-primary-600" />{t.clicks} ({t.max} {formatGSCCount(maxClicks, lang)})</span>
        </div>
      </div>
      <p className="text-[11px] text-v2-text-secondary min-h-[1rem] mb-2 tabular-nums" aria-live="polite">{caption ?? t.chartScales}</p>
      <div className="relative h-40 sm:h-48" onMouseLeave={() => setActive(null)}>
        <div className="absolute inset-0 flex items-end gap-px sm:gap-0.5">
          {points.map((p, i) => (
            <button
              type="button"
              key={days[i]}
              onMouseEnter={() => setActive(i)}
              onFocus={() => setActive(i)}
              onClick={() => setActive(i)}
              className="flex-1 h-full flex items-end focus:outline-none group"
              aria-label={p ? t.day(formatGSCDate(days[i], lang), formatGSCCount(p.clicks, lang), formatGSCCount(p.impressions, lang)) : `${formatGSCDate(days[i], lang)}: ${t.noActivity}`}
            >
              <span
                className={`w-full rounded-t-[3px] transition-colors duration-150 ${active === i ? 'bg-v2-secondary-500' : 'bg-v2-secondary-200 group-hover:bg-v2-secondary-300'}`}
                style={{ height: p ? `${Math.max(1.5, (p.impressions / maxImpressions) * 96)}%` : '0%' }}
              />
            </button>
          ))}
        </div>
        <svg viewBox={`0 0 ${n} 100`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full pointer-events-none" aria-hidden="true">
          {segments.map((pts) => (
            <polyline key={pts} points={pts} fill="none" stroke="#059669" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
        {points.map((p, i) => p && (
          <span
            key={days[i]}
            aria-hidden="true"
            className={`absolute rounded-full bg-white border-2 border-v2-primary-600 pointer-events-none -translate-x-1/2 translate-y-1/2 transition-transform duration-150 ${active === i ? 'w-3 h-3' : 'w-2 h-2'}`}
            style={{ left: `${((i + 0.5) / n) * 100}%`, bottom: `${100 - clickY(p.clicks)}%` }}
          />
        ))}
      </div>
      <div className="flex justify-between mt-2 text-[10px] text-v2-text-tertiary tabular-nums">
        <span>{formatGSCDate(rangeStart, lang)}</span>
        {n > 2 && <span className="hidden sm:inline">{formatGSCDate(days[Math.floor(n / 2)], lang)}</span>}
        <span>{formatGSCDate(rangeEnd, lang)}</span>
      </div>
    </div>
  );
}

function pageLabel(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}` === '/' ? u.host : `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

export function GSCTopTable({ kind, rows, lang }: { kind: 'query' | 'page'; rows: GSCTopEntry[]; lang: Lang }) {
  const t = COPY[lang];
  return (
    <div className="rounded-v2-xl border border-v2-border bg-white overflow-hidden">
      <h3 className="px-4 pt-4 pb-3 text-v2-sm font-semibold text-v2-text-primary">{kind === 'query' ? t.queries : t.pages}</h3>
      {rows.length === 0 ? (
        <p className="px-4 pb-4 text-v2-xs text-v2-text-tertiary leading-relaxed">{kind === 'query' ? t.noQueries : t.noPages}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[460px] text-v2-xs" data-testid={`top-${kind}`}>
            <thead>
              <tr className="border-y border-v2-border bg-v2-neutral-50 text-[11px] text-v2-text-secondary">
                <th className="text-left font-medium px-4 py-2">{kind === 'query' ? t.query : t.page}</th>
                <th className="text-right font-medium px-3 py-2">{t.clicksCol}</th>
                <th className="text-right font-medium px-3 py-2">{t.impr}</th>
                <th className="text-right font-medium px-3 py-2">CTR</th>
                <th className="text-right font-medium px-4 py-2">{t.pos}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.rank} className="border-b border-v2-border last:border-b-0 hover:bg-v2-neutral-50 transition-colors">
                  <td className="px-4 py-2.5 max-w-[240px]">
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="w-4 shrink-0 text-[10px] text-v2-text-tertiary tabular-nums">{r.rank}</span>
                      <span className="truncate text-v2-text-primary" title={r.item}>{kind === 'page' ? pageLabel(r.item) : r.item}</span>
                    </span>
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums font-semibold text-v2-text-primary">{formatGSCCount(r.clicks, lang)}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-v2-text-secondary">{formatGSCCount(r.impressions, lang)}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-v2-text-secondary">{formatGSCCtr(r.ctr, lang)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-v2-text-secondary">{formatGSCPosition(r.position, lang)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
