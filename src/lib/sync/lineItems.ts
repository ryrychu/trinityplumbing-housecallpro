// Job line items: the record book behind "search all historical jobs ... line
// items ... for keywords and equipment models" (2026-12-13 call).
//
// HCP returns a job's line items only from GET /jobs/{job_id}/line_items, one
// API call per job, so they can't ride along with the paged /jobs sync. Which
// jobs need a fetch is kept in the database instead: job_line_item_syncs
// records the job's HCP updated_at each time its line items are stored, and
// the jobs_pending_line_items view (migration 0013) lists every job that was
// never fetched or has changed since. That makes the work incremental and
// self-healing:
//
//   - steady state, the cron fetches only the handful of jobs the /jobs sync
//     just brought in new or changed;
//   - a fetch that fails leaves the job pending, so a later run retries it;
//   - the ~3k-job history is filled by scripts/backfill-job-line-items.mts in
//     one local run (no timeout), or, if that never runs, by the cron's
//     per-run cap a batch at a time.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { HcpLineItem } from "@/lib/housecall/types";

export interface LineItemSource {
  listJobLineItems(jobId: string): Promise<HcpLineItem[]>;
}

export interface PendingJob {
  id: string;
  job_updated_at: string | null;
}

// A steady-state run sees a few changed jobs; 40 leaves room for a busy
// quarter hour. Each fetch is one sequential HCP call (~0.3s), so the cap
// costs at most ~15s of the cron's 300s, and the deadline below bounds it
// even if HCP is slow.
export const DEFAULT_LINE_ITEMS_MAX_PER_RUN = 40;
export const DEFAULT_LINE_ITEMS_DEADLINE_MS = 60_000;

const PAGE_SIZE = 1000;

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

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
// fetched for `jobUpdatedAt`. Not one transaction: if the insert fails after
// the delete, the job briefly has no line items, but the marker isn't written,
// so the job stays pending and the next run puts them back.
export async function storeJobLineItems(
  supabase: SupabaseClient,
  jobId: string,
  jobUpdatedAt: string | null,
  items: HcpLineItem[]
): Promise<number> {
  const rows = items.map((item, i) => mapLineItem(jobId, item, i));
  const del = await supabase.from("job_line_items").delete().eq("job_id", jobId);
  if (del.error) throw new Error(`job_line_items delete failed for ${jobId}: ${del.error.message}`);
  if (rows.length > 0) {
    const ins = await supabase.from("job_line_items").upsert(rows);
    if (ins.error) throw new Error(`job_line_items upsert failed for ${jobId}: ${ins.error.message}`);
  }
  const mark = await supabase.from("job_line_item_syncs").upsert({
    job_id: jobId,
    job_updated_at: jobUpdatedAt,
    item_count: rows.length,
    synced_at: new Date().toISOString(),
  });
  if (mark.error) throw new Error(`job_line_item_syncs upsert failed for ${jobId}: ${mark.error.message}`);
  return rows.length;
}

// Jobs whose line items need fetching. With `limit`, the most recently changed
// first (the cron); without, every pending job, paged past PostgREST's
// 1000-row cap (the backfill).
export async function listPendingLineItemJobs(
  supabase: SupabaseClient,
  opts: { limit?: number } = {}
): Promise<PendingJob[]> {
  if (opts.limit !== undefined) {
    const { data, error } = await supabase
      .from("jobs_pending_line_items")
      .select("id, job_updated_at")
      .order("job_updated_at", { ascending: false, nullsFirst: false })
      .limit(opts.limit);
    if (error) throw new Error(`pending line items query failed: ${error.message}`);
    return (data ?? []) as PendingJob[];
  }
  const out: PendingJob[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("jobs_pending_line_items")
      .select("id, job_updated_at")
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`pending line items query failed: ${error.message}`);
    const rows = (data ?? []) as PendingJob[];
    out.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  return out;
}

export interface LineItemFetchOutcome {
  kind: "stored" | "gone" | "rate_limited" | "failed";
  items: number;
  error?: string;
}

const statusOf = (err: unknown) =>
  typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : null;

// Fetches and stores one job's line items. A job HCP no longer has (404) is
// stored as having none, so it stops being pending instead of costing a call
// every run forever.
export async function fetchAndStoreJobLineItems(
  supabase: SupabaseClient,
  hcp: LineItemSource,
  job: PendingJob
): Promise<LineItemFetchOutcome> {
  let items: HcpLineItem[];
  try {
    items = await hcp.listJobLineItems(job.id);
  } catch (err) {
    const status = statusOf(err);
    if (status === 404) {
      await storeJobLineItems(supabase, job.id, job.job_updated_at, []);
      return { kind: "gone", items: 0 };
    }
    const error = err instanceof Error ? err.message : String(err);
    return { kind: status === 429 ? "rate_limited" : "failed", items: 0, error };
  }
  return { kind: "stored", items: await storeJobLineItems(supabase, job.id, job.job_updated_at, items) };
}

export interface LineItemPassResult {
  pending: number; // pending jobs picked up this run (at most the cap)
  stored: number; // jobs whose line items were stored (incl. 404s stored as none)
  items: number;
  failed: number;
  stoppedEarly: "rate_limited" | "deadline" | null;
}

// The cron's capped pass. Never throws for a single job: one failing job is
// logged and stays pending. A 429 or the deadline ends the pass; the rest stay
// pending for the next run.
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
  for (const job of jobs) {
    if (nowMs() >= deadline) {
      result.stoppedEarly = "deadline";
      break;
    }
    let outcome: LineItemFetchOutcome;
    try {
      outcome = await fetchAndStoreJobLineItems(supabase, hcp, job);
    } catch (err) {
      outcome = { kind: "failed", items: 0, error: err instanceof Error ? err.message : String(err) };
    }
    if (outcome.kind === "rate_limited") {
      console.error(`[line-items] rate limited by Housecall Pro at job ${job.id}; stopping this run`);
      result.stoppedEarly = "rate_limited";
      break;
    }
    if (outcome.kind === "failed") {
      result.failed += 1;
      console.error(`[line-items] job ${job.id} failed: ${outcome.error}`);
      continue;
    }
    result.stored += 1;
    result.items += outcome.items;
  }
  return result;
}
