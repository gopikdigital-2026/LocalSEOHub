import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../lib/supabase', () => ({ supabase: {} }));

import { syncActions, transitionAction } from '../repository';
import { planSync, buildActionReport, actionsToTimeline, selectTodayActions, canMarkDone } from '../engine';
import { toGSCSnapshot, gscUnavailableSnapshot, isGSCRule } from '../gscRules';
import { buildWeeklyPlan } from '../../weekly-plan/model';
import type { GSCStats, GSCRunSummary } from '../../reality-engine/gscStats';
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

const SYNCED = '2026-12-04T08:00:00Z';
const GAPS = { website: null, phone: null, hours: null, totalReviews: 0 };
const FIXED = { website: 'https://ruiz.es', phone: '600', hours: 'L-V 9-18', totalReviews: 4 };
const gbp = (status: string, metadata: Row = GAPS, lastSyncAt: string | null = SYNCED): SourceSnapshot =>
  ({ sourceType: 'google_business', status, lastSyncAt, metadata } as SourceSnapshot);

const BAD_SITE = { url: 'https://ruiz.es', analyzedAt: SYNCED, https: false, title: null, metaDescription: null, h1: null };
const GOOD_SITE = { url: 'https://ruiz.es', analyzedAt: SYNCED, https: true, title: 'Taller Ruiz Sevilla', metaDescription: 'Frenos en Sevilla', h1: 'Taller Ruiz' };
const web = (status: string, analysis: Row | null = BAD_SITE): SourceSnapshot =>
  ({ sourceType: 'website', status, lastSyncAt: SYNCED, metadata: analysis ? { analysis } : {} } as SourceSnapshot);

const run = (over: Partial<GSCRunSummary> = {}): GSCRunSummary => ({
  status: 'succeeded', errorCode: null, startedAt: SYNCED, finishedAt: SYNCED,
  rangeStart: '2026-11-04', rangeEnd: '2026-12-01', dailyRows: 28, ...over,
});
const gscStats = (): GSCStats => {
  const r = run();
  return {
    siteUrl: 'https://ruiz.es/', latestRun: r, dataRun: r,
    daily: [{ date: '2026-11-04', clicks: 4, impressions: 600, ctr: 4 / 600, position: 8 }, { date: '2026-11-05', clicks: 6, impressions: 400, ctr: 6 / 400, position: 6 }],
    queries: [{ item: 'taller frenos sevilla', rank: 1, impressions: 400, clicks: 2, ctr: 2 / 400, position: 6 }],
    pages: [{ item: 'https://ruiz.es/servicios/', rank: 1, impressions: 500, clicks: 3, ctr: 3 / 500, position: 7 }],
  };
};
const gscValid = () => toGSCSnapshot(gscStats(), NOW) as SourceSnapshot;

const byPrefix = (list: BusinessAction[], p: string) => list.filter((a) => a.ruleId.startsWith(p));
const statusOf = (list: BusinessAction[]) => Object.fromEntries(list.map((a) => [a.ruleId, a.status]));
const sync = (db: ReturnType<typeof createFakeDb>, sources: SourceSnapshot[]) => syncActions(business(), sources, db as never, NOW);

