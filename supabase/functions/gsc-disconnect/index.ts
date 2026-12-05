import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { createHandler } from "./handler.ts";
import { supabaseGscDeps } from "../gscSupabase.ts";

const supabaseAdmin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const { getUserId, getOwnBusinessId, findSource } = supabaseGscDeps(supabaseAdmin);

Deno.serve(createHandler({
  getUserId,
  getOwnBusinessId,
  findSource,
  async clearCredentials(sourceId) {
    const { data, error } = await supabaseAdmin.rpc("gsc_clear_credentials", { p_source_id: sourceId });
    if (error) throw new Error("credential clear failed");
    return data === true;
  },
  async readClearedState(sourceId) {
    const { data, error } = await supabaseAdmin
      .from("connected_sources")
      .select("status, access_token_encrypted, refresh_token_encrypted")
      .eq("id", sourceId)
      .eq("source_type", "search_console")
      .maybeSingle();
    if (error) throw new Error("source check failed");
    if (!data) return null;
    const { count, error: countError } = await supabaseAdmin
      .from("gsc_properties")
      .select("id", { count: "exact", head: true })
      .eq("source_id", sourceId);
    if (countError || typeof count !== "number") throw new Error("property check failed");
    return {
      disconnected: data.status === "disconnected",
      tokensCleared: data.access_token_encrypted === null && data.refresh_token_encrypted === null,
      propertiesRemaining: count,
    };
  },
  async recordDisconnect(userId, sourceId) {
    const { error } = await supabaseAdmin.from("source_sync_events").insert({
      user_id: userId,
      source_id: sourceId,
      source_type: "search_console",
      event_type: "source_disconnected",
      message: "Fuente desconectada",
    });
    return !error;
  },
}));
