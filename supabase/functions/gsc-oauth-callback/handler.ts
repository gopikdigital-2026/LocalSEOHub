export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

export interface Attempt {
  sourceId: string;
  userId: string;
  businessId: string;
  stateHash: string;
  bindingHash: string | null;
  startedAt: string | null;
  metadata: Record<string, unknown>;
}

export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}

export type StoreResult = "COMPLETED" | "EXPIRED" | "SUPERSEDED" | "INVALID_INPUT";

export interface CallbackDeps {
  env(name: string): string | undefined;
  getUserId(jwt: string): Promise<string | null>;
  // The search_console row still 'connecting' with this exact state hash, or null.
  lookupAttempt(stateHash: string): Promise<Attempt | null>;
  // Marks the attempt as taken by this request; false when another request already took it.
  claimAttempt(attempt: Attempt, claimedAt: string): Promise<boolean>;
  // Ends this exact attempt: restores the previous connection if one was saved, else disconnects.
  failAttempt(attempt: Attempt, code: string, failedAt: string): Promise<boolean>;
  ownsBusiness(userId: string, businessId: string): Promise<boolean>;
  storeCredentials(attempt: Attempt, state: string, tokens: StoredTokens): Promise<StoreResult>;
  fetch: typeof fetch;
  now?: () => Date;
}

export const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
export const ATTEMPT_TTL_MS = 15 * 60 * 1000;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_CODE_LENGTH = 2048;
// The database refuses expiries beyond 24 h; Google issues ~1 h tokens, so clamping only refreshes earlier.
const MAX_EXPIRES_IN_S = 3600;

export function classifyGoogleAuthError(error: string): string {
  switch (error) {
    case "access_denied": return "GOOGLE_CONSENT_DENIED";
    case "redirect_uri_mismatch": return "GOOGLE_REDIRECT_URI_MISMATCH";
    case "invalid_client":
    case "unauthorized_client": return "GOOGLE_CLIENT_CONFIGURATION_FAILURE";
    case "invalid_scope": return "GOOGLE_SCOPE_REJECTED";
    default: return "GOOGLE_AUTHORIZATION_ERROR";
  }
}

export function classifyTokenExchangeError(error: unknown): string {
  switch (error) {
    case "redirect_uri_mismatch": return "GOOGLE_REDIRECT_URI_MISMATCH";
    case "invalid_client":
    case "unauthorized_client": return "GOOGLE_CLIENT_CONFIGURATION_FAILURE";
    case "invalid_grant": return "OAUTH_CODE_INVALID";
    default: return "CODE_EXCHANGE_FAILED";
  }
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function readErrorField(res: Response): Promise<unknown> {
  try {
    const body = await res.json();
    return body && typeof body === "object" ? (body as { error?: unknown }).error : null;
  } catch {
    return null;
  }
}

function isExpired(startedAt: string | null, now: Date): boolean {
  const started = startedAt ? Date.parse(startedAt) : NaN;
  return !Number.isFinite(started) || started > now.getTime() || now.getTime() - started > ATTEMPT_TTL_MS;
}

function savedPreviousConnection(metadata: Record<string, unknown>) {
  const p = metadata.previous_connection;
  if (!p || typeof p !== "object") return null;
  const prev = p as Record<string, unknown>;
  if (prev.status !== "connected" && prev.status !== "error") return null;
  const profile = prev.verified_profile;
  return {
    status: prev.status,
    last_error: typeof prev.last_error === "string" ? prev.last_error : null,
    verified_at: typeof prev.verified_at === "string" ? prev.verified_at : null,
    verified_profile: profile && typeof profile === "object" && !Array.isArray(profile) ? profile : null,
  };
}

// Row values that close a failed attempt. Tokens and property are never listed: on a reconnection
// they still belong to the previous connection, which is restored; otherwise the row is disconnected
// and the existing disconnect triggers forget the Vault secrets.
export function failureUpdate(attempt: Attempt, code: string, failedAt: string): Record<string, unknown> {
  const {
    oauth_state_hash: _h, oauth_binding_hash: _b, oauth_claimed_at: _c, previous_connection: _p, ...rest
  } = attempt.metadata;
  const previous = savedPreviousConnection(attempt.metadata);
  if (previous) {
    return {
      status: previous.status,
      last_error: previous.last_error,
      verified_at: previous.verified_at,
      verified_profile: previous.verified_at ? previous.verified_profile : null,
      metadata: { ...rest, phase: "restored", reconnect_failed_at: failedAt, reconnect_error: code },
      updated_at: failedAt,
    };
  }
  return {
    status: "disconnected",
    last_error: code,
    metadata: { ...rest, phase: "failed", failed_at: failedAt },
    updated_at: failedAt,
  };
}

const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);

