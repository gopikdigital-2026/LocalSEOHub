import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { type BeginResult, type FinishResult, createHandler } from "./handler.ts";
import { supabaseGscDeps } from "../gscSupabase.ts";

const supabaseAdmin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const BEGIN_RESULTS: BeginResult[] = ["STARTED", "INVALID_INPUT", "NOT_READY", "ALREADY_RUNNING"];
const FINISH_RESULTS: FinishResult[] = [
  "SUCCEEDED", "NO_DATA", "RECORDED_FAILURE", "INVALID_INPUT", "INVALID_PAYLOAD", "NOT_FOUND", "SUPERSEDED",
];

Deno.serve(createHandler({
  ...supabaseGscDeps(supabaseAdmin),
  async beginRun(sourceId, rangeStart, rangeEnd) {
    const { data, error } = await supabaseAdmin.rpc("gsc_begin_sync_run", {
      p_source_id: sourceId,
      p_range_start: rangeStart,
      p_range_end: rangeEnd,
    });
    const row = Array.isArray(data) ? data[0] : data;
    if (error || !row || !BEGIN_RESULTS.includes(row.result)) throw new Error("sync start failed");
    return { result: row.result, runId: typeof row.run_id === "string" ? row.run_id : null };
  },
  async runInfo(runId) {
    const { data, error } = await supabaseAdmin
      .from("gsc_sync_runs")
      .select("property_id, status, error_code")
      .eq("id", runId)
      .maybeSingle();
    if (error) throw new Error("sync run lookup failed");
    if (!data || typeof data.property_id !== "string") return null;
    const { data: prop, error: propError } = await supabaseAdmin
      .from("gsc_properties")
      .select("site_url")
      .eq("id", data.property_id)
      .maybeSingle();
    if (propError) throw new Error("property lookup failed");
    if (!prop || typeof prop.site_url !== "string") return null;
    return {
      siteUrl: prop.site_url,
      status: String(data.status),
      errorCode: typeof data.error_code === "string" ? data.error_code : null,
    };
  },
  async finishRun(runId, outcome, errorCode, daily, top) {
    const { data, error } = await supabaseAdmin.rpc("gsc_finish_sync_run", {
      p_run_id: runId,
      p_outcome: outcome,
      p_error_code: errorCode,
      p_daily: daily,
      p_top: top,
    });
    if (error || !FINISH_RESULTS.includes(data)) throw new Error("sync finish failed");
    return data;
  },
}));
