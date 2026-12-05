import {
  type GscDeps, type Site, corsHeaders, failure, failureResponse, isStorableSiteUrl, json, listAccessibleSites, resolveContext,
} from "../gscProperties.ts";

export type SyncResult = "SYNCED" | "INCOMPLETE" | "INVALID_INPUT" | "NOT_READY";
export type SelectResult = "SELECTED" | "INVALID_INPUT" | "NOT_FOUND" | "NOT_READY" | "PROPERTY_NOT_ELIGIBLE";

export type SelectDeps = GscDeps & {
  syncProperties(sourceId: string, sites: Site[]): Promise<SyncResult>;
  findPropertyId(sourceId: string, siteUrl: string): Promise<string | null>;
  selectProperty(sourceId: string, userId: string, businessId: string, propertyId: string): Promise<SelectResult>;
};

export function createHandler(deps: SelectDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });
    if (req.method !== "POST") return failure("METHOD_NOT_ALLOWED", 405);
    try {
      const { userId, businessId, source, body } = await resolveContext(deps, req);
      // Exact Google identifier: no trimming or case folding, so only a byte-identical id can match.
      const requested = body.siteUrl;
      if (!isStorableSiteUrl(requested)) return failure("INVALID_PROPERTY", 400);

      const sites = await listAccessibleSites(deps, source.id);
      const site = sites.find((s) => s.siteUrl === requested);
      if (!site) return failure("PROPERTY_NOT_ACCESSIBLE", 403);
      if (!site.usable) return failure("PROPERTY_NOT_ELIGIBLE", 403);

      const synced = await deps.syncProperties(source.id, sites);
      if (synced === "NOT_READY") return failure("NOT_READY", 409);
      if (synced !== "SYNCED") return failure("INTERNAL_ERROR", 500);

      const propertyId = await deps.findPropertyId(source.id, site.siteUrl);
      if (!propertyId) return failure("INTERNAL_ERROR", 500);

      const selected = await deps.selectProperty(source.id, userId, businessId, propertyId);
      if (selected === "NOT_READY" || selected === "NOT_FOUND") return failure("NOT_READY", 409);
      if (selected === "PROPERTY_NOT_ELIGIBLE") return failure("PROPERTY_NOT_ELIGIBLE", 403);
      if (selected !== "SELECTED") return failure("INTERNAL_ERROR", 500);

      return json({
        status: "selected",
        property: { siteUrl: site.siteUrl, type: site.type, permissionLevel: site.permissionLevel },
        changed: source.selectedSiteUrl !== null && source.selectedSiteUrl !== site.siteUrl,
      });
    } catch (e) {
      return failureResponse("gsc-select-property", e);
    }
  };
}
