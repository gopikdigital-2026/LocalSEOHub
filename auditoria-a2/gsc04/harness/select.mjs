// GSC-04 property selection check. Disposable in-memory PGlite only; never production.
// Usage: PROJECT_ROOT=<repo> PGLITE_DIR=<dir with node_modules/@electric-sql/pglite> node --experimental-transform-types select.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.PROJECT_ROOT;
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules/@electric-sql/pglite/dist/index.js')).href);
const { attemptRow, previousConnectionOf } = await imp('supabase/functions/gsc-oauth-start/handler.ts');
const { createHandler: createList } = await imp('supabase/functions/gsc-list-properties/handler.ts');
const { createHandler: createSelect } = await imp('supabase/functions/gsc-select-property/handler.ts');
const { GOOGLE_TOKEN_URL, GSC_SITES_URL } = await imp('supabase/functions/gscProperties.ts');

let failed = 0;
const check = (id, name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' — ' + detail : ''}`); };

const db = new PGlite();
const q = async (sql, p) => (await db.query(sql, p)).rows;
const one = async (sql, p) => (await q(sql, p))[0];
const tx = async (sql) => { await db.exec('BEGIN'); try { await db.exec(sql); await db.exec('COMMIT'); } catch (e) { await db.exec('ROLLBACK'); throw e; } };
const svc = async (sql, p) => { await db.exec('SET ROLE service_role'); try { return await q(sql, p); } finally { await db.exec('RESET ROLE'); } };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hex = () => crypto.randomBytes(32).toString('hex');
const read = (d, f) => fs.readFileSync(path.join(d, f), 'utf8');

await db.exec(read(path.join(ROOT, 'auditoria-a2/gate-b4-fix01-verification/harness'), 'bootstrap.sql'));
const repo = path.join(ROOT, 'supabase/migrations');
const body = (s) => s.split('\n').filter((l) => !/^\s*(--|\/\*|\*)/.test(l) && l.trim()).join('\n');
const seen = new Set();
for (const f of fs.readdirSync(repo).filter((x) => x.endsWith('.sql')).sort()) { const s = read(repo, f); if (seen.has(body(s))) continue; seen.add(body(s)); await tx(s); }
for (const dir of ['auditoria-a2/gbp02-fix03b/migrations', 'auditoria-a2/gsc02/migrations', 'auditoria-a2/gsc03-fix02/migrations']) {
  const d = path.join(ROOT, dir);
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.sql')).sort()) await tx(read(d, f));
}
check('S01', 'production-equivalent schema loads', true);

const users = [crypto.randomUUID(), crypto.randomUUID()];
const biz = [];
for (const [i, u] of users.entries()) {
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [u, `u${i}@t.local`]);
  biz.push((await one('INSERT INTO public.businesses (user_id, name) VALUES ($1, $2) RETURNING id', [u, `B${i}`])).id);
}

async function authorize(uid, b) {
  const state = hex();
  const r = attemptRow({ userId: uid, businessId: b, stateHash: sha(state), bindingHash: sha(hex()),
    startedAt: new Date().toISOString(), previous: previousConnectionOf(null) });
  const cols = Object.keys(r);
  const id = (await svc(`INSERT INTO public.connected_sources (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    cols.map((c) => (c === 'metadata' ? JSON.stringify(r[c]) : r[c]))))[0].id;
  const res = (await svc('SELECT public.gsc_store_credentials($1, $2, $3, $4, $5, $6, $7) r',
    [id, uid, b, state, `acc-${uid}`, `ref-${uid}`, new Date(Date.now() + 3600e3).toISOString()]))[0].r;
  if (res !== 'COMPLETED') throw new Error(`authorize: ${res}`);
  return id;
}

// Simulated Google: per-access-token property lists; the token endpoint issues a fresh token.
const google = { sites: new Map(), tokens: 0 };
const fakeFetch = async (url, init) => {
  if (url === GOOGLE_TOKEN_URL) {
    google.tokens++;
    const refresh = new URLSearchParams(String(init.body)).get('refresh_token');
    const access = `acc-renewed-${google.tokens}`;
    google.sites.set(access, google.sites.get(`acc-${refresh.slice(4)}`) ?? []);
    return new Response(JSON.stringify({ access_token: access, expires_in: 3600 }), { status: 200 });
  }
  if (url === GSC_SITES_URL) {
    const token = init.headers.Authorization.slice(7);
    const list = google.sites.get(token);
    if (!list) return new Response('{}', { status: 401 });
    return new Response(JSON.stringify(list.length ? { siteEntry: list } : {}), { status: 200 });
  }
  throw new Error(url);
};

