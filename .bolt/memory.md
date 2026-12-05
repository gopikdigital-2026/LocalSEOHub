# Project memory

## Product intent & audience

- LocalSEOHub.io — SaaS for local SEO management targeting small/medium businesses and the agencies managing them.
- Integrations: Google Business Profile (production), Google Search Console (deployed through GSC-06, tested in production with `localseohub.io`, currently with no stats available), Facebook, Instagram. "Reality engine" frontend groups sources, recommendations (Hoy / Tu Semana) and reports.
- Multi-tenant product intended to support multiple businesses per user; pilot goal: 20 real businesses. Subscriptions via Stripe.
- GSC-07 done (not deployed): GSC stats feed the recommendations engine (rule `gsc_findings` in `src/features/actions/gscRules.ts`) for Hoy and Tu Semana via the shared action list. Full end-to-end journey test reserved for GSC-08.

## Brand personality & voice

- Spanish-language product and user-facing artifacts (UI copy, reports, commit/audit narratives).
- Communication style: structured, audit-style reports with explicit verdicts and numbered deliverable sections; plain language understandable to non-technical small-business owners.

## Visual design & UX direction

- Vite + React + JSX + Tailwind CSS; Lucide React for icons. No additional UI/theme/icon packages.
- Production-quality, non-cookie-cutter UI expected by default.
- `/fuentes` (Sources) page shows integration status cards: connection state, verification, last sync, active source count; sources without flow appear as "próximamente". GSC card has Conectar button and "Autorizada" (pending property selection) state.
- GSC OAuth returns to frontend route `/oauth/search-console/callback`; app strips `code`/`state` from URL then POSTs to `gsc-oauth-callback`; page shows safe status only.

## Decisions, constraints & rationale

- Stack: Node.js/Vite/React frontend; Supabase backend (RLS, Edge Functions, Vault, migrations). Google Cloud project: `localseohub-500916`.
- Frozen modules — do not modify without authorization: Facebook, Instagram, Tu Semana, Hoy, Stripe, Authentication, database/migrations, production config, GBP, GSC OAuth (GSC-03), GSC sync (GSC-05), GSC stats display (GSC-06).
- GSC-02 migrations/RPCs installed in production; do not re-run. Credentials via `gsc_store_credentials` + Vault; OAuth uses hashed single-use 15-min `state`, `webmasters.readonly` + offline access, token exchange only in Edge Functions, browser-tab binding via `sessionStorage` key; redirect URI is the app page (`GSC_GOOGLE_REDIRECT_URI`).
- GSC-07 design: single combined GSC rule added to shared engine; reuses priorities, 3-action Hoy limit, states, dedup, persistence. Conservative thresholds (28-day period, property needs ≥100 impressions; page rule: ≥200 impressions, avg position ≤10, CTR <2%; query rule B: ≥100 impressions, position 3–15; D: general action from 3+ B-type queries). Stable IDs per page/query + one open action per rule + 28-day cooldown prevent duplicates.
- GSC-07-FIX01 (done, not deployed): `planSync()` in `src/features/actions/engine.ts` now closes GSC actions that lose data justification as DISMISSED with `auto_closed: 'no_longer_applies'` (existing contract; no schema change, persistence layer untouched). These don't count as completed-by-data, weekly progress, or task-done events; user manual completion still counts; temporary GSC read failures keep actions open; regeneration stays dedup-free; other sources' auto-close behavior unchanged. One GSC-07 test updated to expect DISMISSED.
- `no_data` handling: no GSC actions, no invented metrics, not treated as business error; stale data (>14 days), newer `no_data`, or no selected property also suppress GSC actions; other sources unaffected.
- Rule B never names a page (no query↔page relation stored); text says so explicitly.
- Workflow norm: implement and test in Bolt code only; never deploy Edge Functions, run migrations, or modify production secrets without explicit authorization. Focused tests only; file-fingerprint test failures on edited files get re-pinned with "GSC-xx RE-PIN" annotations (existing fingerprints re-pinned in FIX01: a281, a273, a3767, a3741, a3743). Full suite 112/112 files, build passes.
- GBP review fetch failures may show "0 verified" without surfacing the error (known preexisting issue); preexisting TS/lint failures persist (build compiles).

## Open questions & assumptions

- Pending authorization to publish the web (GSC-07 and GSC-07-FIX01 both await deployment; no migrations, Edge Functions or secrets required).
- GSC-08 will cover full end-to-end journey testing.
- Assumption: single business per user in current OAuth/sync flow — verify before multi-business rollout.
- Multi-tenant isolation (RLS, Edge Function authz) still pending manual validation.