# Project memory

## Product intent & audience

- LocalSEOHub.io — SaaS for local SEO management targeting small/medium businesses and the agencies managing them.
- Integrations: Google Business Profile (production), Google Search Console (deployed through GSC-06, tested in production with `localseohub.io`, currently with no stats available), Facebook, Instagram. "Reality engine" frontend groups sources, recommendations (Hoy / Tu Semana) and reports.
- Multi-tenant product intended to support multiple businesses per user; pilot goal: 20 real businesses. Subscriptions via Stripe.
- GSC-07 done (not deployed): GSC stats feed the recommendations engine (rule `gsc_findings` in `src/features/actions/gscRules.ts`) for Hoy and Tu Semana via the shared action list.
- GSC-08 audit completed: verdict **GO condicionado**. No security or data-integrity failures found. Full journey validated except disconnect (defect D1) and everything requiring real Google metrics (pending for pilot).

## Brand personality & voice

- Spanish-language product and user-facing artifacts (UI copy, reports, commit/audit narratives).
- Communication style: structured, audit-style reports with explicit verdicts (GO / GO condicionado / NO-GO) and numbered deliverable sections; plain language understandable to non-technical small-business owners.

## Visual design & UX direction

- Vite + React + JSX + Tailwind CSS; Lucide React for icons. No additional UI/theme/icon packages.
- Production-quality, non-cookie-cutter UI expected by default.
- `/fuentes` (Sources) page shows integration status cards: connection state, verification, last sync, active source count; sources without flow appear as "próximamente". GSC card has Conectar button and "Autorizada" (pending property selection) state; has a Desconectar button (currently non-functional, see defect D1).
- GSC OAuth returns to frontend route `/oauth/search-console/callback`; app strips `code`/`state` from URL then POSTs to `gsc-oauth-callback`; page shows safe status only.

## Decisions, constraints & rationale

- Stack: Node.js/Vite/React frontend; Supabase backend (RLS, Edge Functions, Vault, migrations). Google Cloud project: `localseohub-500916`.
- Frozen modules — do not modify without authorization: Facebook, Instagram, Tu Semana, Hoy, Stripe, Authentication, database/migrations, production config, GBP, GSC OAuth (GSC-03), GSC sync (GSC-05), GSC stats display (GSC-06).
- GSC-02 migrations/RPCs installed in production; do not re-run. Credentials via `gsc_store_credentials` + Vault; OAuth uses hashed single-use 15-min `state`, `webmasters.readonly` + offline access, token exchange only in Edge Functions, browser-tab binding via `sessionStorage` key; redirect URI is the app page (`GSC_GOOGLE_REDIRECT_URI`).
- GSC-07 design: single combined GSC rule in shared engine; reuses priorities, 3-action Hoy limit, states, dedup, persistence. Conservative thresholds (28-day period, property ≥100 impressions; page rule: ≥200 impressions, avg position ≤10, CTR <2%; query rule B: ≥100 impressions, position 3–15; D: general action from 3+ B-type queries). Stable IDs per page/query + one open action per rule + 28-day cooldown prevent duplicates.
- GSC-07-FIX01 (done, not deployed): `planSync()` in `src/features/actions/engine.ts` auto-closes GSC actions losing data justification as DISMISSED with `auto_closed: 'no_longer_applies'`; don't count as completed-by-data, weekly progress, or task-done events. One GSC-07 test updated accordingly.
- `no_data` handling: no GSC actions, no invented metrics, not treated as business error; stale data (>14 days), newer `no_data`, or no selected property suppress GSC actions.
- Rule B never names a page (no query↔page relation stored); text says so explicitly.
- Workflow norm: implement and test in Bolt code only; never deploy Edge Functions, run migrations, or modify production secrets without explicit authorization. Focused tests only; file-fingerprint test failures on edited files get re-pinned with "GSC-xx RE-PIN" annotations. Current state: full suite 112/112 files, GSC focused tests 168/168, production build passes.
- GSC-08 audit findings (code untouched):
  - **D1 (important, not security): GSC disconnect button is broken.** Browser tries to log a "source disconnected" event that the server rightly rejects (history is server-write-only); error is swallowed and disconnect aborts silently. Even bypassing that step, deleting the connection from the browser may leave tokens in Vault (nothing clears them). Fix C1: server-side disconnect Edge Function reusing the existing credential-deletion function; button calls it; no migration needed; requires authorization to implement and deploy; file fingerprints will need re-pinning.
  - **D2 (organizational): GSC tables/functions exist in production but migrations aren't in the migration history** — project duplication wouldn't rebuild GSC.
  - Expired free trial (Gopik Digital test account): DB requires active subscription to create/update actions; fail-closed, so no security risk, but end-to-end recommendation persistence can't be tested on this account — defer to phase 3/5. Do not modify Stripe/subscriptions.
  - Multi-user security verified: owner+business RLS checks on GSC tables (browser read-only), privileged functions not browser-callable, connection/sync state server-protected, tokens only in Vault.

## Open questions & assumptions

- Pending authorization: publish the web (GSC-07, GSC-07-FIX01 undeployed) and implement/deploy fix C1 (server-side GSC disconnect).
- GSC-08 close criteria: apply and verify C1 (disconnect + reconnect on real account); no other critical defects known.
- Pending pilot validations once Google provides real metrics: real metrics/charts, real recommendations, threshold behavior, obsolete-action discard, real Google errors, GSC-07 end-to-end. Only `no_data` path tested in production; all metric/recommendation validations so far are simulated/automated — do not conflate.
- Use an account with active subscription for end-to-end recommendation testing.
- Assumption: single business per user in current OAuth/sync flow — verify before multi-business rollout.
- Multi-tenant isolation (RLS, Edge Function authz) validated by audit (RLS policies, privilege boundaries); live browser-based penetration testing not performed (environment lacks browser testing).