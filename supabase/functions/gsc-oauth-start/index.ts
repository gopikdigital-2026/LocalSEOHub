import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { attemptRow, createHandler } from "./handler.ts";
import {
  OWNED_BUSINESS_LOOKUP_LIMIT, businessIdOrThrow, ownedBusinessIds, resolveActiveBusiness,
} from "../activeBusiness.ts";

const supabaseAdmin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const handle = createHandler({
  async getUserId(jwt) {
    const { data, error } = await supabaseAdmin.auth.getUser(jwt);
    return error || !data.user ? null : data.user.id;
  },
  async getOwnBusinessId(userId, requestedBusinessId) {
    const { data, error } = await supabaseAdmin
      .from("businesses")
      .select("id")
      .eq("user_id", userId)
      .limit(OWNED_BUSINESS_LOOKUP_LIMIT);
    if (error) throw new Error("business lookup failed");
    return businessIdOrThrow(resolveActiveBusiness(ownedBusinessIds(data), requestedBusinessId));
  },
  async readExisting(userId, businessId) {
    const { data, error } = await supabaseAdmin
      .from("connected_sources")
      .select("status, refresh_token_encrypted, last_error, verified_at, verified_profile, metadata")
      .eq("user_id", userId)
      .eq("business_id", businessId)
      .eq("source_type", "search_console")
      .maybeSingle();
    if (error) throw new Error("source lookup failed");
    if (!data) return null;
    return {
      status: String(data.status),
      hasRefreshToken: typeof data.refresh_token_encrypted === "string" && data.refresh_token_encrypted.length > 0,
      lastError: typeof data.last_error === "string" ? data.last_error : null,
      verifiedAt: typeof data.verified_at === "string" ? data.verified_at : null,
      verifiedProfile: data.verified_profile,
      metadata: data.metadata && typeof data.metadata === "object" ? data.metadata as Record<string, unknown> : {},
    };
  },
  async beginAttempt(attempt) {
    const { error } = await supabaseAdmin
      .from("connected_sources")
      .upsert(attemptRow(attempt), { onConflict: "user_id,business_id,source_type" });
    if (error) console.error("[gsc-oauth-start] upsert failed:", error.code ?? "unknown");
    return !error;
  },
  env: (name) => Deno.env.get(name),
});

Deno.serve(handle);
