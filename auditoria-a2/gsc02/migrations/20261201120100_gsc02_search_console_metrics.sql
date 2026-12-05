/*
# GSC-02 (2/3) — Search Console metric storage (per user, business and property)

Prepared for review only. NOT applied to production. Apply only after explicit authorization.
Requires migration 1 (20261201120000_gsc02_search_console_server_owned_state.sql).

## Plain-English summary
Adds the tables that hold Search Console data for each business: the web properties the
connected Google account can see, a log of every sync attempt, daily totals (clicks,
impressions, CTR, average position) and the top search queries and pages for a period.
Owners can only READ their own businesses' rows. Nobody writes from the browser: every write goes
through four server-only functions that validate the data and keep repeated syncs idempotent.

## New tables
1. `gsc_properties` — Search Console properties visible to a `search_console` source.
   - `id`, `source_id` (-> connected_sources, cascade), `user_id` (-> auth.users, cascade),
     `business_id` (-> businesses, cascade), `site_url` (`sc-domain:example.com` or
     `https://example.com/`), `permission_level` (Google's siteOwner / siteFullUser /
     siteRestrictedUser / siteUnverifiedUser), `is_selected` (at most one per source),
     `verified_at` (last time the server read data successfully), timestamps.
2. `gsc_sync_runs` — one row per sync attempt: `status` running / succeeded / no_data / failed,
   date range, a short machine `error_code` (never raw Google bodies), row counters.
3. `gsc_daily_metrics` — one row per property and day: clicks, impressions, ctr, position.
4. `gsc_top_items` — ranked top `query` or `page` rows for an exact date range.

## Integrity rules (enforced by the database, not by app code)
1. Tenant columns (`source_id`, `user_id`, `business_id`) of every child row must match its
   property (composite foreign key), and every property must match a `search_console` source
   owned by the same user for a business that user owns (trigger).
2. Metrics: non-negative, clicks <= impressions, 0 <= ctr <= 1, position >= 1 when there are
   impressions; zero impressions means clicks = 0, ctr = 0 and position NULL ("no ranking"),
   never a fake position.
3. "No data" is a distinct, recorded outcome (`no_data`), separate from "failed". Neither a failed
   sync, an empty result (or an empty daily or top list in an otherwise valid result) nor an
   invalid payload ever deletes or overwrites the previous good data of that collection.
   Every row is type- and range-checked before anything is written.
4. Repeated syncs of the same range replace that range exactly (no duplicates, no leftovers);
   each non-empty collection (daily, top) is treated as the complete answer for the range.
5. A stale or superseded run can never write (only the single `running` run of the currently
   selected property may finish; a run older than 15 minutes is closed as STALE_RUN, both when a
   new run starts and when its late result arrives, and its result is discarded). Selecting a
   different property closes every open run of the source as PROPERTY_CHANGED, so a run started
   for A stays invalid after A -> B -> A; re-selecting the property already selected changes nothing.
6. The property list is only applied when the server declares it a complete, successful Google
   response (`{"complete": true, "sites": [...]}`). Errors or partial lists change nothing.
   A property missing from a complete list (including a valid empty list) is marked as lost
   (`siteUnverifiedUser`, unselected, unverified) but its rows and metrics are kept; if it was the
   selected one, the source goes back to "choose a property". Search Console data is only purged
   by an explicit disconnect or by deleting the connection.

## Security
- RLS enabled on all four tables. One SELECT policy each, `TO authenticated`, requiring
  `user_id = auth.uid()` AND that the business belongs to `auth.uid()`.
- Deliberately NO INSERT / UPDATE / DELETE policies and NO write grants for anon, authenticated
  or service_role (deny by default). `anon` gets nothing.
- `service_role` gets SELECT (server reads) and EXECUTE on the four write functions.
- All functions: SECURITY DEFINER, `SET search_path = ''`, EXECUTE revoked from PUBLIC, anon,
  authenticated.

## Important notes
1. No existing table, policy, grant or function is altered. `connected_sources` only gains an
   AFTER UPDATE trigger that acts on `search_console` rows.
2. Two users may each link the same Search Console property (an owner and their agency): Google
   authorizes each account separately, and each copy stays isolated in its own tenant.
3. Re-runnable: IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS.
*/

