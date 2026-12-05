import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { getSourceEntry } from '../registry';

const root = resolve(__dirname, '../../../..');
const gscDir = resolve(root, 'auditoria-a2/gsc02');
const read = (p: string) => readFileSync(p, 'utf8');
const MIGRATIONS = [
  '20261201120000_gsc02_search_console_server_owned_state.sql',
  '20261201120100_gsc02_search_console_metrics.sql',
  '20261201120200_gsc02_search_console_credentials.sql',
];
const ROLLBACKS = [
  'ROLLBACK_1_gsc02_search_console_server_owned_state.sql',
  'ROLLBACK_2_gsc02_search_console_metrics.sql',
  'ROLLBACK_3_gsc02_search_console_credentials.sql',
];
const migration = (i: number) => read(resolve(gscDir, 'migrations', MIGRATIONS[i]));
const allSql = MIGRATIONS.map((_, i) => migration(i)).join('\n');
const code = (sql: string) => sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--.*$/gm, '');
const TABLES = ['gsc_properties', 'gsc_sync_runs', 'gsc_daily_metrics', 'gsc_top_items'];
const RPCS = [
  'gsc_sync_properties', 'gsc_select_property', 'gsc_begin_sync_run', 'gsc_finish_sync_run',
  'gsc_store_credentials', 'gsc_read_credentials', 'gsc_refresh_credentials', 'gsc_clear_credentials',
  'gsc_credential_invariant_violations',
];

function functionBlocks(sql: string): { name: string; header: string }[] {
  const out: { name: string; header: string }[] = [];
  const re = /CREATE OR REPLACE FUNCTION public\.(\w+)\(([\s\S]*?)\bAS \$\$/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) out.push({ name: m[1], header: m[2] });
  return out;
}

describe('GSC-02 migrations: location and form', () => {
  it('ships exactly three migrations and three rollbacks, kept outside supabase/migrations', () => {
    expect(readdirSync(resolve(gscDir, 'migrations')).filter((f) => f.endsWith('.sql')).sort()).toEqual(MIGRATIONS);
    expect(readdirSync(resolve(gscDir, 'rollback')).filter((f) => f.endsWith('.sql')).sort()).toEqual(ROLLBACKS);
    const repo = readdirSync(resolve(root, 'supabase/migrations'));
    expect(repo.some((f) => /gsc/i.test(f))).toBe(false);
    for (const f of MIGRATIONS) expect(existsSync(resolve(root, 'supabase/migrations', f))).toBe(false);
  });

  it('has no top-level transaction control and every function body is properly delimited', () => {
    for (const sql of [allSql, ...ROLLBACKS.map((f) => read(resolve(gscDir, 'rollback', f)))]) {
      expect(code(sql)).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK|START TRANSACTION)\s*;/im);
      expect(code(sql)).not.toMatch(/\bAS \$\s*$/m);
    }
    expect((allSql.match(/\bAS \$\$/g) ?? []).length).toBe((allSql.match(/^\$\$;/gm) ?? []).length);
  });

  it('starts every migration with a documentation summary marked as not applied to production', () => {
    for (let i = 0; i < 3; i++) {
      expect(migration(i).trimStart().startsWith('/*')).toBe(true);
      expect(migration(i)).toMatch(/NOT applied to production/);
    }
  });
});

describe('GSC-02 migrations: nothing outside scope is touched', () => {
  const body = code(allSql);

  it('does not redefine any GBP, Reviews, Meta, Stripe or engine function', () => {
    const defined = functionBlocks(allSql).map((f) => f.name);
    expect(defined.length).toBe(14);
    for (const name of defined) expect(name).toMatch(/(^gsc_|_gsc$|^connected_sources_gsc_)/);
    expect(body).not.toMatch(/CREATE OR REPLACE FUNCTION public\.(gbp_|connected_sources_server_owned_gbp|meta_|stripe_)/);
  });

  it('does not drop, alter or re-grant existing objects', () => {
    expect(body).not.toMatch(/DROP (TABLE|FUNCTION|COLUMN)/);
    for (const stmt of body.match(/DROP (TRIGGER|POLICY)[^;]*;/g) ?? []) expect(stmt).toMatch(/gsc/);
    expect(body).not.toMatch(/ALTER TABLE public\.(connected_sources|source_sync_events|businesses)/);
    expect(body).not.toMatch(/(GRANT|REVOKE)[^;]*ON (TABLE )?public\.(connected_sources|source_sync_events|businesses)\b/);
    expect(body).not.toMatch(/DROP TRIGGER IF EXISTS (?!\w*gsc\w*)/);
  });

  it('exposes Search Console as an OAuth source (GSC-03)', () => {
    expect(getSourceEntry('search_console')?.comingSoon).toBe(false);
    expect(getSourceEntry('search_console')?.requiresOAuth).toBe(true);
  });
});

