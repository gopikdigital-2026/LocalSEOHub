# Project memory

## Product intent & audience

- LocalSEOHub.io — SaaS for local SEO management targeting small/medium businesses and the agencies managing them.
- Integrations: Google Business Profile (production, reconnected 8 Dec 20:25 after the F4-GBP-01 expiry; sync verified), Google Reviews (tied to GBP), Site Analysis, Google Search Console (connected, renewing normally), Facebook/Instagram (frozen, read-only), manual entry. Google Analytics out of scope.
- Multi-tenant intended; pilot goal: 20 real businesses. Stripe subscriptions, 9,99 €/mes, 7-day trial; expired trial → read-only mode with blocking notice.
- Audit chain: F2-FIX01, F3-01, F3-02-FIX01 (payment-page fix in code, not deployed), F4-GBP-01, F3-FINAL-01, **F4-01 (GO condicionado, read-only full production audit)**.

## Brand personality & voice

- Spanish-language product and user-facing artifacts.
- Audit-style reports with explicit verdicts (GO / GO condicionado / NO-GO), plain language for non-technical owners. Never claim production verification when only simulated/automated tests exist. Distinguish PASS / FAIL / NO VERIFICABLE / NO APLICA; never classify an observability limitation as a demonstrated defect.

## Visual design & UX direction

- Vite + React + JSX + Tailwind CSS; Lucide React icons. No additional UI/theme/icon packages; production-quality, non-cookie-cutter UI.
- `/fuentes`: integration status cards with connection state, verification, last sync; sources without flow shown as "próximamente". GSC OAuth returns to `/oauth/search-console/callback`, safe status only.
- Expired trial: Hoy/Tu Semana read-only + blocking notice; `PremiumRequiredError` translated into that notice.
- Onboarding (`/empezar`) resumes at first incomplete step; finish → Hoy. Reviews page has no cached results — every visit queries the server; its «Volver a conectar» button only navigates to Fuentes, and an already-connected GBP card offers no re-authorize action (known UX gap).

## Decisions, constraints & rationale

- Stack: Node.js/Vite/React frontend; Supabase backend (RLS, Edge Functions, Vault, migrations). Google Cloud project: `localseohub-500916`.
- Frozen modules — do not modify without authorization: Facebook, Instagram, Tu Semana, Hoy, Stripe, Authentication, database/migrations, production config, GBP, GSC. GSC-02 migrations/RPCs installed in production; do not re-run. Do not publish the 7 flagged GBP functions (verified identical to deployed snapshot 29 Nov).
- GSC security design: Vault credentials, hashed single-use 15-min `state`, `webmasters.readonly` + offline, token exchange only in Edge Functions. GSC-07/FIX01: single combined rule, 3-action limit, stable IDs, 28-day cooldown; `no_data` suppresses GSC actions; >14-day stale data suppresses too.
- F2 engine fix: source-state check before closing GBP/web actions; manual completions can't be overwritten; auto-discards produce no progress/events.
- Security posture (F4-01 re-verified): server-side price, webhook signature + idempotency, Premium computed in DB, AI functions require session + Premium + hourly limits + consumption reservation; 18 retired legacy functions return "retirada" and touch nothing sensitive. Accepted advisories: leaked-password protection off; public forms accept any submissions. No secrets in client bundle. Meta real publishing requires server switches that are off; duplicate-post protection in place.
- Capacity (F4-01): DB 28/500 MB, storage 12 MB/1 GB, no scheduled jobs — sufficient for the 20-business pilot on Supabase Free.
- Workflow norm: implement/test in Bolt code only; never deploy, migrate, or touch production secrets without explicit authorization. Read-only audits are the default for production checks. Phase-closure criterion: no known critical defects in integrated journey.
- **F4-01 verdict: GO CONDICIONADO.** 0 critical / 1 major / 1 minor. Conditions before pilot: (1) publish Google OAuth consent screen (A1 — user action, no code), then reconnect GBP + GSC once; (2) verify Stripe portal config. Local tests: 117 files / 3,648 cases passed; build OK.
- F4-01 defects: C1 MAJOR — GBP source still shows "verified" after Google rejects token renewal (F4-GBP-01, fix B awaiting authorization); C2 MINOR — D6 concurrent-sync recommendation delay.
- Migration-history gap: FIX03B and GSC-02 not registered in `supabase/migrations/`. Deploy marker stale.

## Open questions & assumptions

- Pending user authorization/decision: A1 (publish OAuth consent screen — required), fix B for GBP expiry, F3-02-FIX01 fate (deploy would also publish the 7 GBP functions), register FIX03B + GSC-02 in migration history.
- Root cause of 7-day OAuth expiry (app "Testing" mode) unconfirmed — check Google Cloud console or watch GSC around 13 Dec 08:51.
- Stripe portal toggles (cancel, payment method, invoices) unverifiable from code; optionally have a real subscriber open "Gestionar suscripción" to confirm round-trip.
- Manual checks needed: password-recovery email delivery, mobile experience, backup/instance-pause limits on Supabase Free.
- Verify in production that legacy payment/AI functions are the retired versions; resolve deploy-marker vs notes contradiction.
- F3-01-FIX01 risk: if real session restoration fails, `/empezar` stays in "Cargando..." (fix touches frozen authentication).
- Pending production validations: GBP syncing/disconnected states, failed web analysis, trial expiry mid-session, GSC disconnect/reconnect on a real account.
- Pilot-stage validations (need real Google metrics): charts, recommendations, thresholds, obsolete-action discard, real Google errors, GSC-07 end-to-end. Only `no_data` path tested live.
- Use an active-subscription account for end-to-end recommendation persistence testing.
- Assumption: single business per user in OAuth/sync flow — verify before multi-business rollout. Multi-tenant isolation validated by audit only.
- F2 leftover: legitimacy of the one production GBP "horario" completion.