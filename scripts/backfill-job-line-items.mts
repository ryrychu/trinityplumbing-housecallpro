// One-off: fill job_line_items (migration 0013) for Trinity's whole job
// history, so search_jobs can find equipment and model numbers on old jobs.
// The cron keeps new and changed jobs current; this does the ~3k backlog in one
// go instead of 40 jobs per cron run.
//
// DRY RUN BY DEFAULT: counts the jobs still needing line items and fetches a
// sample of 3 from Housecall Pro to show what would be stored. Writes nothing.
//
// RUN THE DRY RUN FIRST AND CHECK ITS OUTPUT. For each sampled job it prints
// the HTTP status, the response's top-level keys and the first line item's
// keys. housecall.v1.yaml says: HTTP 200, top-level keys `url, data`, items
// with `id, name, description, unit_price, quantity, kind, ...`. This endpoint
// has not been called against the live account yet; if the dry run shows a
// 404 on every job or different keys, stop and fix the client before --apply.
// (--apply also stops by itself, marking nothing, if its first 5 fetches all
// return 404.)
//
// Usage (from the repo root, after migration 0013 is applied):
//   npx tsx scripts/backfill-job-line-items.mts                  # dry run
//   npx tsx scripts/backfill-job-line-items.mts --sample 10      # dry run, bigger preview
//   npx tsx scripts/backfill-job-line-items.mts --apply          # fetch and store all
//   npx tsx scripts/backfill-job-line-items.mts --apply --limit 200
//
// One HCP API call per job, one at a time; a 429 waits and retries. Safe to
// stop and re-run: a job is only marked done once its line items are stored,
// and a re-run picks up the jobs still pending.
//
// Reads NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and
// HOUSECALL_API_KEY from .env.local (real values, not Vercel's [SENSITIVE]).
import { readFileSync } from "node:fs";

let envFile: string;
try {
  envFile = readFileSync(".env.local", "utf8");
} catch {
  console.error(
    "No .env.local here. Run this from the repo root, with NEXT_PUBLIC_SUPABASE_URL,\n" +
      "SUPABASE_SERVICE_ROLE_KEY and HOUSECALL_API_KEY set in it."
  );
  process.exit(1);
}

for (const line of envFile.split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (!m) continue;
  // `vercel env pull` writes values double-quoted; strip one matching pair.
  process.env[m[1]] ??= m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
}

const REQUIRED = ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "HOUSECALL_API_KEY"];
const unusable = REQUIRED.filter((k) => !process.env[k] || process.env[k] === "[SENSITIVE]");
if (unusable.length > 0) {
  console.error(
    `Unusable in .env.local: ${unusable.join(", ")}\n\n` +
      "Values pulled from Vercel read [SENSITIVE] and can't be used. Copy the real ones\n" +
      "from the Supabase dashboard and Housecall Pro into .env.local by hand."
  );
  process.exit(1);
}

const args = process.argv.slice(2);
const numberArg = (name: string): number | undefined => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const n = Number(args[i + 1]);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`${name} needs a whole number, e.g. ${name} 100`);
    process.exit(1);
  }
  return n;
};

const apply = args.includes("--apply");
const limit = numberArg("--limit");
const sample = numberArg("--sample");

const { getSupabaseServerClient } = await import("@/lib/supabase/client");
const { HousecallClient } = await import("@/lib/housecall/client");
const { backfillJobLineItems } = await import("@/lib/sync/lineItemsBackfill");

const summary = await backfillJobLineItems(getSupabaseServerClient(), new HousecallClient(), {
  apply,
  limit,
  sample,
  log: (line) => console.log(line),
});

if (summary.aborted || summary.failed > 0) process.exitCode = 1;
