# Trinity Plumbing — Housecall Pro Integration (Phase 1)

A Next.js 14 app that syncs Housecall Pro data (customers, jobs, estimates,
invoices, technicians, tags, notes, attachments) into a dedicated Supabase
Postgres database via webhooks (real-time) and a Vercel Cron polling backfill,
and surfaces it through an Operations Dashboard and a Geographic Scheduling
Assistant. The dashboard reads only from Supabase — it never calls Housecall
Pro directly.

## Local development

```bash
npm install
cp .env.example .env.local   # then fill in real values
npm run dev                  # http://localhost:3000
npm test                     # Vitest
npm run build                # production build / typecheck / lint
```

## Mobile app (`/app`)

An installable iPhone PWA at `/app/*`, alongside the existing `/dashboard`.
Read-only in Phase 1 — it mirrors the same Supabase data the desktop
dashboard reads, with a phone-sized layout and offline caching, but makes no
writes of its own. Five tabs:

- **Today** — the day's jobs, Eastern time.
- **Schedule** — the same schedule, day-by-day.
- **Customers** — search by name or phone, with job history.
- **Money** — open estimates and pending/overdue invoices.
- **Dispatch** — the "are we already going near there?" lookup, same
  `/api/dispatch/nearby` route the desktop `/dispatch` page uses.

Auth is Supabase Auth, gated by `src/middleware.ts`: signed-out browser
requests are redirected to `/app/login`, signed-out API requests get a 401.
As of 2026-08-07 the gate covers `/app/*`, `/api/app/*`, `/dispatch`,
`/api/dispatch/*`, `/dashboard` and `/admin` — every surface that renders
customer names or addresses. `/dashboard` was public until that date, which
meant the operations dashboard served today's jobs, customer names and street
addresses to anyone with the URL while `/app/*` served the same data behind a
login. There is no public
sign-up — accounts are created by hand in the Supabase dashboard (see the
runbook below). Behind that gate, `/api/app/*` routes read with
`getSupabaseServerClient()` (`src/lib/supabase/client.ts`), which holds the
`SUPABASE_SERVICE_ROLE_KEY` — a server-only env var that never reaches the
browser. The middleware's sign-in check is what stands between a visitor and
the data; there is no Postgres row-level security on top of it. That check
only guards requests that pass through it — a query issued straight from
browser code with the anon key would skip the middleware entirely, and with
no RLS underneath to fall back on, it would read the whole `customers`
table with no login required. That is why every data read is routed through
`getSupabaseServerClient()` in server-only code (`/api/app/*` route
handlers) rather than a browser-side Supabase client, and why that
confinement has to stay that way, not just happen to be how it's written
today.

**Before anyone installs this on a phone, read
[`docs/MOBILE-INSTALL.md`](docs/MOBILE-INSTALL.md).** It covers creating
accounts (and the dashboard setting that must be flipped before deploy, not
after), installing from Safari, and a verification checklist including an
offline-mode sequence that has to be run in a specific order to mean
anything. The original spec is
[`docs/superpowers/plans/2026-08-06-mobile-pwa-phase-1.md`](docs/superpowers/plans/2026-08-06-mobile-pwa-phase-1.md).

## Environment variables (set in Vercel → Project → Settings → Environment Variables)

- `HOUSECALL_API_KEY` — Bearer token for the Housecall Pro public API.
- `HOUSECALL_WEBHOOK_SECRET` — shared secret used to verify webhook signatures.
- `NEXT_PUBLIC_SUPABASE_URL` — the new dedicated Supabase project URL.
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` — Supabase anon key.
- `SUPABASE_SERVICE_ROLE_KEY` — service role key (server-only, never exposed to the client).
- `CRON_SECRET` — shared secret for authorizing the `/api/cron/sync` polling route.
- `SLACK_WEBHOOK_SCHEDULE` — Slack incoming webhook for the job-schedule channel
  (6:00 a.m. daily digest + Monday week-ahead), read in
  `src/app/api/cron/sync/route.ts`.
- `ADMIN_TRIGGER_TOKEN` — password for the `/admin` page, which posts a
  schedule digest to Slack on demand. Unlike every other secret here you must
  be able to read this one back in order to type it in, so keep a copy when you
  set it. The app has no other authentication, so this is the only thing
  stopping a stranger who finds the URL from posting to Slack.
- `SLACK_WEBHOOK_INVOICES` — Slack incoming webhook for the paid-invoice
  channel, read in `src/lib/notifications/dispatch.ts`.
- `SLACK_WEBHOOK_ESTIMATES` — Slack incoming webhook for the approved-estimate
  channel, read in `src/lib/notifications/dispatch.ts`.
- `ESTIMATE_RECONCILE_HOURS` — how often `/api/cron/sync` does a **full**
  estimate pass instead of an incremental one (default `1`). This is what
  detects estimate approvals at all — see the DST/scheduling note below for
  why a cursor cannot. Lower means faster alerts and more API calls (~19 per
  full pass at present volume); raising it above a few hours means approvals
  sit unreported for that long.
- `SLACK_ALERTS_ENABLED` — master kill switch for all Slack output. Only the
  exact string `true` enables posting; unset, empty, or any other value (e.g.
  `false`, `1`) disables it. **Do not set this until you have applied and
  verified migration `0006_notifications.sql` — see
  [`docs/SLACK-ROLLOUT.md`](docs/SLACK-ROLLOUT.md).**

## Database

The schema lives in `supabase/migrations/0001_init_schema.sql`. Apply it to a
new, dedicated Supabase project (not the existing `inquiries.trinity.plumbing`
instance):

```bash
npx supabase link --project-ref <your-new-project-ref>
npx supabase db push
```

## Housecall Pro webhook setup

In the Housecall Pro dashboard's webhook settings, point event subscriptions
(customer, job, estimate, invoice, employee create/update events) at:

`https://<your-vercel-domain>/api/webhooks/housecall`

