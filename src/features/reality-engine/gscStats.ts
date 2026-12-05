import { type GSCSyncRun, isGSCSyncRunning } from './gscStatus';

type Lang = 'es' | 'en';

export type GSCMetricRow = { clicks: number; impressions: number; ctr: number; position: number | null };
export type GSCDailyPoint = GSCMetricRow & { date: string };
export type GSCTopEntry = GSCMetricRow & { item: string; rank: number };
export type GSCRunSummary = GSCSyncRun & { finishedAt: string | null; rangeStart: string; rangeEnd: string };

export type GSCStats = {
  siteUrl: string;
  latestRun: GSCRunSummary | null;
  dataRun: GSCRunSummary | null;
  daily: GSCDailyPoint[];
  queries: GSCTopEntry[];
  pages: GSCTopEntry[];
};

export type GSCStatsView =
  | { kind: 'never_synced' }
  | { kind: 'syncing' }
  | { kind: 'no_data' }
  | { kind: 'failed'; errorCode: string | null }
  | { kind: 'data'; syncing: boolean; stale: null | { reason: 'failed'; errorCode: string | null } | { reason: 'no_data' } };

// Data is shown only from the latest run that stored days; anything newer is reported, never mixed in.
export function resolveGSCStatsView(stats: GSCStats, now = Date.now()): GSCStatsView {
  const latest = stats.latestRun;
  const syncing = isGSCSyncRunning(latest, now);
  if (stats.dataRun && stats.daily.length > 0) {
    const newer = latest && latest.startedAt !== stats.dataRun.startedAt ? latest : null;
    const stale = newer?.status === 'failed' ? { reason: 'failed' as const, errorCode: newer.errorCode }
      : newer?.status === 'no_data' ? { reason: 'no_data' as const }
      : null;
    return { kind: 'data', syncing, stale };
  }
  if (!latest) return { kind: 'never_synced' };
  if (syncing) return { kind: 'syncing' };
  if (latest.status === 'failed') return { kind: 'failed', errorCode: latest.errorCode };
  if (latest.status === 'running') return { kind: 'never_synced' };
  return { kind: 'no_data' };
}

export type GSCTotals = { clicks: number; impressions: number; ctr: number | null; position: number | null };

// Per-day rows partition the property total, so clicks and impressions add up exactly. CTR is
// total clicks / total impressions and position is weighted by impressions, as Google computes them.
export function summarizeGSCDaily(daily: GSCDailyPoint[]): GSCTotals {
  let clicks = 0;
  let impressions = 0;
  let weighted = 0;
  for (const d of daily) {
    clicks += d.clicks;
    impressions += d.impressions;
    if (d.position !== null) weighted += d.position * d.impressions;
  }
  if (impressions === 0) return { clicks, impressions, ctr: null, position: null };
  return { clicks, impressions, ctr: clicks / impressions, position: weighted / impressions };
}

export function gscRangeDays(start: string, end: string): string[] {
  const days: string[] = [];
  const last = Date.parse(`${end}T00:00:00Z`);
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= last && days.length <= 500; t += 86_400_000) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  return days;
}

const locale = (lang: Lang) => (lang === 'en' ? 'en-GB' : 'es-ES');

export function formatGSCCount(n: number, lang: Lang): string {
  return new Intl.NumberFormat(locale(lang)).format(n);
}

export function formatGSCCtr(ctr: number | null, lang: Lang): string {
  if (ctr === null) return '—';
  return new Intl.NumberFormat(locale(lang), { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 2 }).format(ctr);
}

export function formatGSCPosition(position: number | null, lang: Lang): string {
  if (position === null) return '—';
  return new Intl.NumberFormat(locale(lang), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(position);
}

export function formatGSCDate(date: string, lang: Lang, withYear = false): string {
  return new Intl.DateTimeFormat(locale(lang), { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' })
    .format(new Date(`${date}T00:00:00Z`));
}
