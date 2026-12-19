// The one-off history fill behind scripts/backfill-job-line-items.mts, kept
// here so it can be tested without HCP or Supabase. Dry run by default: it
// counts the pending jobs and fetches a small sample from HCP to show what
// would be stored, and writes nothing. With apply it fetches every pending
// job's line items, one HCP call each, sequentially, backing off on 429s.
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  fetchAndStoreJobLineItems,
  listPendingLineItemJobs,
  mapLineItem,
  type LineItemFetchOutcome,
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
}

export interface BackfillSummary {
  dryRun: boolean;
  pending: number;
  planned: number; // jobs this run would fetch (one HCP call each)
  processed: number;
  stored: number;
  gone: number; // HCP 404: stored as no line items
  items: number;
  failed: number;
  aborted: boolean; // stopped on repeated rate limiting
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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
        const items = (await hcp.listJobLineItems(job.id)).map((it, i) => mapLineItem(job.id, it, i));
        summary.processed += 1;
        summary.items += items.length;
        opts.log(`  ${job.id}: ${items.length} line items`);
        for (const it of items) opts.log(`    - ${it.name ?? "(no name)"}${it.description ? ` | ${it.description}` : ""}`);
      } catch (err) {
        summary.failed += 1;
        opts.log(`  ${job.id}: fetch failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    opts.log("Dry run: nothing was written. Re-run with --apply to store line items.");
    return summary;
  }

  const maxRetries = opts.maxRetries ?? 5;
  const backoffMs = opts.backoffMs ?? 15_000;
  for (const job of pending.slice(0, planned)) {
    // A storage error fails this job only; it stays pending for a re-run.
    const run = (): Promise<LineItemFetchOutcome> =>
      fetchAndStoreJobLineItems(supabase, hcp, job).catch((err: unknown) => ({
        kind: "failed" as const,
        items: 0,
        error: err instanceof Error ? err.message : String(err),
      }));
    let outcome = await run();
    for (let attempt = 0; outcome.kind === "rate_limited" && attempt < maxRetries; attempt++) {
      const ms = backoffMs * 2 ** attempt;
      opts.log(`  rate limited at ${job.id}; waiting ${Math.round(ms / 1000)}s`);
      await sleep(ms);
      outcome = await run();
    }
    if (outcome.kind === "rate_limited") {
      opts.log(`Still rate limited after ${maxRetries} retries; stopping. Re-run to continue where this stopped.`);
      summary.aborted = true;
      break;
    }
    summary.processed += 1;
    if (outcome.kind === "failed") {
      summary.failed += 1;
      opts.log(`  ${job.id}: failed: ${outcome.error}`);
    } else {
      summary.stored += 1;
      summary.items += outcome.items;
      if (outcome.kind === "gone") summary.gone += 1;
    }
    if (summary.processed % 100 === 0) opts.log(`  ${summary.processed}/${planned} jobs done`);
  }
  opts.log(
    `Stored line items for ${summary.stored} jobs (${summary.items} items, ${summary.gone} no longer in HCP); ${summary.failed} failed and stay pending.`
  );
  return summary;
}
