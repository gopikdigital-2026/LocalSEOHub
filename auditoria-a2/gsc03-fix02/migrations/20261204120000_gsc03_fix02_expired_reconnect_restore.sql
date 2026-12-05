/*
# GSC-03-FIX02 — An expired reconnection no longer disconnects a working Search Console connection

Prepared for review only. NOT applied to production. Apply only after explicit authorization.
Requires GSC-02 migrations 1-3 (including the FIX05 guards). Replaces one function only.

## Plain-English summary
When a user reconnects Search Console, the start step keeps the working connection aside in
`metadata.previous_connection` (GSC-03-FIX01). If the Google round-trip took longer than 15 minutes,
`gsc_store_credentials` used to mark the row `disconnected`, which made the existing triggers forget
the stored tokens and delete the property list. Now, in that one case, the function puts the previous
connection back instead: same tokens, same selected property, same status and verified badge.

## Modified function
1. `gsc_store_credentials(uuid, uuid, uuid, text, text, text, timestamptz)` — only the EXPIRED branch.
   - Restores when ALL hold: `previous_connection.status` is `connected` or `error`; the row still has a
     refresh token; a property is still selected (`external_account_id` matches an `is_selected` row
     in `gsc_properties`). Values are copied exactly as the Edge Function `failureUpdate` does it:
     status, last_error, verified_at (only if a valid past ISO timestamp), verified_profile (only with
     verified_at and when it is a JSON object). Metadata drops the attempt hashes, claim and saved copy
     and records phase `restored`, `reconnect_failed_at`, `reconnect_error = 'ATTEMPT_EXPIRED'`.
   - Otherwise (first attempt, or anything incoherent) the previous behaviour is unchanged: row
     `disconnected`, `last_error = 'OAUTH_EXPIRED'`, phase `failed`.
   - Return value is still `EXPIRED`; no new tokens are written in either branch.

## Unchanged
- State validation (exact hash, same user and business, 15 minutes), single use, Vault handling of the
  success path, all other functions, triggers, grants and RLS. GBP, Meta and Stripe are not touched.

## Security
- Same SECURITY DEFINER, `SET search_path = ''`, EXECUTE for service_role only (re-asserted below).
- The restored values come only from the row itself, written by the server at start; nothing from the
  browser is trusted. The row stays scoped to its own user and business.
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
  v_prev jsonb;
  v_verified timestamptz;
  v_profile jsonb;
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
    v_prev := v_row.metadata -> 'previous_connection';
    IF pg_catalog.jsonb_typeof(v_prev) = 'object'
       AND v_prev ->> 'status' IN ('connected', 'error')
       AND pg_catalog.jsonb_typeof(v_prev -> 'last_error') IN ('string', 'null')
       AND v_row.refresh_token_encrypted IS NOT NULL
       AND v_row.external_account_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.gsc_properties p
                   WHERE p.source_id = v_row.id AND p.is_selected AND p.site_url = v_row.external_account_id) THEN
      IF v_prev ->> 'verified_at' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$' THEN
        v_verified := (v_prev ->> 'verified_at')::timestamptz;
        IF v_verified > v_now THEN
          v_verified := NULL;
        END IF;
      END IF;
      IF v_verified IS NOT NULL AND pg_catalog.jsonb_typeof(v_prev -> 'verified_profile') = 'object' THEN
        v_profile := v_prev -> 'verified_profile';
      END IF;

      UPDATE public.connected_sources
      SET status = v_prev ->> 'status',
          last_error = v_prev ->> 'last_error',
          verified_at = v_verified,
          verified_profile = v_profile,
          metadata = (COALESCE(metadata, '{}'::jsonb) - 'oauth_state_hash' - 'oauth_state'
                      - 'oauth_binding_hash' - 'oauth_claimed_at' - 'previous_connection')
                     || pg_catalog.jsonb_build_object('phase', 'restored', 'reconnect_failed_at', v_now,
                                                      'reconnect_error', 'ATTEMPT_EXPIRED'),
          updated_at = v_now
      WHERE id = p_source_id;
      RETURN 'EXPIRED';
    END IF;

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
