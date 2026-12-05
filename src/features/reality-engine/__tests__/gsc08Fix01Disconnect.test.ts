import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHandler, type DisconnectDeps } from '../../../../supabase/functions/gsc-disconnect/handler.ts';
import { ActiveBusinessError, resolveActiveBusiness, businessIdOrThrow } from '../../../../supabase/functions/activeBusiness.ts';
import { gscErrorMessage } from '../gscStatus';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), event: vi.fn(), deleteSource: vi.fn() }));
vi.mock('../../../lib/supabase', () => ({ supabase: { functions: { invoke: mocks.invoke } } }));
vi.mock('../repositories', () => ({ addSyncEvent: mocks.event, deleteSource: mocks.deleteSource, upsertSource: vi.fn() }));
import { GSCDisconnectError, disconnectSource } from '../engine';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '55555555-5555-4555-8555-555555555555';
const BIZ_A = '22222222-2222-4222-8222-222222222222';
const BIZ_A2 = '66666666-6666-4666-8666-666666666666';
const BIZ_B = '33333333-3333-4333-8333-333333333333';
const ACCESS = 'ya29.secret-access';
const REFRESH = '1//secret-refresh';

type Row = {
  id: string; user: string; business: string; type: string; status: string;
  access: string | null; refresh: string | null; phase: string | null; oauthStateHash: string | null;
};

// In-memory model of connected_sources + Vault + gsc_properties, applying the same effects as
// gsc_clear_credentials and its triggers (clear_on_disconnect, gsc_purge_on_disconnect).
function world() {
  const vault = new Map<string, string>([
    ['vault:a-access', ACCESS], ['vault:a-refresh', REFRESH],
    ['vault:b-access', 'ya29.b'], ['vault:b-refresh', '1//b'],
    ['vault:gbp-refresh', '1//gbp'],
  ]);
  const rows: Row[] = [
    { id: 'gsc-a', user: USER_A, business: BIZ_A, type: 'search_console', status: 'connected', access: 'vault:a-access', refresh: 'vault:a-refresh', phase: 'ready', oauthStateHash: null },
    { id: 'gsc-b', user: USER_B, business: BIZ_B, type: 'search_console', status: 'connected', access: 'vault:b-access', refresh: 'vault:b-refresh', phase: 'ready', oauthStateHash: null },
    { id: 'gbp-a', user: USER_A, business: BIZ_A, type: 'google_business', status: 'connected', access: null, refresh: 'vault:gbp-refresh', phase: null, oauthStateHash: null },
    { id: 'web-a', user: USER_A, business: BIZ_A, type: 'website', status: 'connected', access: null, refresh: null, phase: null, oauthStateHash: null },
  ];
  const properties = [
    { id: 'p-a', source: 'gsc-a' }, { id: 'p-b', source: 'gsc-b' },
  ];
  const runs = [{ id: 'run-a', property: 'p-a', status: 'running' }];
  const events: { user: string; source: string; type: string }[] = [];
  const businesses: Record<string, string[]> = { [USER_A]: [BIZ_A], [USER_B]: [BIZ_B] };
  const calls = { clear: [] as string[] };

  const clear = (id: string) => {
    const row = rows.find((r) => r.id === id && r.type === 'search_console');
    if (!row) return false;
    const wasDisconnected = row.status === 'disconnected';
    row.status = 'disconnected';
    row.oauthStateHash = null;
    for (const ref of [row.access, row.refresh]) if (ref) vault.delete(ref);
    row.access = null;
    row.refresh = null;
    if (!wasDisconnected) {
      for (let i = properties.length - 1; i >= 0; i--) {
        if (properties[i].source === id) {
          for (let j = runs.length - 1; j >= 0; j--) if (runs[j].property === properties[i].id) runs.splice(j, 1);
          properties.splice(i, 1);
        }
      }
    }
    return true;
  };

  const deps: DisconnectDeps = {
    async getUserId(jwt) { return jwt === 'jwt-a' ? USER_A : jwt === 'jwt-b' ? USER_B : null; },
    async getOwnBusinessId(userId, requested) {
      return businessIdOrThrow(resolveActiveBusiness(businesses[userId] ?? [], requested));
    },
    async findSource(userId, businessId) {
      const r = rows.find((x) => x.user === userId && x.business === businessId && x.type === 'search_console');
      return r ? { id: r.id, status: r.status, phase: r.phase, selectedSiteUrl: null } : null;
    },
    async clearCredentials(id) { calls.clear.push(id); return clear(id); },
    async readClearedState(id) {
      const r = rows.find((x) => x.id === id);
      if (!r) return null;
      return {
        disconnected: r.status === 'disconnected',
        tokensCleared: r.access === null && r.refresh === null,
        propertiesRemaining: properties.filter((p) => p.source === id).length,
      };
    },
    async recordDisconnect(user, source) {
      const r = rows.find((x) => x.id === source);
      // source_sync_events_server_owned_gsc: same owner and a search_console source.
      if (!r || r.user !== user || r.type !== 'search_console') return false;
      events.push({ user, source, type: 'source_disconnected' });
      return true;
    },
  };

  // Contract of gsc_refresh_credentials / gsc_finish_sync_run as seen by an in-flight sync.
  const lateSync = (id: string) => {
    const r = rows.find((x) => x.id === id);
    if (!r || r.status === 'disconnected') return { refreshed: false, finish: runs.length ? 'SUPERSEDED' : 'NOT_FOUND' };
    r.access = 'vault:renewed';
    return { refreshed: true, finish: 'SUCCEEDED' };
  };

  return { vault, rows, properties, runs, events, businesses, calls, deps, clear, lateSync };
}

