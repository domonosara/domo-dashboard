# Domo · Nido dashboard (Cloudflare Worker `domo-dashboard`)

Live at https://domo-dashboard.bricoh.workers.dev (email + password login).

## Deploying
Cloudflare Workers Builds is connected to this repo: a push to `main` deploys the Worker with `npx wrangler deploy`.
Config is in `wrangler.jsonc` (D1 binding, crons). Secrets and plain-text variables are set in Cloudflare only
(`keep_vars: true` keeps them on deploy); never commit them. Work on a branch and merge to `main` only after Brian's OK.

## Structure
- `worker.js`: ES module worker, main module. Imports `dashboard.html` as text (`import PAGE from './dashboard.html'`).
  - `PROPS` (Domo, Nido), `TARGETS` (2026/2027 revenue targets), commission rates at the top.
  - Data: ThinkReservations API (read-only) synced into D1 (`DB` binding), table `items` = one row per Think line item (rooms, extras, fees), by billing date. Revenue everywhere = SUM(amt) = Think subtotal before tax.
  - `syncMonth` pulls reservations by stay month. `syncCanceled` (added Dec 4) pulls all reservations by creation date in 60-day windows (Think rejects longer created-date ranges) and stores any live charge the stay-month sync didn't (cancellation fees, no-shows, Airbnb commission lines dated outside the stay) with id prefix `c:`; `syncMonth` deletes a `c:` copy when it stores the same line item. Pickup ("booked in period") queries exclude `c:` rows.
  - Cron `*/10 * * * *` runs `runSync` (Google Analytics/Search Console once a day, then 6 Think months per tick, then cancelled-booking windows, daily snapshot + rate snapshot). Cron `0 4 * * 3` writes the Tuesday Coral and GM briefings (Anthropic API).
  - `/api/data?prop=` builds everything the page shows (cached 10 min in `kv`). Admin-only helper endpoints: `/api/think/raw`, `/api/ga/report`, `/api/gsc/report`, `/api/sync`.
- `dashboard.html`: the whole front end (vanilla JS, EN/ES text map near the bottom).

## Bindings (set in Cloudflare, not in code)
D1 `DB`; plain text `DOMO_HOTEL_ID`, `NIDO_HOTEL_ID`, `USERS`; secrets `DOMO_THINK_KEY`, `NIDO_THINK_KEY`, `GOOGLE_SA_KEY`, `ANTHROPIC_API_KEY`. Compatibility date 2026-11-01.


## Notes
- Cloudflare cron day-of-week numbers run 1 = Sunday … 7 = Saturday, so `0 4 * * 3` fires Tuesday 04:00 UTC (Monday 10 PM Costa Rica).
