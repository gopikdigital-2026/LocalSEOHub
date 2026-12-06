# Project memory

## Product intent & audience

- LocalSEOHub.io — SaaS for local SEO management targeting small/medium businesses and the agencies managing them.
- Integrations: Google Business Profile (production, verified: 1 connected, 2 disconnected, no leftover credentials), Google Reviews (tied to GBP connection), Site Analysis (1 connected in production), Google Search Console (connection + sync working in production; only `no_data` case tested live), Facebook, Instagram (frozen, read-only, own social analysis screen, no commercial publishing), manual entry (business data + FAQs feed the engine). Google Analytics explicitly out of scope.
- "Reality engine" frontend groups sources, recommendations (Hoy / Tu Semana) and reports. Multi-tenant (multiple businesses per user intended); pilot goal: 20 real businesses. Subscriptions via Stripe; expired trial → read-only mode with blocking notice.
- F2-CIERRE-01 (phase 2/5 close validation) completed: verdict **GO condicionado** — no security or cross-tenant issues; closure blocked by defect D3.

## Brand personality & voice

- Spanish-language product and user-facing artifacts (UI copy, reports, commit/audit narratives).
- Communication style: structured audit-style reports with explicit verdicts (GO / GO condicionado / NO-GO), numbered deliverable sections, plain language for non-technical small-business owners. Never claim production verification when only simulated/automated tests exist.

## Visual design & UX direction

- Vite + React + JSX + Tailwind CSS; Lucide React for icons. No additional UI/theme/icon packages; production-quality, non-cookie-cutter UI expected by default.
- `/fuentes` (Sources) page: integration status cards with connection state, verification, last sync, active source count; sources without flow shown as "próximamente". All five states (conectada, desconectada, sin datos, error, sincronizando) render correctly. GSC card has Conectar button, "Autorizada" (pending property selection) state, and a Desconectar button.
- GSC OAuth returns to `/oauth/search-console/callback`; app strips `code`/`state` then POSTs to `gsc-oauth-callback`; page shows safe status only.
- Expired trial: Hoy shows read-only mode + blocking notice; mid-session expiry currently shows a generic error instead (defect D5).

## Decisions, constraints & rationale

- Stack: Node.js/Vite/React frontend; Supabase backend (RLS, Edge Functions, Vault, migrations). Google Cloud project: `localseohub-500916`.
- Frozen modules — do not modify without authorization: Facebook, Instagram, Tu Semana, Hoy, Stripe, Authentication, database/migrations, production config, GBP, GSC OAuth (GSC-03), GSC sync (GSC-05), GSC stats display (GSC-06). GSC-02 migrations/RPCs installed in production; do not re-run.
- GSC security design: credentials via `gsc_store_credentials` + Vault; hashed single-use 15-min `state`, `webmasters.readonly` + offline access, token exchange only in Edge Functions, browser-tab binding via `sessionStorage`; redirect URI is the app page (`GSC_GOOGLE_REDIRECT_URI`).
- GSC-07: single combined GSC rule in shared engine (`gsc_findings` in `src/features/actions/gscRules.ts`); 3-action Hoy limit, stable IDs, one open action per rule, 28-day cooldown. Rule B never names a page (no query↔page relation stored).
- GSC-07-FIX01 (deployed): `planSync()` in `src/features/actions/engine.ts` auto-closes GSC actions losing data justification as DISMISSED with `auto_closed: 'no_longer_applies'`; not counted as completed-by-data, weekly progress, or task-done events.
- `no_data` handling: no GSC actions, no invented metrics, not a business error; stale data (>14 days), newer `no_data`, or no selected property suppress GSC actions.
- **GSC disconnect (former D1) fixed and server-side disconnect function is now active in production**; pending confirmation that the published frontend actually uses the new button.
- **D3 (high, blocks phase-2 closure):** when GBP is syncing/erroring, or disconnects, its recommendations close as "resolved with data" — same for web analysis if a new analysis fails. Inflates Tu Semana progress; real recommendation won't reappear for 14 days. Proposed minimal fix (needs authorization; touches frozen shared engine): treat GBP/web like GSC — keep open while syncing/error, discard without counting as completed on disconnect. Focused tests only, no re-audit.
- Minor defects: D5 (generic message on mid-session trial expiry → should show blocking notice), D6 (concurrent syncs delay new actions to next cycle). D2 (organizational): GSC migrations not in migration history — project duplication wouldn't rebuild GSC.
- One production GBP action ("horario", 29 Nov) closed as "resolved with data" — legitimacy unknown.
- Known accepted security advisories (by design, no action): leaked-password protection off; public analytics/beta-access forms accept any submissions; account/billing functions callable by any authenticated user.
- Workflow norm: implement and test in Bolt code only; never deploy Edge Functions, run migrations, or modify production secrets without explicit authorization. Focused tests only; file-fingerprint test failures on edited files get re-pinned with "GSC-xx RE-PIN" annotations. Current state: full suite 113/113 files, production build passes. Synthetic data only in isolated tests, never in production.
- Phase-2 closure criterion: no known critical defects in integrated journey; pending items clearly documented. Avoid endless audit cycles.

## Open questions & assumptions

- Pending authorization: apply D3+D5 fix (frozen shared engine, focused tests, no migration); confirm published web uses the new GSC disconnect.
- Phase-2 close criteria: D3 corrected and verified; GSC disconnect/reconnect tested on a real account. D2 and Google-metric-dependent validations deferred to pilot/phase 3/5.
- Pending pilot validations once real Google metrics exist: real metrics/charts, recommendations, threshold behavior, obsolete-action discard, real Google errors, GSC-07 end-to-end. Only `no_data` path tested in production — do not conflate simulated/automated with real.
- Use an account with active subscription for end-to-end recommendation persistence testing (expired-trial DB fails closed).
- Assumption: single business per user in current OAuth/sync flow — verify before multi-business rollout.
- Multi-tenant isolation validated by audit (RLS policies, privilege boundaries, server-side state protection, Vault-only credentials, concurrency-safe); live browser-based penetration testing not performed.