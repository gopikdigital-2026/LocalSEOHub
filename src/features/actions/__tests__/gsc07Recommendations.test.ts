import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateBusinessState, planSync, selectTodayActions, canMarkDone, dedupCandidates } from '../engine';
import {
  GSC_SOURCE, GSC_THRESHOLDS, evaluateGSCSignal, toGSCSnapshot, gscUnavailableSnapshot, lowCtr, nearTop, type GSCSignal,
} from '../gscRules';
import { ACTION_RULES } from '../rules';
import { selectWeeklyFocus } from '../../weekly-plan/model';
import type { GSCStats, GSCTopEntry, GSCRunSummary } from '../../reality-engine/gscStats';
import type { BusinessRecord } from '../../business-memory/businessRecord';
import type { BusinessAction, ScoredCandidate, SourceSnapshot } from '../types';

const root = resolve(__dirname, '../../../..');
const src = (p: string) => readFileSync(resolve(root, p), 'utf8');
const NOW = new Date('2026-12-05T10:00:00Z');
const BIZ = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function business(over: Partial<BusinessRecord> = {}): BusinessRecord {
  return {
    id: BIZ, user_id: 'u', name: 'Taller Ruiz', category: 'Taller', city: 'Sevilla',
    website: 'https://ruiz.es', phone: '600', schedule: 'L-V 9-18', target_audience: 'Conductores', services: ['Frenos'],
    primary_goal: 'more_web_visits', secondary_goals: [],
    onboarding_completed: true, onboarding_completed_at: null, legacy_memory_migrated_at: null,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    ...over,
  };
}

const entry = (item: string, impressions: number, clicks: number, position: number | null, rank = 1): GSCTopEntry =>
  ({ item, rank, impressions, clicks, ctr: impressions ? clicks / impressions : 0, position });

const run = (over: Partial<GSCRunSummary> = {}): GSCRunSummary => ({
  status: 'succeeded', errorCode: null, startedAt: '2026-12-04T08:00:00Z', finishedAt: '2026-12-04T08:01:00Z',
  rangeStart: '2026-11-04', rangeEnd: '2026-12-01', dailyRows: 28, ...over,
});

function stats(over: Partial<GSCStats> = {}): GSCStats {
  const r = run();
  return {
    siteUrl: 'https://ruiz.es/',
    latestRun: r,
    dataRun: r,
    daily: [
      { date: '2026-11-04', clicks: 4, impressions: 600, ctr: 4 / 600, position: 8 },
      { date: '2026-11-05', clicks: 6, impressions: 400, ctr: 6 / 400, position: 6 },
    ],
    queries: [entry('taller frenos sevilla', 400, 2, 6), entry('cambio aceite sevilla', 150, 3, 9, 2)],
    pages: [entry('https://ruiz.es/servicios/', 500, 3, 7)],
    ...over,
  };
}

const persisted = (c: ScoredCandidate | { ruleId: string; sourceType?: BusinessAction['sourceType']; score?: number }, over: Partial<BusinessAction> = {}): BusinessAction => ({
  id: `id-${c.ruleId}`, businessId: BIZ, userId: 'u', ruleId: c.ruleId, actionType: 'other', category: 'visibility',
  title: c.ruleId, description: '', reason: '', sourceType: c.sourceType ?? 'GENERAL_BEST_PRACTICE', sourceReference: '',
  priority: 'MEDIUM', score: c.score ?? 40, impact: 'medium', effortMinutes: 10, status: 'PENDING', dueDate: null,
  metadata: {}, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), startedAt: null, completedAt: null, dismissedAt: null,
  ...over,
});

const snap = (s: GSCStats | null = stats()) => toGSCSnapshot(s, NOW) as SourceSnapshot;
const gscIds = (list: { ruleId: string }[]) => list.map((c) => c.ruleId).filter((id) => id.startsWith('gsc_'));
const signalOf = (s: GSCStats = stats()) => snap(s).metadata.signal as GSCSignal;

