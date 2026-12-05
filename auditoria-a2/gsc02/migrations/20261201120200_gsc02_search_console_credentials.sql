/*
# GSC-02 (3/3) — Search Console credential operations (Vault, server-only)

Prepared for review only. NOT applied to production. Apply only after explicit authorization.
Requires migrations 1 and 2 of GSC-02.

## Plain-English summary
Google Search Console access tokens are stored the same way as Google Business Profile tokens:
inside Supabase Vault, with `connected_sources` holding only a `vault:<uuid>` reference. Five
server-only functions store, read, rotate, clear and audit those credentials. They only ever
touch `search_console` rows, so a Search Console function can never read or change a Google
Business Profile token and vice versa.

## New functions (all SECURITY DEFINER, SET search_path = '', EXECUTE for service_role only)
1. `gsc_store_credentials(source, user, business, state, access, refresh, expires_at)` -> text
   Stores tokens only for the exact `connecting` attempt whose one-time state matches
   (`metadata.oauth_state_hash` = sha256(state)), for the same user and business, within 15
   minutes of `metadata.oauth_started_at`. Refresh token is mandatory (offline access). Expiry
   must be in the future and at most 24 hours away. Result: COMPLETED, INVALID_INPUT,
   SUPERSEDED or EXPIRED. On success the attempt moves to phase `select_property`, the state hash
   is consumed (single use) and any previous tokens are forgotten from Vault.
2. `gsc_read_credentials(source)` -> (access_token, refresh_token, token_expires_at)
   Only for `search_console` rows that are connected, in error, or choosing a property.
3. `gsc_refresh_credentials(source, expected_access, expected_refresh, access, refresh, expires_at)`
   -> boolean. Compare-and-swap: only the caller holding the exact stored pair may replace it,
   so two concurrent refreshes cannot overwrite each other. Same limits as GBP.
4. `gsc_clear_credentials(source)` -> boolean. Disconnects the Search Console source: Vault
   secrets are forgotten (existing disconnect trigger) and its metrics are purged (migration 2).
5. `gsc_credential_invariant_violations()` -> integer. Audit count of Search Console rows that
   break the storage rules (expected 0): token references not in the strict `vault:<uuid>` form,
   references whose Vault secret no longer exists (checked by id only, never decrypted), tokens
   left on a disconnected row, a verified badge on a connecting/disconnected row or without a
   refresh token, and a connected row without its selected property.

## Reused (not modified)
- `gbp_vault_reveal`, `gbp_vault_forget` and the existing `connected_sources` disconnect/delete
  triggers. New secrets are created with `vault.create_secret(..., 'gsc oauth credential')`.

## Security
- EXECUTE revoked from PUBLIC, anon, authenticated; granted to service_role only.
- No table grant, RLS policy or existing function is changed.
- Tokens are never logged or returned except by `gsc_read_credentials` to service_role.
*/

CREATE OR REPLACE FUNCTION public.gsc_store_credentials(
  p_source_id uuid, p_user_id uuid, p_business_id uuid, p_state text,
  p_access_token text, p_refresh_token text, p_expires_at timestamptz
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.connected_sources%ROWTYPE;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_started timestamptz;
BEGIN
  IF p_source_id IS NULL OR p_user_id IS NULL OR p_business_id IS NULL
     OR p_state IS NULL OR p_state !~ '^[0-9a-f]{64}$'
     OR p_access_token IS NULL OR pg_catalog.length(p_access_token) NOT BETWEEN 1 AND 4096
     OR p_refresh_token IS NULL OR pg_catalog.length(p_refresh_token) NOT BETWEEN 1 AND 4096
     OR p_expires_at IS NULL OR p_expires_at <= v_now OR p_expires_at > v_now + interval '24 hours' THEN
    RETURN 'INVALID_INPUT';
  END IF;

  SELECT * INTO v_row FROM public.connected_sources cs
  WHERE cs.id = p_source_id
    AND cs.source_type = 'search_console'
    AND cs.user_id = p_user_id
    AND cs.business_id = p_business_id::text
    AND cs.status = 'connecting'
    AND cs.metadata ->> 'oauth_state_hash'
        = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_state, 'UTF8')), 'hex')
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'SUPERSEDED';
  END IF;

  IF v_row.metadata ->> 'oauth_started_at' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$' THEN
    v_started := (v_row.metadata ->> 'oauth_started_at')::timestamptz;
  END IF;
  IF v_started IS NULL OR v_started > v_now OR v_started < v_now - interval '15 minutes' THEN
    UPDATE public.connected_sources
    SET status = 'disconnected',
        metadata = (COALESCE(metadata, '{}'::jsonb) - 'oauth_state_hash')
                   || pg_catalog.jsonb_build_object('phase', 'failed', 'failed_at', v_now),
        last_error = 'OAUTH_EXPIRED',
        updated_at = v_now
    WHERE id = p_source_id;
    RETURN 'EXPIRED';
  END IF;

  PERFORM public.gbp_vault_forget(v_row.access_token_encrypted);
  PERFORM public.gbp_vault_forget(v_row.refresh_token_encrypted);

  UPDATE public.connected_sources
  SET access_token_encrypted = 'vault:' || vault.create_secret(p_access_token, NULL, 'gsc oauth credential')::text,
      refresh_token_encrypted = 'vault:' || vault.create_secret(p_refresh_token, NULL, 'gsc oauth credential')::text,
      token_expires_at = p_expires_at,
      last_error = NULL,
      metadata = (COALESCE(metadata, '{}'::jsonb) - 'oauth_state_hash' - 'oauth_state')
                 || pg_catalog.jsonb_build_object('phase', 'select_property', 'authorized_at', v_now),
      updated_at = v_now
  WHERE id = p_source_id;

  RETURN 'COMPLETED';