Use the same secret you set for `HOUSECALL_WEBHOOK_SECRET`. The signature is an
HMAC-SHA256 of the raw request body sent in the `X-HousecallPro-Signature`
header — confirm this header name against your account's webhook settings and
update `src/app/api/webhooks/housecall/route.ts` if it differs.

## Slack notifications

Three notification types post to Slack, all gated behind `SLACK_ALERTS_ENABLED`:
a 6:00 a.m. daily schedule digest, a Monday week-ahead digest, and near-real-time
alerts for paid invoices and approved estimates. **Do not enable this without
first reading [`docs/SLACK-ROLLOUT.md`](docs/SLACK-ROLLOUT.md)** — the live
database already holds thousands of paid invoices and approved estimates, and
enabling alerts before the dedupe ledger is seeded and verified will flood the
Slack channels with historical data.

Two behaviors worth understanding before touching this:

- **Digest timing is decided in code, not by the cron schedule.** Every run of
  `GET /api/cron/sync` evaluates the current time in `America/New_York`
  (`src/lib/notifications/schedule.ts`) and sends that day's digest if the
  local time is between 06:00 and 12:00 and one hasn't been sent yet
  (`claim()` in `src/lib/notifications/dedupe.ts` guarantees exactly one per
  day). This runs every day, weekends included — Trinity books Saturday and
  Sunday work — and an empty day still posts "No jobs scheduled today" so
  silence always means the scheduler is broken, never that the day was quiet. Cron expressions can't express "6am Eastern" — only a fixed UTC hour,
  which is wrong for half the year across DST — so the window check runs on
  every invocation instead. A missed 6:00 run self-heals on the next one,
  right up until the 12:00 cutoff.
- **Paid-invoice alerts come from two passes, not one.** A targeted poll runs
  every 15 minutes for latency, and the 20-hour full invoice reconcile feeds
  the same notifier for correctness. Only the second is a guarantee: the
  poll's `invoices_paid` watermark advances only to a `paid_at` it actually
  saw on page 1, so a page with no usable `paid_at` leaves it stuck exactly
  where it was, and `paid_at_min` makes a back-dated payment invisible once
  the cursor is past it. Both were live: on 2026-08-09 the watermark was
  still `null` while its `synced_at` tracked every run — the poll had been
  running since alerts went on and had never advanced. `notifications_sent`
  dedupes the overlap, so the reconcile posting what the poll missed can
  never double-post what it caught.
- **The Vercel cron is the scheduler.** `vercel.json` runs
  `GET /api/cron/sync` every 15 minutes (`*/15 * * * *`), which the account's
  Vercel Pro plan allows; the external scheduler that used to be required was
  retired once that landed. Vercel injects
  `Authorization: Bearer $CRON_SECRET` when `CRON_SECRET` is set. Because a
  run happens every 15 minutes, some run always falls inside the 06:00–12:00
  `America/New_York` digest window regardless of DST, and a missed 6:00 digest
  self-heals on the next run. Paid invoices have no Housecall Pro webhook and are
  only ever picked up by this polling route, so if the Vercel cron stops
  firing, paid-invoice alerts stop with it. Nothing in Slack reports that
  any more — the digest used to carry a `last sync: N min ago` footer as a
  tripwire, and it was removed as noise — so a stalled scheduler now shows up
  as a *missing* 6 a.m. digest rather than a stale-looking one. That is still
  a real signal, since the digest sends every day including weekends and
  empty days, but it needs someone to notice an absence. Estimate approvals
  depend on the cron too, and for a reason worth knowing: **HCP does not bump
  an estimate's `updated_at` when an option's `approval_status` changes.**
  Confirmed 2026-08-09 from estimate #937 — approved by the customer on
  2026-08-05 at 3:40pm Eastern, copied to a job the next day, while
  `sync_cursors.estimates` never moved off 2026-08-05T17:00:06Z. An
  incremental pass sorted newest-first stops above such an estimate forever,
  so no cursor can ever reach it. The hourly full estimate pass
  (`ESTIMATE_RECONCILE_HOURS`) is what actually detects approvals; the webhook
  is a latency optimization on top, and as of this writing it is not known to
  fire for option-level approvals at all.

