// Job line items: the record book behind "search all historical jobs ... line
// items ... for keywords and equipment models" (2026-12-13 call).
//
// HCP returns a job's line items only from GET /jobs/{job_id}/line_items, one
// API call per job, so they can't ride along with the paged /jobs sync. Which
// jobs need a fetch is kept in the database instead: job_line_item_syncs
// records the job's HCP updated_at each time its line items are stored, and
// the jobs_pending_line_items view (migration 0013) lists every job that was
// never stored or has changed since. That makes the work incremental and
// self-healing:
//
//   - steady state, the cron fetches only the handful of jobs the /jobs sync
//     just brought in new or changed;
//   - a fetch that fails is recorded with a backoff (15 minutes, doubling) so
//     a few always-failing jobs can't take the whole per-run cap; after 5
//     failures the job waits until it changes in HCP;
//   - a 404 is only taken as "this job has no line items any more" once
//     another job in the same run fetched fine. If the first 5 fetches of a
//     run all 404, the endpoint may be wrong, so the run stops; those 5 jobs
//     are recorded as failures (backing off, so the queue moves on to other
//     jobs next run) but never as having no line items, and never parked;
//   - the ~3k-job history is filled by scripts/backfill-job-line-items.mts in
//     one local run (no timeout), or, if that never runs, by the cron's
//     per-run cap a batch at a time.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { HcpLineItem } from "@/lib/housecall/types";
import type { LineItemsInspection } from "@/lib/housecall/client";

export interface LineItemSource {
  listJobLineItems(jobId: string, opts?: { timeoutMs?: number }): Promise<HcpLineItem[]>;
  inspectJobLineItems?(jobId: string): Promise<LineItemsInspection>;
}

export interface PendingJob {
  id: string;
  job_updated_at: string | null;
  failed_for_updated_at?: string | null;
  attempts?: number | null;
}

// A steady-state run sees a few changed jobs; 40 leaves room for a busy
// quarter hour. Each fetch is one sequential HCP call (~0.3s), so the cap
// costs at most ~15s of the cron's 300s, and the deadline below bounds it
// even if HCP is slow.
export const DEFAULT_LINE_ITEMS_MAX_PER_RUN = 40;
export const DEFAULT_LINE_ITEMS_DEADLINE_MS = 60_000;

// Matches the jobs_pending_line_items view in migration 0013.
export const MAX_FAILED_ATTEMPTS = 5;
const FIRST_BACKOFF_MS = 15 * 60_000;
const MAX_BACKOFF_MS = 24 * 3_600_000;

// This many 404s in a row, with no successful fetch in the run, may mean the
// endpoint is wrong rather than that every job was deleted.
export const NOT_FOUND_TRIP = 5;
export const NOT_FOUND_WARNING =
  "[line-items] every fetch returned 404 — check the endpoint (GET /jobs/{id}/line_items). Stopped this run; those jobs back off and none was marked as having no line items.";

const PENDING_COLUMNS = "id, job_updated_at, failed_for_updated_at, attempts";
const PAGE_SIZE = 1000;
// A server that ignores range() would otherwise page forever.
export const MAX_PAGES = 100;
// Below this, a fetch would mostly time out and record a spurious failure.
const MIN_FETCH_MS = 2_000;

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function mapLineItem(jobId: string, item: HcpLineItem, index: number) {
  return {
    // Every documented line item has an id. The fallback only keeps a
    // malformed one from failing the whole job's upsert.
    id: str(item.id) ?? `${jobId}:${index}`,
    job_id: jobId,
    position: num(item.order_index) ?? index,
    name: str(item.name),
    description: str(item.description),
    kind: str(item.kind),
    quantity: num(item.quantity),
    unit_price_cents: num(item.unit_price),
    amount_cents: num(item.amount),
    unit_of_measure: str(item.unit_of_measure),
    service_item_id: str(item.service_item_id),
    service_item_type: str(item.service_item_type),
    raw: item,
    updated_at: new Date().toISOString(),
  };
}

