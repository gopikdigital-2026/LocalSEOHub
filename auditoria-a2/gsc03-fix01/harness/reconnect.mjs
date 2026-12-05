// GSC-03-FIX01 reconnect check. Disposable in-memory PGlite only; never production.
// Usage: PROJECT_ROOT=<repo> PGLITE_DIR=<dir with node_modules/@electric-sql/pglite> node --experimental-transform-types reconnect.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.PROJECT_ROOT;
const { PGlite } = await import(pathToFileURL(path.join(process.env.PGLITE_DIR, 'node_modules/@electric-sql/pglite/dist/index.js')).href);
const { attemptRow, previousConnectionOf } = await import(pathToFileURL(path.join(ROOT, 'supabase/functions/gsc-oauth-start/handler.ts')).href);
const { failureUpdate } = await import(pathToFileURL(path.join(ROOT, 'supabase/functions/gsc-oauth-callback/handler.ts')).href);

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

const [UA, UB] = [crypto.randomUUID(), crypto.randomUUID()];
await q('INSERT INTO auth.users (id, email) VALUES ($1, $2), ($3, $4)', [UA, 'a@t.local', UB, 'b@t.local']);
const bizA = (await one("INSERT INTO public.businesses (user_id, name) VALUES ($1, 'A') RETURNING id", [UA])).id;
const bizB = (await one("INSERT INTO public.businesses (user_id, name) VALUES ($1, 'B') RETURNING id", [UB])).id;

// Same write shapes as the Edge Functions: upsert of the listed columns only; updates scoped to the exact attempt.
async function begin(uid, biz) {
  const ex = await one(`SELECT status, refresh_token_encrypted, last_error, verified_at, verified_profile, metadata
    FROM public.connected_sources WHERE user_id = $1 AND business_id = $2 AND source_type = 'search_console'`, [uid, biz]);
  const existing = ex ? { status: ex.status, hasRefreshToken: !!ex.refresh_token_encrypted, lastError: ex.last_error,
    verifiedAt: ex.verified_at ? new Date(ex.verified_at).toISOString() : null, verifiedProfile: ex.verified_profile, metadata: ex.metadata ?? {} } : null;
  const state = hex();
  const row = attemptRow({ userId: uid, businessId: biz, stateHash: sha(state), bindingHash: sha(hex()),
    startedAt: new Date().toISOString(), previous: previousConnectionOf(existing) });
  const cols = Object.keys(row);
  const id = (await svc(`INSERT INTO public.connected_sources (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
    ON CONFLICT (user_id, business_id, source_type) DO UPDATE SET ${cols.filter((c) => !['user_id', 'business_id', 'source_type'].includes(c)).map((c) => `${c} = EXCLUDED.${c}`).join(', ')}
    RETURNING id`, cols.map((c) => (c === 'metadata' ? JSON.stringify(row[c]) : row[c]))))[0].id;
  return { id, state, stateHash: sha(state), uid, biz };
}
async function sameAttempt(a, values) {
  const cols = Object.keys(values);
  return svc(`UPDATE public.connected_sources SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(', ')}
    WHERE id = $1 AND source_type = 'search_console' AND status = 'connecting' AND metadata->>'oauth_state_hash' = $2 RETURNING id`,
    [a.id, a.stateHash, ...cols.map((c) => (c === 'metadata' || c === 'verified_profile') && values[c] !== null ? JSON.stringify(values[c]) : values[c])]);
}
async function cancel(a, code = 'GOOGLE_CONSENT_DENIED') {
  const meta = (await one('SELECT metadata FROM public.connected_sources WHERE id = $1', [a.id])).metadata;
  await sameAttempt(a, { metadata: { ...meta, oauth_claimed_at: new Date().toISOString() } });
  const claimed = { sourceId: a.id, userId: a.uid, businessId: a.biz, stateHash: a.stateHash, bindingHash: null, startedAt: null,
    metadata: { ...meta, oauth_claimed_at: new Date().toISOString() } };
  return sameAttempt(a, failureUpdate(claimed, code, new Date().toISOString()));
}
const store = (a, acc, ref) => svc('SELECT public.gsc_store_credentials($1, $2, $3, $4, $5, $6, $7) r',
  [a.id, a.uid, a.biz, a.state, acc, ref, new Date(Date.now() + 3600e3).toISOString()]).then((x) => x[0].r);
const row = (id) => one('SELECT * FROM public.connected_sources WHERE id = $1', [id]);
const creds = (id) => svc('SELECT * FROM public.gsc_read_credentials($1)', [id]).then((x) => x[0]);
const props = async (id) => Number((await one('SELECT count(*) n FROM public.gsc_properties WHERE source_id = $1', [id])).n);

