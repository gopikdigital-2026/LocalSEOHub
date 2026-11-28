import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { sourceDisplayStatus, STATUS_LABELS, type SourceDisplayStatus } from '../sourceStatus';
import { SourceCard } from '../SourceCard';
import { getSourceEntry } from '../registry';
import type { ConnectedSource, SourceStatus, SourceType } from '../types';
import { handle, type Deps } from '../../../../supabase/functions/gbp-reviews/handler.ts';

const ROOT = join(__dirname, '../../../..');
const VERIFIED = '2026-11-28T16:44:50.000Z';

const row = (source_type: SourceType, status: SourceStatus, over: Partial<ConnectedSource> = {}): ConnectedSource => ({
  id: source_type, user_id: 'u', business_id: 'b', source_type, status, external_account_id: null, external_location_id: null,
  token_expires_at: null, last_sync_at: null, last_error: null, metadata: {}, verified_profile: null, verified_at: null,
  created_at: '', updated_at: '', ...over,
});
const reviews = getSourceEntry('reviews')!;
const gbpOk = row('google_business', 'connected', { verified_at: VERIFIED });
const card = (source: ConnectedSource | undefined, status: SourceDisplayStatus) =>
  renderToStaticMarkup(<SourceCard entry={reviews} source={source} status={status} busy={false} lang="es" onConnect={() => undefined} onDisconnect={() => undefined} />);

describe('GBP-REVIEWS-01C · Reviews card in /fuentes', () => {
  it('GBP disconnected: reviews stay pending, even with a stale connected row', () => {
    expect(sourceDisplayStatus(reviews, undefined, undefined)).toBe('pending');
    expect(sourceDisplayStatus(reviews, row('reviews', 'connected'), row('google_business', 'disconnected'))).toBe('pending');
    expect(sourceDisplayStatus(reviews, row('reviews', 'permissions_required'), row('google_business', 'disconnected'))).toBe('pending');
  });

  it('GBP connected and reviews available: verified with the real count', () => {
    const src = row('reviews', 'connected', { metadata: { reviewCount: 12 } });
    expect(sourceDisplayStatus(reviews, src, gbpOk)).toBe('verified');
    expect(card(src, 'verified')).toContain('12 reseñas en tu ficha de Google');
  });

  it('GBP connected, reviews permissions_required: «Faltan permisos», never «Pendiente de conexión» nor a stale count', () => {
    const src = row('reviews', 'permissions_required', { last_error: 'REVIEWS_PERMISSION_DENIED', metadata: { reviewCount: 0 } });
    expect(sourceDisplayStatus(reviews, src, gbpOk)).toBe('permissions');
    const html = card(src, 'permissions');
    expect(html).toContain(STATUS_LABELS.es.permissions);
    expect(html).not.toContain(STATUS_LABELS.es.pending);
    expect(html).not.toContain('reseñas en tu ficha');
    expect(html).not.toContain('REVIEWS_PERMISSION_DENIED');
    expect(html).toContain('Tu ficha sigue conectada');
  });

  it('GBP connected, reviews in error: «Error de conexión» without raw codes or a stale count', () => {
    const src = row('reviews', 'error', { last_error: 'REVIEWS_FETCH_FAILED', metadata: { reviewCount: 7 } });
    expect(sourceDisplayStatus(reviews, src, gbpOk)).toBe('error');
    const html = card(src, 'error');
    expect(html).toContain(STATUS_LABELS.es.error);
    expect(html).not.toContain('REVIEWS_FETCH_FAILED');
    expect(html).not.toContain('reseñas en tu ficha');
  });

  it('a GBP row that is connected but not server-verified never promotes reviews', () => {
    expect(sourceDisplayStatus(reviews, row('reviews', 'connected'), row('google_business', 'connected'))).toBe('pending');
    expect(sourceDisplayStatus(reviews, row('reviews', 'permissions_required'), row('google_business', 'connected'))).toBe('pending');
  });

  it('GBP itself in error or missing permissions keeps reviews unavailable', () => {
    expect(sourceDisplayStatus(reviews, row('reviews', 'connected'), row('google_business', 'error'))).toBe('unavailable');
    expect(sourceDisplayStatus(reviews, row('reviews', 'connected'), row('google_business', 'permissions_required'))).toBe('unavailable');
  });
});

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
const listReq = () => new Request('https://x.test/gbp-reviews', { method: 'POST', body: JSON.stringify({ action: 'list' }) });

function deps(google: () => Response, over: Partial<Deps> = {}): Deps {
  return {
    authorize: vi.fn(async () => ({ ok: true as const, userId: 'user-a' })),
    resolveSource: vi.fn(async () => ({ kind: 'found' as const, sourceId: 's', accountId: 'accounts/1', locationId: 'locations/2', business: {} })),
    token: vi.fn(async () => ({ ok: true as const, accessToken: 'tok', refreshed: false })),
    google: vi.fn(async () => google()),
    reserve: vi.fn(async () => ({ status: 'reserved' as const })),
    settle: vi.fn(async () => true),
    callModel: vi.fn(async () => ({ ok: false as const, retryable: false })),
    log: () => undefined,
    ...over,
  };
}

describe('GBP-REVIEWS-01C · Reviews IA reads Google live', () => {
  it('a successful Google response with zero reviews is an explicit empty list with Google 200', async () => {
    const res = await handle(listReq(), deps(() => json({ totalReviewCount: 0 })));
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok', reviews: [], totalReviewCount: 0, diagnostic: { httpStatus: 200 } });
  });

  for (const [code, gStatus, state] of [[401, 'UNAUTHENTICATED', 'auth_revoked'], [403, 'PERMISSION_DENIED', 'access_denied']] as const) {
    it(`Google ${code} is a visible state, never an empty list`, async () => {
      const res = await handle(listReq(), deps(() => json({ error: { code, status: gStatus, message: 'x' } }, code)));
      const body = await res.json();
      expect(body.status).toBe(state);
      expect(body).not.toHaveProperty('reviews');
      expect(body.diagnostic).toMatchObject({ httpStatus: code, googleStatus: gStatus });
    });
  }

  it('a user asking for another business gets no data and Google is never called', async () => {
    const d = deps(() => json({ reviews: [{ reviewId: 'r1' }] }), {
      resolveSource: vi.fn(async () => ({ kind: 'forbidden' as const })),
    });
    const res = await handle(new Request('https://x.test/gbp-reviews', {
      method: 'POST', body: JSON.stringify({ action: 'list', businessId: '11111111-1111-4111-8111-111111111111' }),
    }), d);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    expect(d.google).not.toHaveBeenCalled();
    expect(d.token).not.toHaveBeenCalled();
  });

  it('the Reviews IA read cannot overwrite a newer stored error: it has no write path to connected_sources', () => {
    const dir = join(ROOT, 'supabase/functions/gbp-reviews');
    const fn = readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    expect(fn).not.toMatch(/from\(["']connected_sources["']\)[\s\S]{0,200}\.(update|upsert|insert|delete)\(/);
    const ui = readdirSync(join(ROOT, 'src/features/reviews')).filter((f) => /\.tsx?$/.test(f))
      .map((f) => readFileSync(join(ROOT, 'src/features/reviews', f), 'utf8')).join('\n');
    expect(ui).not.toMatch(/connected_sources/);
  });
});