describe('GSC-07 snapshot: only fresh data of the selected property is usable', () => {
  it('builds a connected snapshot with exact aggregates', () => {
    const s = snap();
    expect(s.sourceType).toBe(GSC_SOURCE);
    expect(s.status).toBe('connected');
    const sig = s.metadata.signal as GSCSignal;
    expect(sig.totals.clicks).toBe(10);
    expect(sig.totals.impressions).toBe(1000);
    expect(sig.totals.ctr).toBeCloseTo(0.01, 10);
    expect(sig.totals.position).toBeCloseTo((8 * 600 + 6 * 400) / 1000, 10);
  });

  it('no property selected yields no snapshot', () => {
    expect(toGSCSnapshot(null, NOW)).toBeNull();
  });

  it('no_data, never synced and failed-without-data never become connected', () => {
    const nd = run({ status: 'no_data', dailyRows: 0 });
    expect(snap(stats({ latestRun: nd, dataRun: null, daily: [], queries: [], pages: [] })).status).toBe('no_data');
    expect(snap(stats({ latestRun: null, dataRun: null, daily: [], queries: [], pages: [] })).status).toBe('never_synced');
    const failed = run({ status: 'failed', errorCode: 'google_unavailable' });
    expect(snap(stats({ latestRun: failed, dataRun: null, daily: [], queries: [], pages: [] })).status).toBe('failed');
  });

  it('a newer no_data result suppresses older data', () => {
    const newer = run({ status: 'no_data', startedAt: '2026-12-05T08:00:00Z', dailyRows: 0 });
    expect(snap(stats({ latestRun: newer })).status).toBe('no_data');
  });

  it('a newer failed sync keeps fresh earlier data usable', () => {
    const newer = run({ status: 'failed', startedAt: '2026-12-05T08:00:00Z', errorCode: 'x' });
    expect(snap(stats({ latestRun: newer })).status).toBe('connected');
  });

  it('a period that ended more than the maximum age ago is stale', () => {
    const old = run({ rangeStart: '2026-10-01', rangeEnd: '2026-10-28' });
    expect(snap(stats({ latestRun: old, dataRun: old })).status).toBe('stale');
    const edge = run({ rangeEnd: '2026-11-21' });
    expect(toGSCSnapshot(stats({ latestRun: edge, dataRun: edge }), new Date('2026-12-05T00:00:00Z'))!.status).toBe('connected');
  });
});

describe('GSC-07 thresholds', () => {
  it('low CTR requires impressions, first-page position and CTR below the limit', () => {
    const t = GSC_THRESHOLDS;
    expect(lowCtr(entry('a', t.MIN_ITEM_IMPRESSIONS_LOW_CTR, 3, 5))).toBe(true);
    expect(lowCtr(entry('a', t.MIN_ITEM_IMPRESSIONS_LOW_CTR - 1, 0, 5))).toBe(false);
    expect(lowCtr(entry('a', 1000, 20, 5))).toBe(false); // exactly 2 %
    expect(lowCtr(entry('a', 1000, 0, 25))).toBe(false); // low CTR expected outside page one
    expect(lowCtr(entry('a', 1000, 0, null))).toBe(false);
  });

  it('near top requires impressions and a position just outside the top results', () => {
    expect(nearTop(entry('a', 100, 5, 3.5))).toBe(true);
    expect(nearTop(entry('a', 100, 5, 15))).toBe(true);
    expect(nearTop(entry('a', 100, 5, 3))).toBe(false);
    expect(nearTop(entry('a', 100, 5, 15.1))).toBe(false);
    expect(nearTop(entry('a', 99, 5, 6))).toBe(false);
  });

  it('too little property data produces nothing', () => {
    const tiny = stats({ daily: [{ date: '2026-11-04', clicks: 0, impressions: 99, ctr: 0, position: 5 }] });
    expect(evaluateGSCSignal(signalOf(tiny))).toEqual([]);
  });
});