const sqlDeps = (jwtUser) => ({
  env: (n) => ({ GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret' })[n],
  getUserId: async (jwt) => (jwt === 'jwt' ? jwtUser : null),
  getOwnBusinessId: async (userId, requested) => {
    const ids = (await q('SELECT id FROM public.businesses WHERE user_id = $1', [userId])).map((r) => r.id);
    if (requested) { if (!ids.includes(requested)) { const { ActiveBusinessError } = await imp('supabase/functions/activeBusiness.ts'); throw new ActiveBusinessError('forbidden'); } return requested; }
    return ids[0] ?? null;
  },
  findSource: async (userId, businessId) => {
    const r = await one(`SELECT id, status, external_account_id, metadata FROM public.connected_sources
      WHERE user_id = $1 AND business_id = $2 AND source_type = 'search_console'`, [userId, businessId]);
    if (!r) return null;
    return { id: r.id, status: r.status, phase: r.metadata?.phase ?? null,
      selectedSiteUrl: ['connected', 'error'].includes(r.status) ? r.external_account_id : null };
  },
  readCredentials: async (id) => {
    const r = (await svc('SELECT * FROM public.gsc_read_credentials($1)', [id]))[0];
    return r ? { accessToken: r.access_token, refreshToken: r.refresh_token, expiresAt: r.token_expires_at ? new Date(r.token_expires_at).toISOString() : null } : null;
  },
  refreshCredentials: async (id, e, n) => (await svc('SELECT public.gsc_refresh_credentials($1, $2, $3, $4, $5, $6) r',
    [id, e.accessToken, e.refreshToken, n.accessToken, n.refreshToken, n.expiresAt]))[0].r === true,
  fetch: fakeFetch,
  syncProperties: async (id, sites) => (await svc('SELECT public.gsc_sync_properties($1, $2::jsonb) r',
    [id, JSON.stringify({ complete: true, sites: sites.map((s) => ({ siteUrl: s.siteUrl, permissionLevel: s.permissionLevel })) })]))[0].r,
  findPropertyId: async (id, siteUrl) => (await one('SELECT id FROM public.gsc_properties WHERE source_id = $1 AND site_url = $2', [id, siteUrl]))?.id ?? null,
  selectProperty: async (s, u, b, p) => (await svc('SELECT public.gsc_select_property($1, $2, $3, $4) r', [s, u, b, p]))[0].r,
});
const call = async (handler, payload) => {
  const res = await handler(new Request('https://fn.local/', { method: 'POST', headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }));
  const text = await res.text();
  if (/acc-|ref-|csecret/.test(text)) throw new Error('credential leaked in response');
  return { status: res.status, body: JSON.parse(text) };
};
const row = (id) => one('SELECT * FROM public.connected_sources WHERE id = $1', [id]);
const props = (id) => q('SELECT site_url, permission_level, is_selected FROM public.gsc_properties WHERE source_id = $1 ORDER BY site_url', [id]);
const count = async (sql, p) => Number((await one(sql, p)).n);
const violations = async () => (await svc('SELECT public.gsc_credential_invariant_violations() n'))[0].n;
const today = (await one('SELECT current_date::text d')).d;

const [u0, u1] = users;
const s0 = await authorize(u0, biz[0]);
const s1 = await authorize(u1, biz[1]);
google.sites.set(`acc-${u0}`, [
  { siteUrl: 'sc-domain:a.test', permissionLevel: 'siteOwner' },
  { siteUrl: 'https://A.test/Blog/', permissionLevel: 'siteFullUser' },
  { siteUrl: 'https://u.test/', permissionLevel: 'siteUnverifiedUser' },
]);
google.sites.set(`acc-${u1}`, [{ siteUrl: 'sc-domain:b.test', permissionLevel: 'siteOwner' }]);
const list0 = createList(sqlDeps(u0));
const select0 = createSelect(sqlDeps(u0));
const select1 = createSelect(sqlDeps(u1));

const listed = await call(list0, { businessId: biz[0] });
check('S02', 'listing returns the account properties', listed.status === 200 && listed.body.properties.length === 3, JSON.stringify(listed.body.properties?.map((p) => p.siteUrl)));
check('S03', 'listing writes nothing', (await count('SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1', [s0])) === 0);

const sel = await call(select0, { businessId: biz[0], siteUrl: 'sc-domain:a.test' });
let r0 = await row(s0);
check('S04', 'valid selection: connected, phase ready, not yet verified', sel.status === 200 && r0.status === 'connected'
  && r0.metadata.phase === 'ready' && r0.external_account_id === 'sc-domain:a.test' && r0.verified_at === null, JSON.stringify(sel.body));
const p0 = await props(s0);
check('S05', 'whole list registered, exactly one selected', p0.length === 3 && p0.filter((p) => p.is_selected).length === 1);
check('S06', 'no credential invariant violations', (await violations()) === 0);

const run = (await svc('SELECT * FROM public.gsc_begin_sync_run($1, $2::date, $3::date)', [s0, today, today]))[0];
check('S07', 'a first sync can start for the selected property', run.result === 'STARTED', run.result);

await call(select0, { businessId: biz[0], siteUrl: 'sc-domain:a.test' });
check('S08', 'reselecting the same property is idempotent and keeps the running sync',
  (await count('SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1', [s0])) === 3
  && (await one('SELECT status FROM public.gsc_sync_runs WHERE id = $1', [run.run_id])).status === 'running');

await svc("SELECT public.gsc_finish_sync_run($1, 'no_data', NULL, NULL, NULL)", [run.run_id]);
const verifiedBefore = (await row(s0)).verified_at;
const run2 = (await svc('SELECT * FROM public.gsc_begin_sync_run($1, $2::date, $3::date)', [s0, today, today]))[0];
const changed = await call(select0, { businessId: biz[0], siteUrl: 'https://A.test/Blog/' });
r0 = await row(s0);
check('S09', 'change keeps the exact Google id', changed.body.changed === true && r0.external_account_id === 'https://A.test/Blog/');
const oldRun = await one('SELECT status, error_code FROM public.gsc_sync_runs WHERE id = $1', [run2.run_id]);
check('S10', 'running sync of the old property is closed as PROPERTY_CHANGED', oldRun.status === 'failed' && oldRun.error_code === 'PROPERTY_CHANGED', JSON.stringify(oldRun));
check('S11', 'verification is reset after a change', verifiedBefore !== null && r0.verified_at === null);

const before = JSON.stringify([await row(s0), await props(s0)]);
const refusals = [];
for (const siteUrl of ['https://u.test/', 'sc-domain:b.test', 'https://a.test/blog/', ' sc-domain:a.test']) refusals.push((await call(select0, { businessId: biz[0], siteUrl })).status);
check('S12', 'unverified, foreign, altered and padded ids are refused without writes',
  refusals.every((s) => s >= 400) && JSON.stringify([await row(s0), await props(s0)]) === before, refusals.join(','));

const cross = await call(select0, { businessId: biz[1], siteUrl: 'sc-domain:b.test' });
check('S13', 'cross-business selection is blocked', cross.status === 403 && (await row(s1)).status === 'connecting');
const other = await call(select1, { businessId: biz[1], siteUrl: 'sc-domain:b.test' });
check('S14', 'the other business selects its own property independently', other.status === 200 && (await row(s1)).external_account_id === 'sc-domain:b.test'
  && (await row(s0)).external_account_id === 'https://A.test/Blog/');

await svc("UPDATE public.connected_sources SET token_expires_at = now() - interval '1 minute' WHERE id = $1", [s0]);
const tokensBefore = google.tokens;
const relisted = await call(list0, { businessId: biz[0] });
const credsAfter = (await svc('SELECT * FROM public.gsc_read_credentials($1)', [s0]))[0];
check('S15', 'expired token renewed through the CAS', relisted.status === 200 && google.tokens === tokensBefore + 1
  && credsAfter.access_token === `acc-renewed-${google.tokens}` && credsAfter.refresh_token === `ref-${u0}` && (await violations()) === 0);

google.sites.set(credsAfter.access_token, []);
const empty = await call(list0, { businessId: biz[0] });
check('S16', 'an account without properties lists nothing', empty.status === 200 && empty.body.properties.length === 0);

google.sites.set(credsAfter.access_token, [{ siteUrl: 'sc-domain:a.test', permissionLevel: 'siteOwner' }]);
const lost = await call(select0, { businessId: biz[0], siteUrl: 'https://A.test/Blog/' });
check('S17', 'a property that is no longer accessible cannot be selected', lost.status === 403 && lost.body.code === 'PROPERTY_NOT_ACCESSIBLE'
  && (await row(s0)).external_account_id === 'https://A.test/Blog/');

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
