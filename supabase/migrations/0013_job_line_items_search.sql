-- supabase/migrations/0013_job_line_items_search.sql
--
-- Job history record book for the Trinity Jobs connector (ChatGPT): every
-- job's line items, plus search support for invoice line items, job notes and
-- job tags. Asked for on the 2026-12-13 call: "Search all historical jobs,
-- invoice descriptions, line items, tags, and notes for keywords and equipment
-- models."
--
-- Applied by hand in the Supabase SQL editor, like 0009-0011. Apply it BEFORE
-- deploying the code that reads it: search_jobs queries job_line_items and
-- invoices.items_text, and fails (with a generic "try again" message) until
-- both exist. The cron's line-item pass logs an error and skips until then;
-- the rest of the sync is unaffected. Safe to run once; not re-runnable as is
-- (plain create table / add column).
--
-- Numbered 0013 because 0012 is domain_watch (feat/domain-watch). Nothing here
-- depends on 0012, so the two can be applied in either order.
--
-- No foreign keys, as in 0004/0005: these mirror Housecall Pro, which does not
-- guarantee referential completeness.

-- Substring (ilike '%word%') search over free text needs trigram indexes.
-- Supabase installs extensions into the `extensions` schema, which is on the
-- default search_path, so the operator class below is left unqualified: that
-- also works if pg_trgm was already installed somewhere else.
create extension if not exists pg_trgm with schema extensions;

-- One row per HCP job line item (GET /jobs/{job_id}/line_items). Replaced as a
-- set for a job each time that job's line items are fetched.
-- Keyed on (job_id, id): HCP doesn't promise line item ids are unique across
-- jobs, and an upsert must never move a row from one job to another.
create table job_line_items (
  id                text not null,          -- HCP line item id
  job_id            text not null,          -- soft reference to jobs.id
  position          integer,                -- order_index on the job
  name              text,
  description       text,
  kind              text,                   -- materials | labor | fixed discount | ...
  quantity          numeric,
  unit_price_cents  numeric,                -- cents, HCP's money convention
  amount_cents      numeric,
  unit_of_measure   text,
  service_item_id   text,                   -- price book item, when it came from one
  service_item_type text,
  raw               jsonb not null,
  updated_at        timestamptz not null default now(),
  primary key (job_id, id)
);

create index job_line_items_name_trgm_idx on job_line_items using gin (name gin_trgm_ops);
create index job_line_items_description_trgm_idx on job_line_items using gin (description gin_trgm_ops);

-- Which version of each job its line items were last stored for, and how
-- fetching it has been failing. A job whose HCP updated_at differs from
-- job_updated_at (or that has no row) is pending. Kept apart from
-- job_line_items so a job with no line items is still marked.
--
-- Failures back off instead of being retried first on every run (the pending
-- list is newest-change first, so a few always-failing jobs would otherwise
-- take the whole per-run cap forever): next_try_at doubles from 15 minutes,
-- and after 5 failures for the same HCP version the job waits until it
-- changes in HCP (failed_for_updated_at no longer matches). 404s that no
-- other successful fetch in the run vouched for back off but never park (see
-- src/lib/sync/lineItems.ts). To retry every parked job at once, e.g. after
-- fixing the client: update job_line_item_syncs set attempts = 0, next_try_at = null;
create table job_line_item_syncs (
  job_id                text primary key,
  job_updated_at        text,               -- jobs.raw->>'updated_at' when items were last stored
  item_count            integer,            -- null until items were stored once
  synced_at             timestamptz,
  failed_for_updated_at text,               -- the job version the failures below are for
  attempts              integer not null default 0,
  last_error            text,
  next_try_at           timestamptz
);

-- Jobs whose line items need fetching: never stored, or the job changed in
-- HCP since, and not backing off after failures. Read by the cron (a capped
-- batch per run) and by scripts/backfill-job-line-items.mts. security_invoker
-- so the view checks the caller's rights on the underlying tables, not the
-- owner's.
create view jobs_pending_line_items with (security_invoker = true) as
select
  j.id,
  j.raw->>'updated_at' as job_updated_at,
  s.failed_for_updated_at,
  coalesce(s.attempts, 0) as attempts
from jobs j
left join job_line_item_syncs s on s.job_id = j.id
-- item_count is null until a job's line items were stored once, so a job with
-- no HCP updated_at that only ever failed (job_updated_at null = null) still
-- shows up.
where (s.job_id is null or s.item_count is null or s.job_updated_at is distinct from j.raw->>'updated_at')
  -- Every term is coalesced so a missing sync row or a null never turns the
  -- whole test into null (which would hide the job).
  and not (
    coalesce(s.attempts, 0) > 0
    and s.failed_for_updated_at is not distinct from j.raw->>'updated_at'
    and (s.attempts >= 5 or coalesce(s.next_try_at > now(), false))
  );

-- Invoice line items already arrive with every invoice (raw->'items', synced
-- by the invoice reconcile). This column holds just their names and
-- descriptions, so a search for "type" or "amount" doesn't match every
-- invoice's JSON keys. Stored and generated: nothing in the app writes it.
alter table invoices add column items_text text generated always as (
  jsonb_path_query_array(raw, '$.items[*].name')::text
  || ' ' ||
  jsonb_path_query_array(raw, '$.items[*].description')::text
) stored;

create index invoices_items_text_trgm_idx on invoices using gin (items_text gin_trgm_ops);
create index jobs_notes_trgm_idx on jobs using gin (notes gin_trgm_ops);
create index jobs_raw_tags_trgm_idx on jobs using gin ((raw->>'tags') gin_trgm_ops);

-- Same lockdown as 0011: only the service-role client reads these.
alter table job_line_items enable row level security;
alter table job_line_item_syncs enable row level security;
revoke all on table job_line_items from anon, authenticated;
revoke all on table job_line_item_syncs from anon, authenticated;
revoke all on table jobs_pending_line_items from anon, authenticated;
