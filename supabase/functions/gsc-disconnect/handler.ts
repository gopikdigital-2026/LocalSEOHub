import { type GscDeps, GscFailure, corsHeaders, failure, failureResponse, json, resolveOwnerBusiness } from "../gscProperties.ts";

export type ClearedState = { disconnected: boolean; tokensCleared: boolean; propertiesRemaining: number };

export type DisconnectDeps = Pick<GscDeps, "getUserId" | "getOwnBusinessId" | "findSource"> & {
  // gsc_clear_credentials: its triggers forget the Vault secrets and purge properties, runs and metrics.
  clearCredentials(sourceId: string): Promise<boolean>;
  readClearedState(sourceId: string): Promise<ClearedState | null>;
  recordDisconnect(userId: string, sourceId: string): Promise<boolean>;
};

export function createHandler(deps: DisconnectDeps) {
  return async function handle(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });
    if (req.method !== "POST") return failure("METHOD_NOT_ALLOWED", 405);

    try {
      const { userId, businessId } = await resolveOwnerBusiness(deps, req);
      const source = await deps.findSource(userId, businessId);
      if (!source) return json({ status: "disconnected", alreadyDisconnected: true, eventRecorded: false });

      const alreadyDisconnected = source.status === "disconnected";
      if (!await deps.clearCredentials(source.id)) throw new GscFailure("DISCONNECT_FAILED", 500);

      const state = await deps.readClearedState(source.id);
      if (!state || !state.disconnected || !state.tokensCleared || state.propertiesRemaining !== 0) {
        throw new GscFailure("DISCONNECT_INCOMPLETE", 500);
      }

      // The credentials are already gone; a missing history entry must not report the disconnect as failed.
      let eventRecorded = false;
      if (!alreadyDisconnected) {
        eventRecorded = await deps.recordDisconnect(userId, source.id).catch(() => false);
        if (!eventRecorded) console.error("[gsc-disconnect] EVENT_NOT_RECORDED");
      }
      return json({ status: "disconnected", alreadyDisconnected, eventRecorded });
    } catch (e) {
      return failureResponse("gsc-disconnect", e);
    }
  };
}