// Working connection for A: authorise, pick a property, verify with a sync.
const a1 = await begin(UA, bizA);
check('R01', 'first connection stored', (await store(a1, 'acc-1', 'ref-1')) === 'COMPLETED');
await svc('SELECT public.gsc_sync_properties($1, $2::jsonb)', [a1.id, JSON.stringify({ complete: true, sites: [{ siteUrl: 'sc-domain:a.test', permissionLevel: 'siteOwner' }] })]);
const prop = (await one('SELECT id FROM public.gsc_properties WHERE source_id = $1', [a1.id])).id;
await svc('SELECT public.gsc_select_property($1, $2, $3, $4)', [a1.id, UA, bizA, prop]);
const today = (await one('SELECT current_date::text d')).d;
const run = (await svc('SELECT * FROM public.gsc_begin_sync_run($1, $2::date, $3::date)', [a1.id, today, today]))[0];
await svc("SELECT public.gsc_finish_sync_run($1, 'no_data', NULL, NULL, NULL)", [run.run_id]);
const before = await row(a1.id);
check('R02', 'connection is connected and verified', before.status === 'connected' && !!before.verified_at && before.external_account_id === 'sc-domain:a.test');

// Reconnect, then cancel on Google.
const a2 = await begin(UA, bizA);
const during = await row(a2.id);
check('R03', 'reconnection start accepted; tokens and property untouched; old connection saved aside',
  during.status === 'connecting' && during.refresh_token_encrypted === before.refresh_token_encrypted
  && during.external_account_id === before.external_account_id && during.metadata.previous_connection?.status === 'connected', during.status);
const restoredRows = await cancel(a2);
const after = await row(a2.id);
check('R04', 'cancelled reconnection restores the connection (database triggers accept it)',
  restoredRows.length === 1 && after.status === 'connected' && after.metadata.phase === 'restored'
  && after.verified_at?.toISOString() === before.verified_at?.toISOString(), `${after.status}/${after.metadata.phase}`);
check('R05', 'tokens, property and property list survive; no hashes or saved copy left',
  after.access_token_encrypted === before.access_token_encrypted && after.refresh_token_encrypted === before.refresh_token_encrypted
  && after.external_account_id === before.external_account_id && (await creds(a2.id))?.refresh_token === 'ref-1' && (await props(a2.id)) === 1
  && !('oauth_state_hash' in after.metadata) && !('oauth_binding_hash' in after.metadata) && !('previous_connection' in after.metadata));
check('R06', 'restored connection can sync again',
  (await svc('SELECT * FROM public.gsc_begin_sync_run($1, $2::date, $3::date)', [a2.id, today, today]))[0].result === 'STARTED');

// Abandoned attempt followed by a new one: saved connection carried forward, then restored.
const a3 = await begin(UA, bizA);
await svc("UPDATE public.gsc_sync_runs SET status = 'failed', finished_at = now(), error_code = 'X' WHERE source_id = $1 AND status = 'running'", [a3.id]).catch(() => {});
const a4 = await begin(UA, bizA);
check('R07', 'second start carries the saved connection forward', (await row(a4.id)).metadata.previous_connection?.status === 'connected');
check('R08', 'old (superseded) attempt can no longer change the row', (await cancel(a3)).length === 0);
await cancel(a4, 'OAUTH_CODE_INVALID');
check('R09', 'failed exchange after an abandoned attempt still restores', (await row(a4.id)).status === 'connected' && (await creds(a4.id))?.refresh_token === 'ref-1');

// Successful reconnection replaces the credentials.
const a5 = await begin(UA, bizA);
check('R10', 'successful reconnection stores the new credentials', (await store(a5, 'acc-2', 'ref-2')) === 'COMPLETED' && (await creds(a5.id))?.refresh_token === 'ref-2');

// First-time connection for B that is cancelled: no saved copy, so disconnected and clean.
const b1 = await begin(UB, bizB);
await cancel(b1);
const bRow = await row(b1.id);
check('R11', 'cancelled first connection ends disconnected with no credentials', bRow.status === 'disconnected' && !bRow.refresh_token_encrypted && bRow.last_error === 'GOOGLE_CONSENT_DENIED');
check('R12', 'tenant isolation: B never received A\'s saved connection or tokens', !bRow.metadata.previous_connection && (await row(a5.id)).user_id === UA);

// Explicit disconnect still wipes credentials and properties.
await svc('SELECT public.gsc_clear_credentials($1)', [a5.id]);
await svc("UPDATE public.connected_sources SET status = 'disconnected' WHERE id = $1", [a5.id]);
const gone = await row(a5.id);
check('R13', 'explicit disconnect removes tokens and property list', !gone.access_token_encrypted && !gone.refresh_token_encrypted && (await props(a5.id)) === 0 && !(await creds(a5.id)));

console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
