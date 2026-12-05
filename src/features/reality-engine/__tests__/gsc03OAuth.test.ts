import { describe, it, expect, vi } from 'vitest';
import {
  createHandler as createStart, GSC_SCOPE, attemptRow, isValidRedirectUri, previousConnectionOf,
  type AttemptStart, type ExistingSource,
} from '../../../../supabase/functions/gsc-oauth-start/handler.ts';
import { createHandler as createCallback, failureUpdate, sha256Hex, type Attempt, type CallbackDeps } from '../../../../supabase/functions/gsc-oauth-callback/handler.ts';
import { ActiveBusinessError } from '../../../../supabase/functions/activeBusiness.ts';
import { captureGSCOAuthReturn, takeGSCOAuthReturn } from '../gscOAuthReturn';
import { sourceDisplayStatus } from '../sourceStatus';
import { getSourceEntry } from '../registry';
import type { ConnectedSource } from '../types';

const NOW = new Date('2026-12-02T10:00:00.000Z');
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '55555555-5555-4555-8555-555555555555';
const BIZ = '22222222-2222-4222-8222-222222222222';
const OTHER_BIZ = '33333333-3333-4333-8333-333333333333';
const STATE = 'd'.repeat(64);
const BINDING = 'b'.repeat(64);
const ENV: Record<string, string> = {
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  GSC_GOOGLE_REDIRECT_URI: 'https://localseohub.io/oauth/search-console/callback',
  GOOGLE_REDIRECT_URI: 'https://proj.supabase.co/functions/v1/gbp-oauth-callback',
  SITE_URL: 'https://localseohub.io',
};
const ACCESS = 'ya29.secret-access';
const REFRESH = '1//secret-refresh';

// ─── Start ──────────────────────────────────────────────────────────────────

function startHarness(over: Partial<Parameters<typeof createStart>[0]> = {}) {
  const beginAttempt = vi.fn(async (_attempt: AttemptStart) => true);
  const handle = createStart({
    getUserId: async (jwt) => (jwt === 'good' ? USER : null),
    getOwnBusinessId: async (_u, requested) => requested ?? BIZ,
    readExisting: async () => null,
    beginAttempt,
    env: (n) => ENV[n],
    randomState: () => STATE,
    randomBinding: () => BINDING,
    now: () => NOW,
    ...over,
  });
  return { handle, beginAttempt };
}

const startReq = (jwt: string | null, body: unknown = { businessId: BIZ }) =>
  new Request('https://x/gsc-oauth-start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
    body: JSON.stringify(body),
  });

const CONNECTED: ExistingSource = {
  status: 'connected', hasRefreshToken: true, lastError: null,
  verifiedAt: '2026-11-01T00:00:00.000Z', verifiedProfile: { siteUrl: 'sc-domain:example.com' }, metadata: { phase: 'connected' },
};

