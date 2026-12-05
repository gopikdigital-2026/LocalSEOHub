import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  createHandler, parseDaily, parseTop, syncRange,
  type BeginResult, type DailyRow, type FinishResult, type SyncDeps, type TopRow,
} from '../../../../supabase/functions/gsc-sync/handler.ts';
import { GOOGLE_TOKEN_URL, GSC_SITES_URL } from '../../../../supabase/functions/gscProperties.ts';
import { ActiveBusinessError } from '../../../../supabase/functions/activeBusiness.ts';
import { GSC_SYNC_COPY, gscErrorMessage, isGSCSyncRunning } from '../gscStatus';

const NOW = Date.parse('2026-12-05T10:00:00Z');
const USER = '11111111-1111-4111-8111-111111111111';
const BIZ = '22222222-2222-4222-8222-222222222222';
const OTHER_BIZ = '33333333-3333-4333-8333-333333333333';
const SOURCE = '44444444-4444-4444-8444-444444444444';
const SITE = 'sc-domain:localseohub.io';
const OTHER_SITE = 'https://www.other.example/';
const ACCESS = 'ya29.secret-access';
const REFRESH = '1//secret-refresh';
const RENEWED = 'ya29.secret-renewed';
const SECRETS = [ACCESS, REFRESH, RENEWED, 'client-secret'];
const ENV: Record<string, string> = { GOOGLE_CLIENT_ID: 'client-id', GOOGLE_CLIENT_SECRET: 'client-secret' };
const RANGE = { start: '2026-11-05', end: '2026-12-02' };
const QUERY_URL = `${GSC_SITES_URL}/${encodeURIComponent(SITE)}/searchAnalytics/query`;

type Run = { id: string; property: string; status: 'running' | 'succeeded' | 'no_data' | 'failed'; error: string | null };
type GoogleReply = { status: number; body?: unknown } | 'network';

const dailyRows = [
  { keys: ['2026-11-20'], clicks: 3, impressions: 120, ctr: 0.025, position: 8.4166 },
  { keys: ['2026-11-21'], clicks: 0, impressions: 40, ctr: 0, position: 14.5 },
];
const queryRows = [
  { keys: ['local seo'], clicks: 2, impressions: 60, ctr: 0.0333333, position: 6.2 },
  { keys: ['seo hub'], clicks: 1, impressions: 30, ctr: 0.0333333, position: 9.9 },
];
const pageRows = [{ keys: ['https://localseohub.io/'], clicks: 3, impressions: 150, ctr: 0.02, position: 7.1 }];