// Replaces the job's stored line items with `items`, then marks the job as
// stored for `jobUpdatedAt` and clears any failure record. Upserts first and
// only then deletes the job's rows that are no longer in HCP, so a failure at
// any step leaves the old line items searchable; the marker is written last,
// so a failed job stays pending and a later run finishes the job.
export async function storeJobLineItems(
  supabase: SupabaseClient,
  jobId: string,
  jobUpdatedAt: string | null,
  items: HcpLineItem[]
): Promise<number> {
  const rows = items.map((item, i) => mapLineItem(jobId, item, i));
  if (rows.length > 0) {
    const ins = await supabase.from("job_line_items").upsert(rows, { onConflict: "job_id,id" });
    if (ins.error) throw new Error(`job_line_items upsert failed for ${jobId}: ${ins.error.message}`);
  }
  const existing = await supabase.from("job_line_items").select("id").eq("job_id", jobId);
  if (existing.error) throw new Error(`job_line_items read failed for ${jobId}: ${existing.error.message}`);
  const keep = new Set(rows.map((r) => r.id));
  const stale = ((existing.data ?? []) as { id: string }[]).map((r) => r.id).filter((id) => !keep.has(id));
  if (stale.length > 0) {
    const del = await supabase.from("job_line_items").delete().eq("job_id", jobId).in("id", stale);
    if (del.error) throw new Error(`job_line_items delete failed for ${jobId}: ${del.error.message}`);
  }
  const mark = await supabase.from("job_line_item_syncs").upsert({
    job_id: jobId,
    job_updated_at: jobUpdatedAt,
    item_count: rows.length,
    synced_at: new Date().toISOString(),
    failed_for_updated_at: null,
    attempts: 0,
    last_error: null,
    next_try_at: null,
  });
  if (mark.error) throw new Error(`job_line_item_syncs upsert failed for ${jobId}: ${mark.error.message}`);
  return rows.length;
}

export function backoffMs(attempts: number): number {
  return Math.min(FIRST_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

// Records one more failure for this version of the job. Leaves the "stored"
// columns alone, so a job that once had line items keeps them meanwhile.
// `park: false` (the all-404 guard) backs the job off but never takes it to
// the parking limit: if the endpoint was the problem, the job must come back
// once it is fixed.
export async function recordLineItemFailure(
  supabase: SupabaseClient,
  job: PendingJob,
  error: string,
  nowMs: number,
  opts: { park?: boolean } = {}
): Promise<number> {
  const sameVersion = (job.failed_for_updated_at ?? null) === (job.job_updated_at ?? null) && (job.attempts ?? 0) > 0;
  let attempts = sameVersion ? (job.attempts ?? 0) + 1 : 1;
  if (opts.park === false) attempts = Math.min(attempts, MAX_FAILED_ATTEMPTS - 1);
  const { error: err } = await supabase.from("job_line_item_syncs").upsert({
    job_id: job.id,
    failed_for_updated_at: job.job_updated_at,
    attempts,
    last_error: error.slice(0, 500),
    next_try_at: new Date(nowMs + backoffMs(attempts)).toISOString(),
  });
  if (err) throw new Error(`job_line_item_syncs failure record failed for ${job.id}: ${err.message}`);
  return attempts;
}

// Jobs whose line items need fetching. With `limit`, the most recently changed
// first (the cron); without, every pending job (the backfill). Paging moves on
// by the rows actually returned and stops at an empty page, so a PostgREST
// max-rows below PAGE_SIZE can't silently skip rows.
export async function listPendingLineItemJobs(
  supabase: SupabaseClient,
  opts: { limit?: number } = {}
): Promise<PendingJob[]> {
  if (opts.limit !== undefined) {
    const { data, error } = await supabase
      .from("jobs_pending_line_items")
      .select(PENDING_COLUMNS)
      .order("job_updated_at", { ascending: false, nullsFirst: false })
      .limit(opts.limit);
    if (error) throw new Error(`pending line items query failed: ${error.message}`);
    return (data ?? []) as PendingJob[];
  }
  const out: PendingJob[] = [];
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) {
      console.error(`[line-items] pending list stopped after ${MAX_PAGES} pages (${out.length} jobs); is range() being ignored?`);
      break;
    }
    const { data, error } = await supabase
      .from("jobs_pending_line_items")
      .select(PENDING_COLUMNS)
      .order("id", { ascending: true })
      .range(out.length, out.length + PAGE_SIZE - 1);
    if (error) throw new Error(`pending line items query failed: ${error.message}`);
    const rows = (data ?? []) as PendingJob[];
    if (rows.length === 0) break;
    out.push(...rows);
  }
  return out;
}

export type FetchResult =
  | { kind: "ok"; items: HcpLineItem[] }
  | { kind: "not_found" }
  | { kind: "rate_limited"; error: string }
  | { kind: "failed"; error: string };

const statusOf = (err: unknown) =>
  typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : null;

// One HCP call. Never throws: a timeout (abort) or any other error is "failed".
export async function fetchJobLineItems(hcp: LineItemSource, jobId: string, timeoutMs?: number): Promise<FetchResult> {
  try {
    const items = await hcp.listJobLineItems(jobId, timeoutMs === undefined ? undefined : { timeoutMs });
    return { kind: "ok", items };
  } catch (err) {
    const status = statusOf(err);
    if (status === 404) return { kind: "not_found" };
    if (status === 429) return { kind: "rate_limited", error: message(err) };
    return { kind: "failed", error: message(err) };
  }
}

export type HandleOutcome = "stored" | "gone" | "held" | "tripped" | "failed" | "rate_limited";

