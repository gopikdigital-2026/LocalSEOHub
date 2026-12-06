# Project memory

## Product intent & audience

- LocalSEOHub.io — SaaS for local SEO management targeting small/medium businesses and the agencies managing them.
- Integrations: Google Business Profile (production, verified: 1 connected, 2 disconnected, no leftover credentials), Google Reviews (tied to GBP connection), Site Analysis (1 connected in production), Google Search Console (connection + sync working in production; only `no_data` case tested live), Facebook, Instagram (frozen, read-only, own social analysis screen, no commercial publishing), manual entry (business data + FAQs feed the engine). Google Analytics explicitly out of scope.
- "Reality engine" frontend groups sources, recommendations (Hoy / Tu Semana) and reports. Multi-tenant (multiple businesses per user intended); pilot goal: 20 real businesses. Subscriptions via Stripe; expired trial → read-only mode with blocking notice.
- F2-CIERRE-01 verdict was GO condicionado (blocked by D3). **F2-CIERRE-FIX01 completed: verdict GO** — D3 and D5 fixed in code, nothing deployed; publishing requires authorization and would also ship GSC-07 and GSC-07-FIX01 (still pending).

## Brand personality & voice

- Spanish-language product and user-facing artifacts (UI copy, reports, commit/audit narratives).
- Communication style: structured audit-style reports with explicit verdicts (GO / GO condicionado / NO-GO), numbered deliverable sections, plain language for non-technical small-business owners. Never claim production verification when only simulated/automated tests exist.

## Visual design & UX direction

- Vite + React + JSX + Tailwind CSS; Lucide React for icons. No additional UI/theme/icon packages; production-quality, non-cookie-cutter UI expected by default.
- `/fuentes` (Sources) page: integration status cards with connection state, verification, last sync, active source count; sources without flow shown as "próximamente". All five states (conectada, desconectada, sin datos, error, sincronizando) render correctly. GSC card has Conectar button, "Autorizada" (pending property selection) state, and a Desconectar button.
- GSC OAuth returns to `/oauth/search-console/callback`; app strips `code`/`state` then POSTs to `gsc-oauth-callback`; page shows safe status only.
- Expired trial: Hoy and Tu Semana show read-only mode + blocking notice. After D5 fix: on sync/state-change failure the app re-checks subscription; if no premium access, generic errors are replaced by the existing expired-trial blocking message (state changes return `PremiumRequiredError`, which Hoy/Tu Semana translate to the existing notice).

## Decisions, constraints & rationale

- Stack: Node.js/Vite/React frontend; Supabase backend (RLS, Edge Functions, Vault, migrations). Google Cloud project: `localseohub-500916`.
- Frozen modules — do not modify without authorization: Facebook, Instagram, Tu Semana, Hoy, Stripe, Authentication, database/migrations, production config, GBP, GSC OAuth (GSC-03), GSC sync (GSC-05), GSC stats display (GSC-06). GSC-02 migrations/RPCs installed in production; do not re-run.
- GSC security design: credentials via `gsc_store_credentials` + Vault; hashed single-use 15-min `state`, `webmasters.readonly` + offline access, token exchange only in Edge Functions, browser-tab binding via `sessionStorage`; redirect URI is the app page (`GSC_GOOGLE_REDIRECT_URI`).
- GSC-07: single combined GSC rule in shared engine (`gsc_findings` in `src/features/actions/gscRules.ts`); 3-action Hoy limit, stable IDs, one open action per rule, 28-day cooldown. Rule B never names a page. GSC-07-FIX01 (deployed): `planSync()` auto-closes GSC actions losing data justification as DISMISSED with `auto_closed: 'no_longer_applies'`, not counted as completed-by-data, weekly progress, or task-done events.
- **D3 fixed (F2-CIERRE-FIX01, code-only, no migration):** in `src/features/actions/engine.ts`, before closing an open GBP (`gbp_*`) or web (`website_*`) action, engine checks source state: syncing/error/no-recent-data → action stays open untouched (no completion, no progress, no cooldown); disconnected/deleted → DISMISSED with `auto_closed` marker (no completion, no task events, no 30-day cooldown); recovered → re-evaluated (kept open if gap persists, completed by data if resolved, auto-discarded actions reappear once without cooldown). `connect_google_business_profile` and `fix_source_connection:*` also stay open while their source syncs. Manual completions can no longer be overwritten: saves only modify still-open actions, so transient errors can't clobber a legitimate manual completion.
- **D5 fixed:** in `src/features/actions/ActionsProvider.tsx` — on write failure the app re-checks subscription and shows the expired-trial blocking notice instead of a generic error. Stripe, subscriptions, permissions and trial periods untouched.
- GSC `no_data` handling unchanged: no GSC actions, no invented metrics; stale data (>14 days), newer `no_data`, or no selected property suppress GSC actions.
- Weekly progress is a percentage, not a counter. Auto-discards (case 3/7/12 verified): no progress, no completions-by-data, no weekly discards, no "resuelto" notice, no task events.
- Former D1 (GSC disconnect) fixed; server-side disconnect function active in production; pending confirmation that the published frontend actually uses the new button.
- D2 (organizational): GSC migrations not in migration history — project duplication wouldn't rebuild GSC. D6 (concurrent syncs delay new actions to next cycle) remains.
- One production GBP action ("horario", 29 Nov) closed as "resolved with data" — legitimacy unknown.
- Known accepted security advisories (by design, no action): leaked-password protection off; public analytics/beta-access forms accept any submissions; account/billing functions callable by any authenticated user.
- Workflow norm: implement and test in Bolt code only; never deploy Edge Functions, run migrations, or modify production secrets without explicit authorization. Focused tests only; file-fingerprint test failures on edited files get re-pinned with "GSC-xx / F2-CIERRE-FIX01 RE-PIN" annotations. Re-pinning chain-reaction: tests pinning test files (a3741/a3743) also need re-pinning. Current state: full suite 115/115 files, 3619/3619 cases, production build passes. Synthetic data only in isolated tests, never in production.
- Phase-closure criterion: no known critical defects in integrated journey; avoid endless audit cycles.

## Open questions & assumptions

- Pending authorization: deploy the web (would also publish GSC-07 and GSC-07-FIX01). No Edge Functions, migrations or SQL needed for F2-CIERRE-FIX01.
- Pending production validations: GBP syncing/disconnected states, failed web analysis, and trial expiry mid-session against real data.
- Phase-2/3 close criteria: GSC disconnect/reconnect tested on a real account; D2 and Google-metric-dependent validations deferred to pilot.
- Pending pilot validations once real Google metrics exist: real metrics/charts, recommendations, threshold behavior, obsolete-action discard, real Google errors, GSC-07 end-to-end. Only `no_data` path tested in production — do not conflate simulated/automated with real.
- Use an account with active subscription for end-to-end recommendation persistence testing (expired-trial DB fails closed).
- Assumption: single business per user in current OAuth/sync flow — verify before multi-business rollout.
- Multi-tenant isolation validated by audit (RLS policies, privilege boundaries, server-side state protection, Vault-only credentials, concurrency-safe); live browser-based penetration testing not performed.