function world() {
  const w = {
    source: { status: 'connected', phase: 'ready' as string | null, selected: SITE as string | null },
    selectedProperty: 'prop-1',
    properties: { 'prop-1': SITE, 'prop-2': OTHER_SITE } as Record<string, string>,
    creds: { accessToken: ACCESS as string | null, refreshToken: REFRESH, expiresAt: new Date(NOW + 30 * 60_000).toISOString() as string | null },
    owned: [BIZ],
    runs: [] as Run[],
    stored: { daily: [] as DailyRow[], top: [] as TopRow[] },
    google: { date: { status: 200, body: { rows: dailyRows } }, query: { status: 200, body: { rows: queryRows } }, page: { status: 200, body: { rows: pageRows } } } as Record<string, GoogleReply | GoogleReply[]>,
    tokenResponse: { status: 200, body: { access_token: RENEWED, expires_in: 3600 } as Record<string, unknown> },
    calls: { token: 0, google: [] as { url: string; auth: string; body: Record<string, unknown> }[], begin: 0, finish: [] as unknown[][] },
    onGoogle: null as null | (() => void),
    validTokens: [ACCESS, RENEWED],
  };
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === GOOGLE_TOKEN_URL) {
      w.calls.token++;
      return new Response(JSON.stringify(w.tokenResponse.body), { status: w.tokenResponse.status });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    w.calls.google.push({ url, auth: String((init?.headers as Record<string, string>).Authorization), body });
    w.onGoogle?.();
    const slot = w.google[body.dimensions[0]];
    const reply = Array.isArray(slot) ? (slot.length > 1 ? slot.shift()! : slot[0]) : slot;
    if (reply === 'network') throw new TypeError('network down');
    const authorised = w.validTokens.some((t) => String((init?.headers as Record<string, string>).Authorization) === `Bearer ${t}`);
    if (reply.status === 200 && !authorised) return new Response('{}', { status: 401 });
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status });
  });

  const running = () => w.runs.find((r) => r.status === 'running');
  const deps: SyncDeps = {
    env: (n) => ENV[n],
    now: () => NOW,
    getUserId: async (jwt) => (jwt === 'valid-jwt' ? USER : null),
    getOwnBusinessId: async (userId, requested) => {
      if (userId !== USER) return null;
      if (requested !== null) {
        if (!w.owned.includes(requested)) throw new ActiveBusinessError('forbidden');
        return requested;
      }
      if (w.owned.length > 1) throw new ActiveBusinessError('selection_required');
      return w.owned[0] ?? null;
    },
    findSource: async (userId, businessId) => (userId === USER && businessId === BIZ
      ? { id: SOURCE, status: w.source.status, phase: w.source.phase, selectedSiteUrl: (w.source.status === 'connected' || w.source.status === 'error') ? w.source.selected : null }
      : null),
    readCredentials: async (id) => (id === SOURCE ? { ...w.creds } : null),
    refreshCredentials: async (_id, expected, next) => {
      if (expected.accessToken !== w.creds.accessToken || expected.refreshToken !== w.creds.refreshToken) return false;
      w.creds = { accessToken: next.accessToken, refreshToken: next.refreshToken ?? w.creds.refreshToken, expiresAt: next.expiresAt };
      return true;
    },
    fetch: fetchImpl as unknown as typeof fetch,
    beginRun: async (sourceId, start, end): Promise<{ result: BeginResult; runId: string | null }> => {
      w.calls.begin++;
      expect({ start, end }).toEqual(RANGE);
      if (sourceId !== SOURCE || !w.source.selected) return { result: 'NOT_READY', runId: null };
      if (running()) return { result: 'ALREADY_RUNNING', runId: null };
      const run: Run = { id: `run-${w.runs.length + 1}`, property: w.selectedProperty, status: 'running', error: null };
      w.runs.push(run);
      return { result: 'STARTED', runId: run.id };
    },
    runInfo: async (runId) => {
      const r = w.runs.find((x) => x.id === runId);
      return r ? { siteUrl: w.properties[r.property], status: r.status, errorCode: r.error } : null;
    },
    finishRun: async (runId, outcome, errorCode, daily, top): Promise<FinishResult> => {
      w.calls.finish.push([runId, outcome, errorCode, daily, top]);
      const r = w.runs.find((x) => x.id === runId);
      if (!r) return 'NOT_FOUND';
      if (r.status !== 'running') return 'SUPERSEDED';
      if (r.property !== w.selectedProperty) { r.status = 'failed'; r.error = 'SOURCE_CHANGED'; return 'SUPERSEDED'; }
      if (outcome === 'failed') { r.status = 'failed'; r.error = errorCode; w.source.status = 'error'; return 'RECORDED_FAILURE'; }
      if (daily.length) w.stored.daily = daily;
      if (top.length) w.stored.top = top;
      r.status = daily.length + top.length ? 'succeeded' : 'no_data';
      return daily.length + top.length ? 'SUCCEEDED' : 'NO_DATA';
    },
  };
  return { w, deps, handler: createHandler(deps) };
}