## ChatGPT price book connector (`/api/mcp`)

Read-only MCP server that lets ChatGPT review the Housecall Pro price book
(services, materials, prices, descriptions). It has no write access to HCP.
Supabase Auth is the OAuth 2.1 server: ChatGPT registers itself, the user signs
in with their normal Trinity app login, and approves at `/app/oauth/consent`.
Spec: `docs/superpowers/specs/2026-11-13-chatgpt-pricebook-connector-design.md`.

It uses no new env vars (`HOUSECALL_API_KEY`, `NEXT_PUBLIC_SUPABASE_URL`,
`NEXT_PUBLIC_SUPABASE_ANON_KEY`). One-time setup:

1. **Supabase → Authentication → OAuth Server:** enable it, enable dynamic
   client registration, and set the authorization path to `/app/oauth/consent`.
   **Authentication → URL Configuration:** the Site URL must be this app's domain.
2. **Supabase → Signing keys:** make sure an asymmetric key (ES256 or RS256)
   is active. The `openid` scope fails with the legacy HS256 secret.
3. Open `<SUPABASE_URL>/.well-known/oauth-authorization-server/auth/v1` and
   check that `registration_endpoint` is listed.
4. Deploy, then open `https://<app>/.well-known/oauth-protected-resource`. It
   should name `<SUPABASE_URL>/auth/v1`.
5. **ChatGPT (workspace admin):** Plugins → Add custom MCP server → URL
   `https://<app>/api/mcp`, authentication **OAuth** → publish to the
   workspace. Sign in, approve, and ask "run the price book audit".
6. Compare one price in ChatGPT's answer with the same item in HCP, to confirm
   prices really are in cents.

If ChatGPT keeps asking you to sign in again, it may be because Supabase
doesn't advertise `offline_access` (so no refresh token).

## ChatGPT jobs & customers connector (`/api/mcp/jobs`)

A second, separate read-only ChatGPT connector: customer lookup, a customer's
job history, single job details, the schedule and a money summary. It reads
the Supabase copy of HouseCall Pro (up to ~15 minutes behind) and never
writes. Anyone who can sign in to the Trinity app can use it. It uses the same
Supabase OAuth setup as the price book connector above, so there's no extra
Supabase configuration.
Spec: `docs/superpowers/specs/2026-11-17-chatgpt-jobs-connector-design.md`.

