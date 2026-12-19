import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  listPendingLineItemJobs,
  mapLineItem,
  storeJobLineItems,
  syncPendingJobLineItems,
  type LineItemSource,
  type PendingJob,
} from "../lineItems";
import { backfillJobLineItems } from "../lineItemsBackfill";
import { HcpRequestError } from "@/lib/housecall/client";
import type { HcpLineItem } from "@/lib/housecall/types";

interface Op {
  table: string;
  op: "select" | "delete" | "upsert";
  rows?: unknown;
  eq?: [string, unknown];
  order?: [string, unknown];
  limit?: number;
  range?: [number, number];
}

// A stand-in Supabase client that records every operation. `pending` is what
// the jobs_pending_line_items view returns; `failOn` makes one table/op error.
function fakeSupabase(pending: PendingJob[], failOn?: { table: string; op: Op["op"] }) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const op: Op = { table, op: "select" };
      const reply = () => {
        if (failOn && failOn.table === table && failOn.op === op.op) {
          return { data: null, error: { message: `${table} ${op.op} down` } };
        }
        if (op.op === "select") {
          const rows = op.range ? pending.slice(op.range[0], op.range[1] + 1) : pending.slice(0, op.limit);
          return { data: rows, error: null };
        }
        return { data: null, error: null };
      };
      const builder = {
        select() {
          ops.push(op);
          return builder;
        },
        delete() {
          op.op = "delete";
          ops.push(op);
          return builder;
        },
        upsert(rows: unknown) {
          op.op = "upsert";
          op.rows = rows;
          ops.push(op);
          return builder;
        },
        eq(column: string, value: unknown) {
          op.eq = [column, value];
          return builder;
        },
        order(column: string, opts: unknown) {
          op.order = [column, opts];
          return builder;
        },
        limit(n: number) {
          op.limit = n;
          return builder;
        },
        range(a: number, b: number) {
          op.range = [a, b];
          return builder;
        },
        then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
          return Promise.resolve(reply()).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return { supabase: client as unknown as SupabaseClient, ops };
}

const WATER_HEATER: HcpLineItem = {
  id: "li_1",
  name: "Navien NPE-240A2 tankless install",
  description: "Removed 40 gal tank",
  unit_price: 525000,
  quantity: 1,
  amount: 525000,
  kind: "labor",
  order_index: 0,
  service_item_id: "pbs_9",
  service_item_type: "organizational",
};

function hcpWith(items: Record<string, HcpLineItem[] | Error>): LineItemSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async listJobLineItems(jobId: string) {
      calls.push(jobId);
      const v = items[jobId] ?? [];
      if (v instanceof Error) throw v;
      return v;
    },
  };
}

beforeEach(() => vi.restoreAllMocks());

describe("mapLineItem", () => {
  it("keeps the searchable and money fields, and the raw item", () => {
    const row = mapLineItem("job_1", WATER_HEATER, 0);
    expect(row).toMatchObject({
      id: "li_1",
      job_id: "job_1",
      position: 0,
      name: "Navien NPE-240A2 tankless install",
      description: "Removed 40 gal tank",
      kind: "labor",
      quantity: 1,
      unit_price_cents: 525000,
      amount_cents: 525000,
      service_item_id: "pbs_9",
      service_item_type: "organizational",
      raw: WATER_HEATER,
    });
  });

  it("gives an item with no id a stable one and blanks to null", () => {
    const row = mapLineItem("job_1", { name: "  ", description: "Flush" }, 3);
    expect(row.id).toBe("job_1:3");
    expect(row.position).toBe(3);
    expect(row.name).toBeNull();
    expect(row.description).toBe("Flush");
  });
});