function req(body: unknown = {}, opts: { jwt?: string | null; method?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const jwt = opts.jwt === undefined ? 'valid-jwt' : opts.jwt;
  if (jwt) headers.Authorization = `Bearer ${jwt}`;
  const method = opts.method ?? 'POST';
  return new Request('https://fn.local/', { method, headers, body: method === 'OPTIONS' || method === 'GET' ? undefined : JSON.stringify(body) });
}

async function read(res: Response) {
  const text = await res.text();
  for (const s of SECRETS) expect(text).not.toContain(s);
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

let logs: unknown[][] = [];
beforeEach(() => {
  logs = [];
  for (const m of ['log', 'error', 'warn', 'info'] as const) vi.spyOn(console, m).mockImplementation((...a) => { logs.push(a); });
});
afterEach(() => {
  const text = JSON.stringify(logs);
  for (const s of SECRETS) expect(text).not.toContain(s);
  vi.restoreAllMocks();
});

describe('gsc-sync: successful syncs', () => {
  it('stores Google daily series and top 10 queries and pages for the last 28 final days', async () => {
    const { w, handler } = world();
    const r = await read(await handler(req({ businessId: BIZ })));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'synced', outcome: 'data', property: { siteUrl: SITE }, range: RANGE, dailyRows: 2, topRows: 3 });
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(r.headers.get('Cache-Control')).toBe('no-store');

    expect(w.calls.google).toHaveLength(3);
    for (const c of w.calls.google) {
      expect(c.url).toBe(QUERY_URL);
      expect(c.body).toMatchObject({ startDate: RANGE.start, endDate: RANGE.end, type: 'web', dataState: 'final' });
    }
    expect(w.calls.google.map((c) => [c.body.dimensions, c.body.rowLimit])).toEqual([[['date'], 1000], [['query'], 10], [['page'], 10]]);

    // Google's aggregates are stored untouched: no re-averaging of CTR or position.
    expect(w.stored.daily).toEqual([
      { date: '2026-11-20', clicks: 3, impressions: 120, ctr: 0.025, position: 8.4166 },
      { date: '2026-11-21', clicks: 0, impressions: 40, ctr: 0, position: 14.5 },
    ]);
    expect(w.stored.top).toEqual([
      { dimension: 'query', item: 'local seo', rank: 1, clicks: 2, impressions: 60, ctr: 0.0333333, position: 6.2 },
      { dimension: 'query', item: 'seo hub', rank: 2, clicks: 1, impressions: 30, ctr: 0.0333333, position: 9.9 },
      { dimension: 'page', item: 'https://localseohub.io/', rank: 1, clicks: 3, impressions: 150, ctr: 0.02, position: 7.1 },
    ]);
    expect(w.calls.finish).toHaveLength(1);
    expect(w.runs[0].status).toBe('succeeded');
  });

  it('treats a valid empty answer as "no data yet", without inventing rows or touching stored data', async () => {
    const { w, handler } = world();
    w.stored.daily = [{ date: '2026-10-01', clicks: 1, impressions: 2, ctr: 0.5, position: 3 }];
    w.google = { date: { status: 200, body: {} }, query: { status: 200, body: { rows: [] } }, page: { status: 200, body: {} } };
    const r = await read(await handler(req()));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'synced', outcome: 'no_data', dailyRows: 0, topRows: 0 });
    expect(w.calls.finish[0]).toEqual(['run-1', 'succeeded', null, [], []]);
    expect(w.stored.daily).toHaveLength(1);
    expect(w.runs[0].status).toBe('no_data');
  });

  it('queries the property bound to the run, ignoring any property or business sent by the browser', async () => {
    const { w, handler } = world();
    const r = await read(await handler(req({ siteUrl: OTHER_SITE, propertyId: 'prop-2', sourceId: 'x' })));
    expect(r.status).toBe(200);
    expect(w.calls.google.every((c) => c.url === QUERY_URL)).toBe(true);
  });
});

describe('gsc-sync: access control', () => {
  it('requires a session and answers preflight', async () => {
    const { w, handler } = world();
    expect((await read(await handler(req({}, { jwt: null })))).body.code).toBe('NOT_AUTHENTICATED');
    expect((await read(await handler(req({}, { jwt: 'forged' })))).status).toBe(401);
    expect((await handler(req(null, { method: 'OPTIONS' }))).status).toBe(200);
    expect((await read(await handler(req(null, { method: 'GET' })))).status).toBe(405);
    expect(w.calls.begin).toBe(0);
  });

  it('never syncs a business of another user and requires a choice between several', async () => {
    const { w, handler } = world();
    expect((await read(await handler(req({ businessId: OTHER_BIZ })))).body.code).toBe('FORBIDDEN');
    w.owned = [BIZ, OTHER_BIZ];
    expect((await read(await handler(req()))).body.code).toBe('BUSINESS_SELECTION_REQUIRED');
    w.owned = [OTHER_BIZ];
    expect((await read(await handler(req({ businessId: OTHER_BIZ })))).body.code).toBe('NOT_READY');
    expect(w.calls.begin).toBe(0);
    expect(w.calls.google).toHaveLength(0);
  });

  it('refuses to sync before a property is selected', async () => {
    const { w, handler } = world();
    w.source = { status: 'connecting', phase: 'select_property', selected: null };
    expect((await read(await handler(req()))).body.code).toBe('PROPERTY_REQUIRED');
    expect(w.calls.begin).toBe(0);
  });
});