// Google returns to the app's own page; that page forwards code/state here with the user's session
// and the per-tab binding key, so a link completed in someone else's browser can never attach.
export function createHandler(deps: CallbackDeps) {
  const now = deps.now ?? (() => new Date());

  return async function handle(req: Request): Promise<Response> {
    const json = (body: Record<string, unknown>, status: number) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    const fail = (code: string, status = 400) => {
      console.warn("[gsc-oauth-callback] attempt ended:", code);
      return json({ code }, status);
    };

    if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });
    if (req.method !== "POST") return fail("INVALID_REQUEST", 405);

    let attempt: Attempt | null = null;

    async function terminate(code: string): Promise<Response> {
      if (attempt) {
        try {
          const ok = await deps.failAttempt(attempt, code, now().toISOString());
          if (!ok) console.error("[gsc-oauth-callback] attempt termination not applied");
        } catch {
          console.error("[gsc-oauth-callback] attempt termination failed");
        }
      }
      return fail(code);
    }

    try {
      const authHeader = req.headers.get("Authorization");
      const jwt = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : "";
      const userId = jwt ? await deps.getUserId(jwt) : null;
      if (!userId) return fail("NOT_AUTHENTICATED", 401);

      let body: Record<string, unknown> = {};
      try {
        const parsed = await req.json();
        if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
      } catch {
        return fail("INVALID_REQUEST");
      }
      const state = str(body.state);
      const code = str(body.code);
      const googleError = str(body.error);
      const binding = str(body.binding);

      if (!state) return fail(googleError ? classifyGoogleAuthError(googleError) : "MISSING_STATE");
      if (!HEX64.test(state)) return fail("ATTEMPT_NOT_FOUND");
      if (code && code.length > MAX_CODE_LENGTH) return fail("INVALID_REQUEST");

      let found: Attempt | null;
      try {
        found = await deps.lookupAttempt(await sha256Hex(state));
      } catch {
        return fail("ATTEMPT_LOOKUP_FAILED", 500);
      }
      if (!found) return fail(googleError ? classifyGoogleAuthError(googleError) : "ATTEMPT_NOT_FOUND");

      // Wrong account or wrong browser tab: refuse without touching the legitimate owner's attempt.
      if (found.userId !== userId) return fail("BINDING_MISMATCH", 403);
      if (!binding || !HEX64.test(binding) || !found.bindingHash
          || !constantTimeEqual(await sha256Hex(binding), found.bindingHash)) {
        return fail("BINDING_MISMATCH", 403);
      }

      let claimed = false;
      try {
        claimed = await deps.claimAttempt(found, now().toISOString());
      } catch {
        return fail("ATTEMPT_LOOKUP_FAILED", 500);
      }
      if (!claimed) return fail("ATTEMPT_NOT_FOUND");
      attempt = found;

      if (isExpired(attempt.startedAt, now())) return terminate("ATTEMPT_EXPIRED");
      if (googleError) return terminate(classifyGoogleAuthError(googleError));
      if (!code) return terminate("MISSING_CODE");

      const clientId = deps.env("GOOGLE_CLIENT_ID");
      const clientSecret = deps.env("GOOGLE_CLIENT_SECRET");
      const redirectUri = deps.env("GSC_GOOGLE_REDIRECT_URI");
      if (!clientId || !clientSecret || !redirectUri) return terminate("NOT_CONFIGURED");

      let owns = false;
      try {
        owns = await deps.ownsBusiness(userId, attempt.businessId);
      } catch {
        return terminate("BUSINESS_LOOKUP_FAILED");
      }
      if (!owns) return terminate("BUSINESS_NOT_FOUND");

      let tokenResponse: Response;
      try {
        tokenResponse = await deps.fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: redirectUri,
            grant_type: "authorization_code",
          }),
        });
      } catch {
        return terminate("CODE_EXCHANGE_FAILED");
      }
      if (!tokenResponse.ok) {
        console.error("[gsc-oauth-callback] token exchange status:", tokenResponse.status);
        return terminate(classifyTokenExchangeError(await readErrorField(tokenResponse)));
      }

      const tokens = await tokenResponse.json().catch(() => null);
      if (typeof tokens?.access_token !== "string" || !tokens.access_token) return terminate("CODE_EXCHANGE_FAILED");
      if (typeof tokens?.refresh_token !== "string" || !tokens.refresh_token) return terminate("MISSING_REFRESH_TOKEN");
      // With granular consent the user can untick the Search Console permission.
      const granted = typeof tokens.scope === "string" ? tokens.scope.split(" ") : [];
      if (!granted.includes(GSC_SCOPE)) return terminate("GSC_SCOPE_NOT_GRANTED");
      const expiresIn = Math.min(Number(tokens.expires_in) > 0 ? Number(tokens.expires_in) : MAX_EXPIRES_IN_S, MAX_EXPIRES_IN_S);

      let stored: StoreResult;
      try {
        stored = await deps.storeCredentials(attempt, state, {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt: new Date(now().getTime() + expiresIn * 1000).toISOString(),
        });
      } catch {
        return terminate("CREDENTIAL_STORE_FAILED");
      }
      if (stored === "COMPLETED") return json({ status: "authorized" }, 200);
      if (stored === "EXPIRED") return fail("ATTEMPT_EXPIRED");
      if (stored === "SUPERSEDED") return fail("ATTEMPT_NOT_FOUND");
      return terminate("CREDENTIAL_STORE_FAILED");
    } catch {
      console.error("[gsc-oauth-callback] unhandled error");
      return terminate("INTERNAL_ERROR");
    }
  };
}
