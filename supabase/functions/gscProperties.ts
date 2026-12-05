// Search Console contract shared by gsc-list-properties, gsc-select-property and gsc-sync.
// Pure module: no Deno or browser APIs. Tokens never leave this module in a response or a log line.
import { ActiveBusinessError, BUSINESS_SELECTION_REQUIRED, parseRequestedBusinessId } from "./activeBusiness.ts";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GSC_SITES_URL = "https://www.googleapis.com/webmasters/v3/sites";

const PERMISSION_LEVELS = ["siteOwner", "siteFullUser", "siteRestrictedUser", "siteUnverifiedUser"] as const;
export type PermissionLevel = typeof PERMISSION_LEVELS[number];

export type Site = {
  siteUrl: string;
  type: "domain" | "url_prefix";
  permissionLevel: PermissionLevel;
  usable: boolean;
};

export type Credentials = { accessToken: string | null; refreshToken: string; expiresAt: string | null };

export type SourceRow = { id: string; status: string; phase: string | null; selectedSiteUrl: string | null };

export type GscDeps = {
  env(name: string): string | undefined;
  getUserId(jwt: string): Promise<string | null>;
  getOwnBusinessId(userId: string, requested: string | null): Promise<string | null>;
  findSource(userId: string, businessId: string): Promise<SourceRow | null>;
  readCredentials(sourceId: string): Promise<Credentials | null>;
  refreshCredentials(
    sourceId: string,
    expected: { accessToken: string | null; refreshToken: string },
    next: { accessToken: string; refreshToken: string | null; expiresAt: string },
  ): Promise<boolean>;
  fetch: typeof fetch;
  now?: () => number;
};

export class GscFailure extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = "GscFailure";
  }
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export function failure(code: string, status: number): Response {
  return json({ status: "error", code }, status);
}

// Same rule as the gsc_properties.site_url CHECK constraint, so nothing reaches the database that it would reject.
const STORABLE_SITE_URL = /^(sc-domain:[A-Za-z0-9.-]+|https?:\/\/[^\s]+\/)$/;
const MAX_SITE_URL = 2048;
const MAX_SITES = 1000;

export function isStorableSiteUrl(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_SITE_URL && STORABLE_SITE_URL.test(value);
}

export function siteType(siteUrl: string): Site["type"] {
  return siteUrl.startsWith("sc-domain:") ? "domain" : "url_prefix";
}

/** Google's identifiers are kept byte-for-byte; entries the database could not store are dropped. */
export function parseSites(body: unknown): Site[] {
  if (!body || typeof body !== "object") throw new Error("malformed sites response");
  const entries = (body as { siteEntry?: unknown }).siteEntry;
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) throw new Error("malformed sites response");
  const seen = new Set<string>();
  const sites: Site[] = [];
  for (const e of entries) {
    if (sites.length >= MAX_SITES) break;
    if (!e || typeof e !== "object") continue;
    const { siteUrl, permissionLevel } = e as { siteUrl?: unknown; permissionLevel?: unknown };
    if (!isStorableSiteUrl(siteUrl) || seen.has(siteUrl)) continue;
    if (!PERMISSION_LEVELS.includes(permissionLevel as PermissionLevel)) continue;
    seen.add(siteUrl);
    const level = permissionLevel as PermissionLevel;
    sites.push({ siteUrl, type: siteType(siteUrl), permissionLevel: level, usable: level !== "siteUnverifiedUser" });
  }
  return sites.sort((a, b) =>
    Number(b.usable) - Number(a.usable)
    || (a.type === b.type ? 0 : a.type === "domain" ? -1 : 1)
    || (a.siteUrl < b.siteUrl ? -1 : a.siteUrl > b.siteUrl ? 1 : 0));
}

function isPropertyStage(source: SourceRow): boolean {
  return source.status === "connected" || source.status === "error"
    || (source.status === "connecting" && source.phase === "select_property");
}

export async function resolveContext(deps: GscDeps, req: Request) {
  if (!deps.env("GOOGLE_CLIENT_ID") || !deps.env("GOOGLE_CLIENT_SECRET")) throw new GscFailure("NOT_CONFIGURED", 503);
  const { userId, businessId, body } = await resolveOwnerBusiness(deps, req);
  const source = await deps.findSource(userId, businessId);
  if (!source || !isPropertyStage(source)) throw new GscFailure("NOT_READY", 409);
  return { userId, businessId, source, body };
}