describe('gsc-sync: tokens', () => {
  it('renews an expiring token through the CAS before calling Google', async () => {
    const { w, handler } = world();
    w.creds.expiresAt = new Date(NOW + 30_000).toISOString();
    expect((await read(await handler(req()))).status).toBe(200);
    expect(w.calls.token).toBe(1);
    expect(w.calls.google.every((c) => c.auth === `Bearer ${RENEWED}`)).toBe(true);
  });

  it('shares one renewal when the three parallel Google calls get a 401', async () => {
    const { w, handler } = world();
    w.validTokens = [RENEWED];
    expect((await read(await handler(req()))).status).toBe(200);
    expect(w.calls.token).toBe(1);
    expect(w.calls.google).toHaveLength(6);
  });

  it('records revoked credentials as a reconnect-required failure', async () => {
    const { w, handler } = world();
    w.creds.expiresAt = null;
    w.tokenResponse = { status: 400, body: { error: 'invalid_grant' } };
    const r = await read(await handler(req()));
    expect([r.status, r.body.code]).toEqual([409, 'GSC_REAUTH_REQUIRED']);
    expect(w.runs[0]).toMatchObject({ status: 'failed', error: 'GSC_REAUTH_REQUIRED' });
    expect(w.calls.google).toHaveLength(0);
  });
});

describe('gsc-sync: Google errors', () => {
  it.each([
    [403, 'GOOGLE_PERMISSION_DENIED', 403],
    [429, 'GOOGLE_RATE_LIMITED', 429],
    [500, 'GOOGLE_UNAVAILABLE', 502],
  ])('maps a Google %s to %s and saves nothing', async (googleStatus, code, status) => {
    const { w, handler } = world();
    w.google.query = { status: googleStatus };
    const r = await read(await handler(req()));
    expect([r.status, r.body.code]).toEqual([status, code]);
    expect(w.calls.finish).toEqual([['run-1', 'failed', code, [], []]]);
    expect(w.stored.daily).toEqual([]);
    expect(w.stored.top).toEqual([]);
  });

  it('maps a network failure to a temporary error', async () => {
    const { w, handler } = world();
    w.google.page = 'network';
    expect((await read(await handler(req()))).body.code).toBe('GOOGLE_UNAVAILABLE');
    expect(w.runs[0].error).toBe('GOOGLE_UNAVAILABLE');
  });

  it('rejects an implausible Google answer as a whole, without partial writes', async () => {
    const { w, handler } = world();
    w.google.date = { status: 200, body: { rows: [dailyRows[0], { keys: ['2026-11-22'], clicks: 9, impressions: 2, ctr: 1, position: 2 }] } };
    const r = await read(await handler(req()));
    expect([r.status, r.body.code]).toEqual([502, 'INVALID_GOOGLE_RESPONSE']);
    expect(w.calls.finish).toEqual([['run-1', 'failed', 'INVALID_GOOGLE_RESPONSE', [], []]]);
    expect(w.stored.top).toEqual([]);
  });
});

describe('gsc-sync: concurrency and property changes', () => {
  it('does not start a second sync while one is running', async () => {
    const { w, handler } = world();
    w.runs.push({ id: 'run-0', property: 'prop-1', status: 'running', error: null });
    expect((await read(await handler(req()))).body.code).toBe('SYNC_IN_PROGRESS');
    expect(w.calls.google).toHaveLength(0);
  });

  it('discards the result when the property changes during the run', async () => {
    const { w, handler } = world();
    w.onGoogle = () => {
      if (w.selectedProperty === 'prop-2') return;
      w.selectedProperty = 'prop-2';
      w.source.selected = OTHER_SITE;
      for (const r of w.runs) if (r.status === 'running') { r.status = 'failed'; r.error = 'PROPERTY_CHANGED'; }
    };
    const r = await read(await handler(req()));
    expect([r.status, r.body.code]).toEqual([409, 'PROPERTY_CHANGED']);
    expect(w.stored.daily).toEqual([]);
    expect(w.stored.top).toEqual([]);
  });

  it('reports a run closed by the server as superseded', async () => {
    const { w, handler } = world();
    w.onGoogle = () => { for (const r of w.runs) if (r.status === 'running') { r.status = 'failed'; r.error = 'STALE_RUN'; } };
    expect((await read(await handler(req()))).body.code).toBe('SYNC_SUPERSEDED');
    w.onGoogle = () => { w.runs.length = 0; };
    expect((await read(await handler(req()))).body.code).toBe('SYNC_SUPERSEDED');
    expect(w.stored.daily).toEqual([]);
  });

  it('a failed late run never marks the new property as failed', async () => {
    const { w, handler } = world();
    w.google.date = { status: 500 };
    w.onGoogle = () => { w.selectedProperty = 'prop-2'; };
    expect((await read(await handler(req()))).body.code).toBe('SYNC_SUPERSEDED');
    expect(w.source.status).toBe('connected');
  });
});

