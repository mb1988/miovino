# MioVino

Private wine-cellar PWA: label scan via AI, rack map, drink-now picks, journal, price/market value tracking. Offline-first (Dexie/IndexedDB) with last-write-wins sync to a Cloudflare Worker + D1.
Stack: React 19, TypeScript, Vite, Tailwind 4, Dexie, Cloudflare Workers + D1, SimpleWebAuthn passkeys, Web Push, zod, Vitest, Playwright (+axe).
Live: https://miovino.mb1988.workers.dev (demo at /demo). Node >= 22 (CI uses 24).

## Start here
- Read `PLAN.md` section 6 (build phases; bottom = current status) before anything else. `docs/RELEASE.md` = hosting/backup/rollback design. README = feature + architecture overview.
- Status: feature-complete as of 2026-10-15 (Phase 9 done). Owner is testing for 2-3 weeks. Next step: ask for his list of real-use annoyances and fix those before any new feature.
- Parked/not now: own domain (do not push it), wishlist price alerts (needs paid feed), shared cellar. Optional owner to-do: set `RESEND_API_KEY` (enables email reminders).

## Commands (all exist in package.json / CI)
- `npm ci` install; `npm run dev` Vite dev server; `npm run lint` (oxlint); `npm test` (vitest run)
- Typecheck: `npx tsc -b`; build: `npx vite build` (`npm run build` = tsc -b + vite build)
- E2E: `npx playwright test` (config `playwright.config.ts`, specs in `e2e/`); filter with `-g "<name>"`
- DB: `npm run db:migrate:local`; `npm run db:query -- "<sql>"` (remote D1); new migrations go in `migrations/000N_*.sql`
- Auth: `npm run auth:invite` (one-time passkey link for a new device/host)
- Cellar (live D1, for the Hub): `npm run cellar -- list [text] | find <text> | drink <wine> [n] | set <wine> <count> | add <wine> [n] | new <producer> <name> <vintage|NV> <type> [n]` (`--date`, `--price`, `--location`, `--as drunk|gifted|lost`, `--dry-run`); writes use the sync upsert (new rev, newer updated_at), so phones pick it up on next sync.
- Deploy: CI does it on merge to main (`deploy-production`: D1 export backup, migrations, build, `wrangler deploy`). Manual `npm run deploy` exists but is not the normal path. Rollback: `npx wrangler rollback`.

## Layout
- `src/pages/` screens; `src/components/` shared UI; `src/App.tsx` routes
- `src/lib/` client logic (db.ts Dexie, sync.ts, importer.ts, rack.ts, recommend.ts, prices.ts, i18n.ts + i18n-it.ts, demo*.ts)
- `src/shared/` pure TS used by BOTH app and Worker (drinking status, prompts, zod schemas)
- `worker/` Cloudflare Worker: index.ts (routes), ai.ts (Gemini -> OpenRouter -> Claude fallback), sync.ts, auth.ts/passkeys.ts, facts.ts (wine_facts price/window memory), market.ts (daily cron), push.ts, email.ts, fetchlist.ts
- `migrations/` D1 SQL; `wrangler.jsonc` config; `.dev.vars.example` lists local secrets
- `test/fixtures/` synthetic sample data; `e2e/` Playwright journeys; `scripts/` setup helpers
- `.github/workflows/`: ci.yml (check + deploy), publish.yml (public copy), backup.yml (nightly D1 backup)

## Workflow rules (owner preference)
- Work autonomously: plan, implement, test, merge, deploy without asking. Report in plain, simple language; if the owner must act, give numbered click-by-click steps.
- One PR per feature from `origin/main` (group small fixes in one PR). Merge your own PRs once CI `check` is green (wait, do not merge while pending). Check with `gh pr checks`; the private repo has no auto-merge, so merge by hand. Then watch the production deploy.
- Lean local checks (CI runs the full e2e): tsc, vitest, oxlint (no new warnings), vite build, and only the Playwright tests for the touched feature (`-g`).
- Token thrift: at most one screenshot, only if UI changed; prefer text reads; batch tool calls.
- Pace usage: check `get_usage` before/during work, watch the WEEKLY limit, stop with a summary near ~85% weekly. Schedule a one-time resume after reset if asked.

## Hard rules / gotchas
- Two repos: `mb1988/miovino-private` (this working repo, origin) and public `mb1988/miovino` (CV copy). NEVER push private history to the public repo. It is refreshed only by the "Publish public copy" workflow (rewrites history to scrub personal data). `realign=true` input only if a normal publish is rejected.
- Never commit personal cellar data: `Wine.xlsx` is gitignored; tests use synthetic `test/fixtures/sample.xlsx`. Do not read or print `.dev.vars` or any secrets.
- Never ask the owner to paste keys into chat; use the Cloudflare dashboard (pasting into `wrangler secret put` on Windows is unreliable).
- Passkeys are tied to the hostname: a host change needs `npm run auth:invite`.
- Production migrations run before deploy: keep them backwards compatible.
- Shared logic belongs in `src/shared/` so app and Worker stay in sync. AI answers must be zod-validated.
- Demo mode (`/demo`) uses a separate browser DB and fakes `/api`; it must never touch real data.
- Ignore generated/local dirs: `dist/`, `.wrangler/`, `test-results/`, `node_modules/`, `.claude/worktrees/`.
