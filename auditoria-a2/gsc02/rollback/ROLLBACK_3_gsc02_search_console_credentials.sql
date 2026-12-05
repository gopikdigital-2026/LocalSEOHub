-- Rollback of GSC-02 migration 3. Apply rollbacks in reverse order: 3, 2, 1.
-- Removes only the Search Console credential functions. GBP functions are untouched.
DROP FUNCTION IF EXISTS public.gsc_credential_invariant_violations();
DROP FUNCTION IF EXISTS public.gsc_clear_credentials(uuid);
DROP FUNCTION IF EXISTS public.gsc_refresh_credentials(uuid, text, text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.gsc_read_credentials(uuid);
DROP FUNCTION IF EXISTS public.gsc_store_credentials(uuid, uuid, uuid, text, text, text, timestamptz);
