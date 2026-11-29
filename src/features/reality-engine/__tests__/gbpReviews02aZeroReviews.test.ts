import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHandler, parseReviewsSummary, type SyncDeps } from '../../../../supabase/functions/gbp-sync/handler.ts';
import type { CredentialStore } from '../../../../supabase/functions/gbp-sync/gbpToken.ts';

const NOW = new Date('2026-11-29T00:00:00Z');
const EARLIER = '2026-11-01T10:00:00.000Z';
const USER = 'user-1';
const OTHER_USER = 'user-2';
const BIZ = 'biz-1';
const OTHER_BIZ = 'biz-2';
const SELECTION = { accountId: 'accounts/123', locationId: 'locations/456', locationName: 'Gopik', businessId: BIZ };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const raw = (body: string, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
type Row = Record<string, unknown>;

function harness(reviews: () => Response, previousReviews?: Row) {
  const gbp: Row = { id: 'src-1', status: 'connected', metadata: { phase: 'connected' }, verified_profile: null, verified_at: null };
  const rows = new Map<string, Row>();
  if (previousReviews) rows.set(`${USER}|${BIZ}`, { ...previousReviews });
  const store: CredentialStore = {
    read: async () => ({ accessToken: 'ya29.T', refreshToken: '1//R', expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString() }),
    write: async () => true,
  };
  const fetchFn = vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/reviews') ? reviews() : json({ name: 'locations/456', title: 'Gopik Digital' }));
  const deps: SyncDeps = {
    getUserId: async (jwt) => (jwt === 'good' ? USER : jwt === 'other' ? OTHER_USER : null),
    getOwnBusinessId: async (u) => (u === USER ? BIZ : u === OTHER_USER ? OTHER_BIZ : null),
    loadSource: async (u, b) => (u === USER && b === BIZ ? { id: 'src-1', status: String(gbp.status), metadata: gbp.metadata as Row } : null),
    credentials: () => store,
    updateSource: async (u, id, patch) => { if (u !== USER || id !== 'src-1') return false; Object.assign(gbp, patch); return true; },
    upsertReviews: async (u, b, row) => { rows.set(`${u}|${b}`, { ...rows.get(`${u}|${b}`), ...row }); return true; },
    addEvent: async () => undefined,
    fetch: fetchFn as unknown as typeof fetch,
    env: (n) => ({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's' } as Record<string, string>)[n],
    now: () => NOW,
  };
  const call = async (body: unknown = SELECTION, jwt = 'good') => {
    const res = await createHandler(deps)(new Request('https://x/gbp-sync', {
      method: 'POST', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  };
  return { gbp, rows, reviews: () => rows.get(`${USER}|${BIZ}`), fetchFn, call };
}

afterEach(() => vi.restoreAllMocks());
const silence = () => { vi.spyOn(console, 'error').mockImplementation(() => undefined); vi.spyOn(console, 'warn').mockImplementation(() => undefined); };
const ZERO = { verified: true, count: 0, averageRating: null };

describe('GBP-REVIEWS-02A · parseReviewsSummary', () => {
  it('empty valid JSON with no reviews is a confirmed zero', () => {
    expect(parseReviewsSummary({})).toEqual(ZERO);
  });
  it('reviews: [] without a counter is a confirmed zero', () => {
    expect(parseReviewsSummary({ reviews: [] })).toEqual(ZERO);
  });
  it('totalReviewCount: 0 stays a confirmed zero', () => {
    expect(parseReviewsSummary({ totalReviewCount: 0 })).toEqual(ZERO);
    expect(parseReviewsSummary({ totalReviewCount: 0, reviews: [] })).toEqual(ZERO);
  });
  it('a positive counter keeps the current behaviour', () => {
    expect(parseReviewsSummary({ totalReviewCount: 5, averageRating: 4.6, reviews: [{}] })).toEqual({ verified: true, count: 5, averageRating: 4.6 });
    expect(parseReviewsSummary({ totalReviewCount: '5' })).toMatchObject({ verified: true, count: 5 });
  });
  it('a missing counter with reviews present is rejected', () => {
    expect(parseReviewsSummary({ reviews: [{ reviewId: 'r1' }] }).verified).toBe(false);
  });
  it('a missing counter with pagination is rejected', () => {
    expect(parseReviewsSummary({ nextPageToken: 'abc' }).verified).toBe(false);
    expect(parseReviewsSummary({ reviews: [], nextPageToken: 'abc' }).verified).toBe(false);
    expect(parseReviewsSummary({ reviews: [], nextPageToken: '' }).verified).toBe(false);
  });
  it('an error object or any other indicator is rejected', () => {
    expect(parseReviewsSummary({ error: { code: 500 } }).verified).toBe(false);
    expect(parseReviewsSummary({ reviews: [], error: {} }).verified).toBe(false);
    expect(parseReviewsSummary({ reviews: [], averageRating: 4.2 }).verified).toBe(false);
    expect(parseReviewsSummary({ reviews: null }).verified).toBe(false);
    expect(parseReviewsSummary({ reviews: {} }).verified).toBe(false);
    expect(parseReviewsSummary({ reviews: '' }).verified).toBe(false);
    expect(parseReviewsSummary(JSON.parse('{"__proto__": {"x": 1}}')).verified).toBe(false);
  });
  it('negative, decimal, null, empty and wrongly typed counters are rejected', () => {
    for (const totalReviewCount of [-1, 2.5, null, '', ' ', '1.5', '-1', true, [], {}, [0], 'cero', Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseReviewsSummary({ totalReviewCount }).verified).toBe(false);
      expect(parseReviewsSummary({ totalReviewCount, reviews: [] }).verified).toBe(false);
    }
  });
  it('non-object bodies are rejected', () => {
    for (const body of [null, undefined, [], [0], 0, '', 'ok', true]) expect(parseReviewsSummary(body).verified).toBe(false);
  });
});

describe('GBP-REVIEWS-02A · sync with a business without reviews', () => {
  for (const [label, body] of [['{}', {}], ['{ reviews: [] }', { reviews: [] }]] as const) {
    it(`200 ${label}: reviews connected with zero, like an explicit zero`, async () => {
      const h = harness(() => json(body), { status: 'error', last_error: 'REVIEWS_INVALID_RESPONSE', last_sync_at: EARLIER });
      const { body: res } = await h.call();
      expect(res).toMatchObject({ success: true, status: 'connected', reviewCount: 0, reviewsStatus: 'connected' });
      expect(h.gbp.verified_profile).toMatchObject({ totalReviews: 0, averageRating: null });
      expect(h.reviews()).toMatchObject({ status: 'connected', last_error: null, last_sync_at: NOW.toISOString(), metadata: { linkedToGBP: true, reviewCount: 0 } });

      const explicit = harness(() => json({ totalReviewCount: 0 }));
      await explicit.call();
      expect(h.reviews()).toEqual(explicit.reviews());
    });
  }

  const failures: [string, () => Response, string, string][] = [
    ['401', () => json({}, 401), 'REVIEWS_PERMISSION_DENIED', 'permissions_required'],
    ['403', () => json({ reviews: [] }, 403), 'REVIEWS_PERMISSION_DENIED', 'permissions_required'],
    ['429', () => json({}, 429), 'REVIEWS_QUOTA_UNAVAILABLE', 'error'],
    ['500', () => json({}, 500), 'REVIEWS_FETCH_FAILED', 'error'],
    ['502', () => json({ reviews: [] }, 502), 'REVIEWS_FETCH_FAILED', 'error'],
    ['503', () => json({}, 503), 'REVIEWS_FETCH_FAILED', 'error'],
    ['200 invalid JSON', () => raw('{not json'), 'REVIEWS_INVALID_RESPONSE', 'error'],
    ['200 empty body', () => raw(''), 'REVIEWS_INVALID_RESPONSE', 'error'],
    ['200 null', () => json(null), 'REVIEWS_INVALID_RESPONSE', 'error'],
    ['200 reviews without counter', () => json({ reviews: [{ reviewId: 'r1' }] }), 'REVIEWS_INVALID_RESPONSE', 'error'],
    ['200 pagination without counter', () => json({ reviews: [], nextPageToken: 'n' }), 'REVIEWS_INVALID_RESPONSE', 'error'],
    ['200 error envelope', () => json({ error: { code: 403 } }), 'REVIEWS_INVALID_RESPONSE', 'error'],
    ['200 null counter', () => json({ totalReviewCount: null }), 'REVIEWS_INVALID_RESPONSE', 'error'],
    ['200 empty counter', () => json({ totalReviewCount: '' }), 'REVIEWS_INVALID_RESPONSE', 'error'],
  ];
  for (const [label, reviews, code, status] of failures) {
    it(`${label}: never becomes zero and keeps the previous count`, async () => {
      silence();
      const previous = { status: 'connected', last_error: null, last_sync_at: EARLIER, metadata: { linkedToGBP: true, reviewCount: 4 } };
      const h = harness(reviews, previous);
      const { body } = await h.call();
      expect(body).toMatchObject({ success: true, reviewCount: null, reviewsStatus: status });
      expect(h.gbp.verified_profile).not.toHaveProperty('totalReviews');
      expect(h.reviews()).toMatchObject({ status, last_error: code, last_sync_at: EARLIER, metadata: { reviewCount: 4 } });
    });
  }
});

describe('GBP-REVIEWS-02A · isolation and ordering', () => {
  it('a zero result is written only for the caller and their own business', async () => {
    const h = harness(() => json({}));
    await h.call();
    expect([...h.rows.keys()]).toEqual([`${USER}|${BIZ}`]);
  });

  it('another user or a foreign business cannot trigger the zero write', async () => {
    const h = harness(() => json({}));
    expect((await h.call({ ...SELECTION, businessId: OTHER_BIZ })).status).toBe(403);
    expect((await h.call(SELECTION, 'other')).body.success).toBe(false);
    expect((await h.call(SELECTION, 'bad')).status).toBe(401);
    expect(h.fetchFn).not.toHaveBeenCalled();
    expect(h.rows.size).toBe(0);
  });

  it('a later failure does not erase a zero confirmed by an earlier sync', async () => {
    silence();
    const confirmed = harness(() => json({}));
    await confirmed.call();
    const later = harness(() => json({}, 503), confirmed.reviews());
    await later.call();
    expect(later.reviews()).toMatchObject({ status: 'error', last_sync_at: NOW.toISOString(), metadata: { reviewCount: 0 } });
  });
});