describe('F2-CIERRE-FIX01 · D3 source states', () => {
  it('1. GBP syncing keeps its findings open, not completed', async () => {
    const db = createFakeDb();
    const first = byPrefix((await sync(db, [gbp('connected')])).actions, 'gbp_');
    expect(first.length).toBe(4);
    const after = await sync(db, [gbp('syncing')]);
    expect(byPrefix(after.actions, 'gbp_').map((a) => a.status)).toEqual(first.map(() => 'PENDING'));
    expect(byPrefix(after.resolved, 'gbp_')).toEqual([]);
    expect(planSync(business(), [gbp('syncing', GAPS, null)], first, NOW).toResolve).toEqual([]);
  });

  it('2. GBP temporary error keeps its findings open with no irreversible change', async () => {
    const db = createFakeDb();
    const first = byPrefix((await sync(db, [gbp('connected')])).actions, 'gbp_');
    const snapshot = JSON.stringify(db.rows);
    const after = await sync(db, [gbp('error')]);
    expect(byPrefix(after.actions, 'gbp_').map((a) => a.status)).toEqual(first.map(() => 'PENDING'));
    expect(JSON.stringify(db.rows.filter((r) => String(r.rule_id).startsWith('gbp_')))).toBe(
      JSON.stringify(JSON.parse(snapshot).filter((r: Row) => String(r.rule_id).startsWith('gbp_'))),
    );
  });

  it('3. GBP disconnected or removed dismisses its findings with the auto-close mark', async () => {
    for (const sources of [[gbp('disconnected')], []]) {
      const db = createFakeDb();
      await sync(db, [gbp('connected')]);
      const after = byPrefix((await sync(db, sources)).actions, 'gbp_');
      expect(after.length).toBe(4);
      for (const a of after) {
        expect(a.status).toBe('DISMISSED');
        expect(a.completedAt).toBeNull();
        expect(a.metadata.auto_closed).toBe('no_longer_applies');
        expect(a.metadata.resolved_by).toBeUndefined();
      }
    }
  });

  it('4. GBP recovered: fixed gaps close by data, remaining gaps stay single', async () => {
    const db = createFakeDb();
    const first = byPrefix((await sync(db, [gbp('connected')])).actions, 'gbp_');
    await sync(db, [gbp('error')]);
    const still = byPrefix((await sync(db, [gbp('connected')])).actions, 'gbp_');
    expect(still.map((a) => a.id)).toEqual(first.map((a) => a.id));
    const fixed = await sync(db, [gbp('connected', FIXED)]);
    for (const a of byPrefix(fixed.actions, 'gbp_')) {
      expect(a.status).toBe('COMPLETED');
      expect(a.metadata.resolved_by).toBe('condition_met');
    }
  });

  it('5. website analysis failed keeps website findings open', async () => {
    const db = createFakeDb();
    const first = byPrefix((await sync(db, [web('connected')])).actions, 'website_');
    expect(first.length).toBe(4);
    for (const sources of [[web('error', null)], [web('connected', null)], [web('syncing')]]) {
      const after = await sync(db, sources);
      expect(byPrefix(after.actions, 'website_').map((a) => a.status)).toEqual(first.map(() => 'PENDING'));
    }
  });

  it('6. website analysis recovered is re-evaluated against the new analysis', async () => {
    const db = createFakeDb();
    const first = byPrefix((await sync(db, [web('connected')])).actions, 'website_');
    await sync(db, [web('error', null)]);
    const same = byPrefix((await sync(db, [web('connected')])).actions, 'website_');
    expect(same.map((a) => a.id)).toEqual(first.map((a) => a.id));
    const fixed = await sync(db, [web('connected', GOOD_SITE)]);
    for (const a of byPrefix(fixed.actions, 'website_')) expect(a.metadata.resolved_by).toBe('condition_met');
    const gone = createFakeDb();
    await sync(gone, [web('connected')]);
    for (const a of byPrefix((await sync(gone, [])).actions, 'website_')) expect(a.metadata.auto_closed).toBe('no_longer_applies');
  });
});

