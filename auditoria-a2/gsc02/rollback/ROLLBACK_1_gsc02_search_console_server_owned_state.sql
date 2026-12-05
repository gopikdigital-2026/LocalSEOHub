-- Rollback of GSC-02 migration 1. Run last.
-- Removes only the Search Console guards; connected_sources_server_owned_gbp stays as it is.
DROP TRIGGER IF EXISTS source_sync_events_server_owned_gsc ON public.source_sync_events;
DROP FUNCTION IF EXISTS public.source_sync_events_server_owned_gsc();
DROP TRIGGER IF EXISTS connected_sources_validate_gsc ON public.connected_sources;
DROP FUNCTION IF EXISTS public.connected_sources_validate_gsc();
DROP TRIGGER IF EXISTS connected_sources_server_owned_gsc ON public.connected_sources;
DROP FUNCTION IF EXISTS public.connected_sources_server_owned_gsc();
