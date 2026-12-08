# Project memory

## Product intent & audience

- LocalSEOHub.io — SaaS for local SEO management targeting small/medium businesses and the agencies managing them.
- Integrations: Google Business Profile (production, verified), Google Reviews (tied to GBP), Site Analysis, Google Search Console, Facebook/Instagram (frozen, read-only), manual entry. Google Analytics out of scope.
- "Reality engine" frontend groups sources, recommendations (Hoy / Tu Semana) and reports. Multi-tenant intended; pilot goal: 20 real businesses. Stripe subscriptions, 9,99 €/mes; expired trial → read-only mode with blocking notice.
- Audit chain: F2-FIX01 (GO, phase 2/5 closed), F3-01 (GO condicionado), F3-02-FIX01 (payment-page fix in code, not deployed), F4-GBP-01 (GO condicionado), **F3-FINAL-01 (GO condicionado)**.

## Brand personality & voice

- Spanish-language product and user-facing artifacts.
- Audit-style reports with explicit verdicts (GO / GO condicionado / NO-GO), plain language for non-technical owners. Never claim production verification when only simulated/automated tests exist.

## Visual design & UX direction

- Vite + React + JSX + Tailwind CSS; Lucide React icons. No additional UI/theme/icon packages; production-quality, non-cookie-cutter UI.
- `/fuentes`: integration status cards with connection state, verification, last sync; sources without flow shown as "próximamente". GSC OAuth returns to `/oauth/search-console/callback`, safe status only.
- Expired trial: Hoy/Tu Semana read-only + blocking notice; `PremiumRequiredError` translated into that notice.
- Onboarding (`/empezar`) resumes at first incomplete step; finish → Hoy. Reviews page (`/herramientas/resenas`) has no cached results — every visit queries the server; its «Volver a conectar» button only navigates to Fuentes, and an already-connected GBP card offers no re-authorize action (known UX gap).

## Decisions, constraints & rationale

- Stack: Node.js/Vite/React frontend; Supabase backend (RLS, Edge Functions, Vault, migrations). Google Cloud project: `localseohub-500916`.
- Frozen modules — do not modify without authorization: Facebook, Instagram, Tu Semana, Hoy, Stripe, Authentication, database/migrations, production config, GBP, GSC. GSC-02 migrations/RPCs installed in production; do not re-run.
- GSC security design: Vault credentials, hashed single-use 15-min `state`, `webmasters.readonly` + offline, token exchange only in Edge Functions. GSC-07/FIX01: single combined rule in shared engine, 3-action limit, stable IDs, 28-day cooldown; `no_data`: no GSC actions, no invented metrics; >14-day stale data suppresses GSC actions.
- F2 engine fix: source-state check before closing GBP/web actions; manual completions can't be overwritten; weekly progress is a percentage; auto-discards produce no progress/events.
- Security posture: server-side price (9,99 €), webhook signature + idempotency, premium access computed in DB, server-enforced AI limits; old AI/payment functions retired in code. Accepted advisories: leaked-password protection off; public forms accept any submissions.
- Workflow norm: implement/test in Bolt code only; never deploy, migrate, or touch production secrets without explicit authorization. Focused tests only; fingerprint re-pins with RE-PIN annotations. Phase-closure criterion: no known critical defects in integrated journey.
- Migration-history gap: FIX03B and GSC-02 migrations NOT registered in `supabase/migrations/` (no entry after 1 Nov). The 7 flagged GBP functions have no unpublished changes (match `gbp-sync-deploy` snapshot of 29 Nov); deploy marker stale.
- **F4-GBP-01:** GBP OAuth grant died at exactly 7 days (consistent with Google OAuth app in "Testing" mode — unconfirmed); DB still says "connected", no source-state update on renewal failure; reconnection impossible from UI. GSC (same OAuth app, connected 6 Dec 08:51) predicted to fail ~13 Dec 08:51 if app is in testing mode. Proposed fixes (NOT applied, awaiting authorization): A1 — publish OAuth consent screen; A2 — user reconnects GBP in Fuentes; B (frozen GBP module) — mark `GBP_AUTH_EXPIRED` on renewal failure + optional direct reconnect UI. Deploying B would also publish the 7 flagged GBP functions (verified harmless).
- **F3-FINAL-01 (billing/Stripe audit, read-only): GO CONDICIONADO.** Both real accounts verified in sync with Stripe: Gopik Digital active 6 Dec (one failed charge attempt, retried successfully 49 s later), mjpmontes1969 paid 8 Dec then cancelled immediately same day from Stripe Dashboard (lost Premium despite paying through 8 Jan — user action, not a defect; refund is a commercial decision). Price `price_1UEzgR…` = configured app price; 9,99 € confirmed. 38 webhook events: 20 processed, 18 ignored (other products), zero errors/retries/duplicates; signature verified in production; status always re-fetched from Stripe (no Premium from unverified payload); out-of-order events discarded. Premium computed server-side; billing portal enforces auth, server-side customer lookup, https return to `/facturacion`. Isolation and trial controls PASS. Local tests: 117 files / 3,648 cases passed; build OK.
- F3-FINAL-01 pending conditions (not defects): portal configuration in Stripe unverifiable (cancel/payment-method/invoices toggles); deployed payment-function version contradicts local notes re: F3-02-FIX01 — cannot confirm which is live (both real charges used the correct price, so non-blocking).

## Open questions & assumptions

- Pending user authorization: A1 (publish OAuth consent screen), A2 (real GBP reconnect), P1 (one real GSC reconnect to verify OAuth callback); decide fate of F3-02-FIX01 (leave documented vs authorize deploy, which would also publish the 7 GBP functions); register FIX03B + GSC-02 in migration history.
- F3-FINAL-01 follow-ups: verify Stripe portal config (cancel at period end, update payment method, view invoices); optionally have Gopik open "Gestionar suscripción" once to confirm portal round-trip.
- App-testing-mode root cause unconfirmed — verify via Google Cloud console or the GSC ~13 Dec failure prediction.
- Verify in production that deployed legacy payment/AI functions are the retired versions; resolve the Bolt deploy-marker vs notes contradiction.
- F3-01-FIX01 risk: if real session restoration fails, `/empezar` stays in "Cargando..." (fix would touch frozen authentication).
- Pending production validations: GBP syncing/disconnected states, failed web analysis, trial expiry mid-session, GSC disconnect/reconnect on a real account.
- Pilot-stage validations (need real Google metrics): charts, recommendations, thresholds, obsolete-action discard, real Google errors, GSC-07 end-to-end. Only `no_data` path tested live.
- Use an active-subscription account for end-to-end recommendation persistence testing.
- Assumption: single business per user in OAuth/sync flow — verify before multi-business rollout.
- Multi-tenant isolation validated by audit only; no live penetration testing.
- Prior F2 leftovers: D6 (concurrent syncs delay new actions), confirmation published frontend uses new GSC disconnect button, legitimacy of the one production GBP "horario" completion.