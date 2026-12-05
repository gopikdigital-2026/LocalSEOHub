// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Row = Record<string, unknown>;

const env = vi.hoisted(() => ({
  db: {} as Record<string, Row[]>,
  calls: [] as { table: string; eqs: Record<string, unknown> }[],
  failTable: null as string | null,
}));

vi.mock('../../../lib/supabase', () => {
  const from = (table: string) => {
    let rows = [...(env.db[table] ?? [])];
    const call = { table, eqs: {} as Record<string, unknown> };
    env.calls.push(call);
    const result = () => (env.failTable === table ? { data: null, error: { message: 'boom' } } : { data: rows, error: null });
    const b = {
      select: () => b,
      eq: (c: string, v: unknown) => { call.eqs[c] = v; rows = rows.filter((r) => r[c] === v); return b; },
      gt: (c: string, v: number) => { rows = rows.filter((r) => Number(r[c]) > v); return b; },
      gte: (c: string, v: string) => { rows = rows.filter((r) => String(r[c]) >= v); return b; },
      lte: (c: string, v: string | number) => { rows = rows.filter((r) => (typeof v === 'number' ? Number(r[c]) <= v : String(r[c]) <= v)); return b; },
      order: (c: string, o: { ascending: boolean }) => {
        rows = [...rows].sort((x, y) => (String(x[c]) < String(y[c]) ? -1 : String(x[c]) > String(y[c]) ? 1 : 0) * (o.ascending ? 1 : -1));
        if (c === 'rank') rows.sort((x, y) => Number(x.rank) - Number(y.rank));
        return b;
      },
      limit: (n: number) => { rows = rows.slice(0, n); return b; },
      maybeSingle: async () => { const r = result(); return r.error ? r : { data: rows[0] ?? null, error: null }; },
      then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, ko),
    };
    return b;
  };
  return { supabase: { from } };
});

import { formatGSCCount, formatGSCCtr, formatGSCPosition, gscRangeDays, resolveGSCStatsView, summarizeGSCDaily, type GSCStats } from '../gscStats';
import { loadGSCStats } from '../gscStatsRepository';
import { GSCStatsModal } from '../GSCStatsModal';
import { SourceCard } from '../SourceCard';
import { getSourceEntry } from '../registry';
import type { ConnectedSource } from '../types';

const B1 = 'b1';
const B2 = 'b2';
const START = '2026-01-01';
const END = '2026-01-28';
const NO_DATA_TEXT = 'Google todavía no dispone de estadísticas para esta propiedad. Puedes volver a sincronizar dentro de unos días.';

const run = (over: Row): Row => ({
  business_id: B1, property_id: 'p1', status: 'succeeded', error_code: null,
  started_at: '2026-01-30T08:00:00Z', finished_at: '2026-01-30T08:01:00Z',
  range_start: START, range_end: END, daily_rows: 27, ...over,
});

const day = (date: string, clicks: number, impressions: number, position: number | null, over: Row = {}): Row => ({
  business_id: B1, property_id: 'p1', metric_date: date, clicks: String(clicks), impressions: String(impressions),
  ctr: impressions ? String(clicks / impressions) : '0', position: position === null ? null : String(position), ...over,
});

const top = (dimension: 'query' | 'page', rank: number, over: Row = {}): Row => ({
  business_id: B1, property_id: 'p1', dimension, item: dimension === 'query' ? `consulta ${rank}` : `https://a.com/p${rank}`,
  range_start: START, range_end: END, rank, clicks: 10, impressions: 100, ctr: 0.1, position: 2.25, ...over,
});

