import { ActiveBusinessError, BUSINESS_SELECTION_REQUIRED, parseRequestedBusinessId } from "../activeBusiness.ts";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

export const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

export const GSC_CALLBACK_PATH = "/oauth/search-console/callback";

export interface PreviousConnection {
  status: "connected" | "error";
  last_error: string | null;
  verified_at: string | null;
  verified_profile: Record<string, unknown> | null;
}

export interface ExistingSource {
  status: string;
  hasRefreshToken: boolean;
  lastError: string | null;
  verifiedAt: string | null;
  verifiedProfile: unknown;
  metadata: Record<string, unknown>;
}

export interface AttemptStart {
  userId: string;
  businessId: string;
  stateHash: string;
  bindingHash: string;
  startedAt: string;
  previous: PreviousConnection | null;
}

// The redirect must land on the app's own callback page, never on an arbitrary host.
export function isValidRedirectUri(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.pathname === GSC_CALLBACK_PATH && !u.search && !u.hash;
  } catch {
    return false;
  }
}

function isPreviousConnection(v: unknown): v is PreviousConnection {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return (p.status === "connected" || p.status === "error")
    && (p.last_error === null || typeof p.last_error === "string")
    && (p.verified_at === null || typeof p.verified_at === "string")
    && (p.verified_profile === null || (typeof p.verified_profile === "object" && !Array.isArray(p.verified_profile)));
}

// A working connection (or one already saved by an unfinished reconnection) is kept aside so a
// cancelled or failed reconnection can put it back instead of wiping it.
export function previousConnectionOf(existing: ExistingSource | null): PreviousConnection | null {
  if (!existing || !existing.hasRefreshToken) return null;
  if (existing.status === "connected" || existing.status === "error") {
    const profile = existing.verifiedProfile;
    return {
      status: existing.status,
      last_error: existing.lastError,
      verified_at: existing.verifiedAt,
      verified_profile: profile && typeof profile === "object" && !Array.isArray(profile)
        ? profile as Record<string, unknown>
        : null,
    };
  }
  if (existing.status === "connecting" && isPreviousConnection(existing.metadata.previous_connection)) {
    return existing.metadata.previous_connection;
  }
  return null;
}

export interface StartDeps {
  getUserId(jwt: string): Promise<string | null>;
  // Active business per the shared contract: null when the user has none, ActiveBusinessError when
  // the choice is ambiguous or not owned; throws on lookup failure.
  getOwnBusinessId(userId: string, requestedBusinessId: string | null): Promise<string | null>;
  readExisting(userId: string, businessId: string): Promise<ExistingSource | null>;
  beginAttempt(attempt: AttemptStart): Promise<boolean>;
  env(name: string): string | undefined;
  randomState?: () => string;
  randomBinding?: () => string;
  now?: () => Date;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function randomHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Only hashes are persisted. Tokens and the selected property are not listed, so an upsert over a
// previous connection leaves them in place until the new authorisation succeeds or fails.
export function attemptRow(a: AttemptStart) {
  return {
    user_id: a.userId,
    business_id: a.businessId,
    source_type: "search_console",
    status: "connecting",
    last_error: null,
    metadata: {
      phase: "authorizing",
      oauth_state_hash: a.stateHash,
      oauth_binding_hash: a.bindingHash,
      oauth_started_at: a.startedAt,
      ...(a.previous ? { previous_connection: a.previous } : {}),
    },
    updated_at: a.startedAt,
  };
}

export function createHandler(deps: StartDeps) {
  const randomState = deps.randomState ?? randomHex;
  const randomBinding = deps.randomBinding ?? randomHex;
  const now = deps.now ?? (() => new Date());

  return async function handle(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });
    if (req.method !== "POST") return json({ code: "METHOD_NOT_ALLOWED", error: "Metodo no permitido" }, 405);

    try {
      const clientId = deps.env("GOOGLE_CLIENT_ID");
      const redirectUri = deps.env("GSC_GOOGLE_REDIRECT_URI");
      if (!clientId || !isValidRedirectUri(redirectUri)) {
        return json({
          code: "NOT_CONFIGURED",
          error: "La conexion con Google Search Console esta pendiente de configuracion.",
        }, 503);
      }

      const authHeader = req.headers.get("Authorization");
      const jwt = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : "";
      const userId = jwt ? await deps.getUserId(jwt) : null;
      if (!userId) return json({ code: "NOT_AUTHENTICATED", error: "Sesion no valida" }, 401);

      let rawBusinessId: unknown = null;
      try {
        rawBusinessId = (await req.json())?.businessId ?? null;
      } catch {
        rawBusinessId = null;
      }
      const requested = parseRequestedBusinessId(rawBusinessId);
      if (!requested.ok) return json({ code: "FORBIDDEN", error: "Negocio no valido" }, 403);
      const requestedBusinessId = requested.businessId;

      let businessId: string | null;
      try {
        businessId = await deps.getOwnBusinessId(userId, requestedBusinessId);
      } catch (e) {
        if (!(e instanceof ActiveBusinessError)) throw e;
        if (e.kind === "forbidden") return json({ code: "FORBIDDEN", error: "Negocio no valido" }, 403);
        return json({
          code: BUSINESS_SELECTION_REQUIRED,
          error: "Tienes varios negocios. Indica que negocio quieres conectar.",
        }, 409);
      }
      if (!businessId) {
        return json({ code: "NO_BUSINESS", error: "No se encontro tu negocio. Completa la configuracion inicial." }, 400);
      }
      if (requestedBusinessId !== null && requestedBusinessId !== businessId) {
        return json({ code: "FORBIDDEN", error: "Negocio no valido" }, 403);
      }

      const existing = await deps.readExisting(userId, businessId);
      const state = randomState();
      const binding = randomBinding();
      const started = await deps.beginAttempt({
        userId,
        businessId,
        stateHash: await sha256Hex(state),
        bindingHash: await sha256Hex(binding),
        startedAt: now().toISOString(),
        previous: previousConnectionOf(existing),
      });
      if (!started) {
        console.error("[gsc-oauth-start] attempt write failed");
        return json({ code: "INTERNAL_ERROR", error: "No se pudo iniciar la conexion. Vuelve a intentarlo." }, 500);
      }

      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: GSC_SCOPE,
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
        state,
      });
      // `binding` stays in the tab that started the attempt; completing it requires that key plus the same session.
      return json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`, binding });
    } catch {
      console.error("[gsc-oauth-start] unhandled error");
      return json({ code: "INTERNAL_ERROR", error: "Error interno al iniciar la conexion" }, 500);
    }
  };
}
