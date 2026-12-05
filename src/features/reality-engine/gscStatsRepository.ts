import { supabase } from '../../lib/supabase';
import type { GSCDailyPoint, GSCMetricRow, GSCRunSummary, GSCStats, GSCTopEntry } from './gscStats';

// Read-only. RLS limits every table to the signed-in owner; each query is also pinned to the
// business and to its selected property, so rows of another property are never mixed in.

const RUN_COLUMNS = 'status, error_code, started_at, finished_at, range_start, range_end, daily_rows';
const RUN_STATUSES: GSCRunSummary['status'][] = ['running', 'succeeded', 'no_data', 'failed'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class InvalidStatsRow extends Error {}

function toRun(raw: Record<string, unknown> | null): GSCRunSummary | null {
  if (!raw) return null;
  const { status, error_code, started_at, finished_at, range_start, range_end, daily_rows } = raw;
  if (!RUN_STATUSES.includes(status as GSCRunSummary['status']) || typeof started_at !== 'string'
    || typeof range_start !== 'string' || !DATE_RE.test(range_start)
    || typeof range_end !== 'string' || !DATE_RE.test(range_end)) throw new InvalidStatsRow();
  return {
    status: status as GSCRunSummary['status'],
    errorCode: typeof error_code === 'string' ? error_code : null,
    startedAt: started_at,
    finishedAt: typeof finished_at === 'string' ? finished_at : null,
    rangeStart: range_start,
    rangeEnd: range_end,
    dailyRows: typeof daily_rows === 'number' ? daily_rows : 0,
  };
}

function toMetrics(raw: Record<string, unknown>): GSCMetricRow {
  const clicks = Number(raw.clicks);
  const impressions = Number(raw.impressions);
  const ctr = Number(raw.ctr);
  const position = raw.position === null ? null : Number(raw.position);
  if (!Number.isSafeInteger(clicks) || !Number.isSafeInteger(impressions) || clicks < 0 || clicks > impressions
    || !Number.isFinite(ctr) || ctr < 0 || ctr > 1
    || (position !== null && (!Number.isFinite(position) || position < 1))) throw new InvalidStatsRow();
  return { clicks, impressions, ctr, position };
}

function toDaily(raw: Record<string, unknown>): GSCDailyPoint {
  if (typeof raw.metric_date !== 'string' || !DATE_RE.test(raw.metric_date)) throw new InvalidStatsRow();
  return { date: raw.metric_date, ...toMetrics(raw) };
}

function toTop(raw: Record<string, unknown>): GSCTopEntry {
  if (typeof raw.item !== 'string' || !raw.item || typeof raw.rank !== 'number') throw new InvalidStatsRow();
  return { item: raw.item, rank: raw.rank, ...toMetrics(raw) };
}

export async function loadGSCStats(businessId: string): Promise<GSCStats | null> {
  const { data: prop, error: propError } = await supabase
    .from('gsc_properties')
    .select('id, site_url')
    .eq('business_id', businessId)
    .eq('is_selected', true)
    .maybeSingle();
  if (propError) throw new Error(propError.message);
  if (!prop || typeof prop.id !== 'string' || typeof prop.site_url !== 'string') return null;

  const runs = () => supabase.from('gsc_sync_runs').select(RUN_COLUMNS)
    .eq('business_id', businessId)
    .eq('property_id', prop.id);
  const [latestRes, dataRes] = await Promise.all([
    runs().order('started_at', { ascending: false }).limit(1).maybeSingle(),
    runs().eq('status', 'succeeded').gt('daily_rows', 0).order('started_at', { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (latestRes.error) throw new Error(latestRes.error.message);
  if (dataRes.error) throw new Error(dataRes.error.message);
  const latestRun = toRun(latestRes.data);
  const dataRun = toRun(dataRes.data);
  const base: GSCStats = { siteUrl: prop.site_url, latestRun, dataRun, daily: [], queries: [], pages: [] };
  if (!dataRun) return base;

  const [dailyRes, topRes] = await Promise.all([
    supabase.from('gsc_daily_metrics')
      .select('metric_date, clicks, impressions, ctr, position')
      .eq('business_id', businessId)
      .eq('property_id', prop.id)
      .gte('metric_date', dataRun.rangeStart)
      .lte('metric_date', dataRun.rangeEnd)
      .order('metric_date', { ascending: true }),
    supabase.from('gsc_top_items')
      .select('dimension, item, rank, clicks, impressions, ctr, position')
      .eq('business_id', businessId)
      .eq('property_id', prop.id)
      .eq('range_start', dataRun.rangeStart)
      .eq('range_end', dataRun.rangeEnd)
      .lte('rank', 10)
      .order('rank', { ascending: true }),
  ]);
  if (dailyRes.error) throw new Error(dailyRes.error.message);
  if (topRes.error) throw new Error(topRes.error.message);

  const top = (topRes.data ?? []) as Record<string, unknown>[];
  return {
    ...base,
    daily: ((dailyRes.data ?? []) as Record<string, unknown>[]).map(toDaily),
    queries: top.filter((r) => r.dimension === 'query').map(toTop),
    pages: top.filter((r) => r.dimension === 'page').map(toTop),
  };
}