describe('GSC-03 gsc-oauth-start', () => {
  it('valid start: stores only hashes and returns the Google URL plus the tab binding key', async () => {
    const { handle, beginAttempt } = startHarness();
    const res = await handle(startReq('good'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['binding', 'url']);
    expect(body.binding).toBe(BINDING);
    const url = new URL(body.url);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('scope')).toBe(GSC_SCOPE);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('redirect_uri')).toBe(ENV.GSC_GOOGLE_REDIRECT_URI);
    expect(url.searchParams.get('state')).toBe(STATE);
    expect(body.url).not.toContain(BINDING);

    const attempt = beginAttempt.mock.calls[0][0];
    expect(attempt).toEqual({
      userId: USER, businessId: BIZ, stateHash: await sha256Hex(STATE), bindingHash: await sha256Hex(BINDING),
      startedAt: NOW.toISOString(), previous: null,
    });
    const row = attemptRow(attempt);
    expect(row.source_type).toBe('search_console');
    expect(row.status).toBe('connecting');
    expect(JSON.stringify(row)).not.toContain(STATE);
    expect(JSON.stringify(row)).not.toContain(BINDING);
    expect(row.metadata).not.toHaveProperty('previous_connection');
  });

  it('never uses the GBP redirect URI or GBP scope', async () => {
    const { handle } = startHarness();
    const { url } = await (await handle(startReq('good'))).json();
    expect(url).not.toContain('business.manage');
    expect(url).not.toContain(encodeURIComponent(ENV.GOOGLE_REDIRECT_URI));
  });

  it('no session: 401 and no attempt written', async () => {
    const { handle, beginAttempt } = startHarness();
    expect((await handle(startReq(null))).status).toBe(401);
    expect((await handle(startReq('bad'))).status).toBe(401);
    expect(beginAttempt).not.toHaveBeenCalled();
  });

  it('business not owned or ambiguous: refused, nothing written', async () => {
    const forbidden = startHarness({ getOwnBusinessId: async () => { throw new ActiveBusinessError('forbidden'); } });
    expect((await forbidden.handle(startReq('good', { businessId: OTHER_BIZ }))).status).toBe(403);
    expect(forbidden.beginAttempt).not.toHaveBeenCalled();
    const ambiguous = startHarness({ getOwnBusinessId: async () => { throw new ActiveBusinessError('selection_required'); } });
    expect((await ambiguous.handle(startReq('good', {}))).status).toBe(409);
    const malformed = startHarness();
    expect((await malformed.handle(startReq('good', { businessId: '../not valid' }))).status).toBe(403);
  });

  it('missing or unsafe redirect URI: 503 NOT_CONFIGURED, nothing written', async () => {
    for (const value of [undefined, 'http://localseohub.io/oauth/search-console/callback',
      'https://localseohub.io/other', 'https://localseohub.io/oauth/search-console/callback?x=1',
      'https://localseohub.io/oauth/search-console/callback#x', 'not a url']) {
      const { handle, beginAttempt } = startHarness({ env: (n) => (n === 'GSC_GOOGLE_REDIRECT_URI' ? value : ENV[n]) });
      const res = await handle(startReq('good'));
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe('NOT_CONFIGURED');
      expect(beginAttempt).not.toHaveBeenCalled();
    }
    expect(isValidRedirectUri(ENV.GSC_GOOGLE_REDIRECT_URI)).toBe(true);
  });

  it('reconnection: a working connection is kept aside in the attempt; tokens are not overwritten', async () => {
    const { handle, beginAttempt } = startHarness({ readExisting: async () => CONNECTED });
    expect((await handle(startReq('good'))).status).toBe(200);
    const attempt = beginAttempt.mock.calls[0][0];
    expect(attempt.previous).toEqual({
      status: 'connected', last_error: null, verified_at: CONNECTED.verifiedAt, verified_profile: CONNECTED.verifiedProfile,
    });
    const row = attemptRow(attempt) as Record<string, unknown>;
    for (const col of ['access_token_encrypted', 'refresh_token_encrypted', 'external_account_id', 'token_expires_at']) {
      expect(row).not.toHaveProperty(col);
    }
    expect((row.metadata as Record<string, unknown>).previous_connection).toEqual(attempt.previous);
  });

  it('previousConnectionOf: only real connections are saved; an unfinished reconnection carries its saved one forward', () => {
    expect(previousConnectionOf(null)).toBeNull();
    expect(previousConnectionOf({ ...CONNECTED, hasRefreshToken: false })).toBeNull();
    expect(previousConnectionOf({ ...CONNECTED, status: 'disconnected' })).toBeNull();
    expect(previousConnectionOf({ ...CONNECTED, status: 'error', lastError: 'SYNC_FAILED' })?.status).toBe('error');
    const saved = { status: 'connected', last_error: null, verified_at: null, verified_profile: null };
    expect(previousConnectionOf({ ...CONNECTED, status: 'connecting', metadata: { previous_connection: saved } })).toEqual(saved);
    expect(previousConnectionOf({ ...CONNECTED, status: 'connecting', metadata: { previous_connection: { status: 'connected' } } })).toBeNull();
    expect(previousConnectionOf({ ...CONNECTED, status: 'connecting', metadata: {} })).toBeNull();
  });
});

