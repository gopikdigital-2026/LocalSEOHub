-- Rollback of GSC-02 migration 2. Run after rollback 3.
-- WARNING: deletes all stored Search Console metrics (production has none before GSC-04).
DROP TRIGGER IF EXISTS connected_sources_gsc_purge_on_disconnect ON public.connected_sources;
DROP FUNCTION IF EXISTS public.connected_sources_gsc_purge_on_disconnect();
DROP FUNCTION IF EXISTS public.gsc_finish_sync_run(uuid, text, text, jsonb, jsonb);
DROP FUNCTION IF EXISTS public.gsc_begin_sync_run(uuid, date, date);
DROP FUNCTION IF EXISTS public.gsc_select_property(uuid, uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.gsc_sync_properties(uuid, jsonb);
DROP TABLE IF EXISTS public.gsc_top_items;
DROP TABLE IF EXISTS public.gsc_daily_metrics;
DROP TABLE IF EXISTS public.gsc_sync_runs;
DROP TABLE IF EXISTS public.gsc_properties;
DROP FUNCTION IF EXISTS public.gsc_properties_match_source();
