# Maintenance opportunities in Trinity Jobs: technical assessment

Date: 2026-12-26. Status: approved the same day; steps 1 to 4 are built on `feat/maintenance-opportunities` and not deployed. Sections 1 to 4 describe the code before that work, at `3eb1030`.

**Still open:** step 0, the live data check. The credentials in the local `.env.local` are Vercel placeholders, so it has not run. `scripts/measure-equipment-evidence.mts` does the counting once real values are in place. The rules have only been tested on invented job text.

**Differences from the proposal as built:**
- `search_jobs` has `completedOnly` rather than `status`, and no `serviceType` (its search words already cover job type). It reads up to 1,000 matches per word from each source and says so when it reaches that.
- Appointments on multi-visit jobs are still not fetched.
- A brand's product line under a job called "installation" or "maintenance" counts as that work.
- A tankless or boiler maintenance job that names no brand counts for a unit only when it is the only matching unit at that address.

## 1. Conclusion

**Extend the existing Trinity Jobs connector. Don't build another plugin.** It already has the sign-in, the synced Housecall Pro (HCP) data, a search across line items, invoices, tags and notes, and a first version of the "who have we missed" list (`list_service_follow_ups`, merged in PR #19 on 2026-12-19).

That tool can't meet this brief as it stands. It works per address, not per unit, and it treats any visit as service. A drain cleaning last month hides a Navien that hasn't been serviced in three years.

The missing piece is an equipment layer: rules that turn job text into units, installations, qualifying maintenance, repairs and mentions, each with its evidence. We propose two new read-only tools, fixes to `search_jobs`, and a Dave-and-Ella allowlist.

The main unknown is data quality. No one has yet measured how often Trinity's records name the model, or say "install" or "maintenance" in a recognizable way. Step 0 of the plan measures that before anything is built.

### How far each finding was checked

| Label | Meaning |
|---|---|
| Code | Read in the repository |
| Recorded live | An earlier probe of Trinity's live account, written up in `docs/PHASE-1.x-BACKLOG.md` |
| API file | HCP's own OpenAPI file, saved in the repo as `housecall.v1.yaml` on 2026-07-24 |
| HCP help | Read on help.housecallpro.com on 2026-12-26 |
| Not verified | Needs a live check |

No live HCP or production database call was made for this assessment, because the brief makes live access subject to approval. HCP's online API reference (docs.housecallpro.com) refused automated reading (HTTP 403), so the API findings rest on the July file.

## 2. What exists today

### Connectors, sign-in and roles (Code)

| Connector | Endpoint | Access | Writes? |
|---|---|---|---|
| Price book | `/api/mcp` | Any Trinity app login | No |
| **Trinity Jobs** | `/api/mcp/jobs` | **Any Trinity app login** | No |
| Trinity Tasks | `/api/mcp/tasks` | Dave only (`MCP_TASKS_OWNER_USER_ID`) | Yes |
| Price book editor | `/api/mcp/pricebook-edit` | Named users (`MCP_PRICEBOOK_EDITORS`) | Yes |

- **Sign-in:** Supabase OAuth 2.1. `src/lib/mcp/auth.ts` checks the token signature, role and OAuth client.
- **Roles:** none on Trinity Jobs. `src/app/api/mcp/jobs/route.ts:29` discards the caller's identity. The price book editor already has a per-user allowlist pattern to copy (`src/app/api/mcp/pricebook-edit/route.ts:33`).
- **Company boundary:** one deployment, one HCP API key, one company. Tables have no company column. That is fine for Trinity alone, but the database wouldn't separate a second company.
- **Database access:** Row-level security is on for every table with no public policies (migration 0011). The server uses the service role, so **tool code is the only access boundary**.
- **Logging:** one line per request with user, tool and outcome, and never arguments or results (`src/lib/mcp/handler.ts`).
- **Off switch:** `MCP_JOBS_ENABLED`.

**Trinity Jobs tools today:** `find_customer`, `get_customer_history`, `get_job`, `get_schedule`, `get_money_summary`, `search_jobs`, `list_service_follow_ups`, `get_site_traffic` (`src/lib/mcp/jobs/server.ts`).