function seed() {
  const days = gscRangeDays(START, END).filter((d) => d !== '2026-01-15');
  env.db = {
    gsc_properties: [
      { id: 'p1', business_id: B1, site_url: 'sc-domain:a.com', is_selected: true },
      { id: 'p0', business_id: B1, site_url: 'https://old.com/', is_selected: false },
      { id: 'p2', business_id: B2, site_url: 'https://other.com/', is_selected: true },
    ],
    gsc_sync_runs: [
      run({}),
      run({ property_id: 'p0', started_at: '2026-01-31T00:00:00Z' }),
      run({ business_id: B2, property_id: 'p2', status: 'no_data', daily_rows: 0 }),
    ],
    gsc_daily_metrics: [
      ...days.map((d, i) => day(d, i % 3, 10 + i, 5)),
      day('2025-12-31', 999, 1000, 1),
      day('2026-01-10', 500, 600, 1, { property_id: 'p0' }),
      day('2026-01-10', 700, 800, 1, { business_id: B2, property_id: 'p2' }),
    ],
    gsc_top_items: [
      ...Array.from({ length: 12 }, (_, i) => top('query', i + 1)),
      ...Array.from({ length: 3 }, (_, i) => top('page', i + 1)),
      top('query', 1, { range_start: '2025-12-01', range_end: '2025-12-28', item: 'vieja' }),
      top('query', 1, { property_id: 'p0', item: 'otra propiedad' }),
      top('query', 1, { business_id: B2, property_id: 'p2', item: 'otro negocio' }),
    ],
  };
}

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => { seed(); env.calls = []; env.failTable = null; });

const stats = (over: Partial<GSCStats>): GSCStats => ({ siteUrl: 'sc-domain:a.com', latestRun: null, dataRun: null, daily: [], queries: [], pages: [], ...over });
const summary = (over: Partial<NonNullable<GSCStats['latestRun']>> = {}) => ({
  status: 'succeeded' as const, errorCode: null, startedAt: '2026-01-30T08:00:00Z', finishedAt: '2026-01-30T08:01:00Z',
  rangeStart: START, rangeEnd: END, dailyRows: 2, ...over,
});

describe('GSC-06 · aggregation is exact', () => {
  it('CTR = Σclicks/Σimpressions and position weighted by impressions, not simple averages', () => {
    const t = summarizeGSCDaily([
      { date: START, clicks: 1, impressions: 10, ctr: 0.1, position: 2 },
      { date: END, clicks: 9, impressions: 90, ctr: 0.1, position: 10 },
      { date: '2026-01-02', clicks: 0, impressions: 900, ctr: 0, position: 50 },
    ]);
    expect(t.clicks).toBe(10);
    expect(t.impressions).toBe(1000);
    expect(t.ctr).toBeCloseTo(0.01, 10);
    expect(t.position).toBeCloseTo((2 * 10 + 10 * 90 + 50 * 900) / 1000, 10);
    expect(t.position).not.toBeCloseTo((2 + 10 + 50) / 3, 1);
  });

  it('zero impressions give null CTR/position, never 0', () => {
    expect(summarizeGSCDaily([{ date: START, clicks: 0, impressions: 0, ctr: 0, position: null }]))
      .toEqual({ clicks: 0, impressions: 0, ctr: null, position: null });
    expect(summarizeGSCDaily([])).toEqual({ clicks: 0, impressions: 0, ctr: null, position: null });
  });
});

describe('GSC-06 · formatting', () => {
  const n = (s: string) => s.replace(/\s/g, ' ');
  it('CTR as percent and position with one decimal', () => {
    expect(n(formatGSCCtr(0.0523, 'es'))).toBe('5,23 %');
    expect(n(formatGSCCtr(0.05, 'es'))).toBe('5,0 %');
    expect(formatGSCCtr(0.0523, 'en')).toBe('5.23%');
    expect(formatGSCPosition(3.456, 'es')).toBe('3,5');
    expect(formatGSCPosition(12, 'en')).toBe('12.0');
    expect(formatGSCCtr(null, 'es')).toBe('—');
    expect(formatGSCPosition(null, 'es')).toBe('—');
    expect(formatGSCCount(12345, 'es')).toBe('12.345');
  });
  it('range covers every day of the 28-day window', () => {
    expect(gscRangeDays(START, END)).toHaveLength(28);
  });
});

