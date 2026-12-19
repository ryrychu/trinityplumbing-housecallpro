-- supabase/migrations/0012_domain_watch.sql
--
-- Last seen registration state of each watched domain, for the daily
-- /api/cron/domain-watch check (src/lib/domainWatch/watch.ts). The cron posts
-- to Slack when a fresh RDAP lookup differs from this row, or when there is no
-- row yet, and saves the new state only after the post succeeds. Any change in
-- registration, status codes, expiry, registrar or the record's "last changed"
-- date counts.
--
-- No existing table fits: sync_cursors holds one timestamp per key and
-- notifications_sent records "sent once ever", while this needs the last
-- status codes, expiry and registrar to compare against.
create table domain_watch (
  domain      text primary key,            -- lower-case, e.g. 'trinityplumbingandhvac.com'
  registered  boolean not null,            -- false = RDAP 404, free to register
  statuses    text[] not null default '{}',-- RDAP status codes, e.g. 'client hold', 'pending delete'
  expires_at  timestamptz,                 -- registry expiration event; null if none given
  registrar   text,                        -- registrar's name from RDAP
  last_changed_at timestamptz,             -- registry "last changed" event: the registrar's last edit
  checked_at  timestamptz not null default now(),  -- last successful lookup
  changed_at  timestamptz not null default now()   -- last time the state changed and was posted
);

-- Only the server touches this table, through the service-role key (which
-- bypasses RLS). RLS with no policies keeps the browser's anon key out.
alter table domain_watch enable row level security;
revoke all on table domain_watch from anon, authenticated;