describe('GSC-02 migrations: security model', () => {
  const metrics = code(migration(1));

  it('enables RLS on every new table with one owner-scoped SELECT policy for authenticated', () => {
    for (const t of TABLES) {
      expect(metrics).toMatch(new RegExp(`ALTER TABLE public\\.${t} ENABLE ROW LEVEL SECURITY`));
      const policies = metrics.match(new RegExp(`CREATE POLICY "[^"]+"\\s+ON public\\.${t}\\s+FOR (\\w+)\\s+TO (\\w+)`, 'g')) ?? [];
      expect(policies).toHaveLength(1);
      expect(policies[0]).toMatch(/FOR SELECT\s+TO authenticated$/);
    }
    expect(metrics.match(/USING \(true\)/g)).toBeNull();
    expect((metrics.match(/b\.user_id = \(SELECT auth\.uid\(\)\)/g) ?? []).length).toBe(4);
  });

  it('grants only SELECT on the new tables, never writes, never anon', () => {
    const tableList = TABLES.map((t) => `public.${t}`).join(', ');
    expect(metrics).toContain(`REVOKE ALL ON ${tableList}`);
    expect(metrics).toContain(`GRANT SELECT ON ${tableList}`);
    expect(metrics).toMatch(/REVOKE ALL ON public\.gsc_properties[^;]*FROM PUBLIC, anon, authenticated, service_role;/);
    expect(metrics).toMatch(/GRANT SELECT ON public\.gsc_properties[^;]*TO authenticated, service_role;/);
    expect(metrics).not.toMatch(/GRANT (INSERT|UPDATE|DELETE|ALL)/);
    expect(code(allSql)).not.toMatch(/GRANT[^;]*\bTO[^;]*\banon\b/);
  });

  it('pins search_path on every function and makes every server operation SECURITY DEFINER for service_role only', () => {
    for (const f of functionBlocks(allSql)) expect(f.header).toMatch(/SET search_path = ''/);
    for (const name of RPCS) {
      const block = functionBlocks(allSql).find((f) => f.name === name);
      expect(block?.header).toMatch(/SECURITY DEFINER/);
      expect(allSql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^)]*\\) FROM PUBLIC, anon, authenticated;`));
      expect(allSql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}\\([^)]*\\) TO service_role;`));
    }
  });

  it('guards the browser out of search_console rows and sync events with 42501', () => {
    const guard = code(migration(0));
    expect(guard).toMatch(/current_user IN \('anon', 'authenticated'\)/);
    expect(guard).toMatch(/search_console connection state is server-owned' USING ERRCODE = '42501'/);
    expect(guard).toMatch(/search_console sync events are server-owned' USING ERRCODE = '42501'/);
    expect('connected_sources_server_owned_gsc' < 'connected_sources_validate_gsc').toBe(true);
  });

  it('also detects the browser through the request JWT role, so SECURITY DEFINER functions cannot bypass the guards', () => {
    const guard = code(migration(0));
    expect(guard.match(/current_setting\('request\.jwt\.claims', true\)/g)).toHaveLength(2);
    expect(guard.match(/v_request_role IN \('anon', 'authenticated'\)/g)).toHaveLength(2);
  });

  it('accepts only exact vault:<uuid> references and keeps the verification fields coherent', () => {
    const guard = code(migration(0));
    const uuid = "\\^vault:\\[0-9a-f\\]\\{8\\}-\\[0-9a-f\\]\\{4\\}-\\[0-9a-f\\]\\{4\\}-\\[0-9a-f\\]\\{4\\}-\\[0-9a-f\\]\\{12\\}\\$";
    expect(guard.match(new RegExp(`!~ '${uuid}'`, 'g'))).toHaveLength(2);
    expect(guard).not.toMatch(/NOT LIKE 'vault:%'/);
    expect(guard).toMatch(/verified_at contradicts the connection state/);
    expect(guard).toMatch(/jsonb_typeof\(NEW\.verified_profile\) <> 'object'/);
    expect(guard).toMatch(/NEW\.external_account_id IS DISTINCT FROM OLD\.external_account_id/);
  });

  it('stores credentials only as Vault references and binds them to a one-time state', () => {
    const creds = code(migration(2));
    expect(creds).toMatch(/'vault:' \|\| vault\.create_secret\(p_access_token, NULL, 'gsc oauth credential'\)/);
    expect(creds).toMatch(/oauth_state_hash'\s*=\s*pg_catalog\.encode\(pg_catalog\.sha256/);
    expect(creds).toMatch(/cs\.source_type = 'search_console'/);
    expect(creds).not.toMatch(/RAISE[^;]*p_(access|refresh)_token/);
  });
});

describe('GSC-02-FIX02: stale runs, property loss and credential audit', () => {
  const metrics = code(migration(1));
  const between = (sql: string, from: string, to: string) => sql.slice(sql.indexOf(from), sql.indexOf(to, sql.indexOf(from)));

  it('refuses a late result from a run older than 15 minutes, after locking it', () => {
    const finish = between(metrics, 'FUNCTION public.gsc_finish_sync_run', 'REVOKE ALL ON FUNCTION');
    expect(finish).toMatch(/FOR UPDATE/);
    expect(finish).toMatch(/v_run\.started_at < v_now - interval '15 minutes'/);
    expect(finish).toMatch(/error_code = 'STALE_RUN'/);
    expect(finish.indexOf("interval '15 minutes'")).toBeLessThan(finish.indexOf('INSERT INTO public.gsc_daily_metrics'));
  });

  it('applies only complete property lists and never deletes properties or metrics', () => {
    const sync = between(metrics, 'FUNCTION public.gsc_sync_properties', 'FUNCTION public.gsc_select_property');
    expect(sync).toMatch(/\(p_sites -> 'complete'\) IS DISTINCT FROM 'true'::jsonb/);
    expect(sync).toMatch(/RETURN 'INCOMPLETE'/);
    expect(sync).not.toMatch(/\bDELETE\b/);
    expect(sync).toMatch(/SET permission_level = 'siteUnverifiedUser', is_selected = false, verified_at = NULL/);
    expect(sync).toMatch(/last_error = 'PROPERTY_ACCESS_LOST'/);
  });

  it('audits credentials with the strict vault:<uuid> form and secret existence, without decrypting', () => {
    const audit = between(code(migration(2)), 'FUNCTION public.gsc_credential_invariant_violations', 'REVOKE ALL ON FUNCTION');
    expect(audit.split('[0-9a-f]{12}').length - 1).toBe(4);
    expect(audit).not.toMatch(/LIKE 'vault:%'/);
    expect(audit.match(/FROM vault\.secrets s WHERE s\.id = substring/g)).toHaveLength(2);
    expect(audit).not.toMatch(/gbp_vault_reveal|decrypted/);
    expect(audit).toMatch(/cs\.status IN \('disconnected', 'connecting'\) AND \(cs\.verified_at IS NOT NULL/);
  });
});

describe('GSC-02-FIX03: finish validates before writing, keeps data on empty results, fixed lock order', () => {
  const finish = (() => {
    const sql = code(migration(1));
    const from = sql.indexOf('FUNCTION public.gsc_finish_sync_run');
    return sql.slice(from, sql.indexOf('REVOKE ALL ON FUNCTION', from));
  })();

  it('locks the source before the run', () => {
    const lockSrc = finish.indexOf('connected_sources cs WHERE cs.id = v_source_id FOR UPDATE');
    expect(lockSrc).toBeGreaterThan(0);
    expect(finish.indexOf('gsc_sync_runs r WHERE r.id = p_run_id FOR UPDATE')).toBeGreaterThan(lockSrc);
  });

  it('type-checks rows and the date range before any delete or insert', () => {
    const firstWrite = finish.indexOf('DELETE FROM public.gsc_daily_metrics');
    expect(finish.indexOf("jsonb_typeof(e -> 'clicks') IS DISTINCT FROM 'number'")).toBeLessThan(firstWrite);
    expect(finish.indexOf("'daily metric outside run range'")).toBeLessThan(firstWrite);
    expect(finish).not.toMatch(/d\.synced_at = v_now/);
  });

  it('never deletes stored metrics for an empty result', () => {
    expect(finish.indexOf('IF v_daily_n + v_top_n > 0 THEN')).toBeLessThan(finish.indexOf('DELETE FROM public.gsc_daily_metrics'));
  });
});

describe('GSC-02-FIX04: a partial result never wipes the other collection', () => {
  const finish = (() => {
    const sql = code(migration(1));
    const from = sql.indexOf('FUNCTION public.gsc_finish_sync_run');
    return sql.slice(from, sql.indexOf('REVOKE ALL ON FUNCTION', from));
  })();

  it('replaces daily metrics only when daily rows arrived', () => {
    const guard = finish.indexOf('IF v_daily_n > 0 THEN');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(finish.indexOf('DELETE FROM public.gsc_daily_metrics'));
  });

  it('replaces top items only when top rows arrived', () => {
    const guard = finish.indexOf('IF v_top_n > 0 THEN');
    expect(guard).toBeGreaterThan(finish.indexOf('INSERT INTO public.gsc_daily_metrics'));
    expect(guard).toBeLessThan(finish.indexOf('DELETE FROM public.gsc_top_items'));
  });
});

describe('GSC-02-FIX05: sync-event isolation and property change invalidates runs', () => {
  const slice = (sql: string, name: string) => {
    const from = sql.indexOf(`FUNCTION public.${name}`);
    return sql.slice(from, sql.indexOf('REVOKE ALL ON FUNCTION', from));
  };
  const guard = slice(code(migration(0)), 'source_sync_events_server_owned_gsc');
  const select = slice(code(migration(1)), 'gsc_select_property');

  it('sync-event guard reads sources as owner and covers inserts and updates', () => {
    expect(guard).toMatch(/SECURITY DEFINER/);
    expect(guard).toMatch(/current_setting\('role', true\)/);
    expect(code(migration(0))).toMatch(/BEFORE INSERT OR UPDATE ON public\.source_sync_events/);
  });

  it('server writes must match the source owner and type', () => {
    expect(guard).toMatch(/v_src_user IS DISTINCT FROM NEW\.user_id/);
    expect(guard).toMatch(/ERRCODE = '23514'/);
    expect(guard).not.toMatch(/\b(INSERT|DELETE)\b/);
  });

  it('a real property change closes open runs, after locking source then property', () => {
    const close = select.indexOf("error_code = 'PROPERTY_CHANGED'");
    const lockSrc = select.indexOf('FOR UPDATE');
    expect(close).toBeGreaterThan(select.indexOf('FOR UPDATE', lockSrc + 1));
    expect(close).toBeLessThan(select.indexOf('SET is_selected = true'));
    expect(select).toMatch(/IF NOT v_prop\.is_selected OR v_src\.external_account_id IS DISTINCT FROM v_prop\.site_url THEN/);
  });

  it('integration evidence covers D1 and D2', () => {
    const ids = JSON.parse(read(resolve(gscDir, 'evidence/integration-results.json'))).results.map((r: { id: string }) => r.id);
    for (const id of ['D101', 'D102', 'D103', 'D104', 'D105', 'D106', 'D201', 'D202', 'D203', 'D204', 'D205']) expect(ids).toContain(id);
  });
});

describe('GSC-02 integration evidence (disposable PostgreSQL)', () => {
  const evidence = JSON.parse(read(resolve(gscDir, 'evidence/integration-results.json')));
  const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

  it('was produced from the exact migration and rollback files under review', () => {
    for (const f of MIGRATIONS) expect(evidence.migrations[f]).toBe(sha(resolve(gscDir, 'migrations', f)));
    for (const f of ROLLBACKS) expect(evidence.rollbacks[f]).toBe(sha(resolve(gscDir, 'rollback', f)));
    expect(evidence.engine).toMatch(/NOT production/);
  });

  it('passed every check', () => {
    expect(evidence.total).toBeGreaterThanOrEqual(80);
    expect(evidence.passed).toBe(evidence.total);
    expect(evidence.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
  });

  it('covers security, forgery, compatibility, credentials, metrics, isolation, disconnect and rollback', () => {
    const groups = new Set(evidence.results.map((r: { id: string }) => r.id.replace(/\d+$/, '')));
    for (const g of ['C', 'S', 'P', 'X', 'I', 'K', 'R', 'M', 'V', 'T', 'L', 'RB']) expect(groups.has(g)).toBe(true);
  });
});