function post(jwt: string | null, body?: unknown) {
  return new Request('https://x.functions/gsc-disconnect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function call(w: ReturnType<typeof world>, jwt: string | null, body?: unknown) {
  const res = await createHandler(w.deps)(post(jwt, body));
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown>, headers: res.headers };
}

describe('GSC-08-FIX01 · server disconnect', () => {
  it('disconnects, removes the Vault secrets, purges properties and runs, records one event', async () => {
    const w = world();
    const r = await call(w, 'jwt-a', { businessId: BIZ_A });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'disconnected', alreadyDisconnected: false, eventRecorded: true });
    const row = w.rows.find((x) => x.id === 'gsc-a')!;
    expect(row).toMatchObject({ status: 'disconnected', access: null, refresh: null, oauthStateHash: null });
    expect(w.vault.has('vault:a-access')).toBe(false);
    expect(w.vault.has('vault:a-refresh')).toBe(false);
    expect(w.properties.some((p) => p.source === 'gsc-a')).toBe(false);
    expect(w.runs).toHaveLength(0);
    expect(w.events).toEqual([{ user: USER_A, source: 'gsc-a', type: 'source_disconnected' }]);
  });

  it('never exposes tokens or Vault references and sends CORS + no-store', async () => {
    const w = world();
    const r = await call(w, 'jwt-a', { businessId: BIZ_A });
    for (const secret of [ACCESS, REFRESH, 'vault:']) expect(r.text).not.toContain(secret);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(r.headers.get('Cache-Control')).toBe('no-store');
  });

  it('keeps other businesses and other sources intact', async () => {
    const w = world();
    await call(w, 'jwt-a', { businessId: BIZ_A });
    expect(w.rows.find((x) => x.id === 'gsc-b')).toMatchObject({ status: 'connected', access: 'vault:b-access' });
    expect(w.vault.get('vault:b-refresh')).toBe('1//b');
    expect(w.properties.some((p) => p.source === 'gsc-b')).toBe(true);
    expect(w.rows.find((x) => x.id === 'gbp-a')).toMatchObject({ status: 'connected', refresh: 'vault:gbp-refresh' });
    expect(w.vault.has('vault:gbp-refresh')).toBe(true);
    expect(w.rows.find((x) => x.id === 'web-a')!.status).toBe('connected');
  });

  it('rejects another user\'s business without touching it', async () => {
    const w = world();
    const r = await call(w, 'jwt-a', { businessId: BIZ_B });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ status: 'error', code: 'FORBIDDEN' });
    expect(w.calls.clear).toHaveLength(0);
    expect(w.rows.find((x) => x.id === 'gsc-b')!.status).toBe('connected');
  });

  it('rejects malformed business ids, missing session and wrong method', async () => {
    const w = world();
    expect((await call(w, 'jwt-a', { businessId: 'not-a-uuid' })).status).toBe(403);
    expect((await call(w, null, { businessId: BIZ_A })).body.code).toBe('NOT_AUTHENTICATED');
    expect((await call(w, 'bad-jwt', { businessId: BIZ_A })).status).toBe(401);
    const get = await createHandler(w.deps)(new Request('https://x/', { method: 'GET' }));
    expect(get.status).toBe(405);
    expect((await createHandler(w.deps)(new Request('https://x/', { method: 'OPTIONS' }))).status).toBe(200);
    expect(w.calls.clear).toHaveLength(0);
  });

  it('requires a business choice when the user owns several', async () => {
    const w = world();
    w.businesses[USER_A] = [BIZ_A, BIZ_A2];
    const r = await call(w, 'jwt-a', {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('BUSINESS_SELECTION_REQUIRED');
    expect(w.calls.clear).toHaveLength(0);
  });

  it('reports NO_BUSINESS when the user has none', async () => {
    const w = world();
    w.businesses[USER_A] = [];
    expect((await call(w, 'jwt-a', {})).body).toEqual({ status: 'error', code: 'NO_BUSINESS' });
  });

  it('is idempotent: a repeated request succeeds without a second event', async () => {
    const w = world();
    await call(w, 'jwt-a', { businessId: BIZ_A });
    const again = await call(w, 'jwt-a', { businessId: BIZ_A });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ status: 'disconnected', alreadyDisconnected: true, eventRecorded: false });
    expect(w.events).toHaveLength(1);
  });

  it('succeeds without effects when there is no Search Console source', async () => {
    const w = world();
    w.rows.splice(w.rows.findIndex((x) => x.id === 'gsc-a'), 1);
    const r = await call(w, 'jwt-a', { businessId: BIZ_A });
    expect(r.body).toEqual({ status: 'disconnected', alreadyDisconnected: true, eventRecorded: false });
    expect(w.calls.clear).toHaveLength(0);
  });

  it('surfaces a failed clear as DISCONNECT_FAILED', async () => {
    const w = world();
    w.deps.clearCredentials = async () => false;
    const r = await call(w, 'jwt-a', { businessId: BIZ_A });
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ status: 'error', code: 'DISCONNECT_FAILED' });
    expect(w.events).toHaveLength(0);
  });

  it('surfaces database errors as INTERNAL_ERROR without leaking details', async () => {
    const w = world();
    w.deps.clearCredentials = async () => { throw new Error(`rpc failed ${REFRESH}`); };
    const r = await call(w, 'jwt-a', { businessId: BIZ_A });
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ status: 'error', code: 'INTERNAL_ERROR' });
    expect(r.text).not.toContain(REFRESH);
  });

  it('never confirms when tokens or properties remain after the clear', async () => {
    const w = world();
    w.deps.readClearedState = async () => ({ disconnected: true, tokensCleared: false, propertiesRemaining: 0 });
    expect((await call(w, 'jwt-a', { businessId: BIZ_A })).body.code).toBe('DISCONNECT_INCOMPLETE');
    w.deps.readClearedState = async () => ({ disconnected: true, tokensCleared: true, propertiesRemaining: 1 });
    expect((await call(w, 'jwt-a', { businessId: BIZ_A })).body.code).toBe('DISCONNECT_INCOMPLETE');
    w.deps.readClearedState = async () => null;
    expect((await call(w, 'jwt-a', { businessId: BIZ_A })).status).toBe(500);
  });

  it('a history write failure does not undo or misreport the completed disconnect', async () => {
    const w = world();
    w.deps.recordDisconnect = async () => { throw new Error('insert failed'); };
    const r = await call(w, 'jwt-a', { businessId: BIZ_A });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'disconnected', alreadyDisconnected: false, eventRecorded: false });
    expect(w.vault.has('vault:a-refresh')).toBe(false);
  });

  it('a sync finishing after the disconnect cannot restore tokens or the connection', async () => {
    const w = world();
    await call(w, 'jwt-a', { businessId: BIZ_A });
    const late = w.lateSync('gsc-a');
    expect(late.refreshed).toBe(false);
    expect(['NOT_FOUND', 'SUPERSEDED']).toContain(late.finish);
    expect(w.rows.find((x) => x.id === 'gsc-a')).toMatchObject({ status: 'disconnected', access: null, refresh: null });
  });

  it('allows a later reconnection on the same row', async () => {
    const w = world();
    await call(w, 'jwt-a', { businessId: BIZ_A });
    const row = w.rows.find((x) => x.id === 'gsc-a')!;
    Object.assign(row, { status: 'connecting', phase: 'authorizing', oauthStateHash: 'h' });
    Object.assign(row, { status: 'connected', phase: 'ready', access: 'vault:new-a', refresh: 'vault:new-r', oauthStateHash: null });
    w.vault.set('vault:new-r', '1//new');
    const r = await call(w, 'jwt-a', { businessId: BIZ_A });
    expect(r.body.alreadyDisconnected).toBe(false);
    expect(w.vault.has('vault:new-r')).toBe(false);
    expect(w.events).toHaveLength(2);
  });

  it('throws ActiveBusinessError types through the shared contract only', () => {
    expect(() => businessIdOrThrow(resolveActiveBusiness([BIZ_A], BIZ_B))).toThrow(ActiveBusinessError);
  });
});