describe('GSC-07 recommendations', () => {
  it('page with visibility and few clicks names the page and its real metrics', () => {
    const out = evaluateGSCSignal(signalOf());
    const page = out.find((c) => c.ruleId.startsWith('gsc_page_low_clicks:'))!;
    expect(page.sourceType).toBe('VERIFIED_FINDING');
    expect(page.copy.es.title).toBe('Tu página «/servicios» aparece en Google, pero recibe pocos clics');
    expect(page.copy.es.reason).toContain('500 veces');
    expect(page.copy.es.reason).toContain('3 clics');
    expect(page.copy.es.reason).toMatch(/0,6\s?%/);
    expect(page.copy.es.reason).toContain('7,0');
    expect(page.copy.es.value).toMatch(/no garantiza/);
    expect(page.evidence).toMatchObject({ impressions: 500, clicks: 3, ctr: 0.006, position: 7, range_start: '2026-11-04', range_end: '2026-12-01' });
  });

  it('the query low-CTR action is not repeated when a page action already asks for the same review', () => {
    const ids = gscIds(evaluateGSCSignal(signalOf()));
    expect(ids.filter((i) => i.startsWith('gsc_query_low_ctr:'))).toEqual([]);
    const withoutPage = evaluateGSCSignal(signalOf(stats({ pages: [] })));
    const q = withoutPage.find((c) => c.ruleId.startsWith('gsc_query_low_ctr:'))!;
    expect(q.copy.es.title).toBe('Mejora cómo apareces en Google al buscar «taller frenos sevilla»');
  });

  it('query actions never invent the page that ranks for them', () => {
    const out = evaluateGSCSignal(signalOf(stats({ pages: [] })));
    out.filter((c) => c.sourceReference === 'gsc_top_items.query').forEach((c) => {
      expect(c.copy.es.description + c.copy.es.reason).not.toContain('/servicios');
    });
    const near = out.find((c) => c.ruleId.startsWith('gsc_query_near_top:'))!;
    expect(near.copy.es.title).toContain('cambio aceite sevilla');
    expect(near.copy.es.reason).toContain('no indica qué página');
  });

  it('a low-CTR query is not also suggested as near-top', () => {
    const only = stats({ pages: [], queries: [entry('taller frenos sevilla', 400, 2, 6)] });
    const ids = gscIds(evaluateGSCSignal(signalOf(only)));
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatch(/^gsc_query_low_ctr:/);
  });

  it('three or more near-top queries become one general action instead of several', () => {
    const many = stats({ pages: [], queries: [entry('a', 300, 20, 5), entry('b', 200, 15, 8), entry('c', 150, 10, 12), entry('d', 120, 9, 14)] });
    const ids = gscIds(evaluateGSCSignal(signalOf(many)));
    expect(ids).toEqual(['gsc_queries_near_top']);
  });

  it('is deterministic and stable per item', () => {
    expect(gscIds(evaluateGSCSignal(signalOf()))).toEqual(gscIds(evaluateGSCSignal(signalOf())));
  });
});