describe("storeJobLineItems", () => {
  it("replaces the job's line items and marks the job fetched for its updated_at", async () => {
    const { supabase, ops } = fakeSupabase([]);
    const n = await storeJobLineItems(supabase, "job_1", "2026-12-01T10:00:00Z", [WATER_HEATER]);
    expect(n).toBe(1);
    expect(ops.map((o) => `${o.table}:${o.op}`)).toEqual([
      "job_line_items:delete",
      "job_line_items:upsert",
      "job_line_item_syncs:upsert",
    ]);
    expect(ops[0].eq).toEqual(["job_id", "job_1"]);
    expect((ops[1].rows as { id: string }[]).map((r) => r.id)).toEqual(["li_1"]);
    expect(ops[2].rows).toMatchObject({ job_id: "job_1", job_updated_at: "2026-12-01T10:00:00Z", item_count: 1 });
  });

  it("marks a job with no line items without inserting anything", async () => {
    const { supabase, ops } = fakeSupabase([]);
    await storeJobLineItems(supabase, "job_2", null, []);
    expect(ops.map((o) => `${o.table}:${o.op}`)).toEqual(["job_line_items:delete", "job_line_item_syncs:upsert"]);
    expect(ops[1].rows).toMatchObject({ job_id: "job_2", item_count: 0 });
  });

  it("does not mark the job when storing the items fails, so it stays pending", async () => {
    const { supabase, ops } = fakeSupabase([], { table: "job_line_items", op: "upsert" });
    await expect(storeJobLineItems(supabase, "job_1", null, [WATER_HEATER])).rejects.toThrow(
      "job_line_items upsert failed for job_1"
    );
    expect(ops.some((o) => o.table === "job_line_item_syncs")).toBe(false);
  });
});

describe("listPendingLineItemJobs", () => {
  it("with a limit, asks the view for the most recently changed jobs first", async () => {
    const { supabase, ops } = fakeSupabase([{ id: "job_1", job_updated_at: "x" }]);
    expect(await listPendingLineItemJobs(supabase, { limit: 40 })).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      table: "jobs_pending_line_items",
      limit: 40,
      order: ["job_updated_at", { ascending: false, nullsFirst: false }],
    });
  });

  it("without a limit, pages past the 1000-row cap", async () => {
    const pending = Array.from({ length: 1500 }, (_, i) => ({ id: `job_${i}`, job_updated_at: null }));
    const { supabase, ops } = fakeSupabase(pending);
    expect(await listPendingLineItemJobs(supabase)).toHaveLength(1500);
    expect(ops.map((o) => o.range)).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
  });
});

describe("syncPendingJobLineItems (the cron pass)", () => {
  const pending = [
    { id: "job_new", job_updated_at: "2026-12-18T15:00:00Z" },
    { id: "job_changed", job_updated_at: "2026-12-18T14:00:00Z" },
  ];

  it("fetches only pending jobs, up to the cap, and stores their line items", async () => {
    const { supabase, ops } = fakeSupabase(pending);
    const hcp = hcpWith({ job_new: [WATER_HEATER] });
    const result = await syncPendingJobLineItems(supabase, hcp, { max: 40 });
    expect(hcp.calls).toEqual(["job_new", "job_changed"]);
    expect(result).toEqual({ pending: 2, stored: 2, items: 1, failed: 0, stoppedEarly: null });
    const marks = ops.filter((o) => o.table === "job_line_item_syncs").map((o) => o.rows);
    expect(marks).toMatchObject([
      { job_id: "job_new", job_updated_at: "2026-12-18T15:00:00Z", item_count: 1 },
      { job_id: "job_changed", job_updated_at: "2026-12-18T14:00:00Z", item_count: 0 },
    ]);
    expect(ops[0].limit).toBe(40);
  });

  it("makes no HCP calls when nothing is pending", async () => {
    const { supabase } = fakeSupabase([]);
    const hcp = hcpWith({});
    expect(await syncPendingJobLineItems(supabase, hcp, { max: 40 })).toMatchObject({ pending: 0, stored: 0 });
    expect(hcp.calls).toEqual([]);
  });

  it("does nothing at all when the cap is 0", async () => {
    const { supabase, ops } = fakeSupabase(pending);
    const hcp = hcpWith({});
    await syncPendingJobLineItems(supabase, hcp, { max: 0 });
    expect(ops).toEqual([]);
    expect(hcp.calls).toEqual([]);
  });

  it("logs a failing job, leaves it pending and carries on", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { supabase, ops } = fakeSupabase(pending);
    const hcp = hcpWith({ job_new: new HcpRequestError(500, "boom") });
    const result = await syncPendingJobLineItems(supabase, hcp, { max: 40 });
    expect(result).toMatchObject({ stored: 1, failed: 1, stoppedEarly: null });
    expect(ops.filter((o) => o.table === "job_line_item_syncs").map((o) => (o.rows as PendingJob & { job_id: string }).job_id)).toEqual([
      "job_changed",
    ]);
  });

  it("stores a job HCP no longer has (404) as having no line items", async () => {
    const { supabase, ops } = fakeSupabase(pending.slice(0, 1));
    const hcp = hcpWith({ job_new: new HcpRequestError(404, "not found") });
    expect(await syncPendingJobLineItems(supabase, hcp, { max: 40 })).toMatchObject({ stored: 1, failed: 0 });
    expect(ops.find((o) => o.table === "job_line_item_syncs")?.rows).toMatchObject({ job_id: "job_new", item_count: 0 });
  });

  it("stops the run at a rate limit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { supabase } = fakeSupabase(pending);
    const hcp = hcpWith({ job_new: new HcpRequestError(429, "slow down") });
    const result = await syncPendingJobLineItems(supabase, hcp, { max: 40 });
    expect(result.stoppedEarly).toBe("rate_limited");
    expect(hcp.calls).toEqual(["job_new"]);
  });

  it("stops at the deadline", async () => {
    const { supabase } = fakeSupabase(pending);
    const hcp = hcpWith({});
    let t = 0;
    const result = await syncPendingJobLineItems(supabase, hcp, {
      max: 40,
      deadlineMs: 1000,
      nowMs: () => (t += 600),
    });
    expect(result.stoppedEarly).toBe("deadline");
    expect(hcp.calls).toEqual(["job_new"]);
  });
});