describe('GSC-06 · view state', () => {
  const now = Date.parse('2026-02-01T00:00:00Z');
  const daily = [{ date: START, clicks: 1, impressions: 2, ctr: 0.5, position: 1 }];
  it('never synced, syncing, no_data, failed', () => {
    expect(resolveGSCStatsView(stats({}), now)).toEqual({ kind: 'never_synced' });
    expect(resolveGSCStatsView(stats({ latestRun: summary({ status: 'running', startedAt: '2026-01-31T23:59:00Z' }) }), now)).toEqual({ kind: 'syncing' });
    expect(resolveGSCStatsView(stats({ latestRun: summary({ status: 'no_data' }) }), now)).toEqual({ kind: 'no_data' });
    expect(resolveGSCStatsView(stats({ latestRun: summary({ status: 'failed', errorCode: 'GSC_REAUTH_REQUIRED' }) }), now))
      .toEqual({ kind: 'failed', errorCode: 'GSC_REAUTH_REQUIRED' });
  });
  it('data is fresh when the latest run is the data run', () => {
    const r = summary();
    expect(resolveGSCStatsView(stats({ latestRun: r, dataRun: r, daily }), now)).toEqual({ kind: 'data', syncing: false, stale: null });
  });
  it('a newer failed / no_data run keeps old data, flagged as stale', () => {
    const dataRun = summary();
    const failed = summary({ status: 'failed', errorCode: 'GSC_API_ERROR', startedAt: '2026-01-31T00:00:00Z' });
    expect(resolveGSCStatsView(stats({ latestRun: failed, dataRun, daily }), now))
      .toEqual({ kind: 'data', syncing: false, stale: { reason: 'failed', errorCode: 'GSC_API_ERROR' } });
    const empty = summary({ status: 'no_data', startedAt: '2026-01-31T00:00:00Z' });
    expect(resolveGSCStatsView(stats({ latestRun: empty, dataRun, daily }), now)).toEqual({ kind: 'data', syncing: false, stale: { reason: 'no_data' } });
  });
});

