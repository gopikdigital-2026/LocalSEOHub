# Project memory

## Product intent & audience

- LocalSEOHub.io — SaaS for local SEO management targeting small/medium businesses and the agencies managing them.
- Integrations: Google Business Profile (production, verified), Google Reviews (tied to GBP), Site Analysis, Google Search Console, Facebook/Instagram (frozen, read-only), manual entry. Google Analytics out of scope.
- "Reality engine" frontend groups sources, recommendations (Hoy / Tu Semana) and reports. Multi-tenant intended; pilot goal: 20 real businesses. Stripe subscriptions, 9,99 €/mes; expired trial → read-only mode with blocking notice.
- F3-01 (commercial-journey audit): GO condicionado (condition was D1). **F3-01-FIX01: GO** — D1, D3, D4 fixed in code, not deployed.

## Brand personality & voice

- Spanish-language product and user-facing artifacts.
- Structured audit-style reports with explicit verdicts (GO / GO condicionado / NO-GO), plain language for non-technical owners. Never claim production verification when only simulated/automated tests exist.

## Visual design & UX direction

- Vite + React + JSX + Tailwind CSS; Lucide React icons. No additional UI/theme/icon packages; production-quality, non-cookie-cutter UI.
- `/fuentes` page: integration status cards with connection state, verification, last sync; sources without flow shown as "próximamente". GSC OAuth returns to `/oauth/search-console/callback`, safe status only.
- Expired trial: Hoy/Tu Semana show read-only mode + blocking notice; `PremiumRequiredError` translated into that notice.
- Onboarding (`/empezar`): resumes at first incomplete step; finish → Hoy. During session restoration shows "Cargando..."; "Sesión no disponible" only for genuinely missing sessions (D3 fixed).
- Hoy mission buttons (fixed D1/D4): with Premium — Completar/Preparar/Revisar as before. Expired trial — main button reads «Ver», opens mission detail in read-only query mode (no state change, no events/progress/dates written); «Marcar como completada» and «Descartar» render visually disabled with notice «Necesitas una prueba activa o una suscripción»; «Ver» stays available.

## Decisions, constraints & rationale

- Stack: Node.js/Vite/React frontend; Supabase backend (RLS, Edge Functions, Vault, migrations). Google Cloud project: `localseohub-500916`.
- Frozen modules — do not modify without authorization: Facebook, Instagram, Tu Semana, Hoy, Stripe, Authentication, database/migrations, production config, GBP, GSC (OAuth, sync, stats display, rules). GSC-02 migrations/RPCs installed in production; do not re-run.
- GSC security design: Vault credentials, hashed single-use 15-min `state`, `webmasters.readonly` + offline, token exchange only in Edge Functions, tab binding via `sessionStorage`.
- GSC-07/FIX01: single combined GSC rule in shared engine; 3-action limit, stable IDs, one open action per rule, 28-day cooldown; `planSync()` auto-closes unjustified GSC actions as DISMISSED. `no_data`: no GSC actions, no invented metrics; >14-day stale data suppresses GSC actions.
- F2 engine fix (code-only): source-state check before closing GBP/web actions; manual completions can't be overwritten. Weekly progress is a percentage; auto-discards produce no progress/completions/events.
- **F3-01-FIX01 fixes (code-only, unauthorized deploy):** D1 — expired-trial «Ver» button opens detail read-only; Premium behavior unchanged. D4 — blocked buttons visually disabled + notice; server-side Premium validation unchanged. D3 — onboarding distinguishes loading vs no-session vs auth error (loading shows spinner text instead of false "Sesión no disponible"). Files: `TodayPage.tsx`, `TodaysMissions.tsx`, `ExecutionPage.tsx`, `FirstValueFlow.tsx`; new test `f301Fix01.test.tsx`.
- Remaining F3-01 findings unfixed: D2 (one trial per account, no device/card control — business decision), D5 (Premium state updates on page revisit, not immediately after payment).
- F3-01 verified secure: server-side price (9,99 €), webhook signature + idempotency, Stripe-customer mapping, premium access computed in DB, server-enforced AI limits, no duplicate businesses, uniform "revisa tu correo". Old AI/payment functions retired in code; 14 legacy AI functions removed.
- Known accepted security advisories (by design): leaked-password protection off; public forms accept any submissions; account/billing functions callable by any authenticated user.
- Workflow norm: implement/test in Bolt code only; never deploy, migrate, or touch production secrets without explicit authorization. Focused tests only; fingerprint test failures re-pinned with RE-PIN annotations (known chain reaction: test pins test files a3741/a3743). F3-01-FIX01 re-pins: a272, a273, a33, a281 (+a3741/a3743 chain). Latest suite: 116/116 files, 3628/3628 cases; 9 new focused tests; build OK; lint clean on changed files.
- Phase-closure criterion: no known critical defects in integrated journey; avoid endless audit cycles.

## Open questions & assumptions

- Pending authorization: deploy web (would publish F2 fixes, GSC-07/07-FIX01, and F3-01-FIX01 D1/D3/D4). D2/D5 of F3-01 remain unfixed — no authorization requested/applied.
- A real end-to-end payment remains untested. Verify in production that deployed legacy payment/AI functions are the retired versions.
- F3-01-FIX01 risk: if real session restoration fails, `/empezar` stays in "Cargando..." instead of an error (fixing would touch frozen authentication).
- Pending production validations: GBP syncing/disconnected states, failed web analysis, trial expiry mid-session, GSC disconnect/reconnect on a real account.
- Pilot-stage validations (need real Google metrics): charts, recommendations, thresholds, obsolete-action discard, real Google errors, GSC-07 end-to-end. Only `no_data` path tested live.
- Use an active-subscription account for end-to-end recommendation persistence testing.
- Assumption: single business per user in OAuth/sync flow — verify before multi-business rollout.
- Multi-tenant isolation validated by audit (RLS, server-side protection, Vault-only credentials); no live penetration testing.
- Prior F2 leftovers: D2 (GSC migrations not in history — duplication wouldn't rebuild GSC), D6 (concurrent syncs delay new actions), confirmation that published frontend uses new GSC disconnect button, legitimacy of the one production GBP "horario" completion.