// GSC-05 sync check against the real GSC-02 SQL. Disposable in-memory PGlite only; never production.
// Usage: PROJECT_ROOT=<repo> PGLITE_DIR=<dir with node_modules/@electric-sql/pglite> node --experimental-transform-types sync.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.PROJECT_ROOT;
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules/@electric-sql/pglite/dist/index.js')).href);
const { attemptRow, previousConnectionOf } = await imp('supabase/functions/gsc-oauth-start/handler.ts');
const { createHandler: createSelect } = await imp('supabase/functions/gsc-select-property/handler.ts');
const { createHandler: createSync, syncRange } = await imp('supabase/functions/gsc-sync/handler.ts');
const { GOOGLE_TOKEN_URL, GSC_SITES_URL } = await imp('supabase/functions/gscProperties.ts');
const { ActiveBusinessError } = await imp('supabase/functions/activeBusiness.ts');

let failed = 0;
const check = (id, name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' — ' + detail : ''}`); };

const db = new PGlite();
const q = async (sql, p) => (await db.query(sql, p)).rows;
const one = async (sql, p) => (await q(sql, p))[0];
const tx = async (sql) => { await db.exec('BEGIN'); try { await db.exec(sql); await db.exec('COMMIT'); } catch (e) { await db.exec('ROLLBACK'); throw e; } };
const svc = async (sql, p) => { await db.exec('SET ROLE service_role'); try { return await q(sql, p); } finally { await db.exec('RESET ROLE'); } };
const asUser = async (uid, sql, p) => {
  await db.exec(`SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${uid}', false)`);
  try { return await q(sql, p); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false)`); }
};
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
check('Y01', 'production-equivalent schema loads', true);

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

const range = syncRange(Date.now());
const day = (n) => new Date(Date.parse(`${range.start}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
const analytics = (rowsByDim) => rowsByDim;
// Simulated Google: per-token site lists, per-site Search Analytics answers.
const google = {
  sites: new Map(), valid: new Set(), tokens: 0, status: null, onQuery: null,
  data: new Map(),
};
const fakeFetch = async (url, init) => {
  if (url === GOOGLE_TOKEN_URL) {
    google.tokens++;
    const refresh = new URLSearchParams(String(init.body)).get('refresh_token');
    const access = `acc-renewed-${google.tokens}`;
    google.valid.add(access);
    google.sites.set(access, google.sites.get(`acc-${refresh.slice(4)}`) ?? []);
    return new Response(JSON.stringify({ access_token: access, expires_in: 3600 }), { status: 200 });
  }
  const token = init.headers.Authorization.slice(7);
  if (!google.valid.has(token)) return new Response('{}', { status: 401 });
  if (url === GSC_SITES_URL) return new Response(JSON.stringify({ siteEntry: google.sites.get(token) ?? [] }), { status: 200 });
  const m = url.match(/^https:\/\/www\.googleapis\.com\/webmasters\/v3\/sites\/([^/]+)\/searchAnalytics\/query$/);
  if (!m) throw new Error(url);
  const hook = google.onQuery; google.onQuery = null;
  if (hook) await hook();
  if (google.status) return new Response('{}', { status: google.status });
  const site = decodeURIComponent(m[1]);
  const dim = JSON.parse(init.body).dimensions[0];
  const rows = google.data.get(site)?.[dim];
  return new Response(JSON.stringify(rows ? { rows } : {}), { status: 200 });
};