### Data and deployment

- **Hosting:** Next.js on Vercel, with Supabase Postgres. A cron job syncs every 15 minutes (`vercel.json`), and webhooks update records in between.
- **Production:** GitHub records successful production deployments of `3eb1030` on 2026-12-19. Two merges deployed three seconds apart that day, and `3eb1030` was deployed again about 30 minutes later. It is probably the live version. Confirm in Vercel.
- **Tests:** the 410 existing sync, HCP and connector tests pass on the PR #19 branch (run 2026-12-26).

| Data | How it is read | Coverage and freshness |
|---|---|---|
| Jobs, tags, notes, service address | `/jobs`, 50 per page, newest change first | 3,491 jobs on 2026-12-19 (PR #19); about 15 minutes behind |
| Job line items | One call per job, `/jobs/{id}/line_items` | **Not verified.** PR #19 says it was never called against the live API |
| Invoices with item names and descriptions | `/invoices`, full pass every 20 hours | 3,095 invoices, 2,839 with item text (PR #19) |
| Customers, all addresses, tags, notes | `/customers` | About 15 minutes behind |
| Upcoming work | `jobs` status and scheduled start | Separate appointments on multi-visit jobs are not fetched |
| Estimates | `/estimates` | Can't be joined to jobs (Recorded live) |
| Equipment, service plans | Not read | See section 3 |

**Line-item backfill.** PR #19 left it as a manual step. The cron also works through it at up to 40 jobs a run, enough for the whole history in about a day, so it may already be complete. If the live endpoint differs from the API file, it could equally be empty. The `jobs_pending_line_items` view will show which.

## 3. What Housecall Pro makes available

| Question | Finding | Basis |
|---|---|---|
| Equipment or Property Profile through the API | No endpoint; "equipment" appears nowhere in the file | API file |
| Service plans or memberships through the API | No endpoint. Jobs carry `recurrence_rule` and `recurrence_number`, but nothing links them to a plan | API file |
| Install / repair / maintenance label | No dedicated field; only a job type name | API file, PR #19 |
| Invoice link to customer | None directly. The sync goes through `job_id` | Recorded live |
| Invoice change date | Not sent, hence the 20-hour full pass | Recorded live |
| "Changed since" filter | Ignored. The sync sorts by change date instead | Recorded live |
| Rate limits | No number published. The code retries failures with growing delays | API file, Code |
| How far history goes back | No limit documented. The synced earliest date has not been checked | Not verified |

The API file is five months old. Ask HCP support whether equipment or service-plan endpoints have been added since.

### Native options

| Option | What it offers | Use here |
|---|---|---|
| **Property Profile** | Per-address items with make, model, serial number, install date and notes. Can be filtered by last service date and **exported to CSV** | The best source of unit identity, if Trinity has filled it in. Import it as an optional input |
| **Service Plans: Unscheduled Visits** | Upcoming and overdue visits, **active plans only** | Ella should keep using it for plan members. It can't show customers who never joined. No export is documented |
| **Dashboard report export** | Every invoice line item, job tags, private notes and service address | Fallback if the line-item endpoint fails. The help page mentions no row or date limits |

Sources: [Property Profile](https://help.housecallpro.com/en/articles/3703307-property-profile), [linking an item to a plan](https://help.housecallpro.com/en/articles/5512745-attaching-a-property-profile-item-to-a-service-plan), [Service Plans dashboard](https://help.housecallpro.com/en/articles/2932107-service-plans-dashboard-overview), [scheduling plan visits](https://help.housecallpro.com/en/articles/3075085-schedule-service-plan-visits), [exported report](https://help.housecallpro.com/en/articles/2999685-exported-report-breakdown).

## 4. Gaps against the brief

| Target | Today | Gap |
|---|---|---|
| **A. Historical search** | Searches every requested field and shows the matching text | Returns at most 50 jobs with no next page, so "find **all** Navien" can't be answered. Line item and invoice matches are cut at 300 and 200 rows in no set order (`searchQueries.ts:126,133`). No service-type or date filter. No link to the source record |
| **B. Equipment history** | None | No units, event types, model recognition or intervals |
| **C. Opportunities** | `list_service_follow_ups` | Any job counts as service, and any booking hides the address. The `service` filter checks only the **last** job's type and description (`followUps.ts:167`), so a Navien named in a line item is missed |
| **D. Review queue** | Customer, phone, address, last job | No unit, due date, evidence, booking detail or recommended action |
| **Coverage** | `dataAsOf` on each result | Doesn't say how many jobs lack line items. If the history read hits its page limit, it logs an error but returns a partial list as if complete (`followUpQueries.ts:45`) |
| **Privacy** | Read-only | `get_job` returns full notes with authors, and `get_money_summary` returns financial totals, to any Trinity login |

`list_service_follow_ups` follows a rule the owner confirmed on 2026-12-19: every visit counts. It answers a different question ("who haven't we seen?"), so we recommend keeping it unchanged alongside the new tool.

## 5. Recommended design

### Options considered

1. **Add an equipment filter to `list_service_follow_ups`.** Smallest change, but still per address and still resets on any visit. Rejected.
2. **Work units out from job text when asked (recommended).** Pure rules over the synced data. No new tables, nothing to drift, and a rule change applies to all history at once. About 3,500 jobs is small enough.
3. **Store units in new tables, filled by the sync.** Worth it only if option 2 proves slow, or once staff corrections need saving.

Property Profile data can be added to option 2 later without changing the tools.

### Flow

```
synced jobs + line items + invoice items + tags + notes
  -> find every job with equipment evidence (all pages, no cap)
  -> load the full job history of those service locations
  -> classify each job: install | maintenance | repair | mention
  -> group into units per location
  -> apply the interval, check bookings, choose a recommended action
  -> list_maintenance_opportunities / get_equipment_history
```

### Identifying a unit

- **Location:** HCP's address ID on the job, falling back to the street matching already in `followUps.ts`.
- **Unit:** location + manufacturer + model, plus serial number if a Property Profile import supplies one.
- Different models at one address are separate units. A quantity of two, or two installs of the same model, is flagged as "possibly 2 units" and never merged silently.
- If a maintenance job doesn't say which of several units was serviced, **no unit is reset**. All of them go to manual review with that job as evidence.
- A later install of the same kind of equipment marks the older unit "possibly replaced", for review.

### Classifying a job

| Event | Requires | Resets the due date? |
|---|---|---|
| Installation | Completed job with install or replace wording **and** the equipment in the same line item, or in the job description | Starts it |
| Qualifying maintenance | Completed job with descale, flush, tune-up, annual service or maintenance wording tied to the equipment | Yes |
| Repair | Repair, part, error-code or diagnostic wording | **No** |
| Mention | Brand appears without any of the above, or only in a note or tag | No |

- Line items and invoice items are the strongest evidence, then descriptions and job types, then tags and notes. A note alone never proves an installation.
- "Replaced old Navien with Rinnai" must not create a new Navien.
- Canceled jobs never count. Past-dated jobs that were never closed out go to manual review.

### Equipment and intervals

Equipment lives in one typed file, so adding Rinnai or Bosch later is a data change.

| Navien family | Type | Proposed interval | Navien's published guidance |
|---|---|---|---|
| NPE, NPN, NHW | Tankless water heater | 12 months | Descale "at least once a year", more often with hard water, high temperature settings or heavy use ([Navien](https://www.navieninc.com/blog/notice/how-to-descale-tankless-water-heaters)) |
| NCB, NCB-H, NFC | Combi boiler | 12 months | "Must be inspected annually, preferably at the start of the heating season" ([NCB-H manual](https://www.navieninc.com/downloads/ncb-user-s-information-manual-en/download)) |
| NFB, NHB | Heating boiler | 12 months | "Should be inspected annually" ([NFB manual](https://www.navieninc.com/downloads/navien-nfb-user-s-information-manual-en/download)) |
| Navien, model unknown | Unknown | 12 months, flagged | None |

- The descaling guidance covers Navien tankless water heaters in general. The boiler manuals we read cover NCB-H and NFB only, so applying 12 months to the older NCB, NFC and NHB is an assumption for Dave to confirm.
- The NPE-2 owner's manual describes how to flush the heat exchanger. We found no flushing interval in it.
- Navien asks for a boiler **inspection**, so Dave needs to decide which of Trinity's services count as qualifying.

### Bookings and recommended action

| Situation | Action |
|---|---|
| Overdue or due soon, clear evidence, nothing matching booked | `review_for_outreach` |
| Upcoming or unscheduled job at that location for this equipment or for maintenance | `already_scheduled` (left out by default, but counted) |
| Unrelated job booked there | `review_for_outreach`, showing the booking so maintenance can be added to that visit |
| Missing model or date, unclear unit, or notes-only evidence | `insufficient_evidence` |

**Service plans:** the API can't show who has a plan, so each row says `servicePlan: "unknown"`. That changes only with a plan list from HCP or an agreed customer tag such as `service plan`. The tool will never report "never joined" as fact.

## 6. Proposed MCP tools

All are read-only and served from `/api/mcp/jobs`. Input schemas stay plain (no unions), which ChatGPT needs.

### `list_maintenance_opportunities` (new, Dave and Ella only)

| Input | Type | Default |
|---|---|---|
| `manufacturer` | text | `Navien` |
| `equipment` | `tankless`, `boiler`, `any` | `any` |
| `model` | text, optional | |
| `window` | `overdue`, `due_soon`, `both` | `overdue` |
| `dueWithinDays` | 1 to 180 | 30 |
| `noMaintenanceOnRecord` | true / false | false |
| `include` | `outreach`, `needs_review`, `scheduled`, `all` | `outreach` |
| `offset` | number | 0 (25 per page) |

Example row (invented data):

```json
{
  "customer": "Sample Customer", "customerId": "cus_x", "phone": "518-555-0100",
  "location": "12 Example St, Troy",
  "unit": { "manufacturer": "Navien", "model": "NPE-240A", "type": "tankless", "unitId": null, "confidence": "probable" },
  "installedOn": "2024-05-02", "lastQualifyingService": null,
  "nextDue": "2025-05-02", "overdueDays": 603,
  "upcoming": { "status": "none" }, "servicePlan": "unknown",
  "evidence": [{ "jobId": "job_x", "date": "2024-05-02", "event": "installation", "source": "job line item", "text": "Install Navien NPE-240A", "link": "https://..." }],
  "recommendedAction": "review_for_outreach", "reviewReasons": []
}
```

Every response also carries totals for each action and a coverage block (invented numbers):

```json
"coverage": { "complete": false, "jobsChecked": 3491, "jobsMissingLineItems": 120,
  "earliestJob": "2019-03-04", "note": "120 jobs have no line items yet, so some units may be missing." }
```

### `get_equipment_history` (new, Dave and Ella only)

- **Inputs:** `customerId`, optional `address`, optional `manufacturer`.
- **Returns:** each unit at each location, with its dated events, why each was classified that way, the due-date calculation and anything unresolved.

### `search_jobs` (improved, access unchanged)

- Add `offset`, `status`, `serviceType`, `dateFrom` and `dateTo`.
- Read every matching row in a fixed order, and report the true total.
- Add the source link and the coverage block.

### Privacy in the new tools

- No amounts, emails, full notes or note authors.
- Evidence is limited to a short excerpt. Gate codes, phone numbers and emails are stripped from note excerpts.
- Phone number appears only on `review_for_outreach` rows.

**Source links:** the code contains no HCP web links today. Use the Trinity app's own job page (`/app/jobs/{id}`), which exists and requires sign-in. Add a direct HCP link once someone has confirmed the address format in a browser.

## 7. Implementation plan

Each step ends in something that can be checked.

**Step 0. Measure the data (needs approval; read-only).**
- Run the existing dry run of `scripts/backfill-job-line-items.mts` (three HCP reads, no writes).
- Count in the database: jobs still missing line items, earliest job date, jobs mentioning Navien by source, how many name a model, and how many have install or maintenance wording. Output is counts only, with no customer details (`scripts/measure-equipment-evidence.mts`).
- Someone with HCP access checks how many Property Profile items exist, whether service plans are used, and tries the CSV export.
- **Decision point:** if most Navien jobs name no model or no work type, start with the Property Profile import instead of text rules.

**Step 1. Access.** Add `MCP_MAINTENANCE_USERS` using the price book editor's pattern. An empty list means nobody. Pass the caller into `createJobsMcpServer`, and check access inside each tool as well as in the tool list.

**Step 2. Rules, tests first.** New `src/lib/equipment/`: `catalog.ts` (families, wording, intervals), `classify.ts`, `units.ts`, `opportunities.ts`. All pure functions with no database access.

**Step 3. Data reads.** `src/lib/mcp/jobs/equipmentQueries.ts`: uncapped, ordered reads that fail with an error if any page fails, plus the coverage counts. Fetch appointments for multi-visit jobs if step 0 shows Trinity uses them.

**Step 4. Tools.** Add the two tools in their own file (`server.ts` is already 640 lines). Improve `search_jobs`. Fix the silent page limit in `followUpQueries.ts`. Update the connector instructions so ChatGPT picks the right list.

**Step 5. Rollout.** See section 9.

**Later, only if needed:** Property Profile CSV import, saved staff corrections ("this unit was replaced"), other brands. Booking and customer contact stay out of scope.

## 8. Acceptance tests

Synthetic fixtures only.

| # | Case | Expected |
|---|---|---|
| 1 | Two models at one address, one serviced | Only the other is overdue |
| 2 | Two units, maintenance job doesn't say which | Neither reset; both need review |
| 3 | Same install on the job and its invoice, or on two linked jobs | One unit, one row |
| 4 | Installed 3 months ago | Not listed |
| 5 | Installed 14 months ago, no maintenance | Overdue from month 12 |
| 6 | Descaled 5 months ago | Not listed |
| 7 | Repair 2 months ago, last maintenance 20 months ago | Still overdue |
| 8 | Drain cleaning last month at the same address | Still overdue |
| 9 | Maintenance booked next week | `already_scheduled` |
| 10 | Unrelated job booked next week | Listed, booking shown |
| 11 | Matching job waiting to be scheduled | `already_scheduled` |
| 12 | Brand only in a note, or no date | `insufficient_evidence` |
| 13 | "Replaced old Navien with Rinnai" | No new Navien unit |
| 14 | Canceled install | Ignored |
| 15 | Same customer, two properties | Separate locations |
| 16 | More than 1,000 matching rows | All read; totals exact |
| 17 | A page fails partway | Error, never a partial list |
| 18 | Some jobs lack line items | `complete: false` with the count |
| 19 | Login not on the allowlist | Tools not listed, and refused if called directly |
| 20 | Dave and Ella, tested separately | Both work |
| 21 | Output check | No amounts, emails or full notes |
| 22 | Existing tests | All 410 still pass |

## 9. Rollout

1. Deploy with `MCP_MAINTENANCE_USERS` empty. Check that the existing Trinity Jobs and price book tools work as before.
2. Add one test user. Compare **20 locations** with the actual HCP records: 10 listed as overdue, 5 marked already scheduled, 5 needing review. Also pick 10 known Navien customers from HCP and check none are missing.
3. Suggested bar: every overdue row is genuinely overdue with nothing booked, and at least 9 of the 10 known customers are found. Fix the rules and repeat if not.
4. Add Dave, then Ella, each from their own ChatGPT login. A workspace admin must click **Refresh** on the plugin, or the new tools won't appear.
5. Ella reviews the first page and marks what is wrong before anyone is contacted.
6. **To undo:** empty `MCP_MAINTENANCE_USERS` and redeploy. The rest of Trinity Jobs is unaffected.

## 10. Decisions needed

| # | Decision | Recommendation |
|---|---|---|
| 1 | Approve the step 0 read-only checks | Yes; the design depends on the result |
| 2 | Which services count as Navien maintenance (Dave) | Descale/flush for tankless; annual service or tune-up for boilers |
| 3 | Is 12 months right for every family (Dave) | Yes to start |
| 4 | How to know who is on a service plan | A `service plan` customer tag, unless HCP offers an export |
| 5 | Should `get_job` notes and `get_money_summary` stay open to every Trinity login | Restrict them, as a separate change |