END;
$$;

CREATE OR REPLACE FUNCTION public.gsc_read_credentials(p_source_id uuid)
RETURNS TABLE (access_token text, refresh_token text, token_expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN QUERY
  SELECT public.gbp_vault_reveal(cs.access_token_encrypted),
         public.gbp_vault_reveal(cs.refresh_token_encrypted),
         cs.token_expires_at
  FROM public.connected_sources cs
  WHERE cs.id = p_source_id
    AND cs.source_type = 'search_console'
    AND cs.refresh_token_encrypted IS NOT NULL
    AND (cs.status IN ('connected', 'error')
         OR (cs.status = 'connecting' AND cs.metadata ->> 'phase' = 'select_property'));
END;
$$;

CREATE OR REPLACE FUNCTION public.gsc_refresh_credentials(
  p_source_id uuid, p_expected_access text, p_expected_refresh text,
  p_access_token text, p_refresh_token text, p_expires_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.connected_sources%ROWTYPE;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_access text;
  v_refresh text;
BEGIN
  IF p_source_id IS NULL
     OR p_expected_refresh IS NULL OR pg_catalog.length(p_expected_refresh) NOT BETWEEN 1 AND 4096
     OR p_access_token IS NULL OR pg_catalog.length(p_access_token) NOT BETWEEN 1 AND 4096
     OR (p_refresh_token IS NOT NULL AND pg_catalog.length(p_refresh_token) NOT BETWEEN 1 AND 4096)
     OR p_expires_at IS NULL OR p_expires_at <= v_now OR p_expires_at > v_now + interval '24 hours' THEN
    RETURN false;
  END IF;

  SELECT * INTO v_row FROM public.connected_sources cs
  WHERE cs.id = p_source_id AND cs.source_type = 'search_console'
  FOR UPDATE;
  IF NOT FOUND
     OR v_row.status = 'disconnected'
     OR (v_row.status = 'connecting' AND v_row.metadata ->> 'phase' IS DISTINCT FROM 'select_property')
     OR v_row.refresh_token_encrypted IS NULL THEN
    RETURN false;
  END IF;

  IF public.gbp_vault_reveal(v_row.access_token_encrypted) IS DISTINCT FROM p_expected_access
     OR public.gbp_vault_reveal(v_row.refresh_token_encrypted) IS DISTINCT FROM p_expected_refresh THEN
    RETURN false;
  END IF;

  v_access := 'vault:' || vault.create_secret(p_access_token, NULL, 'gsc oauth credential')::text;
  IF p_refresh_token IS NOT NULL THEN
    v_refresh := 'vault:' || vault.create_secret(p_refresh_token, NULL, 'gsc oauth credential')::text;
  ELSE
    v_refresh := v_row.refresh_token_encrypted;
  END IF;

  UPDATE public.connected_sources
  SET access_token_encrypted = v_access,
      refresh_token_encrypted = v_refresh,
      token_expires_at = p_expires_at,
      updated_at = v_now
  WHERE id = p_source_id;

  PERFORM public.gbp_vault_forget(v_row.access_token_encrypted);
  IF p_refresh_token IS NOT NULL THEN
    PERFORM public.gbp_vault_forget(v_row.refresh_token_encrypted);
  END IF;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.gsc_clear_credentials(p_source_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.connected_sources
  SET status = 'disconnected',
      last_error = NULL,
      metadata = COALESCE(metadata, '{}'::jsonb) - 'oauth_state_hash' - 'oauth_state',
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_source_id AND source_type = 'search_console';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.gsc_credential_invariant_violations()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT count(*)::integer
  FROM public.connected_sources cs
  WHERE cs.source_type = 'search_console'
    AND (
      cs.status IS NULL OR cs.status NOT IN ('disconnected', 'connecting', 'connected', 'error')
      OR (cs.status = 'disconnected' AND (cs.access_token_encrypted IS NOT NULL OR cs.refresh_token_encrypted IS NOT NULL))
      OR (cs.status IN ('disconnected', 'connecting') AND (cs.verified_at IS NOT NULL OR cs.verified_profile IS NOT NULL))
      OR (cs.status = 'connected' AND (cs.refresh_token_encrypted IS NULL OR cs.external_account_id IS NULL))
      OR (cs.verified_at IS NOT NULL AND cs.refresh_token_encrypted IS NULL)
      OR (cs.status = 'connected' AND NOT EXISTS (
            SELECT 1 FROM public.gsc_properties p
            WHERE p.source_id = cs.id AND p.is_selected AND p.site_url = cs.external_account_id))
      OR (cs.access_token_encrypted IS NOT NULL AND cs.access_token_encrypted !~ '^vault:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
      OR (cs.refresh_token_encrypted IS NOT NULL AND cs.refresh_token_encrypted !~ '^vault:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
      OR (cs.access_token_encrypted ~ '^vault:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND NOT EXISTS (
            SELECT 1 FROM vault.secrets s WHERE s.id = substring(cs.access_token_encrypted FROM 7)::uuid))
      OR (cs.refresh_token_encrypted ~ '^vault:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND NOT EXISTS (
            SELECT 1 FROM vault.secrets s WHERE s.id = substring(cs.refresh_token_encrypted FROM 7)::uuid))
    );
$$;

REVOKE ALL ON FUNCTION public.gsc_store_credentials(uuid, uuid, uuid, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gsc_read_credentials(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gsc_refresh_credentials(uuid, text, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gsc_clear_credentials(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gsc_credential_invariant_violations() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gsc_store_credentials(uuid, uuid, uuid, text, text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.gsc_read_credentials(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.gsc_refresh_credentials(uuid, text, text, text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.gsc_clear_credentials(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.gsc_credential_invariant_violations() TO service_role;