1. Deploy with `MCP_JOBS_ENABLED` unset. `POST /api/mcp/jobs` should return
   503, the price book connector should still work ("run the price book
   audit"), and `/.well-known/oauth-protected-resource` should be unchanged.
2. Set `MCP_JOBS_ENABLED=true` in Vercel and redeploy. `/api/mcp/jobs` should
   return 401 without a token, and
   `/.well-known/oauth-protected-resource/api/mcp/jobs` should name
   `/api/mcp/jobs`.
3. **ChatGPT (workspace admin):** Plugins → Add custom MCP server → URL
   `https://<app>/api/mcp/jobs`, authentication **OAuth** → publish. Sign in
   and approve.
4. Check: "what's on this week?" against `/trinity week`; one customer's
   history against the mobile app; "what's unpaid?" against `/trinity money`.

To turn it off, unset `MCP_JOBS_ENABLED` and redeploy.

**Searching.** `search_jobs` and `find_customer` take the user's words as
typed ("the jobs at planet fitness on aviation rd"). They drop filler words
and street suffixes, search each remaining word separately (job street, town,
description and type; customer name, company, every saved address, tags and
notes), and report which words matched and which didn't. When only some words
match, the result tells ChatGPT to show what it found and ask the user to
confirm. Customers billed under an owner or company name are easier to find if
they carry a tag in HouseCall Pro (e.g. "Planet Fitness").

**After changing the connector's tools,** click **Refresh** on the plugin in
ChatGPT (workspace admin). ChatGPT doesn't pick up new or changed tools on its
own.

Spec for the search: `docs/superpowers/specs/2026-11-18-chatgpt-jobs-search-design.md`.

**Maintenance due.** Two read-only tools for the people named in
`MCP_MAINTENANCE_USERS` (Supabase user ids, `<uuid>:Dave,<uuid>:Ella`; unset
means nobody sees them):

- `list_maintenance_opportunities`: Navien units overdue or coming due, one row
  per unit, with evidence, links to the job pages here and a recommended action.
- `get_equipment_history`: one customer's units and how each due date was worked out.

Housecall Pro has no field for equipment or for "this was maintenance", so
`src/lib/equipment` reads the wording of line items, invoices, descriptions,
tags and notes. Only an installation or real maintenance sets the due date;
unclear records are listed for review, never guessed. Customers marked "DNC" or
"do not contact" (name, tags or notes) are counted but kept off every call list. Brands, models and
intervals are in `src/lib/equipment/catalog.ts`. Nothing is stored, so a rule
change applies to the whole history at once.

Rollout:

1. With real Supabase values in `.env.local`, run
   `npx tsx scripts/measure-equipment-evidence.mts` (counts only, read-only). If
   few units have a model, or `jobsMissingLineItems` is high, sort that out first.
2. Deploy with `MCP_MAINTENANCE_USERS` unset and check the connector still works.
3. Add one user, redeploy, click **Refresh** on the plugin in ChatGPT, and check
   about 20 rows against Housecall Pro before adding Dave and Ella.

To turn it off, unset `MCP_MAINTENANCE_USERS` and redeploy. Assessment and rules:
`docs/superpowers/specs/2026-12-26-maintenance-opportunities-assessment.md`.

**Website traffic.** `get_site_traffic` reads Google Analytics 4 for Trinity's
marketing sites: visitors, visits, top sources and phone/booking/form/email
clicks per site, by calendar month (the default) or Mon–Sun week (`period`,
`periods_ago` 0–12, optional `site`). It
needs `GA_SERVICE_ACCOUNT_JSON` and `GA_PROPERTIES`; until they're set it
answers that analytics isn't set up yet. After deploying it, click **Refresh**
on the plugin as above.

## Website traffic report (`src/lib/analytics`)

A Slack post on the 1st of each month with last month's website numbers from Google
Analytics 4, a private `/trinity traffic preview`, and the ChatGPT tool above,
all built from one report. Google is called with a service account (a JWT
signed with `node:crypto`, no Google SDK); one site that fails shows as
unavailable without stopping the rest. Env vars: `GA_SERVICE_ACCOUNT_JSON`,
`GA_PROPERTIES`, `ANALYTICS_REPORT_ENABLED`, `SLACK_ANALYTICS_CHANNEL_ID` (see
`.env.example`). Setup, from the Google Cloud project to switching it on, is in
[`docs/SLACK-ROLLOUT.md`](docs/SLACK-ROLLOUT.md) under "Website traffic".

## Website chat (`/api/chat`)

The chat bubble on trinity.plumbing calls `POST /api/chat`, which answers from
the site's own `/chat-knowledge.json` (published prices only, never the HCP
price book) through a Chat Completions API (OpenAI by default, or Groq's free
tier via `CHAT_AI_URL`, `CHAT_AI_KEY` and `CHAT_AI_MODEL`), and saves chats for
90 days with phone numbers and emails masked. Public on purpose (outside
`src/middleware.ts`), guarded by an exact origin list, input limits and rate
limits. Off unless `CHAT_ENABLED=true`. Settings are in `.env.example`; the
go-live order is in [`docs/CHAT-ROLLOUT.md`](docs/CHAT-ROLLOUT.md).
`npm run chat:eval` sends the tricky questions to the real model for a person
to read (needs a real key; not part of `npm test`).
Spec: `docs/superpowers/specs/2026-11-26-site-chatbot-design.md`.

The bubble answers prices, towns, hours and booking itself; only other
questions reach this route (site repo spec
`docs/superpowers/specs/2026-11-27-chat-lookup-first-design.md`).

## Deploy

```bash
vercel link
vercel env add HOUSECALL_API_KEY
vercel env add HOUSECALL_WEBHOOK_SECRET
vercel env add NEXT_PUBLIC_SUPABASE_URL
vercel env add NEXT_PUBLIC_SUPABASE_ANON_KEY
vercel env add SUPABASE_SERVICE_ROLE_KEY
vercel env add CRON_SECRET
vercel env add SLACK_WEBHOOK_SCHEDULE
vercel env add SLACK_WEBHOOK_INVOICES
vercel env add SLACK_WEBHOOK_ESTIMATES
# Leave SLACK_ALERTS_ENABLED unset for now — see docs/SLACK-ROLLOUT.md.
vercel --prod
```

The Vercel Cron job defined in `vercel.json` runs the sync every 15 minutes
and is the scheduler described above; no external caller is required.
Confirm whether your Vercel plan authorizes cron requests via
a `Bearer $CRON_SECRET` `Authorization` header or the built-in `x-vercel-cron`
header, and adjust the auth check in `src/app/api/cron/sync/route.ts`
accordingly before deploying.
