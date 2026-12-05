import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { createHandler as createList } from '../../../../supabase/functions/gsc-list-properties/handler.ts';
import {
  createHandler as createSelect, type SelectDeps, type SelectResult, type SyncResult,
} from '../../../../supabase/functions/gsc-select-property/handler.ts';
import {
  GOOGLE_TOKEN_URL, GSC_SITES_URL, parseSites, type Credentials, type Site, type SourceRow,
} from '../../../../supabase/functions/gscProperties.ts';
import { ActiveBusinessError } from '../../../../supabase/functions/activeBusiness.ts';
import { sourceDisplayStatus } from '../sourceStatus';
import { gscPropertyName } from '../gscStatus';
import { getSourceEntry } from '../registry';
import type { ConnectedSource } from '../types';

const NOW = Date.parse('2026-12-05T10:00:00Z');
const USER = '11111111-1111-4111-8111-111111111111';
const BIZ = '22222222-2222-4222-8222-222222222222';
const OTHER_BIZ = '33333333-3333-4333-8333-333333333333';
const SOURCE = '44444444-4444-4444-8444-444444444444';
const ACCESS = 'ya29.secret-access';
const REFRESH = '1//secret-refresh';
const RENEWED = 'ya29.secret-renewed';
const SECRETS = [ACCESS, REFRESH, RENEWED, 'client-secret'];
const ENV: Record<string, string> = { GOOGLE_CLIENT_ID: 'client-id', GOOGLE_CLIENT_SECRET: 'client-secret' };
const SITES = [
  { siteUrl: 'https://www.example.com/', permissionLevel: 'siteFullUser' },
  { siteUrl: 'https://unverified.example/', permissionLevel: 'siteUnverifiedUser' },
  { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
];

type Prop = { id: string; siteUrl: string; permissionLevel: string; selected: boolean };
type Run = { id: string; status: 'running' | 'failed'; error: string | null };

function world() {
  const w = {
    source: { id: SOURCE, userId: USER, businessId: BIZ, status: 'connecting', phase: 'select_property' as string | null, external: null as string | null, verifiedAt: null as string | null },
    creds: { accessToken: ACCESS as string | null, refreshToken: REFRESH, expiresAt: new Date(NOW + 30 * 60_000).toISOString() as string | null },
    sites: SITES as unknown[] | undefined,
    sitesStatus: [] as number[],
    sitesError: false,
    tokenResponse: { status: 200, body: { access_token: RENEWED, expires_in: 3600 } as Record<string, unknown> },
    casResult: null as boolean | null,
    afterLostCas: null as Credentials | null,
    props: [] as Prop[],
    runs: [] as Run[],
    writes: 0,
    calls: { token: 0, sites: 0, cas: [] as unknown[][], select: [] as unknown[][] },
    owned: [BIZ] as string[],
    selectOverride: null as SelectResult | null,
  };
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === GOOGLE_TOKEN_URL) {
      w.calls.token++;
      expect(String(init?.body)).toContain('grant_type=refresh_token');
      return new Response(JSON.stringify(w.tokenResponse.body), { status: w.tokenResponse.status });
    }
    if (url === GSC_SITES_URL) {
      w.calls.sites++;
      if (w.sitesError) throw new TypeError('network down');
      const status = w.sitesStatus.shift() ?? 200;
      if (status !== 200) return new Response('{}', { status });
      return new Response(JSON.stringify(w.sites === undefined ? {} : { siteEntry: w.sites }), { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  });
  const deps: SelectDeps = {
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
    findSource: async (userId, businessId): Promise<SourceRow | null> => {
      const s = w.source;
      if (s.userId !== userId || s.businessId !== businessId) return null;
      return { id: s.id, status: s.status, phase: s.phase, selectedSiteUrl: (s.status === 'connected' || s.status === 'error') ? s.external : null };
    },
    readCredentials: async (id) => {
      if (id !== SOURCE) return null;
      if (w.afterLostCas && w.calls.cas.length > 0) return w.afterLostCas;
      return { ...w.creds };
    },
    refreshCredentials: async (id, expected, next) => {
      w.calls.cas.push([id, expected, next]);
      if (w.casResult !== null) return w.casResult;
      if (expected.accessToken !== w.creds.accessToken || expected.refreshToken !== w.creds.refreshToken) return false;
      w.creds = { accessToken: next.accessToken, refreshToken: next.refreshToken ?? w.creds.refreshToken, expiresAt: next.expiresAt };
      return true;
    },
    fetch: fetchImpl as unknown as typeof fetch,
    syncProperties: async (id, sites: Site[]): Promise<SyncResult> => {
      if (id !== SOURCE || w.source.status === 'disconnected') return 'NOT_READY';
      w.writes++;
      const urls = new Set(sites.map(s => s.siteUrl));
      for (const p of w.props) if (!urls.has(p.siteUrl)) { p.permissionLevel = 'siteUnverifiedUser'; p.selected = false; }
      for (const s of sites) {
        const p = w.props.find(x => x.siteUrl === s.siteUrl);
        if (p) { p.permissionLevel = s.permissionLevel; if (!s.usable) p.selected = false; }
        else w.props.push({ id: `prop-${w.props.length + 1}`, siteUrl: s.siteUrl, permissionLevel: s.permissionLevel, selected: false });
      }
      return 'SYNCED';
    },
    findPropertyId: async (id, siteUrl) => w.props.find(p => p.siteUrl === siteUrl)?.id ?? null,
    selectProperty: async (sourceId, userId, businessId, propertyId) => {
      w.calls.select.push([sourceId, userId, businessId, propertyId]);
      if (w.selectOverride) return w.selectOverride;
      const s = w.source;
      if (s.id !== sourceId || s.userId !== userId || s.businessId !== businessId) return 'NOT_FOUND';
      const prop = w.props.find(p => p.id === propertyId);
      if (!prop) return 'NOT_FOUND';
      if (prop.permissionLevel === 'siteUnverifiedUser') return 'PROPERTY_NOT_ELIGIBLE';
      w.writes++;
      const same = s.external === prop.siteUrl;
      if (!prop.selected || !same) for (const r of w.runs) if (r.status === 'running') { r.status = 'failed'; r.error = 'PROPERTY_CHANGED'; }
      for (const p of w.props) p.selected = p.id === propertyId;
      if (!same) s.verifiedAt = null;
      s.status = 'connected'; s.phase = 'ready'; s.external = prop.siteUrl;
      return 'SELECTED';
    },
  };
  return { w, deps };
}

function req(body: unknown, opts: { jwt?: string | null; method?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const jwt = opts.jwt === undefined ? 'valid-jwt' : opts.jwt;
  if (jwt) headers.Authorization = `Bearer ${jwt}`;
  return new Request('https://fn.local/', { method: opts.method ?? 'POST', headers, body: opts.method === 'OPTIONS' || opts.method === 'GET' ? undefined : JSON.stringify(body) });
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

// ─── Listing ────────────────────────────────────────────────────────────────

describe('gsc-list-properties', () => {
  it('returns the accessible properties with type and permission, usable first and domain first', async () => {
    const { deps, w } = world();
    const r = await read(await createList(deps)(req({ businessId: BIZ })));
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('ok');
    expect(r.body.properties.map((p: { siteUrl: string }) => p.siteUrl)).toEqual(['sc-domain:example.com', 'https://www.example.com/', 'https://unverified.example/']);
    expect(r.body.properties[0]).toEqual({ siteUrl: 'sc-domain:example.com', type: 'domain', permissionLevel: 'siteOwner', usable: true, selected: false });
    expect(r.body.properties[2]).toMatchObject({ type: 'url_prefix', usable: false });
    expect(r.body.selectedSiteUrl).toBeNull();
    expect(w.writes).toBe(0);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(r.headers.get('Cache-Control')).toBe('no-store');
  });

  it('rejects a request without a session', async () => {
    const { deps, w } = world();
    expect((await read(await createList(deps)(req({}, { jwt: null })))).body.code).toBe('NOT_AUTHENTICATED');
    expect((await read(await createList(deps)(req({}, { jwt: 'forged' })))).status).toBe(401);
    expect(w.calls.sites).toBe(0);
  });

  it('answers preflight and refuses other methods', async () => {
    const { deps } = world();
    const pre = await createList(deps)(req(null, { method: 'OPTIONS' }));
    expect(pre.status).toBe(200);
    expect(pre.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
    expect((await createList(deps)(req({}, { method: 'GET' }))).status).toBe(405);
  });

  it('handles a Google account without properties', async () => {
    const { deps, w } = world();
    w.sites = undefined;
    const r = await read(await createList(deps)(req({})));
    expect(r.status).toBe(200);
    expect(r.body.properties).toEqual([]);
  });

  it('renews an expired token through the CAS before calling Google', async () => {
    const { deps, w } = world();
    w.creds.expiresAt = new Date(NOW - 1000).toISOString();
    const r = await read(await createList(deps)(req({})));
    expect(r.status).toBe(200);
    expect(w.calls.token).toBe(1);
    expect(w.calls.cas[0]).toEqual([SOURCE, { accessToken: ACCESS, refreshToken: REFRESH }, { accessToken: RENEWED, refreshToken: null, expiresAt: '2026-12-05T10:59:59.000Z' }]);
    const auth = (deps.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.find(c => c[0] === GSC_SITES_URL)?.[1]?.headers;
    expect(auth).toEqual({ Authorization: `Bearer ${RENEWED}` });
  });

  it('renews a token about to expire and retries once after a Google 401', async () => {
    const near = world();
    near.w.creds.expiresAt = new Date(NOW + 30_000).toISOString();
    expect((await createList(near.deps)(req({}))).status).toBe(200);
    expect(near.w.calls.token).toBe(1);

    const revoked = world();
    revoked.w.sitesStatus = [401];
    expect((await read(await createList(revoked.deps)(req({})))).status).toBe(200);
    expect(revoked.w.calls.token).toBe(1);
    expect(revoked.w.calls.sites).toBe(2);

    const twice = world();
    twice.w.sitesStatus = [401, 401];
    expect((await read(await createList(twice.deps)(req({})))).body.code).toBe('GSC_REAUTH_REQUIRED');
  });

  it('uses the winner token when a concurrent refresh wins, and never overwrites it', async () => {
    const { deps, w } = world();
    w.creds.expiresAt = new Date(NOW - 1000).toISOString();
    w.casResult = false;
    w.afterLostCas = { accessToken: 'ya29.winner', refreshToken: REFRESH, expiresAt: new Date(NOW + 3_000_000).toISOString() };
    expect((await read(await createList(deps)(req({})))).status).toBe(200);
    expect(w.calls.cas).toHaveLength(1);

    const lost = world();
    lost.w.creds.expiresAt = new Date(NOW - 1000).toISOString();
    lost.w.casResult = false;
    const r = await read(await createList(lost.deps)(req({})));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('CONCURRENT_UPDATE');
  });

  it('asks to reconnect when Google revokes the refresh token', async () => {
    const { deps, w } = world();
    w.creds.accessToken = null;
    w.tokenResponse = { status: 400, body: { error: 'invalid_grant' } };
    const r = await read(await createList(deps)(req({})));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('GSC_REAUTH_REQUIRED');
    expect(w.calls.cas).toHaveLength(0);
  });

  it('maps Google permission, rate-limit, server and network errors', async () => {
    for (const [status, code, http] of [[403, 'GOOGLE_PERMISSION_DENIED', 403], [429, 'GOOGLE_RATE_LIMITED', 429], [500, 'GOOGLE_UNAVAILABLE', 502]] as const) {
      const { deps, w } = world();
      w.sitesStatus = [status];
      const r = await read(await createList(deps)(req({})));
      expect([r.status, r.body.code]).toEqual([http, code]);
    }
    const { deps, w } = world();
    w.sitesError = true;
    expect((await read(await createList(deps)(req({})))).body.code).toBe('GOOGLE_UNAVAILABLE');
  });

  it('refuses sources that are not authorised', async () => {
    for (const [status, phase] of [['connecting', 'authorizing'], ['disconnected', null]] as const) {
      const { deps, w } = world();
      w.source.status = status; w.source.phase = phase;
      const r = await read(await createList(deps)(req({})));
      expect([r.status, r.body.code]).toEqual([409, 'NOT_READY']);
      expect(w.calls.sites).toBe(0);
    }
  });

  it('marks the current property of a connected source', async () => {
    const { deps, w } = world();
    w.source.status = 'connected'; w.source.phase = 'ready'; w.source.external = 'https://www.example.com/';
    const r = await read(await createList(deps)(req({})));
    expect(r.body.selectedSiteUrl).toBe('https://www.example.com/');
    expect(r.body.properties.filter((p: { selected: boolean }) => p.selected)).toHaveLength(1);
  });

  it('never resolves a business the user does not own', async () => {
    const { deps, w } = world();
    expect((await read(await createList(deps)(req({ businessId: OTHER_BIZ })))).body.code).toBe('FORBIDDEN');
    expect((await read(await createList(deps)(req({ businessId: 'x y' })))).status).toBe(403);
    w.owned = [BIZ, OTHER_BIZ];
    expect((await read(await createList(deps)(req({})))).body.code).toBe('BUSINESS_SELECTION_REQUIRED');
    expect(w.calls.sites).toBe(0);
  });

  it('reports a missing Google configuration', async () => {
    const { deps } = world();
    deps.env = () => undefined;
    const r = await read(await createList(deps)(req({})));
    expect([r.status, r.body.code]).toEqual([503, 'NOT_CONFIGURED']);
  });
});

describe('parseSites', () => {
  it('keeps Google ids exactly, drops invalid entries and duplicates', () => {
    const sites = parseSites({ siteEntry: [
      { siteUrl: 'https://A.test/Blog/', permissionLevel: 'siteOwner' },
      { siteUrl: 'https://A.test/Blog/', permissionLevel: 'siteRestrictedUser' },
      { siteUrl: 'https://no-slash.test', permissionLevel: 'siteOwner' },
      { siteUrl: 'sc-domain:ok.test', permissionLevel: 'siteGod' },
      null,
    ] });
    expect(sites).toEqual([{ siteUrl: 'https://A.test/Blog/', type: 'url_prefix', permissionLevel: 'siteOwner', usable: true }]);
  });

  it('throws on a malformed body', () => {
    expect(() => parseSites(null)).toThrow();
    expect(() => parseSites({ siteEntry: 'x' })).toThrow();
  });
});

// ─── Selection ──────────────────────────────────────────────────────────────

describe('gsc-select-property', () => {
  it('selects a property from the live list with server-resolved ids', async () => {
    const { deps, w } = world();
    const r = await read(await createSelect(deps)(req({ businessId: BIZ, siteUrl: 'sc-domain:example.com', userId: 'attacker', sourceId: 'other' })));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'selected', property: { siteUrl: 'sc-domain:example.com', type: 'domain', permissionLevel: 'siteOwner' }, changed: false });
    expect(w.calls.select).toEqual([[SOURCE, USER, BIZ, w.props.find(p => p.siteUrl === 'sc-domain:example.com')!.id]]);
    expect(w.source).toMatchObject({ status: 'connected', phase: 'ready', external: 'sc-domain:example.com', verifiedAt: null });
    expect(w.props).toHaveLength(3);
    expect(w.props.filter(p => p.selected)).toHaveLength(1);
  });

  it('rejects a request without a session', async () => {
    const { deps, w } = world();
    expect((await read(await createSelect(deps)(req({ siteUrl: 'sc-domain:example.com' }, { jwt: null })))).status).toBe(401);
    expect(w.writes).toBe(0);
  });

  it('refuses properties that are not in the accessible list, without writing', async () => {
    const cases: [unknown, string, number][] = [
      ['sc-domain:attacker.test', 'PROPERTY_NOT_ACCESSIBLE', 403],
      ['https://WWW.example.com/', 'PROPERTY_NOT_ACCESSIBLE', 403],
      ['https://unverified.example/', 'PROPERTY_NOT_ELIGIBLE', 403],
      [' sc-domain:example.com', 'INVALID_PROPERTY', 400],
      [42, 'INVALID_PROPERTY', 400],
      [undefined, 'INVALID_PROPERTY', 400],
    ];
    for (const [siteUrl, code, status] of cases) {
      const { deps, w } = world();
      const r = await read(await createSelect(deps)(req({ siteUrl })));
      expect([r.status, r.body.code]).toEqual([status, code]);
      expect(w.writes).toBe(0);
      expect(w.calls.select).toHaveLength(0);
    }
  });

  it('blocks selection for a business of another user', async () => {
    const { deps, w } = world();
    const r = await read(await createSelect(deps)(req({ businessId: OTHER_BIZ, siteUrl: 'sc-domain:example.com' })));
    expect([r.status, r.body.code]).toEqual([403, 'FORBIDDEN']);
    expect(w.calls.sites).toBe(0);
    expect(w.writes).toBe(0);
  });

  it('is idempotent when the same property is selected again', async () => {
    const { deps, w } = world();
    await createSelect(deps)(req({ siteUrl: 'sc-domain:example.com' }));
    w.runs.push({ id: 'run-1', status: 'running', error: null });
    w.source.verifiedAt = '2026-12-05T09:00:00Z';
    const r = await read(await createSelect(deps)(req({ siteUrl: 'sc-domain:example.com' })));
    expect(r.body.changed).toBe(false);
    expect(w.props).toHaveLength(3);
    expect(w.runs[0].status).toBe('running');
    expect(w.source.verifiedAt).toBe('2026-12-05T09:00:00Z');
  });

  it('changing the property closes running syncs and resets verification', async () => {
    const { deps, w } = world();
    await createSelect(deps)(req({ siteUrl: 'sc-domain:example.com' }));
    w.runs.push({ id: 'run-1', status: 'running', error: null });
    w.source.verifiedAt = '2026-12-05T09:00:00Z';
    const r = await read(await createSelect(deps)(req({ siteUrl: 'https://www.example.com/' })));
    expect(r.body.changed).toBe(true);
    expect(w.runs[0]).toMatchObject({ status: 'failed', error: 'PROPERTY_CHANGED' });
    expect(w.source).toMatchObject({ external: 'https://www.example.com/', verifiedAt: null });
    expect(w.props.filter(p => p.selected).map(p => p.siteUrl)).toEqual(['https://www.example.com/']);
  });

  it('maps database refusals to controlled responses', async () => {
    for (const [result, code, status] of [['NOT_READY', 'NOT_READY', 409], ['NOT_FOUND', 'NOT_READY', 409], ['PROPERTY_NOT_ELIGIBLE', 'PROPERTY_NOT_ELIGIBLE', 403], ['INVALID_INPUT', 'INTERNAL_ERROR', 500]] as const) {
      const { deps, w } = world();
      w.selectOverride = result;
      const r = await read(await createSelect(deps)(req({ siteUrl: 'sc-domain:example.com' })));
      expect([r.status, r.body.code]).toEqual([status, code]);
    }
  });

  it('renews an expired token before checking the list', async () => {
    const { deps, w } = world();
    w.creds.expiresAt = null;
    expect((await read(await createSelect(deps)(req({ siteUrl: 'sc-domain:example.com' })))).status).toBe(200);
    expect(w.calls.token).toBe(1);
    expect(w.creds.accessToken).toBe(RENEWED);
  });
});

// ─── Card status ────────────────────────────────────────────────────────────

describe('Search Console card status', () => {
  const entry = getSourceEntry('search_console')!;
  const row = (patch: Partial<ConnectedSource>) =>
    ({ id: 's', source_type: 'search_console', status: 'connected', metadata: { phase: 'ready' }, last_error: null, external_account_id: null, verified_at: null, ...patch } as unknown as ConnectedSource);

  it('shows the pending-first-sync state after selecting, and verified after a sync', () => {
    expect(sourceDisplayStatus(entry, row({ external_account_id: 'sc-domain:example.com' }), undefined, NOW)).toBe('awaiting_sync');
    expect(sourceDisplayStatus(entry, row({ status: 'connecting', metadata: { phase: 'select_property' } }), undefined, NOW)).toBe('authorized');
    expect(sourceDisplayStatus(entry, row({ external_account_id: 'sc-domain:example.com', verified_at: '2026-12-05T09:00:00Z' }), undefined, NOW)).toBe('verified');
  });

  it('shows domain properties without the technical prefix', () => {
    expect(gscPropertyName('sc-domain:example.com')).toBe('example.com');
    expect(gscPropertyName('https://www.example.com/')).toBe('https://www.example.com/');
  });
});