describe('GSC-07 integration with the existing engine', () => {
  it('no snapshot, no_data, stale or unreadable data generate no GSC action and keep the others', () => {
    const base = evaluateBusinessState(business(), [], [], NOW).map((c) => c.ruleId);
    expect(base.length).toBeGreaterThan(0);
    const nd = run({ status: 'no_data', dailyRows: 0 });
    const cases: SourceSnapshot[][] = [
      [],
      [snap(stats({ latestRun: nd, dataRun: null, daily: [], queries: [], pages: [] }))],
      [snap(stats({ latestRun: run({ rangeEnd: '2026-10-01' }), dataRun: run({ rangeEnd: '2026-10-01' }) }))],
      [gscUnavailableSnapshot()],
    ];
    cases.forEach((sources) => {
      const ids = evaluateBusinessState(business(), sources, [], NOW).map((c) => c.ruleId);
      expect(gscIds(ids.map((ruleId) => ({ ruleId })))).toEqual([]);
      expect(ids).toEqual(base);
    });
  });

  it('valid data adds GSC actions on top of the other sources', () => {
    const base = evaluateBusinessState(business(), [], [], NOW).map((c) => c.ruleId);
    const withGsc = evaluateBusinessState(business(), [snap()], [], NOW);
    expect(withGsc.map((c) => c.ruleId)).toEqual(expect.arrayContaining(base));
    expect(gscIds(withGsc).length).toBeGreaterThan(0);
  });

  it('regenerations do not duplicate an open GSC action', () => {
    const first = planSync(business(), [snap()], [], NOW);
    const existing = first.toInsert.map((c) => persisted(c));
    const second = planSync(business(), [snap()], existing, NOW);
    expect(gscIds(second.toInsert)).toEqual([]);
    expect(gscIds(second.toResolve.map((r) => r.action))).toEqual([]);
  });

  it('a completed GSC action is not suggested again within one new period', () => {
    const c = planSync(business(), [snap()], [], NOW).toInsert.find((x) => x.ruleId.startsWith('gsc_page_low_clicks:'))!;
    const done = persisted(c, { status: 'COMPLETED', completedAt: new Date(NOW.getTime() - 10 * 86_400_000).toISOString() });
    expect(dedupCandidates([c], [done], NOW)).toEqual([]);
    const later = persisted(c, { status: 'COMPLETED', completedAt: new Date(NOW.getTime() - 29 * 86_400_000).toISOString() });
    expect(dedupCandidates([c], [later], NOW)).toHaveLength(1);
  });

  // GSC-07-FIX01: was 'COMPLETED' (resolved by data); a GSC finding that lapses is not work done.
  it('when the data no longer supports a finding it is auto-dismissed, not completed', () => {
    const open = persisted({ ruleId: 'gsc_page_low_clicks:deadbeef', sourceType: 'VERIFIED_FINDING' });
    const nd = run({ status: 'no_data', startedAt: '2026-12-05T08:00:00Z', dailyRows: 0 });
    const plan = planSync(business(), [snap(stats({ latestRun: nd }))], [open], NOW);
    expect(plan.toResolve).toEqual([{ action: open, status: 'DISMISSED' }]);
  });

  it('a failed read of Search Console never closes existing GSC actions', () => {
    const open = persisted({ ruleId: 'gsc_page_low_clicks:deadbeef', sourceType: 'VERIFIED_FINDING' });
    const plan = planSync(business(), [gscUnavailableSnapshot()], [open], NOW);
    expect(plan.toResolve).toEqual([]);
  });

  it('GSC findings can be marked done by the owner; other verified findings still cannot', () => {
    expect(canMarkDone(persisted({ ruleId: 'gsc_query_near_top:abc', sourceType: 'VERIFIED_FINDING' }))).toBe(true);
    expect(canMarkDone(persisted({ ruleId: 'website_add_title', sourceType: 'VERIFIED_FINDING' }))).toBe(false);
  });

  it('Hoy respects its limit and Tu Semana does not repeat what Hoy shows', () => {
    const plan = planSync(business(), [snap()], [], NOW);
    const actions = plan.toInsert.map((c) => persisted(c));
    const today = selectTodayActions(actions);
    expect(today.length).toBeLessThanOrEqual(3);
    expect(today.some((a) => a.ruleId.startsWith('gsc_'))).toBe(true);
    const { focus, later } = selectWeeklyFocus(actions);
    const all = [...focus, ...later].map((a) => a.id);
    expect(new Set(all).size).toBe(all.length);
    const gscInPlan = actions.filter((a) => a.ruleId.startsWith('gsc_')).every((a) => all.includes(a.id));
    expect(gscInPlan).toBe(true);
  });

  it('only one rule was added to the shared list', () => {
    expect(ACTION_RULES.filter((r) => r.id.startsWith('gsc_')).map((r) => r.id)).toEqual(['gsc_findings']);
  });
});

describe('GSC-07 safety (static)', () => {
  const rules = src('src/features/actions/gscRules.ts');
  const provider = src('src/features/actions/ActionsProvider.tsx');

  it('reads through the GSC-06 read-only loader for the active business only', () => {
    expect(provider).toMatch(/loadGSCStats\(businessId\)/);
    expect(provider).toMatch(/loadSources\(businessId\), loadGSCSnapshot\(businessId\)/);
  });

  it('never calls Google, writes stats tables or touches tokens', () => {
    const code = rules + provider;
    expect(code).not.toMatch(/fetch\(|googleapis|\.insert\(|\.update\(|\.upsert\(|\.delete\(|\.rpc\(|token|credential/i);
    expect(rules).not.toMatch(/Math\.random|Date\.now\(\)/);
  });
});
