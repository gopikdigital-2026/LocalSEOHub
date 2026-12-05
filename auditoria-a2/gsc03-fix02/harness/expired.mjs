// GSC-03-FIX02 expired-reconnection check. Disposable in-memory PGlite only; never production.
// Usage: PROJECT_ROOT=<repo> PGLITE_DIR=<dir with node_modules/@electric-sql/pglite> node --experimental-transform-types expired.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.PROJECT_ROOT;
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules/@electric-sql/pglite/dist/index.js')).href);
const { attemptRow, previousConnectionOf } = await import(pathToFileURL(path.join(ROOT, 'supabase/functions/gsc-oauth-start/handler.ts')).href);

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
for (const dir of ['auditoria-a2/gbp02-fix03b/migrations', 'auditoria-a2/gsc02/migrations']) {
  const d = path.join(ROOT, dir);
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.sql')).sort()) await tx(read(d, f));
}
const SIG = 'public.gsc_store_credentials(uuid, uuid, uuid, text, text, text, timestamptz)';
const src = async () => (await one(`SELECT prosrc FROM pg_proc WHERE oid = '${SIG}'::regprocedure`)).prosrc;
const originalSrc = await src();
const FIX = read(path.join(ROOT, 'auditoria-a2/gsc03-fix02/migrations'), '20261204120000_gsc03_fix02_expired_reconnect_restore.sql');
const ROLLBACK = read(path.join(ROOT, 'auditoria-a2/gsc03-fix02/rollback'), 'ROLLBACK_gsc03_fix02_expired_reconnect_restore.sql');
await tx(FIX);
const fixedSrc = await src();
await tx(FIX);
check('E01', 'migration applies and is re-runnable', fixedSrc !== originalSrc && (await src()) === fixedSrc);

const fn = await one(`SELECT prosecdef, proconfig FROM pg_proc WHERE oid = '${SIG}'::regprocedure`);
const priv = async (r) => (await one(`SELECT has_function_privilege($1, '${SIG}', 'EXECUTE') ok`, [r])).ok;
check('E02', 'still SECURITY DEFINER, empty search_path, executable by service_role only',
  fn.prosecdef && fn.proconfig?.some((c) => /^search_path=(""|)$/.test(c)) && (await priv('service_role')) && !(await priv('anon')) && !(await priv('authenticated')),
  JSON.stringify(fn.proconfig));

const users = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const biz = [];
for (const [i, u] of users.entries()) {
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [u, `u${i}@t.local`]);
  biz.push((await one("INSERT INTO public.businesses (user_id, name) VALUES ($1, $2) RETURNING id", [u, `B${i}`])).id);
}

async function begin(uid, b) {
  const ex = await one(`SELECT status, refresh_token_encrypted, last_error, verified_at, verified_profile, metadata
    FROM public.connected_sources WHERE user_id = $1 AND business_id = $2 AND source_type = 'search_console'`, [uid, b]);
  const existing = ex ? { status: ex.status, hasRefreshToken: !!ex.refresh_token_encrypted, lastError: ex.last_error,
    verifiedAt: ex.verified_at ? new Date(ex.verified_at).toISOString() : null, verifiedProfile: ex.verified_profile, metadata: ex.metadata ?? {} } : null;
  const state = hex();
  const r = attemptRow({ userId: uid, businessId: b, stateHash: sha(state), bindingHash: sha(hex()),
    startedAt: new Date().toISOString(), previous: previousConnectionOf(existing) });
  const cols = Object.keys(r);
  const id = (await svc(`INSERT INTO public.connected_sources (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
    ON CONFLICT (user_id, business_id, source_type) DO UPDATE SET ${cols.filter((c) => !['user_id', 'business_id', 'source_type'].includes(c)).map((c) => `${c} = EXCLUDED.${c}`).join(', ')}
    RETURNING id`, cols.map((c) => (c === 'metadata' ? JSON.stringify(r[c]) : r[c]))))[0].id;
  return { id, state, uid, biz: b };
}
const expire = (a, patch = {}) => svc(`UPDATE public.connected_sources SET metadata = metadata || $2::jsonb WHERE id = $1`,
  [a.id, JSON.stringify({ oauth_started_at: new Date(Date.now() - 20 * 60e3).toISOString(), ...patch })]);
const store = (a, acc = 'acc-new', ref = 'ref-new', uid = a.uid) => svc('SELECT public.gsc_store_credentials($1, $2, $3, $4, $5, $6, $7) r',
  [a.id, uid, a.biz, a.state, acc, ref, new Date(Date.now() + 3600e3).toISOString()]).then((x) => x[0].r);
const row = (id) => one('SELECT * FROM public.connected_sources WHERE id = $1', [id]);
const creds = (id) => svc('SELECT * FROM public.gsc_read_credentials($1)', [id]).then((x) => x[0]);
const selected = async (id) => Number((await one('SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1 AND is_selected', [id])).n);
const violations = async () => (await svc('SELECT public.gsc_credential_invariant_violations() n'))[0].n;
const today = (await one('SELECT current_date::text d')).d;