describe('GSC-08-FIX01 · browser disconnect path', () => {
  beforeEach(() => { mocks.invoke.mockReset(); mocks.event.mockReset(); mocks.deleteSource.mockReset(); });

  it('calls gsc-disconnect with the business and writes nothing from the browser', async () => {
    mocks.invoke.mockResolvedValue({ data: { status: 'disconnected', alreadyDisconnected: false, eventRecorded: true }, error: null });
    await disconnectSource('gsc-a', 'search_console', BIZ_A);
    expect(mocks.invoke).toHaveBeenCalledWith('gsc-disconnect', { body: { businessId: BIZ_A } });
    expect(mocks.event).not.toHaveBeenCalled();
    expect(mocks.deleteSource).not.toHaveBeenCalled();
  });

  it('throws a coded error on a server error body', async () => {
    mocks.invoke.mockResolvedValue({
      data: null,
      error: { message: 'x', context: { json: async () => ({ status: 'error', code: 'DISCONNECT_INCOMPLETE' }) } },
    });
    await expect(disconnectSource('gsc-a', 'search_console', BIZ_A)).rejects.toMatchObject({ code: 'DISCONNECT_INCOMPLETE' });
  });

  it('treats an unexpected or missing body as a failure', async () => {
    mocks.invoke.mockResolvedValue({ data: { success: true }, error: null });
    await expect(disconnectSource('gsc-a', 'search_console', BIZ_A)).rejects.toBeInstanceOf(GSCDisconnectError);
    mocks.invoke.mockRejectedValue(new Error('network'));
    await expect(disconnectSource('gsc-a', 'search_console', BIZ_A)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('keeps GBP and other sources on their existing path', async () => {
    mocks.invoke.mockResolvedValue({ data: { success: true }, error: null });
    await disconnectSource('gbp-a', 'google_business', BIZ_A);
    expect(mocks.invoke).toHaveBeenLastCalledWith('gbp-disconnect', { body: { businessId: BIZ_A } });
    await disconnectSource('web-a', 'website');
    expect(mocks.deleteSource).toHaveBeenCalledWith('web-a');
  });

  it('has Spanish copy for disconnect failures', () => {
    expect(gscErrorMessage('DISCONNECT_FAILED', 'es')).toContain('No pudimos desconectar');
    expect(gscErrorMessage('DISCONNECT_INCOMPLETE', 'es')).toContain('confirmar');
  });

  it('confirms only after success and shows errors instead of swallowing them', () => {
    const src = readFileSync(resolve(__dirname, '../SourceManager.tsx'), 'utf8');
    const block = src.slice(src.indexOf('const handleDisconnect'), src.indexOf('const [gbpNotConfigured'));
    expect(block.indexOf('await disconnectSource')).toBeLessThan(block.indexOf('setNotice(lang'));
    expect(block).toContain('setError(gscErrorMessage(err.code, lang))');
    expect(block).not.toContain('window.location.reload');
  });
});