// ─── Callback ───────────────────────────────────────────────────────────────

async function attemptFor(state: string, over: Partial<Attempt> = {}): Promise<Attempt> {
  const stateHash = await sha256Hex(state);
  const bindingHash = await sha256Hex(BINDING);
  return {
    sourceId: '44444444-4444-4444-8444-444444444444',
    userId: USER,
    businessId: BIZ,
    stateHash,
    bindingHash,
    startedAt: new Date(NOW.getTime() - 60_000).toISOString(),
    metadata: { phase: 'authorizing', oauth_state_hash: stateHash, oauth_binding_hash: bindingHash },
    ...over,
  };
}

function tokenResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const GOOD_TOKENS = { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3599, scope: GSC_SCOPE };

function callbackHarness(attempt: Attempt | null, over: Partial<CallbackDeps> = {}) {
  let claimed = false;
  const deps = {
    env: (n: string) => ENV[n],
    getUserId: vi.fn(async (jwt: string) => (jwt === 'good' ? USER : jwt === 'other' ? OTHER_USER : null)),
    lookupAttempt: vi.fn(async (hash: string) => (attempt && attempt.stateHash === hash ? attempt : null)),
    claimAttempt: vi.fn(async () => { if (claimed) return false; claimed = true; return true; }),
    failAttempt: vi.fn(async () => true),
    ownsBusiness: vi.fn(async (u: string, b: string) => u === USER && b === BIZ),
    storeCredentials: vi.fn(async () => 'COMPLETED' as const),
    fetch: vi.fn(async () => tokenResponse(GOOD_TOKENS)) as unknown as typeof fetch,
    now: () => NOW,
    ...over,
  };
  return { handle: createCallback(deps), deps };
}

const cbReq = (body: Record<string, unknown>, jwt: string | null = 'good') =>
  new Request('https://x/gsc-oauth-callback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
    body: JSON.stringify({ binding: BINDING, ...body }),
  });

const codeOf = async (res: Response) => (await res.json()).code as string | undefined;
const authorized = async (res: Response) => res.status === 200 && (await res.json()).status === 'authorized';

