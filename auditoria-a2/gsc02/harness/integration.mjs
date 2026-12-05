// GSC-02 integration harness. Runs ONLY on a disposable in-memory PostgreSQL (PGlite); never on production.
// Usage: PROJECT_ROOT=<repo> PGLITE_DIR=<dir containing node_modules/@electric-sql/pglite> node integration.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.PROJECT_ROOT;
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules/@electric-sql/pglite/dist/index.js')).href);

const GSC = path.join(ROOT, 'auditoria-a2/gsc02');
const MIGRATIONS = fs.readdirSync(path.join(GSC, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
const ROLLBACKS = fs.readdirSync(path.join(GSC, 'rollback')).filter((f) => f.endsWith('.sql')).sort().reverse();
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');

const results = [];
function check(id, name, ok, detail = '') {
  results.push({ id, name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' — ' + detail : ''}`);
}

const db = new PGlite();
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
async function tx(sql) {
  await db.exec('BEGIN');
  try { await db.exec(sql); await db.exec('COMMIT'); } catch (e) { await db.exec('ROLLBACK'); throw e; }
}
async function as(role, uid, fn) {
  // Mirrors PostgREST: both the legacy per-claim settings and the JSON claims carry the request role.
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', $2, false), set_config('request.jwt.claims', $3, false)",
    [uid ?? '', role, JSON.stringify({ sub: uid ?? undefined, role })]);
  await db.exec(`SET ROLE ${role}`);
  try { return await fn(); } finally {
    await db.exec('RESET ROLE');
    await db.query("SELECT set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claim.role', '', false), set_config('request.jwt.claims', '', false)");
  }
}
async function errCode(fn) {
  try { await fn(); return null; } catch (e) { return e.code ?? 'ERR'; }
}
const svc = (sql, params) => as('service_role', null, () => q(sql, params));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hex = () => crypto.randomBytes(32).toString('hex');

// ─── Replica: bootstrap + repository migrations + GBP fix03b (applied in production outside the repo) ───
await db.exec(fs.readFileSync(path.join(ROOT, 'auditoria-a2/gate-b4-fix01-verification/harness/bootstrap.sql'), 'utf8'));
const repoDir = path.join(ROOT, 'supabase/migrations');
const seen = new Set();
const body = (s) => s.split('\n').filter((l) => !/^\s*(--|\/\*|\*)/.test(l) && l.trim()).join('\n');
let replayed = 0;
for (const f of fs.readdirSync(repoDir).filter((x) => x.endsWith('.sql')).sort()) {
  const s = read(repoDir, f);
  if (seen.has(body(s))) { replayed++; continue; }
  seen.add(body(s));
  await tx(s);
  replayed++;
}
const fix03b = path.join(ROOT, 'auditoria-a2/gbp02-fix03b/migrations');
for (const f of fs.readdirSync(fix03b).filter((x) => x.endsWith('.sql')).sort()) await tx(read(fix03b, f));
check('B01', 'replica built (repository migrations + GBP fix03b)', replayed > 0, `${replayed} repo migrations`);

const NEW_FUNCS = [
  'connected_sources_server_owned_gsc', 'connected_sources_validate_gsc', 'source_sync_events_server_owned_gsc',
  'gsc_properties_match_source', 'connected_sources_gsc_purge_on_disconnect', 'gsc_sync_properties',
  'gsc_select_property', 'gsc_begin_sync_run', 'gsc_finish_sync_run', 'gsc_store_credentials',
  'gsc_read_credentials', 'gsc_refresh_credentials', 'gsc_clear_credentials', 'gsc_credential_invariant_violations',
];
const NEW_TABLES = ['gsc_properties', 'gsc_sync_runs', 'gsc_daily_metrics', 'gsc_top_items'];
const NEW_TRIGGERS = ['connected_sources_server_owned_gsc', 'connected_sources_validate_gsc',
  'source_sync_events_server_owned_gsc', 'gsc_properties_match_source', 'connected_sources_gsc_purge_on_disconnect'];

// Fingerprint of everything that existed before GSC-02: functions, ACLs, policies, triggers, constraints.
async function fingerprint() {
  const rows = await q(`
    SELECT 'fn:' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS k,
           md5(p.prosrc || p.prosecdef::text || coalesce(array_to_string(p.proconfig, ','), '') || coalesce(p.proacl::text, '')) AS v
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND NOT (p.proname = ANY($1))
    UNION ALL
    SELECT 'tbl:' || c.relname, md5(coalesce(c.relacl::text, '') || c.relrowsecurity::text)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT (c.relname = ANY($2))
    UNION ALL
    SELECT 'col:' || table_name || '.' || column_name || ':' || grantee || ':' || privilege_type, 'x'
    FROM information_schema.column_privileges
    WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated', 'service_role') AND NOT (table_name = ANY($2))
    UNION ALL
    SELECT 'pol:' || polrelid::regclass::text || '.' || polname,
           md5(polcmd::text || coalesce(pg_get_expr(polqual, polrelid), '') || coalesce(pg_get_expr(polwithcheck, polrelid), '') || polroles::text)
    FROM pg_policy WHERE NOT (polrelid::regclass::text = ANY($3))
    UNION ALL
    SELECT 'trg:' || tgrelid::regclass::text || '.' || tgname, md5(pg_get_triggerdef(oid))
    FROM pg_trigger WHERE NOT tgisinternal AND NOT (tgname = ANY($4))
    UNION ALL
    SELECT 'con:' || conrelid::regclass::text || '.' || conname, md5(pg_get_constraintdef(oid))
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND NOT (conrelid::regclass::text = ANY($3))
    ORDER BY 1`, [NEW_FUNCS, NEW_TABLES, NEW_TABLES.map((t) => `gsc_${t.slice(4)}`), NEW_TRIGGERS]);
  return rows.map((r) => `${r.k}=${r.v}`).join('\n');
}

// ─── Seed (as the platform owner; mirrors data that already exists) ───
// businesses has UNIQUE(user_id) today (one business per user), so the second business uses a third user.
const [UA, UB, UC] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
await q('INSERT INTO auth.users (id, email) VALUES ($1, $2), ($3, $4), ($5, $6)', [UA, 'a@test.local', UB, 'b@test.local', UC, 'c@test.local']);
const bizA1 = (await one("INSERT INTO public.businesses (user_id, name) VALUES ($1, 'A1') RETURNING id", [UA])).id;
const bizA2 = (await one("INSERT INTO public.businesses (user_id, name) VALUES ($1, 'C1') RETURNING id", [UC])).id;
const bizB1 = (await one("INSERT INTO public.businesses (user_id, name) VALUES ($1, 'B1') RETURNING id", [UB])).id;
const gbpRow = (await one(
  "INSERT INTO public.connected_sources (user_id, business_id, source_type, status, external_account_id, external_location_id) VALUES ($1, $2, 'google_business', 'connected', 'accounts/1', 'locations/1') RETURNING id",
  [UA, bizA1])).id;

const before = await fingerprint();
for (const f of MIGRATIONS) await tx(read(path.join(GSC, 'migrations'), f));
check('C01', 'migrations apply cleanly in order', true, MIGRATIONS.join(', '));
for (const f of MIGRATIONS) await tx(read(path.join(GSC, 'migrations'), f));
check('C02', 'migrations are re-runnable (idempotent)', true);
const after = await fingerprint();
check('C03', 'no pre-existing function, grant, policy, trigger or constraint changed (GBP, Reviews, Meta, Stripe...)', before === after,
  before === after ? `${before.split('\n').length} objects identical` : 'DIFF');

// ─── Catalog security ───
const fnRows = await q(`SELECT p.proname, p.prosecdef, array_to_string(p.proconfig, ',') cfg,
  has_function_privilege('anon', p.oid, 'EXECUTE') a, has_function_privilege('authenticated', p.oid, 'EXECUTE') u,
  has_function_privilege('service_role', p.oid, 'EXECUTE') s
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1)`, [NEW_FUNCS]);
check('S01', 'all 14 new functions exist with search_path pinned to empty', fnRows.length === 14 && fnRows.every((r) => r.cfg === 'search_path=""'),
  `${fnRows.length} found`);
check('S02', 'no new function is executable by anon or authenticated', fnRows.every((r) => !r.a && !r.u));
const rpcs = fnRows.filter((r) => r.proname.startsWith('gsc_') && r.proname !== 'gsc_properties_match_source');
check('S03', 'the 9 server operations are SECURITY DEFINER and executable by service_role', rpcs.length === 9 && rpcs.every((r) => r.prosecdef && r.s));
const rls = await q("SELECT relname, relrowsecurity FROM pg_class WHERE relname = ANY($1) AND relnamespace = 'public'::regnamespace", [NEW_TABLES]);
check('S04', 'RLS enabled on the 4 new tables', rls.length === 4 && rls.every((r) => r.relrowsecurity));
const pols = await q("SELECT polrelid::regclass::text t, polcmd::text c, polroles::regrole[]::text r FROM pg_policy WHERE polrelid::regclass::text = ANY($1)", [NEW_TABLES]);
check('S05', 'exactly one SELECT-only policy per table, scoped to authenticated', pols.length === 4 && pols.every((p) => p.c === 'r' && p.r === '{authenticated}'));
const privs = await q(`SELECT t, r, has_table_privilege(r, 'public.' || t, 'INSERT') i, has_table_privilege(r, 'public.' || t, 'UPDATE') u,
  has_table_privilege(r, 'public.' || t, 'DELETE') d, has_table_privilege(r, 'public.' || t, 'SELECT') s
  FROM unnest($1::text[]) t CROSS JOIN unnest(ARRAY['anon', 'authenticated', 'service_role']) r`, [NEW_TABLES]);
check('S06', 'no write privilege on new tables for anon, authenticated or service_role', privs.every((p) => !p.i && !p.u && !p.d));
check('S07', 'anon has no SELECT; authenticated and service_role have SELECT', privs.every((p) => (p.r === 'anon' ? !p.s : p.s)));

// ─── Client cannot forge Search Console state ───
const insGsc = () => as('authenticated', UA, () => q("INSERT INTO public.connected_sources (source_type, business_id, status) VALUES ('search_console', $1, 'connected')", [bizA1]));
check('P01', 'browser cannot create a search_console row', (await errCode(insGsc)) === '42501');
check('P02', 'anon cannot create a search_console row', (await errCode(() => as('anon', null, () => q("INSERT INTO public.connected_sources (user_id, source_type, business_id) VALUES ($1, 'search_console', $2)", [UA, bizA1])))) === '42501');

// Server creates the connecting attempt (what GSC-03's start function will do).
const state = hex();
const startAttempt = async (uid, biz, st, startedAt = new Date().toISOString()) => (await svc(
  `INSERT INTO public.connected_sources (user_id, business_id, source_type, status, metadata)
   VALUES ($1, $2, 'search_console', 'connecting', jsonb_build_object('phase', 'authorizing', 'oauth_state_hash', $3::text, 'oauth_started_at', $4::text))
   ON CONFLICT (user_id, business_id, source_type) DO UPDATE SET status = 'connecting', metadata = EXCLUDED.metadata
   RETURNING id`, [uid, biz, sha(st), startedAt]))[0].id;
const srcA = await startAttempt(UA, bizA1, state);
check('P03', 'server (service_role) can create the connecting attempt', !!srcA);
check('P04', 'browser cannot mark its own search_console row connected',
  (await errCode(() => as('authenticated', UA, () => q("UPDATE public.connected_sources SET status = 'connected' WHERE id = $1", [srcA]))) === '42501'));
check('P05', 'browser cannot edit metadata/last_error of a search_console row',
  (await errCode(() => as('authenticated', UA, () => q("UPDATE public.connected_sources SET last_error = NULL, metadata = '{}' WHERE id = $1", [srcA]))) === '42501'));
check('P06', 'browser cannot insert a search_console sync event',
  (await errCode(() => as('authenticated', UA, () => q("INSERT INTO public.source_sync_events (user_id, source_id, source_type, event_type) VALUES ($1, $2, 'search_console', 'sync_completed')", [UA, srcA]))) === '42501'));
check('P07', 'browser cannot disguise a search_console sync event as another source',
  (await errCode(() => as('authenticated', UA, () => q("INSERT INTO public.source_sync_events (user_id, source_id, source_type, event_type) VALUES ($1, $2, 'website', 'sync_completed')", [UA, srcA]))) === '42501'));

// A SECURITY DEFINER function callable by the browser must not become a bypass (runs as its owner).
await q(`CREATE FUNCTION public.zz_fix01_definer_probe(p_source uuid, p_user uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
  BEGIN
    IF p_user IS NULL THEN
      UPDATE public.connected_sources SET last_error = 'FORGED' WHERE id = p_source;
    ELSE
      INSERT INTO public.source_sync_events (user_id, source_id, source_type, event_type) VALUES (p_user, p_source, 'search_console', 'sync_completed');
    END IF;
  END $$`);
await q('GRANT EXECUTE ON FUNCTION public.zz_fix01_definer_probe(uuid, uuid) TO authenticated');
check('P08', 'browser cannot edit a search_console row through a SECURITY DEFINER function',
  (await errCode(() => as('authenticated', UA, () => q('SELECT public.zz_fix01_definer_probe($1, NULL)', [srcA])))) === '42501');
check('P09', 'browser cannot insert a search_console sync event through a SECURITY DEFINER function',
  (await errCode(() => as('authenticated', UA, () => q('SELECT public.zz_fix01_definer_probe($1, $2)', [srcA, UA])))) === '42501');
await q('DROP FUNCTION public.zz_fix01_definer_probe(uuid, uuid)');

// Compatibility with the existing sources.
const webInsert = await errCode(() => as('authenticated', UA, () => q("INSERT INTO public.connected_sources (source_type, business_id) VALUES ('website', $1)", [bizA1])));
const webUpdate = await errCode(() => as('authenticated', UA, () => q("UPDATE public.connected_sources SET status = 'connected', metadata = '{\"url\":\"https://a.test\"}' WHERE source_type = 'website' AND business_id = $1", [bizA1])));
check('X01', 'website source still saved from the browser (insert + update)', webInsert === null && webUpdate === null, `${webInsert}/${webUpdate}`);
const webSrc = (await one("SELECT id FROM public.connected_sources WHERE source_type = 'website' AND business_id = $1", [bizA1])).id;
check('X02', 'website sync events still recorded from the browser',
  (await errCode(() => as('authenticated', UA, () => q("INSERT INTO public.source_sync_events (user_id, source_id, source_type, event_type) VALUES ($1, $2, 'website', 'sync_completed')", [UA, webSrc])))) === null);
let gbpMsg = '';
try { await as('authenticated', UA, () => q("UPDATE public.connected_sources SET status = 'connected' WHERE id = $1", [gbpRow])); } catch (e) { gbpMsg = `${e.code} ${e.message}`; }
check('X03', 'GBP guard unchanged (same code and message)', gbpMsg === '42501 google_business connection state is server-owned', gbpMsg);
check('X04', 'GBP rows remain writable by the server', (await errCode(() => svc("UPDATE public.connected_sources SET last_error = NULL WHERE id = $1", [gbpRow]))) === null);

// ─── D1: sync events cannot cross owners or source types (guard is not blinded by the caller's RLS) ───
const evCount = async () => Number((await one('SELECT count(*) n FROM public.source_sync_events')).n);
const ev = (role, uid, user, src, type) => errCode(() => as(role, uid, () => q(
  "INSERT INTO public.source_sync_events (user_id, source_id, source_type, event_type) VALUES ($1, $2, $3, 'sync_completed')", [user, src, type])));
const insWebB = await errCode(() => as('authenticated', UB, () => q("INSERT INTO public.connected_sources (source_type, business_id) VALUES ('website', $1)", [bizB1])));
const webB = (await one("SELECT id FROM public.connected_sources WHERE source_type = 'website' AND business_id = $1", [bizB1])).id;
const evBefore = await evCount();
const crossOut = [
  await ev('authenticated', UB, UB, srcA, 'website'),
  await ev('authenticated', UB, UB, srcA, 'search_console'),
  await ev('authenticated', UB, UB, srcA, 'google_business'),
  await ev('authenticated', UB, UA, srcA, 'website'),
  await ev('authenticated', UA, UA, srcA, 'manual'),
];
check('D101', 'another user cannot insert a sync event on a Search Console source they cannot see (any declared type)',
  insWebB === null && crossOut.every((c) => c === '42501') && (await evCount()) === evBefore, crossOut.join(','));
await q(`CREATE FUNCTION public.zz_fix05_definer_probe(p_user uuid, p_source uuid, p_type text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
  BEGIN INSERT INTO public.source_sync_events (user_id, source_id, source_type, event_type) VALUES (p_user, p_source, p_type, 'sync_completed'); END $$`);
await q('GRANT EXECUTE ON FUNCTION public.zz_fix05_definer_probe(uuid, uuid, text) TO authenticated');
const probeOut = await errCode(() => as('authenticated', UB, () => q("SELECT public.zz_fix05_definer_probe($1, $2, 'website')", [UB, srcA])));
await q('DROP FUNCTION public.zz_fix05_definer_probe(uuid, uuid, text)');
check('D102', 'a browser-callable SECURITY DEFINER function cannot write a cross-tenant Search Console event either',
  probeOut === '42501' && (await evCount()) === evBefore, `${probeOut}`);
const svcEv = (user, src, type) => errCode(() => svc(
  "INSERT INTO public.source_sync_events (user_id, source_id, source_type, event_type) VALUES ($1, $2, $3, 'sync_completed')", [user, src, type]));
const svcBad = [await svcEv(UB, srcA, 'search_console'), await svcEv(UA, srcA, 'website'), await svcEv(UA, webSrc, 'search_console'),
  await svcEv(UB, webB, 'search_console'), await svcEv(UA, crypto.randomUUID(), 'search_console')];
check('D103', 'server writes of Search Console events must match the source owner and type (23514)',
  svcBad.slice(0, 4).every((c) => c === '23514') && svcBad[4] !== null && (await evCount()) === evBefore, svcBad.join(','));
const svcOk = await svcEv(UA, srcA, 'search_console');
const gscEv = (await one("SELECT id FROM public.source_sync_events WHERE source_id = $1", [srcA])).id;
check('D104', 'a coherent server Search Console event is accepted; GBP server events and own website events still work',
  svcOk === null && (await svcEv(UA, gbpRow, 'google_business')) === null
  && (await ev('authenticated', UB, UB, webB, 'website')) === null && (await ev('authenticated', UA, UA, webSrc, 'website')) === null);
const updOut = [
  await errCode(() => as('authenticated', UA, () => q("UPDATE public.source_sync_events SET event_type = 'sync_failed' WHERE id = $1", [gscEv]))),
  await errCode(() => as('authenticated', UB, () => q("UPDATE public.source_sync_events SET user_id = $1 WHERE id = $2", [UB, gscEv]))),
  await errCode(() => svc("UPDATE public.source_sync_events SET user_id = $1 WHERE id = $2", [UB, gscEv])),
  await errCode(() => svc("UPDATE public.source_sync_events SET source_id = $1, source_type = 'website' WHERE id = $2", [webSrc, gscEv])),
  await errCode(() => svc("UPDATE public.source_sync_events SET source_type = 'website' WHERE id = $1", [gscEv])),
];
const gscEvRow = await one('SELECT user_id, source_id, source_type, event_type FROM public.source_sync_events WHERE id = $1', [gscEv]);
check('D105', 'unauthorized changes to a Search Console event are refused (browser 42501, incoherent server change 23514)',
  updOut[0] === '42501' && updOut[1] === '42501' && updOut.slice(2).every((c) => c === '23514')
  && gscEvRow.user_id === UA && gscEvRow.source_id === srcA && gscEvRow.source_type === 'search_console' && gscEvRow.event_type === 'sync_completed',
  updOut.join(','));
check('D106', 'user B cannot read user A\'s Search Console events',
  (await as('authenticated', UB, () => q('SELECT 1 FROM public.source_sync_events WHERE source_id = $1', [srcA]))).length === 0);

// ─── Integrity guard (applies to every role) ───
check('I01', 'server cannot mark connected without credentials/property',
  (await errCode(() => svc("UPDATE public.connected_sources SET status = 'connected' WHERE id = $1", [srcA]))) === '23514');
check('I02', 'plain-text tokens are refused',
  (await errCode(() => svc("UPDATE public.connected_sources SET access_token_encrypted = 'ya29.plain' WHERE id = $1", [srcA]))) === '23514');
check('I03', 'unknown status refused',
  (await errCode(() => svc("UPDATE public.connected_sources SET status = 'verified' WHERE id = $1", [srcA]))) === '23514');
check('I05', 'Vault reference that is not vault:<uuid> is refused',
  (await errCode(() => svc("UPDATE public.connected_sources SET refresh_token_encrypted = 'vault:anything' WHERE id = $1", [srcA]))) === '23514'
  && (await errCode(() => svc("UPDATE public.connected_sources SET access_token_encrypted = 'vault:' || gen_random_uuid()::text || ' x' WHERE id = $1", [srcA]))) === '23514'
  && (await errCode(() => svc("UPDATE public.connected_sources SET access_token_encrypted = upper('vault:' || gen_random_uuid()::text) WHERE id = $1", [srcA]))) === '23514');
await svc("UPDATE public.connected_sources SET verified_at = now() WHERE id = $1", [srcA]);
check('I04', 'connecting row cannot hold a verified badge', (await one('SELECT verified_at FROM public.connected_sources WHERE id = $1', [srcA])).verified_at === null);

// ─── Credentials ───
const exp = () => new Date(Date.now() + 3600e3).toISOString();
const store = (src, uid, biz, st, a = 'acc-1', r = 'ref-1', e = exp()) =>
  svc('SELECT public.gsc_store_credentials($1, $2, $3, $4, $5, $6, $7) r', [src, uid, biz, st, a, r, e]).then((x) => x[0].r);
check('K01', 'store with wrong state -> SUPERSEDED', (await store(srcA, UA, bizA1, hex())) === 'SUPERSEDED');
check('K02', 'store for another user -> SUPERSEDED', (await store(srcA, UB, bizA1, state)) === 'SUPERSEDED');
check('K03', 'store with expiry > 24h -> INVALID_INPUT', (await store(srcA, UA, bizA1, state, 'a', 'r', new Date(Date.now() + 90000e3).toISOString())) === 'INVALID_INPUT');
check('K04', 'store without refresh token -> INVALID_INPUT', (await store(srcA, UA, bizA1, state, 'a', null)) === 'INVALID_INPUT');
check('K05', 'valid store -> COMPLETED', (await store(srcA, UA, bizA1, state)) === 'COMPLETED');
const rowA = await one('SELECT * FROM public.connected_sources WHERE id = $1', [srcA]);
check('K06', 'tokens stored as Vault references, state hash consumed, phase select_property',
  /^vault:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(rowA.access_token_encrypted)
  && /^vault:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(rowA.refresh_token_encrypted)
  && !('oauth_state_hash' in rowA.metadata) && rowA.metadata.phase === 'select_property' && rowA.status === 'connecting');
check('K07', 'same state cannot be used twice', (await store(srcA, UA, bizA1, state)) === 'SUPERSEDED');
const descr = await q("SELECT description FROM vault.secrets WHERE id::text IN ($1, $2)", [rowA.access_token_encrypted.slice(6), rowA.refresh_token_encrypted.slice(6)]);
check('K08', 'Vault secrets labelled as Search Console credentials', descr.length === 2 && descr.every((d) => d.description === 'gsc oauth credential'));
const creds = (await svc('SELECT * FROM public.gsc_read_credentials($1)', [srcA]))[0];
check('K09', 'server reads the stored tokens', creds?.access_token === 'acc-1' && creds?.refresh_token === 'ref-1');
check('K10', 'GBP reader cannot read Search Console tokens', (await svc('SELECT * FROM public.gbp_read_credentials($1)', [srcA])).length === 0);
check('K11', 'Search Console reader cannot read GBP tokens', (await svc('SELECT * FROM public.gsc_read_credentials($1)', [gbpRow])).length === 0);
const refresh = (ea, er, na, nr) => svc('SELECT public.gsc_refresh_credentials($1, $2, $3, $4, $5, $6) r', [srcA, ea, er, na, nr, exp()]).then((x) => x[0].r);
check('K12', 'refresh with stale expected pair rejected (compare-and-swap)', (await refresh('old', 'ref-1', 'acc-2', null)) === false);
const vaultBefore = Number((await one('SELECT count(*) n FROM vault.secrets')).n);
check('K13', 'refresh with exact pair accepted', (await refresh('acc-1', 'ref-1', 'acc-2', null)) === true);
check('K14', 'replaced access secret forgotten (no Vault growth)', Number((await one('SELECT count(*) n FROM vault.secrets')).n) === vaultBefore);
check('K15', 'refresh never touches GBP rows', (await svc('SELECT public.gsc_refresh_credentials($1, $2, $3, $4, $5, $6) r', [gbpRow, null, 'x', 'y', null, exp()]))[0].r === false);
const srcExpired = await startAttempt(UC, bizA2, 'e'.repeat(64), new Date(Date.now() - 20 * 60e3).toISOString());
check('K16', 'store on an attempt older than 15 min -> EXPIRED and disconnected',
  (await store(srcExpired, UC, bizA2, 'e'.repeat(64))) === 'EXPIRED'
  && (await one('SELECT status FROM public.connected_sources WHERE id = $1', [srcExpired])).status === 'disconnected');

// ─── Properties ───
const sites = [
  { siteUrl: 'sc-domain:a1.test', permissionLevel: 'siteOwner' },
  { siteUrl: 'https://www.a1.test/', permissionLevel: 'siteFullUser' },
  { siteUrl: 'https://old.a1.test/', permissionLevel: 'siteUnverifiedUser' },
];
const syncProps = (src, list) => svc('SELECT public.gsc_sync_properties($1, $2::jsonb) r', [src, JSON.stringify({ complete: true, sites: list })]).then((x) => x[0].r);
const syncRaw = (src, payload) => svc('SELECT public.gsc_sync_properties($1, $2::jsonb) r', [src, payload === null ? null : JSON.stringify(payload)]).then((x) => x[0].r);
check('R01', 'invalid site URL rejected without partial writes',
  (await syncProps(srcA, [...sites, { siteUrl: 'javascript:alert(1)', permissionLevel: 'siteOwner' }])) === 'INVALID_INPUT'
  && Number((await one('SELECT count(*) n FROM public.gsc_properties')).n) === 0);
check('R02', 'property list stored', (await syncProps(srcA, sites)) === 'SYNCED' && Number((await one('SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1', [srcA])).n) === 3);
check('R03', 'repeated property sync is idempotent', (await syncProps(srcA, sites)) === 'SYNCED' && Number((await one('SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1', [srcA])).n) === 3);
const propId = async (url) => (await one('SELECT id FROM public.gsc_properties WHERE source_id = $1 AND site_url = $2', [srcA, url])).id;
const select = (src, uid, biz, prop) => svc('SELECT public.gsc_select_property($1, $2, $3, $4) r', [src, uid, biz, prop]).then((x) => x[0].r);
check('R04', 'unverified property cannot be selected', (await select(srcA, UA, bizA1, await propId('https://old.a1.test/'))) === 'PROPERTY_NOT_ELIGIBLE');
check('R05', 'another user cannot select on this source', (await select(srcA, UB, bizB1, await propId('sc-domain:a1.test'))) === 'NOT_FOUND');
check('R06', 'owner selection connects the source', (await select(srcA, UA, bizA1, await propId('sc-domain:a1.test'))) === 'SELECTED'
  && (await one('SELECT status, external_account_id FROM public.connected_sources WHERE id = $1', [srcA])).external_account_id === 'sc-domain:a1.test');
check('R07', 'a property cannot be attached to another tenant\'s business',
  (await errCode(() => q("INSERT INTO public.gsc_properties (source_id, user_id, business_id, site_url, permission_level) VALUES ($1, $2, $3, 'sc-domain:x.test', 'siteOwner')", [srcA, UB, bizB1]))) === '23514');

// ─── Sync runs and metrics ───
const today = (await one('SELECT current_date::text d')).d;
const day = (n) => new Date(Date.parse(today) - n * 86400e3).toISOString().slice(0, 10);
const begin = (src, s, e) => svc('SELECT * FROM public.gsc_begin_sync_run($1, $2::date, $3::date)', [src, s, e]).then((x) => x[0]);
const finish = (run, outcome, code, daily, top) => svc('SELECT public.gsc_finish_sync_run($1, $2, $3, $4::jsonb, $5::jsonb) r',
  [run, outcome, code, daily ? JSON.stringify(daily) : null, top ? JSON.stringify(top) : null]).then((x) => x[0].r);
const [S, E] = [day(9), day(3)];
const r1 = await begin(srcA, S, E);
check('M01', 'sync run opened', r1.result === 'STARTED');
check('M02', 'second concurrent run refused', (await begin(srcA, S, E)).result === 'ALREADY_RUNNING');
check('M03', 'empty result recorded as NO_DATA (not success with fake zeros, not error)', (await finish(r1.run_id, 'no_data', null)) === 'NO_DATA'
  && (await one('SELECT status FROM public.gsc_sync_runs WHERE id = $1', [r1.run_id])).status === 'no_data'
  && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics')).n) === 0);
const src1 = await one('SELECT status, verified_at, last_sync_at FROM public.connected_sources WHERE id = $1', [srcA]);
check('M04', 'no-data sync still verifies access to the property', src1.status === 'connected' && src1.verified_at && src1.last_sync_at);
check('V01', 'verified_at in the future is refused',
  (await errCode(() => svc("UPDATE public.connected_sources SET verified_at = now() + interval '1 day' WHERE id = $1", [srcA]))) === '23514');
check('V02', 'verified_profile must be a JSON object',
  (await errCode(() => svc("UPDATE public.connected_sources SET verified_profile = '[1]'::jsonb WHERE id = $1", [srcA]))) === '23514');
check('V03', 'verified_profile without verified_at is refused',
  (await errCode(() => svc("UPDATE public.connected_sources SET verified_at = NULL, verified_profile = '{}'::jsonb WHERE id = $1", [srcA]))) === '23514');
await svc("UPDATE public.connected_sources SET external_account_id = 'https://www.a1.test/' WHERE id = $1", [srcA]);
const switched = await one('SELECT status, verified_at, verified_profile FROM public.connected_sources WHERE id = $1', [srcA]);
check('V04', 'switching property without a fresh verification clears the verified badge',
  switched.status === 'connected' && switched.verified_at === null && switched.verified_profile === null);
check('V05', 'restoring the selected property keeps the source connected but unverified until the next sync',
  (await select(srcA, UA, bizA1, await propId('sc-domain:a1.test'))) === 'SELECTED'
  && (await one('SELECT verified_at FROM public.connected_sources WHERE id = $1', [srcA])).verified_at === null);
const daily1 = [
  { date: day(5), clicks: 3, impressions: 40, ctr: 0.075, position: 7.25 },
  { date: day(4), clicks: 0, impressions: 0, ctr: 0, position: null },
  { date: day(3), clicks: 1, impressions: 10, ctr: 0.1, position: 4 },
];
const top1 = [
  { dimension: 'query', item: 'panaderia cerca', rank: 1, clicks: 3, impressions: 30, ctr: 0.1, position: 3.2 },
  { dimension: 'page', item: 'https://www.a1.test/', rank: 1, clicks: 4, impressions: 50, ctr: 0.08, position: 5.1 },
];
const r2 = await begin(srcA, S, E);
check('M05', 'successful sync stores daily metrics, including a zero day', (await finish(r2.run_id, 'succeeded', null, daily1, top1)) === 'SUCCEEDED'
  && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics')).n) === 3
  && (await one('SELECT position FROM public.gsc_daily_metrics WHERE metric_date = $1', [day(4)])).position === null);
const r3 = await begin(srcA, S, E);
const daily2 = [{ date: day(5), clicks: 5, impressions: 41, ctr: 0.12195, position: 7 }];
await finish(r3.run_id, 'succeeded', null, daily2, top1);
const rows3 = await q('SELECT metric_date::text d, clicks FROM public.gsc_daily_metrics ORDER BY 1');
check('M06', 'repeated sync of the same range replaces it exactly (no duplicates, no leftovers)',
  rows3.length === 1 && Number(rows3[0].clicks) === 5 && Number((await one('SELECT count(*) n FROM public.gsc_top_items')).n) === 2);
const r4 = await begin(srcA, S, E);
check('M07', 'failure recorded without touching previous data', (await finish(r4.run_id, 'failed', 'GOOGLE_HTTP_403')) === 'RECORDED_FAILURE'
  && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics')).n) === 1);
const src4 = await one('SELECT status, last_error FROM public.connected_sources WHERE id = $1', [srcA]);
check('M08', 'failed sync shows error state with a short code', src4.status === 'error' && src4.last_error === 'GOOGLE_HTTP_403');
const r5 = await begin(srcA, S, E);
await finish(r5.run_id, 'failed', '{"error":{"message":"raw google body"}}');
check('M09', 'raw error bodies are never stored', (await one('SELECT error_code FROM public.gsc_sync_runs WHERE id = $1', [r5.run_id])).error_code === 'SYNC_FAILED');
const r6 = await begin(srcA, S, E);
check('M10', 'clicks > impressions rejected as INVALID_PAYLOAD, previous data intact',
  (await finish(r6.run_id, 'succeeded', null, [{ date: day(5), clicks: 9, impressions: 1, ctr: 1, position: 1 }])) === 'INVALID_PAYLOAD'
  && Number((await one('SELECT clicks FROM public.gsc_daily_metrics WHERE metric_date = $1', [day(5)])).clicks) === 5);
const r7 = await begin(srcA, S, E);
check('M11', 'date outside the run range rejected', (await finish(r7.run_id, 'succeeded', null, [{ date: day(30), clicks: 1, impressions: 2, ctr: 0.5, position: 2 }])) === 'INVALID_PAYLOAD'
  && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics')).n) === 1);
const r8 = await begin(srcA, S, E);
check('M12', 'duplicate dates in one payload rejected', (await finish(r8.run_id, 'succeeded', null, [daily2[0], daily2[0]])) === 'INVALID_PAYLOAD');
check('M13', 'a finished run cannot be finished again', (await finish(r8.run_id, 'succeeded', null, daily2)) === 'SUPERSEDED');
const r9 = await begin(srcA, S, E);
check('M14', 'succeeded with empty arrays is stored as NO_DATA', (await finish(r9.run_id, 'succeeded', null, [], [])) === 'NO_DATA');
const r10 = await begin(srcA, S, E);
await q("UPDATE public.gsc_sync_runs SET started_at = now() - interval '20 minutes' WHERE id = $1", [r10.run_id]);
const r11 = await begin(srcA, S, E);
check('M15', 'stale run (>15 min) closed so a new run can start', r11.result === 'STARTED'
  && (await one('SELECT error_code FROM public.gsc_sync_runs WHERE id = $1', [r10.run_id])).error_code === 'STALE_RUN');
check('M16', 'late result of a stale run cannot write', (await finish(r10.run_id, 'succeeded', null, daily1)) === 'SUPERSEDED');
await finish(r11.run_id, 'succeeded', null, daily2, top1);
const r12 = await begin(srcA, S, E);
await q("UPDATE public.gsc_sync_runs SET started_at = now() - interval '16 minutes' WHERE id = $1", [r12.run_id]);
const metricsBeforeStale = JSON.stringify(await q('SELECT metric_date::text d, clicks FROM public.gsc_daily_metrics WHERE property_id = (SELECT property_id FROM public.gsc_sync_runs WHERE id = $1) ORDER BY 1', [r12.run_id]));
const verifiedBeforeStale = (await one('SELECT verified_at FROM public.connected_sources WHERE id = $1', [srcA])).verified_at;
const staleFinish = await finish(r12.run_id, 'succeeded', null, [{ date: day(5), clicks: 77, impressions: 80, ctr: 0.9625, position: 2 }]);
const r12row = await one('SELECT status, error_code FROM public.gsc_sync_runs WHERE id = $1', [r12.run_id]);
check('F01', 'run older than 15 min still marked running cannot finish or write (closed as STALE_RUN)',
  staleFinish === 'SUPERSEDED' && r12row.status === 'failed' && r12row.error_code === 'STALE_RUN'
  && JSON.stringify(await q('SELECT metric_date::text d, clicks FROM public.gsc_daily_metrics WHERE property_id = (SELECT property_id FROM public.gsc_sync_runs WHERE id = $1) ORDER BY 1', [r12.run_id])) === metricsBeforeStale
  && String((await one('SELECT verified_at FROM public.connected_sources WHERE id = $1', [srcA])).verified_at) === String(verifiedBeforeStale));
const r13 = await begin(srcA, S, E);
check('F02', 'after a stale run the next run starts and finishes normally (concurrency guard intact)',
  r13.result === 'STARTED' && (await begin(srcA, S, E)).result === 'ALREADY_RUNNING'
  && (await finish(r13.run_id, 'succeeded', null, daily2, top1)) === 'SUCCEEDED');
const r14 = await begin(srcA, S, E);
await q("UPDATE public.gsc_sync_runs SET started_at = now() - interval '14 minutes' WHERE id = $1", [r14.run_id]);
check('F03', 'a slow run under 15 min still finishes', (await finish(r14.run_id, 'succeeded', null, daily2, top1)) === 'SUCCEEDED');
check('M17', 'invalid ranges refused', (await begin(srcA, E, S)).result === 'INVALID_INPUT' && (await begin(srcA, day(600), day(1))).result === 'INVALID_INPUT');
const snapM = async () => JSON.stringify({
  d: await q('SELECT metric_date::text d, clicks, impressions, ctr::text c, position::text p, synced_at::text s FROM public.gsc_daily_metrics WHERE source_id = $1 ORDER BY 1', [srcA]),
  t: await q('SELECT dimension, item, rank, synced_at::text s FROM public.gsc_top_items WHERE source_id = $1 ORDER BY 1, 2', [srcA]),
});
const baseM = await snapM();
const r15 = await begin(srcA, S, E);
check('M18', 'empty (no data) result keeps previous metrics and top items of the range',
  JSON.parse(baseM).d.length > 0 && JSON.parse(baseM).t.length > 0
  && (await finish(r15.run_id, 'no_data', null)) === 'NO_DATA' && (await snapM()) === baseM
  && (await finish((await begin(srcA, S, E)).run_id, 'succeeded', null, [], [])) === 'NO_DATA' && (await snapM()) === baseM);
const badRows = [
  [{ date: day(5), clicks: 3, impressions: 40, ctr: 0.075, position: 'NaN' }],
  [{ date: day(5), clicks: '4', impressions: 40, ctr: 0.1, position: 2 }],
  [{ date: day(5), clicks: 4, impressions: 40, ctr: 0.1 , position: { v: 2 } }],
  [{ date: 'epoch', clicks: 1, impressions: 2, ctr: 0.5, position: 2 }],
  [{ date: `${day(5)}T00:00:00Z`, clicks: 1, impressions: 2, ctr: 0.5, position: 2 }],
  [{ date: day(5), impressions: 2, ctr: 0.5, position: 2 }],
  [5],
];
const badOut = [];
for (const rows of badRows) badOut.push(await finish((await begin(srcA, S, E)).run_id, 'succeeded', null, rows));
badOut.push(await finish((await begin(srcA, S, E)).run_id, 'succeeded', null, daily2, [{ dimension: 'query', item: 'x', rank: '1', clicks: 1, impressions: 2, ctr: 0.5, position: 2 }]));
check('M19', 'wrongly typed or malformed rows (NaN, numbers as text, date keywords, missing fields) refused, previous data intact',
  badOut.every((r) => r === 'INVALID_PAYLOAD') && (await snapM()) === baseM, badOut.join(','));
const r16 = await begin(srcA, S, E);
check('M20', 'a payload mixing valid days with one out-of-range day is refused before any write',
  (await finish(r16.run_id, 'succeeded', null, [{ date: day(4), clicks: 1, impressions: 2, ctr: 0.5, position: 2 }, { date: day(0), clicks: 1, impressions: 2, ctr: 0.5, position: 2 }])) === 'INVALID_PAYLOAD'
  && (await snapM()) === baseM
  && (await one('SELECT status, error_code, daily_rows FROM public.gsc_sync_runs WHERE id = $1', [r16.run_id])).error_code === 'INVALID_PAYLOAD');
const cntD = async () => Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics WHERE source_id = $1', [srcA])).n);
const cntT = async () => Number((await one('SELECT count(*) n FROM public.gsc_top_items WHERE source_id = $1', [srcA])).n);
const topOnly = [{ dimension: 'query', item: 'solo top', rank: 1, clicks: 1, impressions: 3, ctr: 0.333333, position: 2 }];
const tBefore = await cntT();
const a1 = await finish((await begin(srcA, S, E)).run_id, 'succeeded', null, daily2, []);
check('M21', 'partial result with daily rows and top = [] keeps previous top items (daily replaced)',
  a1 === 'SUCCEEDED' && tBefore > 0 && (await cntT()) === tBefore && (await cntD()) === daily2.length, `${a1} top ${tBefore}->${await cntT()}`);
const dBefore = await cntD();
const a2 = await finish((await begin(srcA, S, E)).run_id, 'succeeded', null, [], topOnly);
check('M22', 'partial result with daily = [] and top rows keeps previous daily metrics (top replaced)',
  a2 === 'SUCCEEDED' && dBefore > 0 && (await cntD()) === dBefore && (await cntT()) === 1, `${a2} daily ${dBefore}->${await cntD()}`);
const a3 = await finish((await begin(srcA, S, E)).run_id, 'succeeded', null, daily1, top1);
check('M23', 'complete result (both lists non-empty) still replaces the whole range exactly',
  a3 === 'SUCCEEDED' && (await cntD()) === daily1.length && (await cntT()) === top1.length);
const baseB = await snapM();
const dB = (o) => [{ date: day(5), clicks: 1, impressions: 2, ctr: 0.5, position: 2, ...o }];
const tB = (o) => [{ dimension: 'query', item: 'y', rank: 1, clicks: 1, impressions: 2, ctr: 0.5, position: 2, ...o }];
const outOfRange = [
  [dB({ clicks: 1e20, impressions: 1e20 })], [dB({ impressions: 1e19, clicks: 1 })], [dB({ ctr: 10 })], [dB({ ctr: 9.9999996 })],
  [dB({ position: 1e6 })], [dB({ position: 99999.9996 })], [dB({ clicks: 1.5, impressions: 2 })], [dB({ impressions: -1, clicks: 0 })],
  [dB({ date: '2026-02-30' })], [dB({ date: '0000-01-01' })], [dB({ date: '2025-13-01' })],
  [daily1, tB({ rank: 40000 })], [daily1, tB({ rank: 1.5 })], [daily1, tB({ rank: 251 })],
  [daily1, tB({ clicks: 1e19, impressions: 1e19 })], [daily1, tB({ ctr: 12 })], [daily1, tB({ position: 123456 })],
];
const oorOut = [];
for (const [dd, tt] of outOfRange) {
  let r; try { r = await finish((await begin(srcA, S, E)).run_id, 'succeeded', null, dd, tt ?? []); } catch (e) { r = `THROW_${e.code}`; }
  oorOut.push(r);
}
const rawRun = (await begin(srcA, S, E)).run_id;
let rawOut; try {
  rawOut = (await svc('SELECT public.gsc_finish_sync_run($1, $2, NULL, $3::jsonb, $4::jsonb) r', [rawRun, 'succeeded',
    `[{"date":"${day(5)}","clicks":1,"impressions":2,"ctr":0.5,"position":1e400}]`, '[]']))[0].r;
} catch (e) { rawOut = `THROW_${e.code}`; }
oorOut.push(rawOut);
const failedRuns = Number((await one("SELECT count(*) n FROM public.gsc_sync_runs WHERE source_id = $1 AND status = 'running'", [srcA])).n);
check('M24', 'numbers outside bigint / numeric(7,6) / numeric(8,3) / smallint and impossible dates give INVALID_PAYLOAD, no error, no partial write',
  oorOut.every((r) => r === 'INVALID_PAYLOAD') && (await snapM()) === baseB && failedRuns === 0, oorOut.join(','));
await finish((await begin(srcA, S, E)).run_id, 'succeeded', null, daily2, top1);
// ─── D2: changing property invalidates open runs (A -> B -> A) ───
const propA = await propId('sc-domain:a1.test');
const propB2 = await propId('https://www.a1.test/');
const runsBefore = Number((await one('SELECT count(*) n FROM public.gsc_sync_runs WHERE source_id = $1', [srcA])).n);
const baseD2 = await snapM();
const late = { date: day(5), clicks: 66, impressions: 70, ctr: 0.942857, position: 1.5 };
const rA = await begin(srcA, S, E);
const selB = await select(srcA, UA, bizA1, propB2);
const rAafterB = await one('SELECT status, error_code, finished_at FROM public.gsc_sync_runs WHERE id = $1', [rA.run_id]);
const selA = await select(srcA, UA, bizA1, propA);
const lateA = await finish(rA.run_id, 'succeeded', null, [late], top1);
check('D201', 'A -> B -> A: the run started for A is closed on the switch and its late result cannot write',
  rA.result === 'STARTED' && selB === 'SELECTED' && selA === 'SELECTED'
  && rAafterB.status === 'failed' && rAafterB.error_code === 'PROPERTY_CHANGED' && rAafterB.finished_at !== null
  && lateA === 'SUPERSEDED' && (await snapM()) === baseD2, `${selB}/${selA}/${rAafterB.error_code}/${lateA}`);
await select(srcA, UA, bizA1, propB2);
const rB = await begin(srcA, S, E);
await select(srcA, UA, bizA1, propA);
const lateB = await finish(rB.run_id, 'succeeded', null, [late]);
check('D202', 'a late result from a run of the previous property (B) cannot write after switching back to A',
  rB.result === 'STARTED' && lateB === 'SUPERSEDED'
  && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics WHERE property_id = $1', [propB2])).n) === 0
  && (await snapM()) === baseD2, `${rB.result}/${lateB}`);
const rSame = await begin(srcA, S, E);
const verBefore = (await one('SELECT verified_at::text v FROM public.connected_sources WHERE id = $1', [srcA])).v;
const reSel = await select(srcA, UA, bizA1, propA);
const rSameRow = await one('SELECT status FROM public.gsc_sync_runs WHERE id = $1', [rSame.run_id]);
const sameFinish = await finish(rSame.run_id, 'succeeded', null, daily2, top1);
check('D203', 're-selecting the property already selected does not close the open run, which still finishes normally',
  reSel === 'SELECTED' && rSameRow.status === 'running' && sameFinish === 'SUCCEEDED' && verBefore === null
  && (await cntD()) === daily2.length && (await cntT()) === top1.length, `${reSel}/${rSameRow.status}/${sameFinish}`);
const hist = await q('SELECT status, error_code, daily_rows, top_rows, finished_at FROM public.gsc_sync_runs WHERE source_id = $1 AND started_at >= (SELECT started_at FROM public.gsc_sync_runs WHERE id = $2) ORDER BY started_at', [srcA, rA.run_id]);
check('D204', 'history kept: every run recorded once, superseded ones closed with no rows counted, none left running',
  Number((await one('SELECT count(*) n FROM public.gsc_sync_runs WHERE source_id = $1', [srcA])).n) === runsBefore + 3
  && hist.filter((h) => h.error_code === 'PROPERTY_CHANGED').length === 2
  && hist.every((h) => h.finished_at !== null && (h.status === 'succeeded' || (h.daily_rows === 0 && h.top_rows === 0)))
  && Number((await one("SELECT count(*) n FROM public.gsc_sync_runs WHERE source_id = $1 AND status = 'running'", [srcA])).n) === 0);
const selSrc = (await q("SELECT pg_get_functiondef('public.gsc_select_property(uuid, uuid, uuid, uuid)'::regprocedure) d"))[0].d;
const sLockSrc = selSrc.indexOf('FOR UPDATE');
const sLockProp = selSrc.indexOf('FOR UPDATE', sLockSrc + 1);
const sCloseRuns = selSrc.indexOf('UPDATE public.gsc_sync_runs');
check('D205', 'select locks source, then property, then closes runs (source first, same as begin / finish / disconnect)',
  sLockSrc > 0 && selSrc.lastIndexOf('connected_sources', sLockSrc) > selSrc.lastIndexOf('gsc_properties', sLockSrc)
  && sLockProp > sLockSrc && sCloseRuns > sLockProp);
const finishSrc = (await q("SELECT pg_get_functiondef('public.gsc_finish_sync_run(uuid, text, text, jsonb, jsonb)'::regprocedure) d"))[0].d;
const lockSrc = finishSrc.indexOf('connected_sources cs WHERE cs.id = v_source_id FOR UPDATE');
const lockRun = finishSrc.indexOf('gsc_sync_runs r WHERE r.id = p_run_id FOR UPDATE');
check('F04', 'finish locks the source before the run (same order as begin / select / disconnect: no deadlock)',
  lockSrc > 0 && lockRun > lockSrc && finishSrc.indexOf('FOR UPDATE') === lockSrc + 'connected_sources cs WHERE cs.id = v_source_id '.length);

// ─── Isolation across users and businesses ───
const stateB = hex();
const srcB = await startAttempt(UB, bizB1, stateB);
await store(srcB, UB, bizB1, stateB, 'b-acc', 'b-ref');
await syncProps(srcB, [{ siteUrl: 'sc-domain:a1.test', permissionLevel: 'siteOwner' }]);
const propB = (await one('SELECT id FROM public.gsc_properties WHERE source_id = $1', [srcB])).id;
await select(srcB, UB, bizB1, propB);
const rb = await begin(srcB, S, E);
await finish(rb.run_id, 'succeeded', null, [{ date: day(5), clicks: 99, impressions: 100, ctr: 0.99, position: 1 }]);
const seenBy = async (uid) => as('authenticated', uid, async () => ({
  props: (await q('SELECT business_id FROM public.gsc_properties')).map((r) => r.business_id),
  metrics: (await q('SELECT business_id, clicks FROM public.gsc_daily_metrics')),
  runs: Number((await one('SELECT count(*) n FROM public.gsc_sync_runs')).n),
  top: (await q('SELECT business_id FROM public.gsc_top_items')).map((r) => r.business_id),
}));
const va = await seenBy(UA);
const vb = await seenBy(UB);
check('T01', 'user A only sees A\'s business data', va.props.every((b) => b === bizA1) && va.metrics.every((m) => m.business_id === bizA1) && va.top.every((b) => b === bizA1) && va.metrics.length === 1);
check('T02', 'user B only sees B\'s data even for the same Google property', vb.props.length === 1 && vb.props[0] === bizB1 && vb.metrics.length === 1 && Number(vb.metrics[0].clicks) === 99 && vb.runs === 1);
check('T03', 'anon cannot read any Search Console table',
  (await Promise.all(NEW_TABLES.map((t) => errCode(() => as('anon', null, () => q(`SELECT 1 FROM public.${t}`)))))).every((c) => c === '42501'));
check('T04', 'a forged JWT subject with no business sees nothing',
  (await as('authenticated', crypto.randomUUID(), () => q('SELECT 1 FROM public.gsc_daily_metrics'))).length === 0);
check('T05', 'browser cannot write metrics directly',
  (await errCode(() => as('authenticated', UA, () => q('UPDATE public.gsc_daily_metrics SET clicks = 1000')))) === '42501'
  && (await errCode(() => as('authenticated', UA, () => q('DELETE FROM public.gsc_daily_metrics')))) === '42501');
check('T06', 'server code cannot bypass validation with direct writes',
  (await errCode(() => svc("UPDATE public.gsc_daily_metrics SET clicks = 1000"))) === '42501');
check('T07', 'browser cannot call server operations',
  (await errCode(() => as('authenticated', UA, () => q('SELECT * FROM public.gsc_read_credentials($1)', [srcA]))) === '42501')
  && (await errCode(() => as('authenticated', UA, () => q('SELECT public.gsc_select_property($1, $2, $3, $4)', [srcA, UA, bizA1, propB])))) === '42501');
check('T08', 'user B cannot delete user A\'s connection', (await as('authenticated', UB, () => q('DELETE FROM public.connected_sources WHERE id = $1 RETURNING id', [srcA]))).length === 0);

// ─── Property list: Google error / incomplete vs valid empty vs confirmed access loss ───
const snapA = async () => JSON.stringify({
  props: await q('SELECT site_url, permission_level, is_selected, verified_at::text v FROM public.gsc_properties WHERE source_id = $1 ORDER BY 1', [srcA]),
  metrics: Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics WHERE source_id = $1', [srcA])).n),
  top: Number((await one('SELECT count(*) n FROM public.gsc_top_items WHERE source_id = $1', [srcA])).n),
  src: await one('SELECT status, external_account_id, verified_at::text v, last_error FROM public.connected_sources WHERE id = $1', [srcA]),
});
const baseA = await snapA();
check('G01', 'Google error / partial list (complete flag missing or false) changes nothing',
  (await syncRaw(srcA, { complete: false, sites: [] })) === 'INCOMPLETE'
  && (await syncRaw(srcA, { sites: [] })) === 'INCOMPLETE'
  && (await syncRaw(srcA, { complete: 'true', sites: [] })) === 'INCOMPLETE'
  && (await snapA()) === baseA);
check('G02', 'legacy bare array, null or malformed payload refused without changes',
  (await syncRaw(srcA, [])) === 'INVALID_INPUT' && (await syncRaw(srcA, null)) === 'INVALID_INPUT'
  && (await syncRaw(srcA, { complete: true })) === 'INVALID_INPUT'
  && (await syncRaw(srcA, { complete: true, sites: [{ siteUrl: 'sc-domain:a1.test' }] })) === 'INVALID_INPUT'
  && (await snapA()) === baseA);
const metricsA = Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics WHERE source_id = $1', [srcA])).n);

// ─── Access loss, disconnect, delete ───
await syncProps(srcA, sites.filter((s) => s.siteUrl !== 'sc-domain:a1.test'));
const lost = await one('SELECT status, last_error, verified_at, external_account_id FROM public.connected_sources WHERE id = $1', [srcA]);
check('L01', 'losing access to the selected property returns to "choose a property", no stale verified badge',
  lost.status === 'connecting' && lost.last_error === 'PROPERTY_ACCESS_LOST' && lost.verified_at === null && lost.external_account_id === null);
const lostProp = await one("SELECT permission_level, is_selected, verified_at FROM public.gsc_properties WHERE source_id = $1 AND site_url = 'sc-domain:a1.test'", [srcA]);
check('L02', 'confirmed access loss keeps history: property marked lost (unselectable, unverified), metrics retained',
  lostProp && lostProp.permission_level === 'siteUnverifiedUser' && !lostProp.is_selected && lostProp.verified_at === null
  && metricsA > 0 && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics WHERE source_id = $1', [srcA])).n) === metricsA
  && (await select(srcA, UA, bizA1, await propId('sc-domain:a1.test'))) === 'PROPERTY_NOT_ELIGIBLE');
check('G03', 'valid empty Google response: SYNCED, every property marked lost, no row or metric deleted',
  (await syncProps(srcA, [])) === 'SYNCED'
  && Number((await one("SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1 AND permission_level <> 'siteUnverifiedUser'", [srcA])).n) === 0
  && Number((await one('SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1', [srcA])).n) === 3
  && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics WHERE source_id = $1', [srcA])).n) === metricsA);
check('G04', 'access regained: property eligible again with its history, selection reconnects',
  (await syncProps(srcA, sites)) === 'SYNCED'
  && (await select(srcA, UA, bizA1, await propId('sc-domain:a1.test'))) === 'SELECTED'
  && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics WHERE source_id = $1', [srcA])).n) === metricsA);
check('G05', 'property sync on one tenant never touches another tenant\'s copy of the same property',
  Number((await one("SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1 AND permission_level = 'siteOwner' AND is_selected", [srcB])).n) === 1
  && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics WHERE source_id = $1', [srcB])).n) === 1);
check('L03', 'storage invariants hold', (await svc('SELECT public.gsc_credential_invariant_violations() n'))[0].n === 0);
// Invariant audit sees each defect class (simulated as the platform owner, bypassing the write trigger).
const audit = async () => (await svc('SELECT public.gsc_credential_invariant_violations() n'))[0].n;
const probeInvariant = async (sql, params) => {
  await db.exec('BEGIN');
  try {
    await db.exec('ALTER TABLE public.connected_sources DISABLE TRIGGER USER');
    await q(sql, params);
    await db.exec('ALTER TABLE public.connected_sources ENABLE TRIGGER USER');
    return await audit();
  } finally { await db.exec('ROLLBACK'); }
};
const refsNow = await one('SELECT access_token_encrypted a FROM public.connected_sources WHERE id = $1', [srcA]);
const inv = [
  await probeInvariant("UPDATE public.connected_sources SET access_token_encrypted = 'vault:anything' WHERE id = $1", [srcA]),
  await probeInvariant("UPDATE public.connected_sources SET refresh_token_encrypted = upper(refresh_token_encrypted) WHERE id = $1", [srcA]),
  await probeInvariant("UPDATE public.connected_sources SET access_token_encrypted = 'vault:' || gen_random_uuid()::text WHERE id = $1", [srcA]),
  await probeInvariant('DELETE FROM vault.secrets WHERE id::text = $1', [refsNow.a.slice(6)]),
  await probeInvariant("UPDATE public.connected_sources SET status = 'connecting', verified_at = now() WHERE id = $1", [srcA]),
  await probeInvariant("UPDATE public.connected_sources SET external_account_id = 'https://www.zz.test/' WHERE id = $1", [srcA]),
];
const tokensOnDisconnected = await errCode(() => probeInvariant("UPDATE public.connected_sources SET status = 'disconnected' WHERE id = $1", [srcA]));
check('L08', 'invariant audit detects non-strict refs, missing Vault secrets, verified badge out of state, connected without property; tokens on a disconnected row are refused outright',
  inv.every((n) => n === 1) && tokensOnDisconnected === '23514' && (await audit()) === 0, `${inv.join(',')} / ${tokensOnDisconnected}`);
const auditSrc = (await q("SELECT pg_get_functiondef('public.gsc_credential_invariant_violations()'::regprocedure) d"))[0].d;
check('L09', 'invariant audit never decrypts or returns token contents', !/decrypted|gbp_vault_reveal/.test(auditSrc)
  && (await q("SELECT pg_get_function_result('public.gsc_credential_invariant_violations()'::regprocedure) r"))[0].r === 'integer');
const refsB = await one('SELECT access_token_encrypted a, refresh_token_encrypted r FROM public.connected_sources WHERE id = $1', [srcB]);
check('L04', 'clear disconnects the source', (await svc('SELECT public.gsc_clear_credentials($1) r', [srcB]))[0].r === true);
const afterClear = await one('SELECT status, access_token_encrypted, verified_at FROM public.connected_sources WHERE id = $1', [srcB]);
check('L05', 'disconnect forgets Vault secrets, clears verified badge and purges metrics',
  afterClear.status === 'disconnected' && afterClear.access_token_encrypted === null && afterClear.verified_at === null
  && Number((await one('SELECT count(*) n FROM vault.secrets WHERE id::text IN ($1, $2)', [refsB.a.slice(6), refsB.r.slice(6)])).n) === 0
  && Number((await one('SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1', [srcB])).n) === 0);
check('L06', 'clear never touches GBP rows', (await svc('SELECT public.gsc_clear_credentials($1) r', [gbpRow]))[0].r === false
  && (await one('SELECT status FROM public.connected_sources WHERE id = $1', [gbpRow])).status === 'connected');
check('L10', 'after disconnect: no runs/metrics/top items left for that source, user A data untouched, invariants hold',
  Number((await one('SELECT count(*) n FROM public.gsc_sync_runs WHERE source_id = $1', [srcB])).n) === 0
  && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics WHERE source_id = $1', [srcB])).n) === 0
  && Number((await one('SELECT count(*) n FROM public.gsc_top_items WHERE source_id = $1', [srcB])).n) === 0
  && Number((await one('SELECT count(*) n FROM public.gsc_daily_metrics WHERE source_id = $1', [srcA])).n) === metricsA
  && (await svc('SELECT public.gsc_credential_invariant_violations() n'))[0].n === 0);
const refsA = await one('SELECT access_token_encrypted a FROM public.connected_sources WHERE id = $1', [srcA]);
const delErr = await errCode(() => as('authenticated', UA, () => q('DELETE FROM public.connected_sources WHERE id = $1', [srcA])));
check('L07', 'owner can still remove their connection; everything linked goes with it',
  delErr === null && Number((await one('SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1', [srcA])).n) === 0
  && Number((await one('SELECT count(*) n FROM public.gsc_sync_runs WHERE source_id = $1', [srcA])).n) === 0
  && Number((await one('SELECT count(*) n FROM vault.secrets WHERE id::text = $1', [refsA.a.slice(6)])).n) === 0, `${delErr}`);

// ─── Rollback ───
for (const f of ROLLBACKS) await tx(read(path.join(GSC, 'rollback'), f));
const leftovers = await q(`SELECT proname n FROM pg_proc WHERE proname = ANY($1) UNION ALL SELECT relname FROM pg_class WHERE relname = ANY($2) AND relkind = 'r'
  UNION ALL SELECT tgname FROM pg_trigger WHERE tgname = ANY($3)`, [NEW_FUNCS, NEW_TABLES, NEW_TRIGGERS]);
check('RB1', 'rollbacks remove every GSC-02 object', leftovers.length === 0, leftovers.map((l) => l.n).join(','));
check('RB2', 'after rollback the database is identical to before GSC-02', (await fingerprint()) === before);
for (const f of MIGRATIONS) await tx(read(path.join(GSC, 'migrations'), f));
check('RB3', 'migrations re-apply cleanly after rollback', true);

const failed = results.filter((r) => !r.ok);
const evidence = {
  harness: 'auditoria-a2/gsc02/harness/integration.mjs',
  engine: `PGlite (in-memory PostgreSQL ${(await one('SHOW server_version')).server_version}), disposable, NOT production`,
  migrations: Object.fromEntries(MIGRATIONS.map((f) => [f, sha(read(path.join(GSC, 'migrations'), f))])),
  rollbacks: Object.fromEntries(ROLLBACKS.map((f) => [f, sha(read(path.join(GSC, 'rollback'), f))])),
  total: results.length,
  passed: results.length - failed.length,
  results,
};
fs.mkdirSync(path.join(GSC, 'evidence'), { recursive: true });
fs.writeFileSync(path.join(GSC, 'evidence/integration-results.json'), JSON.stringify(evidence, null, 2) + '\n');
console.log(`\n${evidence.passed}/${evidence.total} passed`);
process.exitCode = failed.length ? 1 : 0;