// Session user plus the active business they own; the browser-supplied id is only a hint checked against ownership.
export async function resolveOwnerBusiness(deps: Pick<GscDeps, "getUserId" | "getOwnBusinessId">, req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  const jwt = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const userId = jwt ? await deps.getUserId(jwt) : null;
  if (!userId) throw new GscFailure("NOT_AUTHENTICATED", 401);

  let body: Record<string, unknown> = {};
  try {
    const parsed = await req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch { /* an empty body means no explicit business */ }

  const requested = parseRequestedBusinessId(body.businessId);
  if (!requested.ok) throw new GscFailure("FORBIDDEN", 403);
  let businessId: string | null;
  try {
    businessId = await deps.getOwnBusinessId(userId, requested.businessId);
  } catch (e) {
    if (e instanceof ActiveBusinessError) {
      throw e.kind === "forbidden" ? new GscFailure("FORBIDDEN", 403) : new GscFailure(BUSINESS_SELECTION_REQUIRED, 409);
    }
    throw e;
  }
  if (!businessId) throw new GscFailure("NO_BUSINESS", 400);
  return { userId, businessId, body };
}

const EXPIRY_MARGIN_MS = 60_000;
const GOOGLE_TIMEOUT_MS = 15_000;

async function refreshAccess(deps: GscDeps, sourceId: string, current: Credentials): Promise<string> {
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: current.refreshToken,
    client_id: deps.env("GOOGLE_CLIENT_ID")!,
    client_secret: deps.env("GOOGLE_CLIENT_SECRET")!,
  });
  let res: Response;
  try {
    res = await deps.fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    });
  } catch {
    throw new GscFailure("GOOGLE_UNAVAILABLE", 502);
  }
  const payload = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (!res.ok) {
    if (payload?.error === "invalid_grant") throw new GscFailure("GSC_REAUTH_REQUIRED", 409);
    throw new GscFailure("GOOGLE_UNAVAILABLE", 502);
  }
  const accessToken = payload?.access_token;
  if (typeof accessToken !== "string" || !accessToken) throw new GscFailure("GOOGLE_UNAVAILABLE", 502);
  const rotated = typeof payload?.refresh_token === "string" && payload.refresh_token ? payload.refresh_token : null;
  const rawTtl = typeof payload?.expires_in === "number" ? payload.expires_in : 3600;
  const ttl = Math.min(3600, Math.max(120, rawTtl));
  const now = deps.now?.() ?? Date.now();
  const expiresAt = new Date(now + (ttl - 1) * 1000).toISOString();

  const won = await deps.refreshCredentials(
    sourceId,
    { accessToken: current.accessToken, refreshToken: current.refreshToken },
    { accessToken, refreshToken: rotated, expiresAt },
  );
  if (won) return accessToken;

  // Another request renewed first: use its token if it is still fresh, never overwrite it.
  const latest = await deps.readCredentials(sourceId);
  if (latest?.accessToken && latest.accessToken !== current.accessToken && !needsRefresh(latest, now)) {
    return latest.accessToken;
  }
  throw new GscFailure("CONCURRENT_UPDATE", 409);
}

function needsRefresh(c: Credentials, now: number): boolean {
  if (!c.accessToken || !c.expiresAt) return true;
  const exp = Date.parse(c.expiresAt);
  return !Number.isFinite(exp) || exp - now <= EXPIRY_MARGIN_MS;
}

export type GoogleRequest = { url: string; method: "GET" | "POST"; body?: unknown };
export type GoogleSession = { call(request: GoogleRequest): Promise<unknown> };

async function sendGoogle(deps: GscDeps, accessToken: string, request: GoogleRequest): Promise<Response> {
  try {
    return await deps.fetch(request.url, {
      method: request.method,
      headers: request.body === undefined
        ? { Authorization: `Bearer ${accessToken}` }
        : { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    });
  } catch {
    throw new GscFailure("GOOGLE_UNAVAILABLE", 502);
  }
}

/**
 * Read-only Google calls with the stored authorisation of a source: renews through the CAS when
 * the token is about to expire, and once more after a 401. Returns the parsed JSON body of a 2xx.
 */
export async function openGoogleSession(deps: GscDeps, sourceId: string): Promise<GoogleSession> {
  const creds = await deps.readCredentials(sourceId);
  if (!creds) throw new GscFailure("NOT_READY", 409);
  const now = deps.now?.() ?? Date.now();
  let accessToken = needsRefresh(creds, now) ? await refreshAccess(deps, sourceId, creds) : creds.accessToken!;
  let renewal: Promise<string> | null = null;

  return {
    async call(request) {
      const used = accessToken;
      let res = await sendGoogle(deps, used, request);
      if (res.status === 401) {
        // Parallel calls that hit a 401 with the same token share a single renewal.
        if (used === accessToken) {
          renewal ??= refreshAccess(deps, sourceId, { ...creds, accessToken: used }).then((t) => (accessToken = t));
          await renewal;
        }
        res = await sendGoogle(deps, accessToken, request);
        if (res.status === 401) throw new GscFailure("GSC_REAUTH_REQUIRED", 409);
      }
      if (res.status === 403) throw new GscFailure("GOOGLE_PERMISSION_DENIED", 403);
      if (res.status === 429) throw new GscFailure("GOOGLE_RATE_LIMITED", 429);
      if (!res.ok) throw new GscFailure("GOOGLE_UNAVAILABLE", 502);
      return await res.json().catch(() => null);
    },
  };
}

/** Live list of properties Google grants to the stored authorisation of this source. */
export async function listAccessibleSites(deps: GscDeps, sourceId: string): Promise<Site[]> {
  const session = await openGoogleSession(deps, sourceId);
  const body = await session.call({ url: GSC_SITES_URL, method: "GET" });
  try {
    return parseSites(body);
  } catch {
    throw new GscFailure("GOOGLE_UNAVAILABLE", 502);
  }
}

export function failureResponse(fn: string, e: unknown): Response {
  if (e instanceof GscFailure) {
    if (e.status >= 500) console.error(`[${fn}] ${e.code}`);
    return failure(e.code, e.status);
  }
  console.error(`[${fn}] INTERNAL_ERROR`);
  return failure("INTERNAL_ERROR", 500);
}
