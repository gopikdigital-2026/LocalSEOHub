import { type GscDeps, corsHeaders, failure, failureResponse, json, listAccessibleSites, resolveContext } from "../gscProperties.ts";

export function createHandler(deps: GscDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });
    if (req.method !== "POST") return failure("METHOD_NOT_ALLOWED", 405);
    try {
      const { source } = await resolveContext(deps, req);
      const sites = await listAccessibleSites(deps, source.id);
      return json({
        status: "ok",
        properties: sites.map((site) => ({ ...site, selected: site.siteUrl === source.selectedSiteUrl })),
        selectedSiteUrl: source.selectedSiteUrl,
      });
    } catch (e) {
      return failureResponse("gsc-list-properties", e);
    }
  };
}
