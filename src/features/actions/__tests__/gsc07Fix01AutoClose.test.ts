import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../lib/supabase', () => ({ supabase: {} }));

import { syncActions, transitionAction } from '../repository';
import { planSync, buildActionReport, actionsToTimeline, actionOutcome } from '../engine';
import { toGSCSnapshot, gscUnavailableSnapshot, isGSCRule } from '../gscRules';
import type { GSCStats, GSCTopEntry, GSCRunSummary } from '../../reality-engine/gscStats';
import type { BusinessRecord } from '../../business-memory/businessRecord';
import type { BusinessAction, SourceSnapshot } from '../types';

const OWNER = '11111111-1111-4111-8111-111111111111';
const BIZ = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOW = new Date('2026-12-05T10:00:00Z');
const OPEN = ['PENDING', 'IN_PROGRESS'];
type Row = Record<string, unknown>;

// In-memory business_actions table with owner RLS and the open-rule unique index.
function createFakeDb(rows: Row[] = []) {
  let seq = 0;
  const visible = () => rows.filter((r) => r.user_id === OWNER);
  const matches = (r: Row, eqs: [string, unknown][], ins: [string, unknown[]][]) =>
    eqs.every(([k, v]) => r[k] === v) && ins.every(([k, vs]) => vs.includes(r[k]));
  function query(run: (eqs: [string, unknown][], ins: [string, unknown[]][]) => { data: unknown; error: unknown }) {
    const eqs: [string, unknown][] = [];
    const ins: [string, unknown[]][] = [];
    const q = {
      select() { return q; },
      eq(k: string, v: unknown) { eqs.push([k, v]); return q; },
      in(k: string, v: unknown[]) { ins.push([k, v]); return q; },
      order() { return q; },
      limit() { return q; },
      async maybeSingle() {
        const res = run(eqs, ins);
        return { data: Array.isArray(res.data) ? res.data[0] ?? null : res.data, error: res.error };
      },
      then(resolve: (v: { data: unknown; error: unknown }) => void) { resolve(run(eqs, ins)); },
    };
    return q;
  }
  return {
    rows,
    from() {
      return {
        select() { return query((eqs, ins) => ({ data: visible().filter((r) => matches(r, eqs, ins)).map((r) => ({ ...r })), error: null })); },
        insert(list: Row[]) {
          return query(() => {
            const created: Row[] = [];
            for (const row of list) {
              const full: Row = { user_id: OWNER, ...row };
              if (rows.some((r) => r.business_id === full.business_id && r.rule_id === full.rule_id && OPEN.includes(r.status as string))) {
                return { data: null, error: { code: '23505', message: 'duplicate' } };
              }
              seq += 1;
              const rec = {
                id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
                created_at: NOW.toISOString(), updated_at: NOW.toISOString(), started_at: null, completed_at: null, dismissed_at: null,
                ...full,
              };
              rows.push(rec);
              created.push({ ...rec });
            }
            return { data: created, error: null };
          });
        },
        update(patch: Row) {
          return query((eqs, ins) => {
            const hits = visible().filter((r) => matches(r, eqs, ins));
            hits.forEach((h) => Object.assign(h, patch));
            return { data: hits.map((h) => ({ ...h })), error: null };
          });
        },
      };
    },
  };
}

const business = (): BusinessRecord => ({
  id: BIZ, user_id: OWNER, name: 'Taller Ruiz', category: 'Taller', city: 'Sevilla',
  website: 'https://ruiz.es', phone: '600', schedule: 'L-V 9-18', target_audience: 'Conductores', services: ['Frenos'],
  primary_goal: 'more_web_visits', secondary_goals: [],
  onboarding_completed: true, onboarding_completed_at: null, legacy_memory_migrated_at: null,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
});

const entry = (item: string, impressions: number, clicks: number, position: number, rank = 1): GSCTopEntry =>
  ({ item, rank, impressions, clicks, ctr: clicks / impressions, position });
const run = (over: Partial<GSCRunSummary> = {}): GSCRunSummary => ({
  status: 'succeeded', errorCode: null, startedAt: '2026-12-04T08:00:00Z', finishedAt: '2026-12-04T08:01:00Z',
  rangeStart: '2026-11-04', rangeEnd: '2026-12-01', dailyRows: 28, ...over,
});
function stats(over: Partial<GSCStats> = {}): GSCStats {
  const r = run();
  return {
    siteUrl: 'https://ruiz.es/', latestRun: r, dataRun: r,
    daily: [
      { date: '2026-11-04', clicks: 4, impressions: 600, ctr: 4 / 600, position: 8 },
      { date: '2026-11-05', clicks: 6, impressions: 400, ctr: 6 / 400, position: 6 },
    ],
    queries: [entry('taller frenos sevilla', 400, 2, 6), entry('cambio aceite sevilla', 150, 3, 9, 2)],
    pages: [entry('https://ruiz.es/servicios/', 500, 3, 7)],
    ...over,
  };
}
const valid = (): SourceSnapshot[] => [toGSCSnapshot(stats(), NOW) as SourceSnapshot];
const lapsed = (): SourceSnapshot[] => [toGSCSnapshot(stats({ latestRun: run({ status: 'no_data', startedAt: '2026-12-05T08:00:00Z', dailyRows: 0 }) }), NOW) as SourceSnapshot];
const gsc = (list: BusinessAction[]) => list.filter((a) => isGSCRule(a.ruleId));

