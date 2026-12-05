-- Rollback of GSC-03-FIX02. Restores gsc_store_credentials exactly as shipped by GSC-02 migration 3
-- (an expired attempt always disconnects). Nothing else is changed.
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

REVOKE ALL ON FUNCTION public.gsc_store_credentials(uuid, uuid, uuid, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gsc_store_credentials(uuid, uuid, uuid, text, text, text, timestamptz) TO service_role;