describe("backfillJobLineItems", () => {
  const pending = Array.from({ length: 5 }, (_, i) => ({ id: `job_${i}`, job_updated_at: `2026-0${i + 1}-01T00:00:00Z` }));

  it("dry run: counts pending jobs, previews a sample, and writes nothing", async () => {
    const { supabase, ops } = fakeSupabase(pending);
    const hcp = hcpWith({ job_0: [WATER_HEATER] });
    const lines: string[] = [];
    const summary = await backfillJobLineItems(supabase, hcp, { apply: false, log: (l) => lines.push(l) });

    expect(summary).toMatchObject({ dryRun: true, pending: 5, planned: 5, processed: 3, items: 1, stored: 0 });
    expect(hcp.calls).toEqual(["job_0", "job_1", "job_2"]);
    expect(ops.every((o) => o.op === "select")).toBe(true);
    expect(lines[0]).toBe("5 jobs need their line items fetched; this run covers 5 (5 HCP API calls).");
    expect(lines).toContain("    - Navien NPE-240A2 tankless install | Removed 40 gal tank");
    expect(lines.at(-1)).toBe("Dry run: nothing was written. Re-run with --apply to store line items.");
  });

  it("apply: stores every pending job up to the limit", async () => {
    const { supabase, ops } = fakeSupabase(pending);
    const hcp = hcpWith({ job_1: [WATER_HEATER], job_2: new HcpRequestError(404, "gone") });
    const summary = await backfillJobLineItems(supabase, hcp, { apply: true, limit: 3, log: () => {} });
    expect(summary).toMatchObject({ dryRun: false, planned: 3, processed: 3, stored: 3, gone: 1, items: 1, failed: 0 });
    expect(hcp.calls).toEqual(["job_0", "job_1", "job_2"]);
    expect(ops.filter((o) => o.table === "job_line_item_syncs")).toHaveLength(3);
  });

  it("apply: backs off on a rate limit and retries the same job", async () => {
    const { supabase } = fakeSupabase(pending.slice(0, 1));
    let calls = 0;
    const hcp: LineItemSource = {
      async listJobLineItems() {
        calls += 1;
        if (calls === 1) throw new HcpRequestError(429, "slow down");
        return [WATER_HEATER];
      },
    };
    const sleeps: number[] = [];
    const summary = await backfillJobLineItems(supabase, hcp, {
      apply: true,
      log: () => {},
      backoffMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toEqual([10]);
    expect(summary).toMatchObject({ stored: 1, items: 1, aborted: false });
  });

  it("apply: gives up after repeated rate limits, leaving the rest pending", async () => {
    const { supabase, ops } = fakeSupabase(pending);
    const hcp = hcpWith(Object.fromEntries(pending.map((p) => [p.id, new HcpRequestError(429, "slow down")])));
    const summary = await backfillJobLineItems(supabase, hcp, {
      apply: true,
      log: () => {},
      maxRetries: 2,
      backoffMs: 1,
      sleep: async () => {},
    });
    expect(summary).toMatchObject({ aborted: true, stored: 0 });
    expect(hcp.calls).toEqual(["job_0", "job_0", "job_0"]);
    expect(ops.some((o) => o.op !== "select")).toBe(false);
  });
});