describe('GSC-07-FIX01: lapsed GSC findings are auto-dismissed, never counted as work', () => {
  it('a GSC action whose data lapses is persisted as DISMISSED with the auto_closed mark', async () => {
    const db = createFakeDb();
    const first = await syncActions(business(), valid(), db as never, NOW);
    expect(gsc(first.actions).length).toBeGreaterThan(0);

    const second = await syncActions(business(), lapsed(), db as never, NOW);
    const closed = gsc(second.actions);
    expect(closed.length).toBe(gsc(first.actions).length);
    for (const a of closed) {
      expect(a.status).toBe('DISMISSED');
      expect(a.dismissedAt).not.toBeNull();
      expect(a.completedAt).toBeNull();
      expect(a.metadata.auto_closed).toBe('no_longer_applies');
      expect(a.metadata.resolved_by).toBeUndefined();
    }
  });

  it('adds nothing to weekly progress, completed-by-data, dismissals or the resolved notice', async () => {
    const db = createFakeDb();
    await syncActions(business(), valid(), db as never, NOW);
    const before = buildActionReport((await syncActions(business(), valid(), db as never, NOW)).actions, NOW);
    const after = await syncActions(business(), lapsed(), db as never, NOW);
    const report = buildActionReport(after.actions, NOW);
    expect(report.executedThisWeek).toBe(before.executedThisWeek);
    expect(report.dataCompletedThisWeek).toBe(before.dataCompletedThisWeek);
    expect(report.dismissedThisWeek).toBe(0);
    expect(report.weeklyProgress).toBe(0);
    expect(gsc(after.resolved)).toEqual([]);
  });

  it('emits no completed-task events', async () => {
    const db = createFakeDb();
    await syncActions(business(), valid(), db as never, NOW);
    const after = await syncActions(business(), lapsed(), db as never, NOW);
    const ids = new Set(gsc(after.actions).map((a) => `action-${a.id}`));
    expect(actionsToTimeline(after.actions).filter((e) => ids.has(e.id))).toEqual([]);
  });

  it('a temporary read failure keeps GSC actions open', async () => {
    const db = createFakeDb();
    const first = await syncActions(business(), valid(), db as never, NOW);
    const after = await syncActions(business(), [gscUnavailableSnapshot()], db as never, NOW);
    expect(gsc(after.actions).map((a) => a.status)).toEqual(gsc(first.actions).map(() => 'PENDING'));
  });

  it('manual completion by the owner still counts as executed work', async () => {
    const db = createFakeDb();
    const first = await syncActions(business(), valid(), db as never, NOW);
    const target = gsc(first.actions)[0];
    const done = await transitionAction(target.id, 'COMPLETED', db as never);
    expect(actionOutcome(done)).toBe('executed');
    expect(actionsToTimeline([done]).map((e) => e.id)).toEqual([`action-${target.id}`]);
  });

  it('regeneration after an auto-dismissal recreates each finding once, without duplicates', async () => {
    const db = createFakeDb();
    const first = await syncActions(business(), valid(), db as never, NOW);
    await syncActions(business(), lapsed(), db as never, NOW);
    await syncActions(business(), valid(), db as never, NOW);
    const final = await syncActions(business(), valid(), db as never, NOW);
    const open = gsc(final.actions).filter((a) => OPEN.includes(a.status));
    expect(open.map((a) => a.ruleId).sort()).toEqual(gsc(first.actions).map((a) => a.ruleId).sort());
    expect(new Set(open.map((a) => a.ruleId)).size).toBe(open.length);
  });

  it('other sources keep their closing behaviour', () => {
    const base = {
      businessId: BIZ, userId: OWNER, actionType: 'other' as const, category: 'visibility' as const, title: '', description: '', reason: '',
      sourceReference: '', priority: 'MEDIUM' as const, score: 40, impact: 'medium' as const, effortMinutes: 10, status: 'PENDING' as const,
      dueDate: null, metadata: {}, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), startedAt: null, completedAt: null, dismissedAt: null,
    };
    const profileGap: BusinessAction = { ...base, id: 'p', ruleId: 'legacy_profile_gap', sourceType: 'BUSINESS_PROFILE' };
    const finding: BusinessAction = { ...base, id: 'f', ruleId: 'legacy_finding', sourceType: 'VERIFIED_FINDING' };
    const tip: BusinessAction = { ...base, id: 't', ruleId: 'legacy_tip', sourceType: 'GENERAL_BEST_PRACTICE' };
    const plan = planSync(business(), [], [profileGap, finding, tip], NOW);
    expect(plan.toResolve).toEqual([
      { action: profileGap, status: 'COMPLETED' },
      { action: finding, status: 'COMPLETED' },
      { action: tip, status: 'DISMISSED' },
    ]);
  });
});
