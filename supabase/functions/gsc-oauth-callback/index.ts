import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { createHandler, failureUpdate, type Attempt, type StoreResult } from "./handler.ts";

const supabaseAdmin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const STORE_RESULTS: StoreResult[] = ["COMPLETED", "EXPIRED", "SUPERSEDED", "INVALID_INPUT"];

// Every write is conditional on the row still being this exact attempt.
function updateSameAttempt(attempt: Attempt, values: Record<string, unknown>) {
  return supabaseAdmin
    .from("connected_sources")
    .update(values)
    .eq("id", attempt.sourceId)
    .eq("source_type", "search_console")
    .eq("status", "connecting")
    .eq("metadata->>oauth_state_hash", attempt.stateHash);
}

const handle = createHandler({
  env: (name) => Deno.env.get(name),
  async getUserId(jwt) {
    const { data, error } = await supabaseAdmin.auth.getUser(jwt);
    return error || !data.user ? null : data.user.id;
  },
  async lookupAttempt(stateHash) {
    const { data, error } = await supabaseAdmin
      .from("connected_sources")
      .select("id, user_id, business_id, metadata")
      .eq("source_type", "search_console")
      .eq("status", "connecting")
      .eq("metadata->>oauth_state_hash", stateHash)
      .maybeSingle();
    if (error) throw new Error("lookup failed");
    if (!data) return null;
    const metadata = data.metadata && typeof data.metadata === "object" ? data.metadata as Record<string, unknown> : {};
    if (typeof data.id !== "string" || typeof data.user_id !== "string" || typeof data.business_id !== "string") {
      throw new Error("lookup failed");
    }
    return {
      sourceId: data.id,
      userId: data.user_id,
      businessId: data.business_id,
      stateHash,
      bindingHash: typeof metadata.oauth_binding_hash === "string" ? metadata.oauth_binding_hash : null,
      startedAt: typeof metadata.oauth_started_at === "string" ? metadata.oauth_started_at : null,
      metadata,
    };
  },
  async claimAttempt(attempt, claimedAt) {
    const { data, error } = await updateSameAttempt(attempt, { metadata: { ...attempt.metadata, oauth_claimed_at: claimedAt } })
      .is("metadata->>oauth_claimed_at", null)
      .select("id");
    if (error) throw new Error("claim failed");
    return Array.isArray(data) && data.length === 1;
  },
  async failAttempt(attempt, code, failedAt) {
    const { data, error } = await updateSameAttempt(attempt, failureUpdate(attempt, code, failedAt)).select("id");
    if (error) console.error("[gsc-oauth-callback] close attempt failed:", error.code ?? "unknown");
    return !error && Array.isArray(data) && data.length === 1;
  },
  async ownsBusiness(userId, businessId) {
    const { data, error } = await supabaseAdmin
      .from("businesses")
      .select("id")
      .eq("id", businessId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw new Error("business lookup failed");
    return !!data;
  },
  async storeCredentials(attempt, state, tokens) {
    const { data, error } = await supabaseAdmin.rpc("gsc_store_credentials", {
      p_source_id: attempt.sourceId,
      p_user_id: attempt.userId,
      p_business_id: attempt.businessId,
      p_state: state,
      p_access_token: tokens.accessToken,
      p_refresh_token: tokens.refreshToken,
      p_expires_at: tokens.expiresAt,
    });
    if (error || !STORE_RESULTS.includes(data)) throw new Error("store failed");
    return data as StoreResult;
  },
  fetch: (input, init) => fetch(input, init),
});

Deno.serve(handle);