describe('Search Analytics parsing', () => {
  it('computes the last 28 final days in Pacific time', () => {
    expect(syncRange(NOW)).toEqual(RANGE);
    // 03:00 UTC on Dec 6 is still Dec 5 in California.
    expect(syncRange(Date.parse('2026-12-06T03:00:00Z'))).toEqual(RANGE);
  });

  it('keeps Google order as rank, limits to 10 and skips items the database cannot store', () => {
    const rows = [{ keys: [''], clicks: 0, impressions: 1, ctr: 0, position: 1 }, { keys: ['x'.repeat(2049)], clicks: 0, impressions: 1, ctr: 0, position: 1 }]
      .concat(Array.from({ length: 12 }, (_, i) => ({ keys: [`q${i}`], clicks: 12 - i, impressions: 100, ctr: (12 - i) / 100, position: 2 })));
    const top = parseTop({ rows }, 'query');
    expect(top.map((t) => [t.item, t.rank])).toEqual(Array.from({ length: 10 }, (_, i) => [`q${i}`, i + 1]));
  });

  it('rejects dates outside the range, duplicates and malformed bodies', () => {
    const row = (d: string) => ({ keys: [d], clicks: 0, impressions: 0, ctr: 0 });
    expect(parseDaily({ rows: [row('2026-11-05')] }, RANGE)).toEqual([{ date: '2026-11-05', clicks: 0, impressions: 0, ctr: 0, position: null }]);
    expect(() => parseDaily({ rows: [row('2026-12-03')] }, RANGE)).toThrow();
    expect(() => parseDaily({ rows: [row('2026-11-10'), row('2026-11-10')] }, RANGE)).toThrow();
    expect(() => parseDaily({ rows: 'x' }, RANGE)).toThrow();
    expect(() => parseDaily(null, RANGE)).toThrow();
    expect(() => parseTop({ rows: [{ keys: ['a'], clicks: 1, impressions: 5, ctr: 2, position: 1 }] }, 'page')).toThrow();
    expect(() => parseTop({ rows: [{ keys: ['a'], clicks: 1, impressions: 5, ctr: 0.2, position: 0.5 }] }, 'page')).toThrow();
  });
});

describe('Search Console card sync state', () => {
  it('shows a run as in progress only within the server timeout', () => {
    const run = { status: 'running' as const, errorCode: null, startedAt: new Date(NOW - 60_000).toISOString(), dailyRows: 0 };
    expect(isGSCSyncRunning(run, NOW)).toBe(true);
    expect(isGSCSyncRunning({ ...run, startedAt: new Date(NOW - 16 * 60_000).toISOString() }, NOW)).toBe(false);
    expect(isGSCSyncRunning({ ...run, status: 'no_data' }, NOW)).toBe(false);
    expect(isGSCSyncRunning(null, NOW)).toBe(false);
  });

  it('has a plain message for every sync outcome', () => {
    for (const code of ['PROPERTY_REQUIRED', 'SYNC_IN_PROGRESS', 'PROPERTY_CHANGED', 'SYNC_SUPERSEDED', 'INVALID_GOOGLE_RESPONSE', 'GSC_REAUTH_REQUIRED', 'GOOGLE_PERMISSION_DENIED', 'GOOGLE_RATE_LIMITED', 'GOOGLE_UNAVAILABLE']) {
      expect(gscErrorMessage(code, 'es')).not.toBe(gscErrorMessage('UNKNOWN', 'es'));
    }
    expect(GSC_SYNC_COPY.es.noData).toContain('todavía no tiene estadísticas');
  });

  it('the browser code never handles Google tokens', async () => {
    const { readFileSync } = await import('node:fs');
    const files = ['engine.ts', 'repositories.ts', 'SourceCard.tsx', 'SourceManager.tsx', 'gscStatus.ts']
      .map((f) => readFileSync(`src/features/reality-engine/${f}`, 'utf8')).join('\n');
    expect(files).not.toMatch(/gsc_read_credentials|refresh_token|access_token/);
  });
});
