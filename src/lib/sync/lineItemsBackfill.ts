// The one-off history fill behind scripts/backfill-job-line-items.mts, kept
// here so it can be tested without HCP or Supabase. Dry run by default: it
// counts the pending jobs and fetches a small sample from HCP, printing the
// HTTP status and the response's keys so the owner can check the live
// endpoint matches housecall.v1.yaml before anything is stored. Writes
// nothing. With apply it fetches every pending job's line items, one HCP call
// each, sequentially, backing off on 429s, with the same 404 guard and failure
// backoff as the cron (src/lib/sync/lineItems.ts).
import type { SupabaseClient } from "@supabase/supabase-js";
import type { HcpLineItem } from "@/lib/housecall/types";
import {
  LineItemRun,
  fetchJobLineItems,
  listPendingLineItemJobs,
  mapLineItem,
  type LineItemSource,
} from "./lineItems";

export interface BackfillOptions {
  apply: boolean;
  limit?: number; // at most this many jobs (apply), default all pending
  sample?: number; // jobs fetched for the dry-run preview, default 3
  maxRetries?: number; // per job, on 429, default 5
  backoffMs?: number; // first 429 wait, doubled each retry, default 15s
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
}

export interface BackfillSummary {
  dryRun: boolean;
  pending: number;
  planned: number; // jobs this run would fetch (one HCP call each)
  processed: number;
  stored: number;
  gone: number; // HCP 404 (with other jobs fetching fine): stored as no line items
  items: number;
  failed: number;
  aborted: boolean; // stopped on repeated rate limiting, or every fetch 404ing
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const list = (keys: string[]) => (keys.length > 0 ? keys.join(", ") : "(none)");

export const SHAPE_ADVICE =
  "Check the status and keys above before --apply: housecall.v1.yaml says HTTP 200 with top-level keys url, data, and items with id, name, description, unit_price, quantity, kind. A 404 on every job, or other keys, means the endpoint differs from the spec.";

export async function backfillJobLineItems(
  supabase: SupabaseClient,
  hcp: LineItemSource,
  opts: BackfillOptions
): Promise<BackfillSummary> {
  const sleep = opts.sleep ?? wait;
  const pending = await listPendingLineItemJobs(supabase);
  const planned = Math.min(pending.length, opts.limit ?? pending.length);
  const summary: BackfillSummary = {
    dryRun: !opts.apply,
    pending: pending.length,
    planned,
    processed: 0,
    stored: 0,
    gone: 0,
    items: 0,
    failed: 0,
    aborted: false,
  };
  opts.log(`${pending.length} jobs need their line items fetched; this run covers ${planned} (${planned} HCP API calls).`);

  if (!opts.apply) {
    const sample = pending.slice(0, Math.min(planned, opts.sample ?? 3));
    for (const job of sample) {
      try {
        let rawItems: HcpLineItem[];
        if (hcp.inspectJobLineItems) {
          const shape = await hcp.inspectJobLineItems(job.id);
          opts.log(
            `  ${job.id}: HTTP ${shape.status}; top-level keys: ${list(shape.topLevelKeys)}; first item keys: ${list(shape.firstItemKeys)}`
          );
          rawItems = shape.items;
        } else {
          rawItems = await hcp.listJobLineItems(job.id);
        }
        const items = rawItems.map((it, i) => mapLineItem(job.id, it, i));
        summary.processed += 1;
        summary.items += items.length;
        opts.log(`  ${job.id}: ${items.length} line items`);
        for (const it of items) opts.log(`    - ${it.name ?? "(no name)"}${it.description ? ` | ${it.description}` : ""}`);
      } catch (err) {
        summary.failed += 1;
        opts.log(`  ${job.id}: fetch failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (sample.length > 0) opts.log(SHAPE_ADVICE);
    opts.log("Dry run: nothing was written. Re-run with --apply to store line items.");
    return summary;
  }

  const maxRetries = opts.maxRetries ?? 5;
  const backoffMs = opts.backoffMs ?? 15_000;
  const run = new LineItemRun(supabase, { nowMs: opts.nowMs ?? Date.now, warn: opts.log });
  for (const job of pending.slice(0, planned)) {
    let result = await fetchJobLineItems(hcp, job.id);
    for (let attempt = 0; result.kind === "rate_limited" && attempt < maxRetries; attempt++) {
      const ms = backoffMs * 2 ** attempt;
      opts.log(`  rate limited at ${job.id}; waiting ${Math.round(ms / 1000)}s`);
      await sleep(ms);
      result = await fetchJobLineItems(hcp, job.id);
    }
    const outcome = await run.handle(job, result);
    if (outcome === "rate_limited") {
      opts.log(`Still rate limited after ${maxRetries} retries; stopping. Re-run to continue where this stopped.`);
      summary.aborted = true;
      break;
    }
    if (outcome === "tripped") {
      opts.log(
        "Stopped: 5 fetches in a row returned 404. Those jobs back off; a re-run moves past them. If every re-run stops here too, the endpoint differs from the spec: fix the client first."
      );
      summary.aborted = true;
      break;
    }
    summary.processed += 1;
    if (summary.processed % 100 === 0) opts.log(`  ${summary.processed}/${planned} jobs done`);
  }
  await run.finish();
  summary.stored = run.stored;
  summary.gone = run.gone;
  summary.items = run.items;
  summary.failed = run.failed;
  opts.log(
    `Stored line items for ${summary.stored} jobs (${summary.items} items, ${summary.gone} no longer in HCP); ${summary.failed} failed and will be retried later.`
  );
  return summary;
}
