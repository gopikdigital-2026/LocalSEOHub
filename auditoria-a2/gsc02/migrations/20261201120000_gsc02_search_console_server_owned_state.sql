/*
# GSC-02 (1/3) — Search Console connection state is server-owned

Prepared for review only. NOT applied to production. Apply only after explicit authorization.

## Plain-English summary
The browser must never be able to say "Search Console is connected" or "verified" by itself.
Only server code (edge functions with the service role, or SECURITY DEFINER functions) may create
or change a `search_console` row in `connected_sources`. A second guard keeps every
`search_console` row internally consistent whoever writes it, so no false "connected" or
"verified" state can exist even if server code has a bug.

## New objects (no existing object is modified)
1. Function + trigger `connected_sources_server_owned_gsc` (BEFORE INSERT OR UPDATE on
   `connected_sources`): rejects with 42501 any INSERT/UPDATE by `anon` or `authenticated` that
   creates, touches, or converts a row to/from `source_type = 'search_console'`. The browser is
   detected both by the current database role and by the role of the request's JWT claims, so a
   SECURITY DEFINER function called from the browser cannot be used as a bypass either.
2. Function + trigger `connected_sources_validate_gsc` (BEFORE INSERT OR UPDATE, all roles,
   `search_console` rows only). Named so it fires after the server-owned guards (PostgreSQL
   runs same-event triggers alphabetically), so the browser always gets 42501 first:
   - `status` must be one of disconnected / connecting / connected / error.
   - Stored tokens must be exactly `vault:<uuid>` (lower-case canonical UUID, as produced by
     `vault.create_secret(...)::text`); plain-text or arbitrary values are refused.
   - `connected` requires a Vault-referenced refresh token and a selected property
     (`external_account_id` = Search Console site URL).
   - `connecting` and `disconnected` rows can never carry `verified_at` / `verified_profile`
     (they are cleared), so a dropped connection never keeps a stale "verified" badge.
   - Changing the selected property without a fresh `verified_at` clears the previous badge.
   - A `verified_at` is only accepted on a `connected` / `error` row that has a refresh token and
     a property, and never in the future (5 min clock tolerance).
   - `verified_profile` requires `verified_at` and must be a JSON object.
   These rules only keep the stored state coherent. They do NOT prove that the account really
   owns the property: that check must be made by server code against Google (GSC-04).
3. Function + trigger `source_sync_events_server_owned_gsc` (BEFORE INSERT OR UPDATE on
   `source_sync_events`): the browser cannot insert or change sync events for Search Console, so
   it cannot fabricate a "sync succeeded" history, not even for another user's source or by
   labelling the event with another source type. The function is SECURITY DEFINER so its source
   lookup is never hidden by the caller's RLS; the browser is detected by the session role and the
   request JWT role. Server writes of a Search Console event must point to an existing
   `search_console` source of the same user, with `source_type = 'search_console'` (23514 otherwise).

## Security
- No grant is added or widened, no RLS policy is created, dropped, or relaxed.
- `connected_sources_server_owned_gbp` (GBP / Reviews) is NOT replaced or altered: GBP behaviour
  is byte-for-byte unchanged. The new trigger sorts after it and only acts on `search_console`.
- DELETE by the owner stays allowed (same as every other source): it is a disconnect, it cannot
  create a false state, the existing delete trigger forgets Vault secrets, and the Search Console
  metric tables (migration 2) cascade away with the row.
- Trigger functions have EXECUTE revoked from PUBLIC, anon, authenticated. The sync-event guard is
  SECURITY DEFINER only to read `connected_sources` reliably; it never writes and grants nothing.
- Browser write paths reviewed (production, read-only): `authenticated` holds column-level
  INSERT/UPDATE and DELETE on `connected_sources`, and INSERT on `source_sync_events`; `anon` holds
  none. No SECURITY DEFINER function executable by anon/authenticated writes either table, and no
  view or cascading action writes them. The JWT-role check covers any such function added later.

## Important notes
1. Production currently has 0 `search_console` rows, so no existing data can violate the new rules.
2. The web app only writes `website` and `manual` sources, so no current browser flow is affected.
3. Re-runnable: CREATE OR REPLACE + DROP TRIGGER IF EXISTS.
*/

CREATE OR REPLACE FUNCTION public.connected_sources_server_owned_gsc()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_request_role text := COALESCE(
    NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''));
BEGIN
  IF (current_user IN ('anon', 'authenticated') OR v_request_role IN ('anon', 'authenticated')) AND (
       NEW.source_type = 'search_console'
       OR (TG_OP = 'UPDATE' AND OLD.source_type = 'search_console')
     ) THEN
    RAISE EXCEPTION 'search_console connection state is server-owned' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.connected_sources_server_owned_gsc() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS connected_sources_server_owned_gsc ON public.connected_sources;
