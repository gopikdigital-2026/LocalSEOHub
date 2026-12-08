# Project memory

## Product intent & audience

- LocalSEOHub.io — SaaS for local SEO management targeting small/medium businesses and the agencies managing them.
- Integrations: Google Business Profile (production, verified), Google Reviews (tied to GBP), Site Analysis, Google Search Console, Facebook/Instagram (frozen, read-only), manual entry. Google Analytics out of scope.
- "Reality engine" frontend groups sources, recommendations (Hoy / Tu Semana) and reports. Multi-tenant intended; pilot goal: 20 real businesses. Stripe subscriptions, 9,99 €/mes; expired trial → read-only mode with blocking notice.
- F3-01 (commercial-journey audit): GO condicionado; D1, D3, D4 fixed in code, not deployed (F3-01-FIX01). F3-02-FIX01 (payment page) fixed in code, not deployed. F2-FIX01 (GBP deploy-blocker audit): GO — phase 2/5 closed.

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
- Security posture verified in F3-01: server-side price (9,99 €), webhook signature + idempotency, premium access computed in DB, server-enforced AI limits. Old AI/payment functions retired in code; 14 legacy AI functions removed. Accepted advisories: leaked-password protection off; public forms accept any submissions.
- Workflow norm: implement/test in Bolt code only; never deploy, migrate, or touch production secrets without explicit authorization. Focused tests only; fingerprint re-pins with RE-PIN annotations (chain reaction: a3741/a3743). Latest suite: 116/116 files, 3628/3628 cases; build OK; lint clean. Phase-closure criterion: no known critical defects in integrated journey.
- **F2-FIX01:** the 7 flagged GBP functions have NO new unpublished changes — local code matches the GBP-02-FIX03B "gbp-sync-deploy" snapshot (29 Nov, same fingerprints); deploy marker is stale. FIX03B DB changes (5 new credential functions, legacy save disabled) are live; old code would fail token refresh with 42501. FIX03B and GSC-02 migrations are NOT registered in `supabase/migrations/` history (no entry after 1 Nov). Decision: keep production as-is; do NOT discard local GBP differences.
- **F4-GBP-01 (GBP connection / AI Reviews diagnosis, read-only): GO CONDICIONADO.** Root cause: GBP OAuth grant died exactly at 7 days (refresh stored 29 Nov 20:10, last successful renewal 6 Dec 18:30, expired 19:30, never renewed) — consistent with Google OAuth app in "Testing" mode; not demonstrated (no Google Cloud console access). DB still says "connected"; no source-state update on renewal failure, and reconnection is impossible from UI («Volver a conectar» only links to Fuentes; connected GBP card has no re-auth). No new Google sign-in recorded since 29 Nov. GSC (same OAuth app, connected 6 Dec 08:51) still works — predictive check: it should fail ~13 Dec 08:51 if app is in testing mode.
- Proposed fixes (NOT applied, awaiting authorization): A1 — publish OAuth consent screen to production in Google Cloud; A2 — disconnect/reconnect GBP in Fuentes (user action). B (code, frozen GBP module): `gbp-reviews/handler.ts`/`index.ts` should mark connection with `GBP_AUTH_EXPIRED` on renewal failure; optional `ReviewsPage.tsx` + `SourceCard.tsx` for direct reconnect. Deploying B would also publish the 7 flagged GBP functions — verified harmless (same code as prod).

## Open questions & assumptions

- Pending user authorization: publish OAuth consent screen (A1); one real GBP reconnect (A2); one real test Google connection (P1) to verify new OAuth callback in production; registering FIX03B + GSC-02 migrations in migration history.
- App-testing-mode root cause unconfirmed — verify via Google Cloud console or the GSC ~13 Dec failure prediction.
- Real end-to-end payment untested. Verify in production that deployed legacy payment/AI functions are the retired versions.
- F3-01-FIX01 risk: if real session restoration fails, `/empezar` stays in "Cargando..." (fix would touch frozen authentication).
- Pending production validations: GBP syncing/disconnected states, failed web analysis, trial expiry mid-session, GSC disconnect/reconnect on a real account.
- Pilot-stage validations (need real Google metrics): charts, recommendations, thresholds, obsolete-action discard, real Google errors, GSC-07 end-to-end. Only `no_data` path tested live.
- Use an active-subscription account for end-to-end recommendation persistence testing.
- Assumption: single business per user in OAuth/sync flow — verify before multi-business rollout.
- Multi-tenant isolation validated by audit only; no live penetration testing.
- Prior F2 leftovers: D6 (concurrent syncs delay new actions), confirmation published frontend uses new GSC disconnect button, legitimacy of the one production GBP "horario" completion.