describe('F2-CIERRE-FIX01 · progress and consistency', () => {
  it('7. auto-dismissals add no progress, no resolved notice and no task events', async () => {
    const db = createFakeDb();
    const before = buildActionReport((await sync(db, [gbp('connected'), web('connected')])).actions, NOW);
    const after = await sync(db, []);
    const report = buildActionReport(after.actions, NOW);
    expect(report.weeklyProgress).toBe(before.weeklyProgress);
    expect(report.dataCompletedThisWeek).toBe(before.dataCompletedThisWeek);
    expect(report.executedThisWeek).toBe(before.executedThisWeek);
    expect(report.dismissedThisWeek).toBe(0);
    const closed = [...byPrefix(after.actions, 'gbp_'), ...byPrefix(after.actions, 'website_')];
    expect(after.resolved.filter((a) => closed.some((c) => c.id === a.id))).toEqual([]);
    const ids = new Set(closed.map((a) => `action-${a.id}`));
    expect(actionsToTimeline(after.actions).filter((e) => ids.has(e.id))).toEqual([]);
  });

  it('8. manual completion counts once as executed and survives a temporary error', async () => {
    const db = createFakeDb();
    const first = await sync(db, [gbp('connected'), web('connected')]);
    const before = buildActionReport(first.actions, NOW);
    const manual = first.actions.find((a) => canMarkDone(a))!;
    const done = await transitionAction(manual.id, 'COMPLETED', db as never);
    const after = await sync(db, [gbp('error'), web('error', null)]);
    const kept = after.actions.find((a) => a.id === manual.id)!;
    expect(kept.status).toBe('COMPLETED');
    expect(kept.completedAt).toBe(done.completedAt);
    const report = buildActionReport(after.actions, NOW);
    expect(report.executedThisWeek).toBe(before.executedThisWeek + 1);
    const closed = report.executedThisWeek + report.dataCompletedThisWeek;
    expect(report.weeklyProgress).toBe(Math.round((closed / (closed + report.pending)) * 100));
    expect(report.dataCompletedThisWeek).toBe(before.dataCompletedThisWeek);
  });

  it('9. reconnection after a dismissal recreates each finding once, with no duplicates', async () => {
    const db = createFakeDb();
    await sync(db, [gbp('connected'), web('connected')]);
    await sync(db, [gbp('disconnected')]);
    await sync(db, [gbp('connected'), web('connected')]);
    const final = await sync(db, [gbp('connected'), web('connected')]);
    const open = final.actions.filter((a) => OPEN.includes(a.status));
    expect(new Set(open.map((a) => a.ruleId)).size).toBe(open.length);
    expect(byPrefix(open, 'gbp_').length).toBe(4);
    expect(byPrefix(open, 'website_').length).toBe(4);
  });

  it('10. other sources keep their recommendations and behaviour', async () => {
    const db = createFakeDb();
    const first = await sync(db, [gbp('connected'), web('connected'), gscValid()]);
    const gsc = first.actions.filter((a) => isGSCRule(a.ruleId));
    const others = first.actions.filter((a) => !isGSCRule(a.ruleId) && !/^(gbp_|website_)/.test(a.ruleId));
    expect(gsc.length).toBeGreaterThan(0);
    const after = await sync(db, [gbp('disconnected'), web('connected'), gscUnavailableSnapshot()]);
    const s = statusOf(after.actions);
    for (const a of gsc) expect(s[a.ruleId]).toBe('PENDING');
    for (const a of byPrefix(first.actions, 'website_')) expect(s[a.ruleId]).toBe('PENDING');
    const rest = planSync(business(), [gbp('connected'), web('connected'), gscValid()], others, NOW).toResolve
      .filter((r) => !r.action.ruleId.startsWith('connect_'));
    expect(rest).toEqual([]);
  });

  it('12. Hoy and Tu Semana read the same state after a disconnection', async () => {
    const db = createFakeDb();
    const before = (await sync(db, [gbp('connected'), web('connected')])).actions;
    const after = (await sync(db, [web('connected')])).actions;
    const today = selectTodayActions(after);
    const week = buildWeeklyPlan({ businessId: BIZ, actions: after, lang: 'es', access: { hasPremium: true }, now: NOW });
    const weekIds = [...week.focus, ...week.later].map((i) => i.action.id);
    for (const a of today) expect(weekIds).toContain(a.id);
    for (const a of byPrefix(after, 'gbp_')) {
      expect(today.map((t) => t.id)).not.toContain(a.id);
      expect(weekIds).not.toContain(a.id);
    }
    const prev = buildWeeklyPlan({ businessId: BIZ, actions: before, lang: 'es', access: { hasPremium: true }, now: NOW });
    expect(week.progress.done).toBe(prev.progress.done);
    expect(week.resolvedThisWeek).toHaveLength(0);
  });
});