describe('GSC-06 · repository (read-only, scoped)', () => {
  it('reads only the selected property of the active business, within the data run range', async () => {
    const s = (await loadGSCStats(B1))!;
    expect(s.siteUrl).toBe('sc-domain:a.com');
    expect(s.daily).toHaveLength(27);
    expect(s.daily.every((d) => d.date >= START && d.date <= END)).toBe(true);
    expect(s.daily.some((d) => d.clicks >= 500)).toBe(false);
    expect(typeof s.daily[0].clicks).toBe('number');
    expect(s.queries.map((q) => q.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(s.queries.map((q) => q.item)).not.toContain('vieja');
    expect(s.queries.map((q) => q.item)).not.toContain('otra propiedad');
    expect(s.queries.map((q) => q.item)).not.toContain('otro negocio');
    expect(s.pages).toHaveLength(3);
    for (const c of env.calls) {
      expect(c.eqs.business_id).toBe(B1);
      if (c.table !== 'gsc_properties') expect(c.eqs.property_id).toBe('p1');
    }
  });

  it('business isolation: another business never sees B1 data', async () => {
    const s = (await loadGSCStats(B2))!;
    expect(s.siteUrl).toBe('https://other.com/');
    expect(s.dataRun).toBeNull();
    expect(s.daily).toEqual([]);
    expect(resolveGSCStatsView(s)).toEqual({ kind: 'no_data' });
    expect(await loadGSCStats('unknown')).toBeNull();
  });

  it('property change: the new property starts as never synced, old data is not shown', async () => {
    env.db.gsc_properties = env.db.gsc_properties.map((p) => (p.business_id === B1 ? { ...p, is_selected: false } : p));
    env.db.gsc_properties.push({ id: 'p3', business_id: B1, site_url: 'https://new.com/', is_selected: true });
    const s = (await loadGSCStats(B1))!;
    expect(s.siteUrl).toBe('https://new.com/');
    expect(s.daily).toEqual([]);
    expect(resolveGSCStatsView(s)).toEqual({ kind: 'never_synced' });
  });

  it('a newer failed run keeps the previous valid data', async () => {
    env.db.gsc_sync_runs.push(run({ status: 'failed', error_code: 'GSC_API_ERROR', started_at: '2026-01-31T09:00:00Z', daily_rows: 0 }));
    const s = (await loadGSCStats(B1))!;
    expect(s.latestRun?.status).toBe('failed');
    expect(s.dataRun?.startedAt).toBe('2026-01-30T08:00:00Z');
    expect(s.daily).toHaveLength(27);
  });

  it('errors and malformed rows are surfaced, never rendered', async () => {
    env.failTable = 'gsc_daily_metrics';
    await expect(loadGSCStats(B1)).rejects.toThrow();
    env.failTable = null;
    env.db.gsc_daily_metrics[0] = { ...env.db.gsc_daily_metrics[0], clicks: '50', impressions: '10' };
    await expect(loadGSCStats(B1)).rejects.toThrow();
  });

  it('the stats code never writes and never reads tokens or credentials', () => {
    const dir = join(__dirname, '..');
    const src = ['gscStatsRepository.ts', 'gscStats.ts', 'GSCStatsModal.tsx', 'GSCStatsCharts.tsx'].map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    expect(src).not.toMatch(/\.(insert|update|upsert|delete|rpc)\(/);
    expect(src).not.toMatch(/token|vault|credential|functions\.invoke/i);
  });
});

describe('GSC-06 · statistics view', () => {
  let host: HTMLDivElement;
  let root: Root;
  const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const mount = async (props: Partial<Parameters<typeof GSCStatsModal>[0]> = {}) => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root.render(<GSCStatsModal businessId={B1} lang="es" runKey="k" syncing={false} onSync={() => undefined} onClose={() => undefined} {...props} />);
    });
    await flush();
    await flush();
  };
  afterEach(() => { act(() => root.unmount()); host.remove(); });
  const kpis = () => host.querySelectorAll('[data-testid^="kpi-"]');

  it('with data: 4 exact KPIs, 28-day chart, top tables', async () => {
    await mount();
    const values = Array.from(kpis()).map((k) => k.textContent);
    expect(values).toHaveLength(4);
    const days = gscRangeDays(START, END).filter((d) => d !== '2026-01-15');
    const clicks = days.reduce((a, _, i) => a + (i % 3), 0);
    const impressions = days.reduce((a, _, i) => a + 10 + i, 0);
    expect(values[0]).toBe(formatGSCCount(clicks, 'es'));
    expect(values[1]).toBe(formatGSCCount(impressions, 'es'));
    expect(values[2]).toBe(formatGSCCtr(clicks / impressions, 'es'));
    expect(values[3]).toBe('5,0');
    const bars = host.querySelectorAll('button[aria-label*="ene"]');
    expect(bars).toHaveLength(28);
    expect(Array.from(bars).some((b) => b.getAttribute('aria-label')?.includes('sin actividad'))).toBe(true);
    expect(host.querySelectorAll('[data-testid="top-query"] tbody tr')).toHaveLength(10);
    expect(host.querySelectorAll('[data-testid="top-page"] tbody tr')).toHaveLength(3);
    expect(host.textContent).toContain('/p1');
    expect(host.textContent).toContain('No equivalen a visitas de Google Analytics');
    expect(host.querySelector('[data-testid="gsc-stats-notice"]')).toBeNull();
  });

  it('without data: exact message and no zero KPIs', async () => {
    env.db.gsc_sync_runs = [run({ status: 'no_data', daily_rows: 0 })];
    await mount();
    expect(host.textContent).toContain(NO_DATA_TEXT);
    expect(kpis()).toHaveLength(0);
    expect(host.querySelector('[data-testid="top-query"]')).toBeNull();
  });

  it('never synced: sync button reuses the existing sync action', async () => {
    env.db.gsc_sync_runs = [];
    const onSync = vi.fn();
    await mount({ onSync });
    expect(kpis()).toHaveLength(0);
    const btn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Sincronizar ahora'))!;
    act(() => btn.click());
    expect(onSync).toHaveBeenCalledTimes(1);
  });

  it('sync error with previous data: shows the error and the last available data', async () => {
    env.db.gsc_sync_runs.push(run({ status: 'failed', error_code: 'GSC_API_ERROR', started_at: '2026-01-31T09:00:00Z', daily_rows: 0 }));
    await mount();
    const notice = host.querySelector('[data-testid="gsc-stats-notice"]')!;
    expect(notice.textContent).toContain('últimos datos disponibles');
    expect(notice.textContent).not.toContain('GSC_API_ERROR');
    expect(kpis()).toHaveLength(4);
  });

  it('sync error without previous data: error state, no KPIs', async () => {
    env.db.gsc_sync_runs = [run({ status: 'failed', error_code: 'GSC_API_ERROR', daily_rows: 0 })];
    await mount();
    expect(host.textContent).toContain('La sincronización no se completó');
    expect(kpis()).toHaveLength(0);
  });

  it('property change: shows the new property name and none of the old data', async () => {
    env.db.gsc_properties[0].is_selected = false;
    env.db.gsc_properties.push({ id: 'p3', business_id: B1, site_url: 'https://new.com/', is_selected: true });
    await mount();
    expect(host.querySelector('[data-testid="gsc-stats-property"]')?.textContent).toContain('new.com');
    expect(kpis()).toHaveLength(0);
    expect(host.textContent).toContain('Aún no hay ninguna sincronización');
  });

  it('load failure shows a retry, never empty numbers', async () => {
    env.failTable = 'gsc_sync_runs';
    await mount();
    expect(host.textContent).toContain('No pudimos cargar las estadísticas');
    expect(kpis()).toHaveLength(0);
  });

  it('responsive layout: bottom sheet on mobile, 2→4 KPI columns, scrollable tables', async () => {
    await mount();
    const html = host.innerHTML;
    expect(html).toContain('items-end sm:items-center');
    expect(html).toContain('grid-cols-2 lg:grid-cols-4');
    expect(html).toContain('grid-cols-1 lg:grid-cols-2');
    expect(html).toContain('overflow-x-auto');
    expect(html).toContain('min-w-[460px]');
  });
});

describe('GSC-06 · entry point on the Search Console card', () => {
  const entry = getSourceEntry('search_console')!;
  const src = {
    id: 's', user_id: 'u', business_id: B1, source_type: 'search_console', status: 'connected', external_account_id: 'sc-domain:a.com',
    external_location_id: null, token_expires_at: null, last_sync_at: null, last_error: null, metadata: {}, verified_profile: null,
    verified_at: null, created_at: '', updated_at: '',
  } as ConnectedSource;
  const card = (onViewStats?: () => void, status: 'verified' | 'authorized' = 'verified') => renderToStaticMarkup(
    <SourceCard entry={entry} source={src} status={status} busy={false} lang="es" onConnect={() => undefined} onDisconnect={() => undefined} onSync={() => undefined} onViewStats={onViewStats} />,
  );
  it('linked property shows «Ver estadísticas»; before property selection it does not', () => {
    expect(card(() => undefined)).toContain('Ver estadísticas');
    expect(card(undefined)).not.toContain('Ver estadísticas');
    expect(card(() => undefined, 'authorized')).not.toContain('Ver estadísticas');
  });
});