async function connect(i, ref) {
  const a = await begin(users[i], biz[i]);
  await store(a, `acc-${ref}`, ref);
  await svc('SELECT public.gsc_sync_properties($1, $2::jsonb)', [a.id, JSON.stringify({ complete: true, sites: [{ siteUrl: `sc-domain:s${i}.test`, permissionLevel: 'siteOwner' }] })]);
  const prop = (await one('SELECT id FROM public.gsc_properties WHERE source_id = $1', [a.id])).id;
  await svc('SELECT public.gsc_select_property($1, $2, $3, $4)', [a.id, users[i], biz[i], prop]);
  const run = (await svc('SELECT * FROM public.gsc_begin_sync_run($1, $2::date, $3::date)', [a.id, today, today]))[0];
  await svc("SELECT public.gsc_finish_sync_run($1, 'no_data', NULL, NULL, NULL)", [run.run_id]);
  return row(a.id);
}

// 1. Expired reconnection of a connected, verified source.
const before = await connect(0, 'ref-0');
check('E03', 'baseline connection is connected and verified', before.status === 'connected' && !!before.verified_at);
const r1 = await begin(users[0], biz[0]);
await expire(r1);
check('E04', 'expired reconnection still reports EXPIRED', (await store(r1)) === 'EXPIRED');
const after = await row(r1.id);
check('E05', 'previous connection restored: status, verified badge, property',
  after.status === 'connected' && after.verified_at?.toISOString() === before.verified_at?.toISOString()
  && JSON.stringify(after.verified_profile) === JSON.stringify(before.verified_profile)
  && after.external_account_id === before.external_account_id && (await selected(r1.id)) === 1, `${after.status}`);
check('E06', 'credentials kept (same Vault references, old refresh token readable, new tokens never stored)',
  after.access_token_encrypted === before.access_token_encrypted && after.refresh_token_encrypted === before.refresh_token_encrypted
  && (await creds(r1.id))?.refresh_token === 'ref-0');
check('E07', 'attempt cleaned up and marked restored',
  after.metadata.phase === 'restored' && after.metadata.reconnect_error === 'ATTEMPT_EXPIRED' && !!after.metadata.reconnect_failed_at
  && !['oauth_state_hash', 'oauth_binding_hash', 'oauth_claimed_at', 'previous_connection', 'oauth_state'].some((k) => k in after.metadata)
  && after.last_error === before.last_error);
check('E08', 'restored state passes the GSC invariant audit and can sync again',
  (await violations()) === 0 && (await svc('SELECT * FROM public.gsc_begin_sync_run($1, $2::date, $3::date)', [r1.id, today, today]))[0].result === 'STARTED');
check('E09', 'expired state is single use (second call is SUPERSEDED)', (await store(r1)) === 'SUPERSEDED');

// 2. Expired reconnection of a source in error keeps the error.
const e0 = await connect(1, 'ref-1');
await svc("UPDATE public.connected_sources SET status = 'error', last_error = 'GSC_SYNC_FAILED' WHERE id = $1", [e0.id]);
const r2 = await begin(users[1], biz[1]);
await expire(r2);
await store(r2);
const eAfter = await row(r2.id);
check('E10', 'expired reconnection of an error source restores error and its message',
  eAfter.status === 'error' && eAfter.last_error === 'GSC_SYNC_FAILED' && (await creds(r2.id))?.refresh_token === 'ref-1' && (await selected(r2.id)) === 1);

// 3. Expired first attempt: unchanged behaviour (disconnect).
const f1 = await begin(users[2], biz[2]);
await expire(f1);
check('E11', 'expired first attempt returns EXPIRED', (await store(f1)) === 'EXPIRED');
const fRow = await row(f1.id);
check('E12', 'expired first attempt ends disconnected, OAUTH_EXPIRED, no credentials',
  fRow.status === 'disconnected' && fRow.last_error === 'OAUTH_EXPIRED' && fRow.metadata.phase === 'failed'
  && !fRow.access_token_encrypted && !fRow.refresh_token_encrypted && !('oauth_state_hash' in fRow.metadata));

// 4. Non-expired and wrong-state paths unchanged; tenant isolation.
const n1 = await begin(users[2], biz[2]);
check('E13', 'wrong state is SUPERSEDED', (await store({ ...n1, state: hex() })) === 'SUPERSEDED');
check('E14', 'another user cannot complete or expire the attempt', (await store(n1, 'x', 'y', users[3])) === 'SUPERSEDED' && (await row(n1.id)).status === 'connecting');
check('E15', 'non-expired attempt still COMPLETED', (await store(n1, 'acc-2', 'ref-2')) === 'COMPLETED' && (await creds(n1.id))?.refresh_token === 'ref-2');

// 5. Incoherent saved copy falls back to disconnect.
const m0 = await connect(3, 'ref-3');
const m1 = await begin(users[3], biz[3]);
await expire(m1, { previous_connection: { status: 'connected', last_error: 42 } });
await store(m1);
const mRow = await row(m1.id);
check('E16', 'malformed saved connection falls back to disconnect', mRow.status === 'disconnected' && !mRow.refresh_token_encrypted && (await selected(m0.id)) === 0);

// 6. Rollback restores the original function and behaviour.
await tx(ROLLBACK);
check('E17', 'rollback restores the original function body and grants', (await src()) === originalSrc && (await priv('service_role')) && !(await priv('anon')) && !(await priv('authenticated')));
const r3 = await begin(users[0], biz[0]);
await expire(r3);
await store(r3);
check('E18', 'after rollback an expired reconnection disconnects again (old behaviour)', (await row(r3.id)).status === 'disconnected');

console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