describe('GSC-03 gsc-oauth-callback', () => {
  it('valid callback: exchanges the code server-side and stores via gsc_store_credentials', async () => {
    const attempt = await attemptFor(STATE);
    const { handle, deps } = callbackHarness(attempt);
    const res = await handle(cbReq({ code: 'auth-code', state: STATE }));
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await authorized(res)).toBe(true);

    const [tokenUrl, init] = (deps.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(tokenUrl).toBe('https://oauth2.googleapis.com/token');
    const form = new URLSearchParams(String(init.body));
    expect(form.get('redirect_uri')).toBe(ENV.GSC_GOOGLE_REDIRECT_URI);
    expect(form.get('grant_type')).toBe('authorization_code');

    expect(deps.storeCredentials).toHaveBeenCalledTimes(1);
    const [a, s, tokens] = (deps.storeCredentials as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(a).toBe(attempt);
    expect(s).toBe(STATE);
    expect(tokens.accessToken).toBe(ACCESS);
    expect(tokens.refreshToken).toBe(REFRESH);
    expect(Date.parse(tokens.expiresAt) - NOW.getTime()).toBeLessThanOrEqual(3600_000);
    expect(deps.failAttempt).not.toHaveBeenCalled();
  });

  it('no secret ever appears in the response or logs', async () => {
    const logs: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); }));
    const { handle } = callbackHarness(await attemptFor(STATE));
    const text1 = await (await handle(cbReq({ code: 'auth-code', state: STATE }))).text();
    const { handle: h2 } = callbackHarness(await attemptFor(STATE), { storeCredentials: async () => { throw new Error(ACCESS); } });
    const text2 = await (await h2(cbReq({ code: 'auth-code', state: STATE }))).text();
    spies.forEach((s) => s.mockRestore());
    for (const text of [text1, text2, ...logs]) {
      for (const secret of [ACCESS, REFRESH, 'auth-code', STATE, BINDING, ENV.GOOGLE_CLIENT_SECRET]) expect(text).not.toContain(secret);
    }
  });

  it('no session: 401 before any lookup', async () => {
    const { handle, deps } = callbackHarness(await attemptFor(STATE));
    const res = await handle(cbReq({ code: 'c', state: STATE }, null));
    expect(res.status).toBe(401);
    expect(await codeOf(res)).toBe('NOT_AUTHENTICATED');
    expect((await handle(cbReq({ code: 'c', state: STATE }, 'expired'))).status).toBe(401);
    expect(deps.lookupAttempt).not.toHaveBeenCalled();
  });

  it('link completed by another signed-in user: BINDING_MISMATCH, attempt untouched', async () => {
    const { handle, deps } = callbackHarness(await attemptFor(STATE));
    const res = await handle(cbReq({ code: 'c', state: STATE }, 'other'));
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('BINDING_MISMATCH');
    expect(deps.claimAttempt).not.toHaveBeenCalled();
    expect(deps.failAttempt).not.toHaveBeenCalled();
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(deps.storeCredentials).not.toHaveBeenCalled();
  });

  it('same user but missing, malformed or wrong binding key: BINDING_MISMATCH, attempt untouched', async () => {
    for (const binding of [null, '', 'xyz', 'c'.repeat(64), BINDING.toUpperCase()]) {
      const { handle, deps } = callbackHarness(await attemptFor(STATE));
      const res = await handle(cbReq({ code: 'c', state: STATE, binding }));
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('BINDING_MISMATCH');
      expect(deps.claimAttempt).not.toHaveBeenCalled();
      expect(deps.failAttempt).not.toHaveBeenCalled();
      expect(deps.fetch).not.toHaveBeenCalled();
    }
  });

  it('attempt without a stored binding hash (started before this protection) cannot be completed', async () => {
    const { handle, deps } = callbackHarness(await attemptFor(STATE, { bindingHash: null }));
    expect(await codeOf(await handle(cbReq({ code: 'c', state: STATE })))).toBe('BINDING_MISMATCH');
    expect(deps.claimAttempt).not.toHaveBeenCalled();
  });

  it('after a refused binding the legitimate tab can still finish', async () => {
    const { handle } = callbackHarness(await attemptFor(STATE));
    await handle(cbReq({ code: 'c', state: STATE }, 'other'));
    await handle(cbReq({ code: 'c', state: STATE, binding: 'c'.repeat(64) }));
    expect(await authorized(await handle(cbReq({ code: 'c', state: STATE })))).toBe(true);
  });

  it('invalid state: malformed or unknown is rejected without touching any row', async () => {
    const { handle, deps } = callbackHarness(await attemptFor(STATE));
    expect(await codeOf(await handle(cbReq({ code: 'c', state: 'not-hex' })))).toBe('ATTEMPT_NOT_FOUND');
    expect(await codeOf(await handle(cbReq({ code: 'c', state: 'e'.repeat(64) })))).toBe('ATTEMPT_NOT_FOUND');
    expect(await codeOf(await handle(cbReq({ code: 'c' })))).toBe('MISSING_STATE');
    expect(await codeOf(await handle(cbReq({ code: 'x'.repeat(3000), state: STATE })))).toBe('INVALID_REQUEST');
    expect(deps.claimAttempt).not.toHaveBeenCalled();
    expect(deps.failAttempt).not.toHaveBeenCalled();
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('expired state: attempt closed as ATTEMPT_EXPIRED, no exchange', async () => {
    const attempt = await attemptFor(STATE, { startedAt: new Date(NOW.getTime() - 16 * 60_000).toISOString() });
    const { handle, deps } = callbackHarness(attempt);
    expect(await codeOf(await handle(cbReq({ code: 'c', state: STATE })))).toBe('ATTEMPT_EXPIRED');
    expect(deps.failAttempt).toHaveBeenCalledWith(attempt, 'ATTEMPT_EXPIRED', NOW.toISOString());
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('expiry detected by the database is reported as expired', async () => {
    const { handle } = callbackHarness(await attemptFor(STATE), { storeCredentials: async () => 'EXPIRED' });
    expect(await codeOf(await handle(cbReq({ code: 'c', state: STATE })))).toBe('ATTEMPT_EXPIRED');
  });

  it('reused state: once consumed, the row no longer matches the hash', async () => {
    let current: Attempt | null = await attemptFor(STATE);
    const { handle, deps } = callbackHarness(null, {
      lookupAttempt: vi.fn(async () => current),
      storeCredentials: vi.fn(async () => { current = null; return 'COMPLETED' as const; }),
    });
    expect(await authorized(await handle(cbReq({ code: 'c', state: STATE })))).toBe(true);
    expect(await codeOf(await handle(cbReq({ code: 'c', state: STATE })))).toBe('ATTEMPT_NOT_FOUND');
    expect(deps.storeCredentials).toHaveBeenCalledTimes(1);
  });

  it('duplicate concurrent callback loses the claim and never alters the row', async () => {
    const { handle, deps } = callbackHarness(await attemptFor(STATE));
    const [a, b] = await Promise.all([
      handle(cbReq({ code: 'c', state: STATE })),
      handle(cbReq({ code: 'c', state: STATE })),
    ]);
    const outcomes = [await a.json(), await b.json()].map((x) => x.status ?? x.code).sort();
    expect(outcomes).toEqual(['ATTEMPT_NOT_FOUND', 'authorized']);
    expect(deps.storeCredentials).toHaveBeenCalledTimes(1);
    expect(deps.failAttempt).not.toHaveBeenCalled();
  });

  it('superseded attempt (new start in between) leaves the newer row untouched', async () => {
    const { handle, deps } = callbackHarness(await attemptFor(STATE), { storeCredentials: async () => 'SUPERSEDED' });
    expect(await codeOf(await handle(cbReq({ code: 'c', state: STATE })))).toBe('ATTEMPT_NOT_FOUND');
    expect(deps.failAttempt).not.toHaveBeenCalled();
  });

  it('business no longer owned: refused before any exchange', async () => {
    const otherBiz = await attemptFor(STATE, { businessId: OTHER_BIZ });
    const { handle, deps } = callbackHarness(otherBiz);
    expect(await codeOf(await handle(cbReq({ code: 'c', state: STATE })))).toBe('BUSINESS_NOT_FOUND');
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(deps.failAttempt).toHaveBeenCalledWith(otherBiz, 'BUSINESS_NOT_FOUND', NOW.toISOString());
  });

  it('user cancels on Google: attempt consumed as GOOGLE_CONSENT_DENIED', async () => {
    const attempt = await attemptFor(STATE);
    const { handle, deps } = callbackHarness(attempt);
    expect(await codeOf(await handle(cbReq({ error: 'access_denied', state: STATE })))).toBe('GOOGLE_CONSENT_DENIED');
    expect(deps.failAttempt).toHaveBeenCalledWith(attempt, 'GOOGLE_CONSENT_DENIED', NOW.toISOString());
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('cancel on Google from another browser cannot end the owner\'s attempt', async () => {
    const { handle, deps } = callbackHarness(await attemptFor(STATE));
    expect(await codeOf(await handle(cbReq({ error: 'access_denied', state: STATE, binding: null })))).toBe('BINDING_MISMATCH');
    expect(deps.failAttempt).not.toHaveBeenCalled();
  });

  it('Google errors: authorization and token exchange failures are classified', async () => {
    const a = callbackHarness(await attemptFor(STATE));
    expect(await codeOf(await a.handle(cbReq({ error: 'invalid_scope', state: STATE })))).toBe('GOOGLE_SCOPE_REJECTED');
    const b = callbackHarness(await attemptFor(STATE), { fetch: (async () => tokenResponse({ error: 'invalid_grant' }, 400)) as unknown as typeof fetch });
    expect(await codeOf(await b.handle(cbReq({ code: 'c', state: STATE })))).toBe('OAUTH_CODE_INVALID');
    const c = callbackHarness(await attemptFor(STATE), { fetch: (async () => { throw new Error('network'); }) as unknown as typeof fetch });
    expect(await codeOf(await c.handle(cbReq({ code: 'c', state: STATE })))).toBe('CODE_EXCHANGE_FAILED');
    const d = callbackHarness(await attemptFor(STATE));
    expect(await codeOf(await d.handle(cbReq({ state: STATE })))).toBe('MISSING_CODE');
    for (const h of [a, b, c, d]) expect(h.deps.storeCredentials).not.toHaveBeenCalled();
  });

  it('missing refresh token: attempt failed, nothing stored', async () => {
    const { handle, deps } = callbackHarness(await attemptFor(STATE), {
      fetch: (async () => tokenResponse({ access_token: ACCESS, expires_in: 3600, scope: GSC_SCOPE })) as unknown as typeof fetch,
    });
    expect(await codeOf(await handle(cbReq({ code: 'c', state: STATE })))).toBe('MISSING_REFRESH_TOKEN');
    expect(deps.storeCredentials).not.toHaveBeenCalled();
    expect(deps.failAttempt).toHaveBeenCalledTimes(1);
  });

  it('Search Console permission unticked: attempt failed, nothing stored', async () => {
    const { handle, deps } = callbackHarness(await attemptFor(STATE), {
      fetch: (async () => tokenResponse({ ...GOOD_TOKENS, scope: 'openid' })) as unknown as typeof fetch,
    });
    expect(await codeOf(await handle(cbReq({ code: 'c', state: STATE })))).toBe('GSC_SCOPE_NOT_GRANTED');
    expect(deps.storeCredentials).not.toHaveBeenCalled();
  });

  it('only POST from the app is accepted', async () => {
    const { handle, deps } = callbackHarness(await attemptFor(STATE));
    const res = await handle(new Request(`https://x/gsc-oauth-callback?code=c&state=${STATE}`));
    expect(res.status).toBe(405);
    expect(deps.lookupAttempt).not.toHaveBeenCalled();
  });
});

// ─── Reconnection ───────────────────────────────────────────────────────────

describe('GSC-03 reconnection without accidental loss', () => {
  const previous = { status: 'connected', last_error: null, verified_at: '2026-11-01T00:00:00.000Z', verified_profile: { siteUrl: 'x' } };

  it('cancelled reconnection restores the previous connection, keeps its tokens and drops the attempt hashes', async () => {
    const attempt = await attemptFor(STATE, { metadata: { phase: 'authorizing', oauth_state_hash: 'h', oauth_binding_hash: 'b', oauth_claimed_at: 't', previous_connection: previous } });
    const update = failureUpdate(attempt, 'GOOGLE_CONSENT_DENIED', NOW.toISOString());
    expect(update.status).toBe('connected');
    expect(update.verified_at).toBe(previous.verified_at);
    expect(update.verified_profile).toEqual(previous.verified_profile);
    for (const col of ['access_token_encrypted', 'refresh_token_encrypted', 'external_account_id']) expect(update).not.toHaveProperty(col);
    const meta = update.metadata as Record<string, unknown>;
    expect(meta.phase).toBe('restored');
    expect(meta.reconnect_error).toBe('GOOGLE_CONSENT_DENIED');
    for (const k of ['oauth_state_hash', 'oauth_binding_hash', 'oauth_claimed_at', 'previous_connection']) expect(meta).not.toHaveProperty(k);
  });

  it('a previous connection in error state is restored as error with its own message', async () => {
    const attempt = await attemptFor(STATE, { metadata: { previous_connection: { ...previous, status: 'error', last_error: 'SYNC_FAILED', verified_at: null } } });
    const update = failureUpdate(attempt, 'MISSING_REFRESH_TOKEN', NOW.toISOString());
    expect(update.status).toBe('error');
    expect(update.last_error).toBe('SYNC_FAILED');
    expect(update.verified_profile).toBeNull();
  });

  it('first connection that fails ends disconnected (credentials cleanup path)', async () => {
    const update = failureUpdate(await attemptFor(STATE), 'GOOGLE_CONSENT_DENIED', NOW.toISOString());
    expect(update.status).toBe('disconnected');
    expect(update.last_error).toBe('GOOGLE_CONSENT_DENIED');
    expect((update.metadata as Record<string, unknown>).phase).toBe('failed');
  });

  it('a forged previous connection with another status is ignored', async () => {
    const attempt = await attemptFor(STATE, { metadata: { previous_connection: { ...previous, status: 'connecting' } } });
    expect(failureUpdate(attempt, 'X', NOW.toISOString()).status).toBe('disconnected');
  });
});

// ─── Return page capture ────────────────────────────────────────────────────

describe('GSC-03 return page keeps the Google response out of the address bar', () => {
  function fakeHistory() {
    const h = { state: { idx: 0 } as unknown, url: '', replaceState(s: unknown, _t: string, u?: string) { h.state = s; if (u) h.url = u; } };
    return h;
  }

  it('moves code/state into the history entry, strips the URL, and hands them over once', () => {
    const h = fakeHistory();
    captureGSCOAuthReturn({ pathname: '/oauth/search-console/callback', search: `?code=auth-code&state=${STATE}` }, h);
    expect(h.url).toBe('/oauth/search-console/callback');
    expect(h.state).toMatchObject({ idx: 0 });
    expect(takeGSCOAuthReturn(h)).toEqual({ state: STATE, code: 'auth-code', error: null });
    expect(JSON.stringify(h.state)).not.toContain('auth-code');
    expect(takeGSCOAuthReturn(h)).toBeNull();
  });

  it('ignores every other page', () => {
    const h = fakeHistory();
    captureGSCOAuthReturn({ pathname: '/fuentes', search: '?code=x&state=y' }, h);
    expect(h.url).toBe('');
    expect(takeGSCOAuthReturn(h)).toBeNull();
  });
});

// ─── Card status ────────────────────────────────────────────────────────────

describe('GSC-03 Search Console card status', () => {
  const entry = getSourceEntry('search_console')!;
  const row = (status: ConnectedSource['status'], metadata: Record<string, unknown>, last_error: string | null = null) =>
    ({ id: 's', source_type: 'search_console', status, metadata, last_error } as unknown as ConnectedSource);

  it('authorized after the callback, pending property selection', () => {
    expect(sourceDisplayStatus(entry, row('connecting', { phase: 'select_property' }), undefined, NOW.getTime())).toBe('authorized');
  });

  it('an abandoned authorisation turns into expired after 15 minutes', () => {
    const fresh = row('connecting', { phase: 'authorizing', oauth_started_at: new Date(NOW.getTime() - 60_000).toISOString() });
    const old = row('connecting', { phase: 'authorizing', oauth_started_at: new Date(NOW.getTime() - 16 * 60_000).toISOString() });
    expect(sourceDisplayStatus(entry, fresh, undefined, NOW.getTime())).toBe('in_progress');
    expect(sourceDisplayStatus(entry, old, undefined, NOW.getTime())).toBe('expired');
    expect(sourceDisplayStatus(entry, row('disconnected', {}, 'OAUTH_EXPIRED'), undefined, NOW.getTime())).toBe('expired');
  });

  it('never reports verified without a connected, verified row', () => {
    expect(sourceDisplayStatus(entry, undefined, undefined)).toBe('pending');
    expect(sourceDisplayStatus(entry, row('disconnected', {}, 'GOOGLE_CONSENT_DENIED'), undefined)).toBe('pending');
  });
});