CREATE TRIGGER connected_sources_server_owned_gsc
  BEFORE INSERT OR UPDATE ON public.connected_sources
  FOR EACH ROW EXECUTE FUNCTION public.connected_sources_server_owned_gsc();

CREATE OR REPLACE FUNCTION public.connected_sources_validate_gsc()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.source_type IS DISTINCT FROM 'search_console' THEN
    RETURN NEW;
  END IF;

  IF NEW.status IS NULL OR NEW.status NOT IN ('disconnected', 'connecting', 'connected', 'error') THEN
    RAISE EXCEPTION 'invalid search_console status' USING ERRCODE = '23514';
  END IF;

  IF (NEW.access_token_encrypted IS NOT NULL
      AND NEW.access_token_encrypted !~ '^vault:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
     OR (NEW.refresh_token_encrypted IS NOT NULL
      AND NEW.refresh_token_encrypted !~ '^vault:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
    RAISE EXCEPTION 'search_console tokens must be vault references' USING ERRCODE = '23514';
  END IF;

  IF NEW.status IN ('disconnected', 'connecting') THEN
    NEW.verified_at := NULL;
    NEW.verified_profile := NULL;
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.external_account_id IS DISTINCT FROM OLD.external_account_id
     AND NEW.verified_at IS NOT DISTINCT FROM OLD.verified_at THEN
    NEW.verified_at := NULL;
    NEW.verified_profile := NULL;
  END IF;

  IF NEW.status = 'connected' AND (
       NEW.refresh_token_encrypted IS NULL
       OR NEW.external_account_id IS NULL
       OR pg_catalog.length(NEW.external_account_id) NOT BETWEEN 1 AND 2048
     ) THEN
    RAISE EXCEPTION 'search_console cannot be connected without credentials and a property' USING ERRCODE = '23514';
  END IF;

  IF NEW.verified_at IS NOT NULL AND (
       NEW.refresh_token_encrypted IS NULL
       OR NEW.external_account_id IS NULL
       OR NEW.verified_at > pg_catalog.clock_timestamp() + interval '5 minutes'
     ) THEN
    RAISE EXCEPTION 'search_console verified_at contradicts the connection state' USING ERRCODE = '23514';
  END IF;

  IF NEW.verified_profile IS NOT NULL AND (
       NEW.verified_at IS NULL
       OR pg_catalog.jsonb_typeof(NEW.verified_profile) <> 'object'
     ) THEN
    RAISE EXCEPTION 'search_console verified_profile requires verified_at and a JSON object' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.connected_sources_validate_gsc() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS connected_sources_validate_gsc ON public.connected_sources;
CREATE TRIGGER connected_sources_validate_gsc
  BEFORE INSERT OR UPDATE ON public.connected_sources
  FOR EACH ROW EXECUTE FUNCTION public.connected_sources_validate_gsc();

CREATE OR REPLACE FUNCTION public.source_sync_events_server_owned_gsc()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_request_role text := COALESCE(
    NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''));
  -- Runs as owner (sees every source, RLS cannot hide one); the caller's role is read from the
  -- session `role` setting, which SECURITY DEFINER does not change.
  v_caller_role text := pg_catalog.current_setting('role', true);
  v_src_user uuid;
  v_src_type text;
  v_old_type text;
BEGIN
  SELECT cs.user_id, cs.source_type INTO v_src_user, v_src_type
  FROM public.connected_sources cs WHERE cs.id = NEW.source_id;
  IF TG_OP = 'UPDATE' THEN
    SELECT cs.source_type INTO v_old_type FROM public.connected_sources cs WHERE cs.id = OLD.source_id;
  END IF;

  IF NEW.source_type IS DISTINCT FROM 'search_console'
     AND v_src_type IS DISTINCT FROM 'search_console'
     AND NOT (TG_OP = 'UPDATE' AND (OLD.source_type = 'search_console' OR v_old_type = 'search_console')) THEN
    RETURN NEW;
  END IF;

  IF v_caller_role IN ('anon', 'authenticated') OR v_request_role IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'search_console sync events are server-owned' USING ERRCODE = '42501';
  END IF;

  IF v_src_type IS DISTINCT FROM 'search_console'
     OR NEW.source_type IS DISTINCT FROM 'search_console'
     OR v_src_user IS DISTINCT FROM NEW.user_id THEN
    RAISE EXCEPTION 'search_console sync event does not match its source' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.source_sync_events_server_owned_gsc() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS source_sync_events_server_owned_gsc ON public.source_sync_events;
CREATE TRIGGER source_sync_events_server_owned_gsc
  BEFORE INSERT OR UPDATE ON public.source_sync_events
  FOR EACH ROW EXECUTE FUNCTION public.source_sync_events_server_owned_gsc();