const sqlDeps = (jwtUser) => ({
  env: (n) => ({ GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret' })[n],
  getUserId: async (jwt) => (jwt === 'jwt' ? jwtUser : null),
  getOwnBusinessId: async (userId, requested) => {
    const ids = (await q('SELECT id FROM public.businesses WHERE user_id = $1', [userId])).map((r) => r.id);
    if (requested) { if (!ids.includes(requested)) throw new ActiveBusinessError('forbidden'); return requested; }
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
  beginRun: async (s, a, b) => { const r = (await svc('SELECT * FROM public.gsc_begin_sync_run($1, $2::date, $3::date)', [s, a, b]))[0]; return { result: r.result, runId: r.run_id }; },
  runInfo: async (id) => {
    const r = await one('SELECT r.status, r.error_code, p.site_url FROM public.gsc_sync_runs r JOIN public.gsc_properties p ON p.id = r.property_id WHERE r.id = $1', [id]);
    return r ? { siteUrl: r.site_url, status: r.status, errorCode: r.error_code } : null;
  },
  finishRun: async (id, outcome, code, daily, top) => (await svc('SELECT public.gsc_finish_sync_run($1, $2, $3, $4::jsonb, $5::jsonb) r',
    [id, outcome, code, JSON.stringify(daily), JSON.stringify(top)]))[0].r,
});
const call = async (handler, payload) => {
  const res = await handler(new Request('https://fn.local/', { method: 'POST', headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }));
  const text = await res.text();
  if (/acc-|ref-|csecret/.test(text)) throw new Error('credential leaked in response');
  return { status: res.status, body: JSON.parse(text) };
};
const count = async (sql, p) => Number((await one(sql, p)).n);
const src = (id) => one('SELECT status, last_error, last_sync_at, verified_at FROM public.connected_sources WHERE id = $1', [id]);
const propId = async (s, site) => (await one('SELECT id FROM public.gsc_properties WHERE source_id = $1 AND site_url = $2', [s, site])).id;
const lastRun = (p) => one('SELECT status, error_code, daily_rows, top_rows FROM public.gsc_sync_runs WHERE property_id = $1 ORDER BY started_at DESC LIMIT 1', [p]);

const [u0, u1] = users;
const s0 = await authorize(u0, biz[0]);
const s1 = await authorize(u1, biz[1]);
google.valid.add(`acc-${u0}`); google.valid.add(`acc-${u1}`);
google.sites.set(`acc-${u0}`, [{ siteUrl: 'sc-domain:a.test', permissionLevel: 'siteOwner' }, { siteUrl: 'https://a.test/blog/', permissionLevel: 'siteFullUser' }]);
google.sites.set(`acc-${u1}`, [{ siteUrl: 'sc-domain:b.test', permissionLevel: 'siteOwner' }]);
google.data.set('sc-domain:a.test', analytics({
  date: [{ keys: [day(3)], clicks: 4, impressions: 200, ctr: 0.02, position: 7.25 }, { keys: [day(4)], clicks: 0, impressions: 10, ctr: 0, position: 31 }],
  query: [{ keys: ['seo local'], clicks: 3, impressions: 90, ctr: 0.0333333, position: 5.5 }],
  page: [{ keys: ['https://a.test/'], clicks: 4, impressions: 210, ctr: 0.0190476, position: 8.1 }],
}));
google.data.set('https://a.test/blog/', analytics({ date: [{ keys: [day(5)], clicks: 1, impressions: 5, ctr: 0.2, position: 2 }] }));

const select0 = createSelect(sqlDeps(u0));
const select1 = createSelect(sqlDeps(u1));
const sync0 = createSync(sqlDeps(u0));
const sync1 = createSync(sqlDeps(u1));

const early = await call(sync0, { businessId: biz[0] });
check('Y02', 'sync before selecting a property is refused', early.status === 409 && early.body.code === 'PROPERTY_REQUIRED', JSON.stringify(early.body));

await call(select0, { businessId: biz[0], siteUrl: 'sc-domain:a.test' });
await call(select1, { businessId: biz[1], siteUrl: 'sc-domain:b.test' });
const pA = await propId(s0, 'sc-domain:a.test');
const pBlog = await propId(s0, 'https://a.test/blog/');
const pB = await propId(s1, 'sc-domain:b.test');

const ok = await call(sync0, { businessId: biz[0] });
const daily = await q('SELECT metric_date::text d, clicks, impressions, ctr::text, position::text FROM public.gsc_daily_metrics WHERE property_id = $1 ORDER BY metric_date', [pA]);
check('Y03', 'sync with data stores Google values exactly', ok.status === 200 && ok.body.outcome === 'data'
  && JSON.stringify(daily) === JSON.stringify([
    { d: day(3), clicks: 4, impressions: 200, ctr: '0.020000', position: '7.250' },
    { d: day(4), clicks: 0, impressions: 10, ctr: '0.000000', position: '31.000' },
  ]), JSON.stringify({ body: ok.body, daily }));
check('Y04', 'top queries and pages stored with rank for the exact range',
  (await count(`SELECT count(*) n FROM public.gsc_top_items WHERE property_id = $1 AND range_start = $2 AND range_end = $3 AND rank = 1`, [pA, range.start, range.end])) === 2);
let st = await src(s0);
check('Y05', 'source marked synced and verified, run succeeded', st.status === 'connected' && st.last_sync_at && st.verified_at
  && (await lastRun(pA)).status === 'succeeded');

check('Y06', 'other tenant untouched by the sync', (await count('SELECT count(*) n FROM public.gsc_daily_metrics WHERE business_id = $1', [biz[1]])) === 0
  && (await count('SELECT count(*) n FROM public.gsc_sync_runs WHERE source_id = $1', [s1])) === 0);
check('Y07', 'RLS: owner reads own metrics, other user reads none',
  (await asUser(u0, 'SELECT count(*) n FROM public.gsc_daily_metrics'))[0].n == 2
  && (await asUser(u1, 'SELECT count(*) n FROM public.gsc_daily_metrics'))[0].n == 0
  && (await asUser(u1, 'SELECT count(*) n FROM public.gsc_sync_runs'))[0].n == 0);

const empty = await call(sync1, { businessId: biz[1] });
st = await src(s1);
check('Y08', 'valid empty answer: no_data success, verified, no rows invented', empty.status === 200 && empty.body.outcome === 'no_data'
  && st.status === 'connected' && st.verified_at && (await lastRun(pB)).status === 'no_data'
  && (await count('SELECT count(*) n FROM public.gsc_daily_metrics WHERE property_id = $1', [pB])) === 0, JSON.stringify(empty.body));

google.data.set('sc-domain:a.test', {});
const again = await call(sync0, { businessId: biz[0] });
check('Y09', 'an empty answer keeps previously stored history', again.body.outcome === 'no_data'
  && (await count('SELECT count(*) n FROM public.gsc_daily_metrics WHERE property_id = $1', [pA])) === 2);

google.onQuery = async () => {
  const second = await call(sync0, { businessId: biz[0] });
  check('Y10', 'a second concurrent sync is refused while one runs', second.status === 409 && second.body.code === 'SYNC_IN_PROGRESS', JSON.stringify(second.body));
};
await call(sync0, { businessId: biz[0] });

google.data.set('sc-domain:a.test', analytics({ date: [{ keys: [day(6)], clicks: 99, impressions: 999, ctr: 0.099, position: 1.5 }] }));
google.onQuery = async () => { await call(select0, { businessId: biz[0], siteUrl: 'https://a.test/blog/' }); };
const changed = await call(sync0, { businessId: biz[0] });
check('Y11', 'property changed mid-run: result discarded, nothing written to either property', changed.status === 409 && changed.body.code === 'PROPERTY_CHANGED'
  && (await count('SELECT count(*) n FROM public.gsc_daily_metrics WHERE property_id = $1 AND clicks = 99', [pA])) === 0
  && (await count('SELECT count(*) n FROM public.gsc_daily_metrics WHERE property_id = $1', [pBlog])) === 0, JSON.stringify(changed.body));

const blog = await call(sync0, { businessId: biz[0] });
check('Y12', 'next sync uses the newly selected property', blog.status === 200 && blog.body.property.siteUrl === 'https://a.test/blog/'
  && (await count('SELECT count(*) n FROM public.gsc_daily_metrics WHERE property_id = $1', [pBlog])) === 1);

google.status = 403;
const denied = await call(sync0, { businessId: biz[0] });
st = await src(s0);
check('Y13', 'Google permission error recorded, history kept', denied.status === 403 && denied.body.code === 'GOOGLE_PERMISSION_DENIED'
  && st.status === 'error' && st.last_error === 'GOOGLE_PERMISSION_DENIED'
  && (await count('SELECT count(*) n FROM public.gsc_daily_metrics WHERE property_id = $1', [pBlog])) === 1);
google.status = 503;
const down = await call(sync0, { businessId: biz[0] });
check('Y14', 'temporary Google error recorded as GOOGLE_UNAVAILABLE', down.status === 502 && (await lastRun(pBlog)).error_code === 'GOOGLE_UNAVAILABLE');
google.status = null;

google.valid.delete(`acc-${u0}`);
const renewed = await call(sync0, { businessId: biz[0] });
const creds = (await svc('SELECT * FROM public.gsc_read_credentials($1)', [s0]))[0];
st = await src(s0);
check('Y15', 'rejected token renewed through the CAS; error state cleared after success', renewed.status === 200
  && creds.access_token.startsWith('acc-renewed-') && creds.refresh_token === `ref-${u0}` && st.status === 'connected' && st.last_error === null);
check('Y16', 'credential invariants hold', (await svc('SELECT public.gsc_credential_invariant_violations() n'))[0].n == 0);

await db.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
