// Supabase adapter for the Search Console property functions; runs with the service role on the server only.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { OWNED_BUSINESS_LOOKUP_LIMIT, businessIdOrThrow, ownedBusinessIds, resolveActiveBusiness } from "./activeBusiness.ts";
import type { GscDeps } from "./gscProperties.ts";

export function supabaseGscDeps(admin: SupabaseClient): GscDeps {
  return {
    env: (name) => Deno.env.get(name),
    async getUserId(jwt) {
      const { data, error } = await admin.auth.getUser(jwt);
      return error || !data.user ? null : data.user.id;
    },
    async getOwnBusinessId(userId, requested) {
      const { data, error } = await admin
        .from("businesses")
        .select("id")
        .eq("user_id", userId)
        .limit(OWNED_BUSINESS_LOOKUP_LIMIT);
      if (error) throw new Error("business lookup failed");
      return businessIdOrThrow(resolveActiveBusiness(ownedBusinessIds(data), requested));
    },
    async findSource(userId, businessId) {
      const { data, error } = await admin
        .from("connected_sources")
        .select("id, status, external_account_id, metadata")
        .eq("user_id", userId)
        .eq("business_id", businessId)
        .eq("source_type", "search_console")
        .maybeSingle();
      if (error) throw new Error("source lookup failed");
      if (!data || typeof data.id !== "string") return null;
      const metadata = data.metadata && typeof data.metadata === "object" ? data.metadata as Record<string, unknown> : {};
      const status = String(data.status);
      return {
        id: data.id,
        status,
        phase: typeof metadata.phase === "string" ? metadata.phase : null,
        selectedSiteUrl: (status === "connected" || status === "error") && typeof data.external_account_id === "string"
          ? data.external_account_id
          : null,
      };
    },
    async readCredentials(sourceId) {
      const { data, error } = await admin.rpc("gsc_read_credentials", { p_source_id: sourceId });
      if (error) throw new Error("credential read failed");
      const row = Array.isArray(data) ? data[0] : data;
      if (!row || typeof row.refresh_token !== "string" || !row.refresh_token) return null;
      return {
        accessToken: typeof row.access_token === "string" && row.access_token ? row.access_token : null,
        refreshToken: row.refresh_token,
        expiresAt: typeof row.token_expires_at === "string" ? row.token_expires_at : null,
      };
    },
    async refreshCredentials(sourceId, expected, next) {
      const { data, error } = await admin.rpc("gsc_refresh_credentials", {
        p_source_id: sourceId,
        p_expected_access: expected.accessToken,
        p_expected_refresh: expected.refreshToken,
        p_access_token: next.accessToken,
        p_refresh_token: next.refreshToken,
        p_expires_at: next.expiresAt,
      });
      if (error) throw new Error("credential refresh failed");
      return data === true;
    },
    fetch: (input, init) => fetch(input, init),
  };
}