CREATE TABLE IF NOT EXISTS public.gsc_properties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES public.connected_sources(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  site_url text NOT NULL,
  permission_level text NOT NULL,
  is_selected boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gsc_properties_site_url_format CHECK (
    length(site_url) BETWEEN 1 AND 2048
    AND site_url ~ '^(sc-domain:[A-Za-z0-9.-]+|https?://[^[:space:]]+/)$'
  ),
  CONSTRAINT gsc_properties_permission_level CHECK (
    permission_level IN ('siteOwner', 'siteFullUser', 'siteRestrictedUser', 'siteUnverifiedUser')
  ),
  CONSTRAINT gsc_properties_selected_has_access CHECK (NOT is_selected OR permission_level <> 'siteUnverifiedUser'),
  CONSTRAINT gsc_properties_verified_has_access CHECK (verified_at IS NULL OR permission_level <> 'siteUnverifiedUser'),
  CONSTRAINT gsc_properties_source_site_key UNIQUE (source_id, site_url),
  CONSTRAINT gsc_properties_tenant_key UNIQUE (id, source_id, user_id, business_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS gsc_properties_one_selected_per_source
  ON public.gsc_properties (source_id) WHERE is_selected;
CREATE INDEX IF NOT EXISTS gsc_properties_business_idx ON public.gsc_properties (business_id);
CREATE INDEX IF NOT EXISTS gsc_properties_user_idx ON public.gsc_properties (user_id);

CREATE TABLE IF NOT EXISTS public.gsc_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  source_id uuid NOT NULL,
  user_id uuid NOT NULL,
  business_id uuid NOT NULL,
  range_start date NOT NULL,
  range_end date NOT NULL,
  status text NOT NULL DEFAULT 'running',
  error_code text,
  daily_rows integer NOT NULL DEFAULT 0,
  top_rows integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT gsc_sync_runs_property_fkey FOREIGN KEY (property_id, source_id, user_id, business_id)
    REFERENCES public.gsc_properties (id, source_id, user_id, business_id) ON DELETE CASCADE,
  CONSTRAINT gsc_sync_runs_status CHECK (status IN ('running', 'succeeded', 'no_data', 'failed')),
  CONSTRAINT gsc_sync_runs_range CHECK (range_end >= range_start AND range_end - range_start <= 500),
  CONSTRAINT gsc_sync_runs_finished CHECK ((status = 'running') = (finished_at IS NULL)),
  CONSTRAINT gsc_sync_runs_error_only_on_failure CHECK ((status = 'failed') = (error_code IS NOT NULL)),
  CONSTRAINT gsc_sync_runs_error_code_format CHECK (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  CONSTRAINT gsc_sync_runs_counts CHECK (
    daily_rows >= 0 AND top_rows >= 0
    AND (status IN ('running', 'succeeded') OR (daily_rows = 0 AND top_rows = 0))
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS gsc_sync_runs_one_running_per_property
  ON public.gsc_sync_runs (property_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS gsc_sync_runs_property_started_idx ON public.gsc_sync_runs (property_id, started_at DESC);
CREATE INDEX IF NOT EXISTS gsc_sync_runs_business_idx ON public.gsc_sync_runs (business_id);

CREATE TABLE IF NOT EXISTS public.gsc_daily_metrics (
  property_id uuid NOT NULL,
  source_id uuid NOT NULL,
  user_id uuid NOT NULL,
  business_id uuid NOT NULL,
  metric_date date NOT NULL,
  clicks bigint NOT NULL,
  impressions bigint NOT NULL,
  ctr numeric(7, 6) NOT NULL,
  position numeric(8, 3),
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (property_id, metric_date),
  CONSTRAINT gsc_daily_metrics_property_fkey FOREIGN KEY (property_id, source_id, user_id, business_id)
    REFERENCES public.gsc_properties (id, source_id, user_id, business_id) ON DELETE CASCADE,
  CONSTRAINT gsc_daily_metrics_values CHECK (
    clicks >= 0 AND impressions >= 0 AND clicks <= impressions AND ctr >= 0 AND ctr <= 1
    AND (
      (impressions = 0 AND clicks = 0 AND ctr = 0 AND position IS NULL)
      OR (impressions > 0 AND position IS NOT NULL AND position >= 1)
    )
  )
);

CREATE INDEX IF NOT EXISTS gsc_daily_metrics_business_date_idx ON public.gsc_daily_metrics (business_id, metric_date DESC);

CREATE TABLE IF NOT EXISTS public.gsc_top_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  source_id uuid NOT NULL,
  user_id uuid NOT NULL,
  business_id uuid NOT NULL,
  dimension text NOT NULL,
  item text NOT NULL,
  range_start date NOT NULL,
  range_end date NOT NULL,
  rank smallint NOT NULL,
  clicks bigint NOT NULL,
  impressions bigint NOT NULL,
  ctr numeric(7, 6) NOT NULL,
  position numeric(8, 3),
  synced_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gsc_top_items_property_fkey FOREIGN KEY (property_id, source_id, user_id, business_id)
    REFERENCES public.gsc_properties (id, source_id, user_id, business_id) ON DELETE CASCADE,
  CONSTRAINT gsc_top_items_dimension CHECK (dimension IN ('query', 'page')),
  CONSTRAINT gsc_top_items_item_length CHECK (length(item) BETWEEN 1 AND 2048),
  CONSTRAINT gsc_top_items_rank CHECK (rank BETWEEN 1 AND 250),
  CONSTRAINT gsc_top_items_range CHECK (range_end >= range_start AND range_end - range_start <= 500),
  CONSTRAINT gsc_top_items_values CHECK (
    clicks >= 0 AND impressions >= 0 AND clicks <= impressions AND ctr >= 0 AND ctr <= 1
    AND (
      (impressions = 0 AND clicks = 0 AND ctr = 0 AND position IS NULL)
      OR (impressions > 0 AND position IS NOT NULL AND position >= 1)
    )
  ),
  CONSTRAINT gsc_top_items_item_key UNIQUE (property_id, dimension, range_start, range_end, item),
  CONSTRAINT gsc_top_items_rank_key UNIQUE (property_id, dimension, range_start, range_end, rank)
);

CREATE INDEX IF NOT EXISTS gsc_top_items_business_idx ON public.gsc_top_items (business_id);

-- ─── Tenant consistency of properties ──────────────────────────────────────

CREATE OR REPLACE FUNCTION public.gsc_properties_match_source()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.source_id IS DISTINCT FROM OLD.source_id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.business_id IS DISTINCT FROM OLD.business_id
       OR NEW.site_url IS DISTINCT FROM OLD.site_url
     ) THEN
    RAISE EXCEPTION 'gsc property identity is immutable' USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.connected_sources cs
    JOIN public.businesses b ON b.id::text = cs.business_id
    WHERE cs.id = NEW.source_id
      AND cs.source_type = 'search_console'
      AND cs.user_id = NEW.user_id
      AND cs.business_id = NEW.business_id::text
      AND b.user_id = NEW.user_id
  ) THEN
    RAISE EXCEPTION 'gsc property must match a search_console source of the same tenant' USING ERRCODE = '23514';
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.gsc_properties_match_source() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS gsc_properties_match_source ON public.gsc_properties;
CREATE TRIGGER gsc_properties_match_source
  BEFORE INSERT OR UPDATE ON public.gsc_properties
  FOR EACH ROW EXECUTE FUNCTION public.gsc_properties_match_source();

-- ─── Disconnect purges Search Console data ─────────────────────────────────

CREATE OR REPLACE FUNCTION public.connected_sources_gsc_purge_on_disconnect()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.source_type = 'search_console' AND NEW.status = 'disconnected'
     AND OLD.status IS DISTINCT FROM 'disconnected' THEN
    DELETE FROM public.gsc_properties WHERE source_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.connected_sources_gsc_purge_on_disconnect() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS connected_sources_gsc_purge_on_disconnect ON public.connected_sources;
CREATE TRIGGER connected_sources_gsc_purge_on_disconnect
  AFTER UPDATE ON public.connected_sources
  FOR EACH ROW EXECUTE FUNCTION public.connected_sources_gsc_purge_on_disconnect();

-- ─── RLS: owners read their own businesses' rows; nobody writes directly ───

ALTER TABLE public.gsc_properties ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gsc_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gsc_daily_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gsc_top_items ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.gsc_properties, public.gsc_sync_runs, public.gsc_daily_metrics, public.gsc_top_items
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.gsc_properties, public.gsc_sync_runs, public.gsc_daily_metrics, public.gsc_top_items
  TO authenticated, service_role;

DROP POLICY IF EXISTS "select_own_gsc_properties" ON public.gsc_properties;
CREATE POLICY "select_own_gsc_properties" ON public.gsc_properties FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = gsc_properties.business_id AND b.user_id = (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "select_own_gsc_sync_runs" ON public.gsc_sync_runs;
CREATE POLICY "select_own_gsc_sync_runs" ON public.gsc_sync_runs FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = gsc_sync_runs.business_id AND b.user_id = (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "select_own_gsc_daily_metrics" ON public.gsc_daily_metrics;
CREATE POLICY "select_own_gsc_daily_metrics" ON public.gsc_daily_metrics FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = gsc_daily_metrics.business_id AND b.user_id = (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "select_own_gsc_top_items" ON public.gsc_top_items;
CREATE POLICY "select_own_gsc_top_items" ON public.gsc_top_items FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = gsc_top_items.business_id AND b.user_id = (SELECT auth.uid()))
  );

-- ─── Server-only write functions ────────────────────────────────────────────

-- Applies a complete Google property list; returns SYNCED, INCOMPLETE, INVALID_INPUT or NOT_READY. Never deletes rows.
CREATE OR REPLACE FUNCTION public.gsc_sync_properties(p_source_id uuid, p_sites jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_src public.connected_sources%ROWTYPE;
  v_list jsonb;
BEGIN
  IF p_source_id IS NULL OR p_sites IS NULL OR pg_catalog.jsonb_typeof(p_sites) <> 'object' THEN
    RETURN 'INVALID_INPUT';
  END IF;
  IF (p_sites -> 'complete') IS DISTINCT FROM 'true'::jsonb THEN
    RETURN 'INCOMPLETE';
  END IF;

  v_list := p_sites -> 'sites';
  IF v_list IS NULL OR pg_catalog.jsonb_typeof(v_list) <> 'array'
     OR pg_catalog.jsonb_array_length(v_list) > 1000
     OR EXISTS (
       SELECT 1 FROM pg_catalog.jsonb_array_elements(v_list) e
       WHERE pg_catalog.jsonb_typeof(e) <> 'object'
          OR pg_catalog.jsonb_typeof(e -> 'siteUrl') IS DISTINCT FROM 'string'
          OR pg_catalog.jsonb_typeof(e -> 'permissionLevel') IS DISTINCT FROM 'string'
     ) THEN
    RETURN 'INVALID_INPUT';
  END IF;

  SELECT * INTO v_src FROM public.connected_sources cs
  WHERE cs.id = p_source_id AND cs.source_type = 'search_console'
  FOR UPDATE;
  IF NOT FOUND OR v_src.status = 'disconnected' OR v_src.refresh_token_encrypted IS NULL THEN
    RETURN 'NOT_READY';
  END IF;

  BEGIN
    UPDATE public.gsc_properties p
    SET permission_level = 'siteUnverifiedUser', is_selected = false, verified_at = NULL
    WHERE p.source_id = p_source_id
      AND p.site_url NOT IN (SELECT e ->> 'siteUrl' FROM pg_catalog.jsonb_array_elements(v_list) e)
      AND (p.permission_level <> 'siteUnverifiedUser' OR p.is_selected OR p.verified_at IS NOT NULL);

    INSERT INTO public.gsc_properties (source_id, user_id, business_id, site_url, permission_level)
    SELECT DISTINCT ON (e ->> 'siteUrl')
      p_source_id, v_src.user_id, v_src.business_id::uuid, e ->> 'siteUrl', e ->> 'permissionLevel'
    FROM pg_catalog.jsonb_array_elements(v_list) e
    ORDER BY e ->> 'siteUrl'
    ON CONFLICT (source_id, site_url) DO UPDATE
      SET permission_level = EXCLUDED.permission_level,
          is_selected = public.gsc_properties.is_selected AND EXCLUDED.permission_level <> 'siteUnverifiedUser',
          verified_at = CASE WHEN EXCLUDED.permission_level = 'siteUnverifiedUser' THEN NULL
                             ELSE public.gsc_properties.verified_at END;
  EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN
    RETURN 'INVALID_INPUT';
  END;

  IF v_src.status IN ('connected', 'error') AND NOT EXISTS (
    SELECT 1 FROM public.gsc_properties p WHERE p.source_id = p_source_id AND p.is_selected
  ) THEN
    UPDATE public.connected_sources
    SET status = 'connecting',
        external_account_id = NULL,
        last_error = 'PROPERTY_ACCESS_LOST',
        metadata = COALESCE(metadata, '{}'::jsonb) || pg_catalog.jsonb_build_object('phase', 'select_property'),
        updated_at = now()
    WHERE id = p_source_id;
  END IF;

  RETURN 'SYNCED';
END;
$$;

-- Owner-confirmed property choice; returns SELECTED, INVALID_INPUT, NOT_FOUND, NOT_READY or PROPERTY_NOT_ELIGIBLE.
CREATE OR REPLACE FUNCTION public.gsc_select_property(p_source_id uuid, p_user_id uuid, p_business_id uuid, p_property_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_src public.connected_sources%ROWTYPE;
  v_prop public.gsc_properties%ROWTYPE;
BEGIN
  IF p_source_id IS NULL OR p_user_id IS NULL OR p_business_id IS NULL OR p_property_id IS NULL THEN
    RETURN 'INVALID_INPUT';
  END IF;

  SELECT * INTO v_src FROM public.connected_sources cs
  WHERE cs.id = p_source_id AND cs.source_type = 'search_console'
    AND cs.user_id = p_user_id AND cs.business_id = p_business_id::text
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;
  IF v_src.refresh_token_encrypted IS NULL
     OR NOT (v_src.status IN ('connected', 'error')
             OR (v_src.status = 'connecting' AND v_src.metadata ->> 'phase' = 'select_property')) THEN
    RETURN 'NOT_READY';
  END IF;

  SELECT * INTO v_prop FROM public.gsc_properties p
  WHERE p.id = p_property_id AND p.source_id = p_source_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;
  IF v_prop.permission_level = 'siteUnverifiedUser' THEN
    RETURN 'PROPERTY_NOT_ELIGIBLE';
  END IF;

  -- A real change of property closes every open run of the source, so a late result started for
  -- another (or a previously deselected) property can never become valid again (A -> B -> A).
  IF NOT v_prop.is_selected OR v_src.external_account_id IS DISTINCT FROM v_prop.site_url THEN
    UPDATE public.gsc_sync_runs SET status = 'failed', error_code = 'PROPERTY_CHANGED', finished_at = now()
    WHERE source_id = p_source_id AND status = 'running';
  END IF;

  UPDATE public.gsc_properties SET is_selected = false
  WHERE source_id = p_source_id AND is_selected AND id <> p_property_id;
  UPDATE public.gsc_properties SET is_selected = true WHERE id = p_property_id;

  UPDATE public.connected_sources
  SET status = 'connected',
      external_account_id = v_prop.site_url,
      last_error = NULL,
      verified_at = CASE WHEN v_src.external_account_id IS NOT DISTINCT FROM v_prop.site_url THEN verified_at END,
      verified_profile = CASE WHEN v_src.external_account_id IS NOT DISTINCT FROM v_prop.site_url THEN verified_profile END,
      metadata = (COALESCE(metadata, '{}'::jsonb) - 'oauth_state_hash')
                 || pg_catalog.jsonb_build_object('phase', 'ready'),
      updated_at = now()
  WHERE id = p_source_id;

  RETURN 'SELECTED';
END;
$$;

-- Opens the single running sync for the selected property; result STARTED, INVALID_INPUT, NOT_READY or ALREADY_RUNNING.
CREATE OR REPLACE FUNCTION public.gsc_begin_sync_run(p_source_id uuid, p_range_start date, p_range_end date)
RETURNS TABLE (result text, run_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_src public.connected_sources%ROWTYPE;
  v_prop public.gsc_properties%ROWTYPE;
  v_run uuid;
BEGIN
  IF p_source_id IS NULL OR p_range_start IS NULL OR p_range_end IS NULL
     OR p_range_end < p_range_start OR p_range_end - p_range_start > 500
     OR p_range_end > CURRENT_DATE OR p_range_start < CURRENT_DATE - 500 THEN
    RETURN QUERY SELECT 'INVALID_INPUT'::text, NULL::uuid;
    RETURN;
  END IF;

  SELECT * INTO v_src FROM public.connected_sources cs
  WHERE cs.id = p_source_id AND cs.source_type = 'search_console'
  FOR UPDATE;
  IF NOT FOUND OR v_src.status NOT IN ('connected', 'error') THEN
    RETURN QUERY SELECT 'NOT_READY'::text, NULL::uuid;
    RETURN;
  END IF;

  SELECT * INTO v_prop FROM public.gsc_properties p
  WHERE p.source_id = p_source_id AND p.is_selected AND p.site_url = v_src.external_account_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_READY'::text, NULL::uuid;
    RETURN;
  END IF;

  UPDATE public.gsc_sync_runs
  SET status = 'failed', error_code = 'STALE_RUN', finished_at = now()
  WHERE property_id = v_prop.id AND status = 'running' AND started_at < now() - interval '15 minutes';

  IF EXISTS (SELECT 1 FROM public.gsc_sync_runs r WHERE r.property_id = v_prop.id AND r.status = 'running') THEN
    RETURN QUERY SELECT 'ALREADY_RUNNING'::text, NULL::uuid;
    RETURN;
  END IF;

  INSERT INTO public.gsc_sync_runs (property_id, source_id, user_id, business_id, range_start, range_end)
  VALUES (v_prop.id, v_prop.source_id, v_prop.user_id, v_prop.business_id, p_range_start, p_range_end)
  RETURNING id INTO v_run;

  RETURN QUERY SELECT 'STARTED'::text, v_run;
END;
$$;

-- Closes a run. Result: SUCCEEDED, NO_DATA, RECORDED_FAILURE, INVALID_INPUT, INVALID_PAYLOAD, NOT_FOUND or SUPERSEDED.
CREATE OR REPLACE FUNCTION public.gsc_finish_sync_run(
  p_run_id uuid, p_outcome text, p_error_code text, p_daily jsonb, p_top jsonb
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_run public.gsc_sync_runs%ROWTYPE;
  v_src public.connected_sources%ROWTYPE;
  v_daily jsonb := COALESCE(p_daily, '[]'::jsonb);
  v_top jsonb := COALESCE(p_top, '[]'::jsonb);
  v_code text;
  v_daily_n integer;
  v_top_n integer;
  v_source_id uuid;
  v_now timestamptz := now();
BEGIN
  IF p_run_id IS NULL OR p_outcome IS NULL OR p_outcome NOT IN ('succeeded', 'no_data', 'failed')
     OR pg_catalog.jsonb_typeof(v_daily) <> 'array' OR pg_catalog.jsonb_typeof(v_top) <> 'array'
     OR pg_catalog.jsonb_array_length(v_daily) > 600 OR pg_catalog.jsonb_array_length(v_top) > 500 THEN
    RETURN 'INVALID_INPUT';
  END IF;

  SELECT r.source_id INTO v_source_id FROM public.gsc_sync_runs r WHERE r.id = p_run_id;
  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;
  -- Lock the source before the run: same order as begin, select and disconnect, so no deadlock.
  SELECT * INTO v_src FROM public.connected_sources cs WHERE cs.id = v_source_id FOR UPDATE;
  SELECT * INTO v_run FROM public.gsc_sync_runs r WHERE r.id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;
  IF v_run.status <> 'running' THEN
    RETURN 'SUPERSEDED';
  END IF;
  IF v_run.started_at < v_now - interval '15 minutes' THEN
    UPDATE public.gsc_sync_runs SET status = 'failed', error_code = 'STALE_RUN', finished_at = v_now
    WHERE id = p_run_id;
    RETURN 'SUPERSEDED';
  END IF;

  IF v_src.id IS NULL OR v_src.source_type <> 'search_console' OR v_src.status NOT IN ('connected', 'error')
     OR NOT EXISTS (
       SELECT 1 FROM public.gsc_properties p
       WHERE p.id = v_run.property_id AND p.is_selected AND p.site_url = v_src.external_account_id
     ) THEN
    UPDATE public.gsc_sync_runs SET status = 'failed', error_code = 'SOURCE_CHANGED', finished_at = v_now
    WHERE id = p_run_id;
    RETURN 'SUPERSEDED';
  END IF;

  IF p_outcome = 'failed' THEN
    v_code := CASE WHEN p_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$' THEN p_error_code ELSE 'SYNC_FAILED' END;
    UPDATE public.gsc_sync_runs SET status = 'failed', error_code = v_code, finished_at = v_now WHERE id = p_run_id;
    UPDATE public.connected_sources SET status = 'error', last_error = v_code, updated_at = v_now
    WHERE id = v_run.source_id;
    RETURN 'RECORDED_FAILURE';
  END IF;

  IF p_outcome = 'no_data' AND (pg_catalog.jsonb_array_length(v_daily) > 0 OR pg_catalog.jsonb_array_length(v_top) > 0) THEN
    UPDATE public.gsc_sync_runs SET status = 'failed', error_code = 'INVALID_PAYLOAD', finished_at = v_now
    WHERE id = p_run_id;
    RETURN 'INVALID_PAYLOAD';
  END IF;

  IF EXISTS (
       SELECT 1 FROM pg_catalog.jsonb_array_elements(v_daily) e
       WHERE pg_catalog.jsonb_typeof(e) <> 'object'
          OR pg_catalog.jsonb_typeof(e -> 'date') IS DISTINCT FROM 'string'
          OR (e ->> 'date') !~ '^\d{4}-\d{2}-\d{2}$'
          OR pg_catalog.jsonb_typeof(e -> 'clicks') IS DISTINCT FROM 'number'
          OR pg_catalog.jsonb_typeof(e -> 'impressions') IS DISTINCT FROM 'number'
          OR pg_catalog.jsonb_typeof(e -> 'ctr') IS DISTINCT FROM 'number'
          OR COALESCE(pg_catalog.jsonb_typeof(e -> 'position'), 'null') NOT IN ('number', 'null'))
     OR EXISTS (
       SELECT 1 FROM pg_catalog.jsonb_array_elements(v_top) e
       WHERE pg_catalog.jsonb_typeof(e) <> 'object'
          OR pg_catalog.jsonb_typeof(e -> 'dimension') IS DISTINCT FROM 'string'
          OR pg_catalog.jsonb_typeof(e -> 'item') IS DISTINCT FROM 'string'
          OR pg_catalog.jsonb_typeof(e -> 'rank') IS DISTINCT FROM 'number'
          OR pg_catalog.jsonb_typeof(e -> 'clicks') IS DISTINCT FROM 'number'
          OR pg_catalog.jsonb_typeof(e -> 'impressions') IS DISTINCT FROM 'number'
          OR pg_catalog.jsonb_typeof(e -> 'ctr') IS DISTINCT FROM 'number'
          OR COALESCE(pg_catalog.jsonb_typeof(e -> 'position'), 'null') NOT IN ('number', 'null')) THEN
    UPDATE public.gsc_sync_runs SET status = 'failed', error_code = 'INVALID_PAYLOAD', finished_at = v_now
    WHERE id = p_run_id;
    RETURN 'INVALID_PAYLOAD';
  END IF;

  v_daily_n := pg_catalog.jsonb_array_length(v_daily);
  v_top_n := pg_catalog.jsonb_array_length(v_top);

  IF v_daily_n + v_top_n > 0 THEN
  BEGIN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_array_elements(v_daily) e
      WHERE (e ->> 'date')::date NOT BETWEEN v_run.range_start AND v_run.range_end
    ) THEN
      RAISE EXCEPTION 'daily metric outside run range' USING ERRCODE = '22008';
    END IF;

    -- An empty collection is never treated as complete: it keeps that collection's previous rows.
    IF v_daily_n > 0 THEN
    DELETE FROM public.gsc_daily_metrics d
    WHERE d.property_id = v_run.property_id
      AND d.metric_date BETWEEN v_run.range_start AND v_run.range_end
      AND d.metric_date NOT IN (SELECT (e ->> 'date')::date FROM pg_catalog.jsonb_array_elements(v_daily) e);

    INSERT INTO public.gsc_daily_metrics
      (property_id, source_id, user_id, business_id, metric_date, clicks, impressions, ctr, position, synced_at)
    SELECT v_run.property_id, v_run.source_id, v_run.user_id, v_run.business_id, m.d, m.clicks, m.impressions,
           CASE WHEN m.impressions = 0 THEN 0 ELSE m.ctr END,
           CASE WHEN m.impressions = 0 THEN NULL ELSE m.position END,
           v_now
    FROM (
      SELECT (e ->> 'date')::date AS d, (e ->> 'clicks')::bigint AS clicks, (e ->> 'impressions')::bigint AS impressions,
             pg_catalog.round((e ->> 'ctr')::numeric, 6) AS ctr, pg_catalog.round((e ->> 'position')::numeric, 3) AS position
      FROM pg_catalog.jsonb_array_elements(v_daily) e
    ) m
    ON CONFLICT (property_id, metric_date) DO UPDATE
      SET clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions, ctr = EXCLUDED.ctr,
          position = EXCLUDED.position, synced_at = EXCLUDED.synced_at;
    END IF;

    IF v_top_n > 0 THEN
    DELETE FROM public.gsc_top_items t
    WHERE t.property_id = v_run.property_id AND t.range_start = v_run.range_start AND t.range_end = v_run.range_end;

    INSERT INTO public.gsc_top_items
      (property_id, source_id, user_id, business_id, dimension, item, range_start, range_end, rank,
       clicks, impressions, ctr, position, synced_at)
    SELECT v_run.property_id, v_run.source_id, v_run.user_id, v_run.business_id, m.dimension, m.item,
           v_run.range_start, v_run.range_end, m.rank, m.clicks, m.impressions,
           CASE WHEN m.impressions = 0 THEN 0 ELSE m.ctr END,
           CASE WHEN m.impressions = 0 THEN NULL ELSE m.position END,
           v_now
    FROM (
      SELECT e ->> 'dimension' AS dimension, e ->> 'item' AS item, (e ->> 'rank')::smallint AS rank,
             (e ->> 'clicks')::bigint AS clicks, (e ->> 'impressions')::bigint AS impressions,
             pg_catalog.round((e ->> 'ctr')::numeric, 6) AS ctr, pg_catalog.round((e ->> 'position')::numeric, 3) AS position
      FROM pg_catalog.jsonb_array_elements(v_top) e
    ) m;
    END IF;
  EXCEPTION WHEN data_exception OR integrity_constraint_violation OR cardinality_violation THEN
    UPDATE public.gsc_sync_runs SET status = 'failed', error_code = 'INVALID_PAYLOAD', finished_at = v_now
    WHERE id = p_run_id;
    RETURN 'INVALID_PAYLOAD';
  END;
  END IF;

  UPDATE public.gsc_sync_runs
  SET status = CASE WHEN v_daily_n + v_top_n = 0 THEN 'no_data' ELSE 'succeeded' END,
      daily_rows = v_daily_n, top_rows = v_top_n, finished_at = v_now
  WHERE id = p_run_id;
  UPDATE public.gsc_properties SET verified_at = v_now WHERE id = v_run.property_id;
  UPDATE public.connected_sources
  SET status = 'connected', last_error = NULL, last_sync_at = v_now, verified_at = v_now, updated_at = v_now
  WHERE id = v_run.source_id;

  RETURN CASE WHEN v_daily_n + v_top_n = 0 THEN 'NO_DATA' ELSE 'SUCCEEDED' END;
END;
$$;

REVOKE ALL ON FUNCTION public.gsc_sync_properties(uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gsc_select_property(uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gsc_begin_sync_run(uuid, date, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gsc_finish_sync_run(uuid, text, text, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gsc_sync_properties(uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.gsc_select_property(uuid, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.gsc_begin_sync_run(uuid, date, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.gsc_finish_sync_run(uuid, text, text, jsonb, jsonb) TO service_role;