// Applies fetch results to the database for one run (a cron pass or a
// backfill), keeping the 404 guard's state across jobs. Never throws: a
// database error for one job is logged and counted as a failure.
export class LineItemRun {
  stored = 0; // jobs whose line items were stored, including 404s stored as none
  gone = 0; // of those, 404s
  items = 0;
  failed = 0;
  tripped = false;
  private seenSuccess = false;
  private held: PendingJob[] = [];

  constructor(
    private supabase: SupabaseClient,
    private opts: { nowMs: () => number; warn: (line: string) => void }
  ) {}

  async handle(job: PendingJob, result: FetchResult): Promise<HandleOutcome> {
    if (result.kind === "rate_limited") return "rate_limited";
    if (result.kind === "failed") {
      await this.fail(job, result.error);
      return "failed";
    }
    if (result.kind === "not_found") {
      if (this.seenSuccess) return (await this.storeGone(job)) ? "gone" : "failed";
      this.held.push(job);
      if (this.held.length >= NOT_FOUND_TRIP) {
        // Recorded as failures, not "no line items": maybe they were deleted
        // in HCP, maybe the endpoint is wrong. Either way they back off, so
        // the next run reaches other jobs instead of hitting the same five.
        this.tripped = true;
        this.opts.warn(NOT_FOUND_WARNING);
        const held = this.held;
        this.held = [];
        for (const h of held) await this.fail(h, "HTTP 404 on every fetch so far in this run", { park: false });
        return "tripped";
      }
      return "held";
    }
    try {
      this.items += await storeJobLineItems(this.supabase, job.id, job.job_updated_at, result.items);
      this.stored += 1;
    } catch (err) {
      await this.fail(job, message(err));
      return "failed";
    }
    this.seenSuccess = true;
    const held = this.held;
    this.held = [];
    for (const h of held) await this.storeGone(h);
    return "stored";
  }

  // End of run. 404s that no successful fetch vouched for are recorded as
  // failures (so they back off), never as "no line items".
  async finish(): Promise<void> {
    const held = this.held;
    this.held = [];
    for (const h of held) {
      await this.fail(h, "HTTP 404, and no other job fetched successfully in the same run", { park: false });
    }
  }

  private async storeGone(job: PendingJob): Promise<boolean> {
    try {
      await storeJobLineItems(this.supabase, job.id, job.job_updated_at, []);
      this.stored += 1;
      this.gone += 1;
      return true;
    } catch (err) {
      await this.fail(job, message(err));
      return false;
    }
  }

  private async fail(job: PendingJob, error: string, opts: { park?: boolean } = {}): Promise<void> {
    this.failed += 1;
    this.opts.warn(`[line-items] job ${job.id} failed: ${error}`);
    try {
      await recordLineItemFailure(this.supabase, job, error, this.opts.nowMs(), opts);
    } catch (err) {
      this.opts.warn(`[line-items] ${message(err)}`);
    }
  }
}

export interface LineItemPassResult {
  pending: number; // pending jobs picked up this run (at most the cap)
  stored: number; // jobs whose line items were stored (incl. 404s stored as none)
  items: number;
  failed: number;
  stoppedEarly: "rate_limited" | "deadline" | "all_not_found" | null;
}

// The cron's capped pass. Never throws for a single job: a failing job is
// logged and backs off. A 429, the deadline or the all-404 guard ends the
// pass; the rest stay pending for the next run.
export async function syncPendingJobLineItems(
  supabase: SupabaseClient,
  hcp: LineItemSource,
  opts: { max: number; deadlineMs?: number; nowMs?: () => number }
): Promise<LineItemPassResult> {
  const result: LineItemPassResult = { pending: 0, stored: 0, items: 0, failed: 0, stoppedEarly: null };
  if (opts.max <= 0) return result;
  const nowMs = opts.nowMs ?? Date.now;
  const deadline = nowMs() + (opts.deadlineMs ?? DEFAULT_LINE_ITEMS_DEADLINE_MS);

  const jobs = await listPendingLineItemJobs(supabase, { limit: opts.max });
  result.pending = jobs.length;
  const run = new LineItemRun(supabase, { nowMs, warn: (line) => console.error(line) });
  for (const job of jobs) {
    const left = deadline - nowMs();
    if (left < MIN_FETCH_MS) {
      result.stoppedEarly = "deadline";
      break;
    }
    const outcome = await run.handle(job, await fetchJobLineItems(hcp, job.id, left));
    if (outcome === "rate_limited") {
      console.error(`[line-items] rate limited by Housecall Pro at job ${job.id}; stopping this run`);
      result.stoppedEarly = "rate_limited";
      break;
    }
    if (outcome === "tripped") {
      result.stoppedEarly = "all_not_found";
      break;
    }
  }
  await run.finish();
  result.stored = run.stored;
  result.items = run.items;
  result.failed = run.failed;
  return result;
}
