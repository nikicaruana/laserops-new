# LaserOps Malta

Production laser-tag platform for LaserOps Malta. Live site: https://www.laseropsmalta.com

A full-stack app with three parts: a public marketing site, a player portal (profiles, stats, XP, booking, store), and an admin backend (Match Manager, scoring config, payments, reporting). It ingests LaserWar round data and auto-scores games. There are real customers and real money flowing through it. Treat everything here as production.

## Stack

- Next.js 15 (App Router, server components), React 19, TypeScript, Tailwind CSS
- Supabase (Postgres + row-level security + Auth), project ref `cmsodupwwtquifennogy`
- Vercel (hosting + CI), Cloudinary (images), Resend (email), Viva (card payments, LIVE), Google Calendar + Google OAuth

## Deploy flow (read this before deploying)

- **`v2-rebuild` IS production.** Pushing to it auto-deploys to www.laseropsmalta.com. `main` is the retired old site, never touch it.
- Vercel is set to **Ignored Build Step -> Behavior -> "Only build production"**. Consequence: **feature-branch / PR preview builds do NOT run.** Only pushes to `v2-rebuild` build and deploy.
  - To get PR previews back, switch that Behavior to **"Automatic"** (caveat: Automatic can skip a prod build when it decides nothing changed).
  - NEVER set a *custom* Ignored Build Step command. A custom `if [ "$VERCEL_ENV" == "production" ]...` once silently cancelled every production deploy and took a long time to diagnose (the `==` is a bash-ism that misfires under Vercel's `sh`). Use only the pre-built dropdown Behaviors.
- After a push, just report it. Do NOT loop-poll the live site to confirm the Vercel deploy.
- Recommended direction (not yet enforced): one feature branch per change, open a PR, review the diff (`/code-review`), then merge into `v2-rebuild`. Safer than committing straight to prod, and important once the platform is resold (one bad deploy would hit every customer).

## Working and running

- Dev checkout: `C:\Users\nikic\Documents\Laseropsmalta.com\laserops-new`
- Dev server: `npm run dev` (port 3000). Verify behaviour on port 3000, not a stale preview.
- Do NOT delete `.next` while the dev server is running (it breaks CSS).
- Typecheck: `npx tsc --noEmit`
- Apply DB migrations: `npx supabase db push` (linked to the project ref above). Don't paste SQL into the Supabase dashboard editor.

## Hard rules

- **No em dashes anywhere** (not in copy, not in comments). Use a hyphen, an en dash, or rephrase. This is a standing correction.
- **Payments are LIVE (Viva, real money).** Take extra care editing checkout, webhook or refund code.
- **Database safety:**
  - Enable RLS whenever you grant writes to a table (a table with write grants but RLS disabled lets anyone edit any row).
  - `service_role` needs EXPLICIT table grants here, or webhooks/crons get "permission denied".
  - A bare DELETE/UPDATE from the app role is rejected; add `where true` for a deliberate full-table operation.
  - pgcrypto functions (`gen_random_bytes`, `digest`, `crypt`) live in the `extensions` schema; definer functions need `search_path = public, extensions`.
- **Supabase client gotchas:**
  - Always `await` or `.then()` an `.rpc()` / query builder, or the request never sends.
  - On public pages use the cached cookieless public client; the cookie-aware client forces the whole page dynamic/no-store.
  - An unfiltered `.select()` silently caps at 1000 rows; filter, limit or range.
  - Run heavy RPCs (career rollups, recomputes) as `service_role` to avoid Postgres statement timeouts.
- Admin lifecycle, scoring and financial actions are 2FA-gated. Keep them that way.

## Config-driven scoring

The scoring engine parses LaserWar round JSON (online) or LWA exports (offline) into per-player stats, XP, ELO, ratings, accolades and streaks. Nearly every rule (score formula, levels, accolades, streaks, pricing, rewards) is admin-configurable in the database, not hard-coded. Don't reintroduce a hard-coded value for something that already has an admin config table.

## Memory

This project has an extensive set of memory notes (deploy history, feature specs, past bugs, parked work) that load automatically each session. Read the index and the relevant notes before assuming anything about a feature. Two threads are currently parked: reselling the platform to other LaserWar operators, and per-round gun swaps.
