import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { createHandler, type SelectResult, type SyncResult } from "./handler.ts";
import { supabaseGscDeps } from "../gscSupabase.ts";

const supabaseAdmin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const SYNC_RESULTS: SyncResult[] = ["SYNCED", "INCOMPLETE", "INVALID_INPUT", "NOT_READY"];
const SELECT_RESULTS: SelectResult[] = ["SELECTED", "INVALID_INPUT", "NOT_FOUND", "NOT_READY", "PROPERTY_NOT_ELIGIBLE"];

Deno.serve(createHandler({
  ...supabaseGscDeps(supabaseAdmin),
  async syncProperties(sourceId, sites) {
    const { data, error } = await supabaseAdmin.rpc("gsc_sync_properties", {
      p_source_id: sourceId,
      p_sites: { complete: true, sites: sites.map((s) => ({ siteUrl: s.siteUrl, permissionLevel: s.permissionLevel })) },
    });
    if (error || !SYNC_RESULTS.includes(data)) throw new Error("property sync failed");
    return data;
  },
  async findPropertyId(sourceId, siteUrl) {
    const { data, error } = await supabaseAdmin
      .from("gsc_properties")
      .select("id")
      .eq("source_id", sourceId)
      .eq("site_url", siteUrl)
      .maybeSingle();
    if (error) throw new Error("property lookup failed");
    return data && typeof data.id === "string" ? data.id : null;
  },
  async selectProperty(sourceId, userId, businessId, propertyId) {
    const { data, error } = await supabaseAdmin.rpc("gsc_select_property", {
      p_source_id: sourceId,
      p_user_id: userId,
      p_business_id: businessId,
      p_property_id: propertyId,
    });
    if (error || !SELECT_RESULTS.includes(data)) throw new Error("property selection failed");
    return data;
  },
}));
