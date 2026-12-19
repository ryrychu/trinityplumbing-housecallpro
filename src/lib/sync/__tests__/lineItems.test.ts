import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  MAX_FAILED_ATTEMPTS,
  NOT_FOUND_WARNING,
  backoffMs,
  listPendingLineItemJobs,
  mapLineItem,
  recordLineItemFailure,
  storeJobLineItems,
  syncPendingJobLineItems,
  type LineItemSource,
} from "../lineItems";
import { SHAPE_ADVICE, backfillJobLineItems } from "../lineItemsBackfill";
import { HcpRequestError, type LineItemsInspection } from "@/lib/housecall/client";
import type { HcpLineItem } from "@/lib/housecall/types";

interface Op {
  table: string;
  op: "select" | "delete" | "upsert";
  rows?: unknown;
  upsertOpts?: unknown;
  eq?: [string, unknown];
  in?: [string, string[]];
  order?: [string, unknown];
  limit?: number;
  range?: [number, number];
}

type SyncRow = Record<string, unknown> & { job_id: string };

// An in-memory stand-in for the three tables and the jobs_pending_line_items
// view of migration 0013. The view's filter is written out below the way the
// SQL has it, evaluated at `clock()`. Records every operation.
function fakeDb(
  jobs: { id: string; updated_at: string | null }[],
  opts: { clock?: () => number; maxRows?: number; ignoreRange?: boolean } = {}
) {
  const clock = opts.clock ?? Date.now;
  const ops: Op[] = [];
  const syncs = new Map<string, SyncRow>();
  const items: Record<string, unknown>[] = [];
  let failOn: { table: string; op: Op["op"] } | null = null;

  const pending = () =>
    jobs
      .filter((j) => {
        const s = syncs.get(j.id);
        const changed = !s || s.item_count == null || s.job_updated_at !== j.updated_at;
        const attempts = (s?.attempts as number | undefined) ?? 0;
        const backingOff =
          attempts > 0 &&
          (s!.failed_for_updated_at ?? null) === j.updated_at &&
          (attempts >= MAX_FAILED_ATTEMPTS || (s!.next_try_at != null && Date.parse(s!.next_try_at as string) > clock()));
        return changed && !backingOff;
      })
      .map((j) => {
        const s = syncs.get(j.id);
        return {
          id: j.id,
          job_updated_at: j.updated_at,
          failed_for_updated_at: (s?.failed_for_updated_at as string | null | undefined) ?? null,
          attempts: (s?.attempts as number | undefined) ?? 0,
        };
      });

  const client = {
    from(table: string) {
      const op: Op = { table, op: "select" };
      const reply = () => {
        if (failOn && failOn.table === table && failOn.op === op.op) {
          return { data: null, error: { message: `${table} ${op.op} down` } };
        }
        if (op.op === "select" && table === "job_line_items") {
          return { data: items.filter((i) => i.job_id === op.eq![1]).map((i) => ({ id: i.id })), error: null };
        }
        if (op.op === "select") {
          let rows = pending();
          if (opts.ignoreRange) return { data: rows.slice(0, 1000), error: null };
          if (op.range) {
            rows = rows.sort((a, b) => a.id.localeCompare(b.id));
            const [from, to] = op.range;
            return { data: rows.slice(from, Math.min(to + 1, from + (opts.maxRows ?? Infinity))), error: null };
          }
          rows = rows.sort((a, b) => (b.job_updated_at ?? "").localeCompare(a.job_updated_at ?? ""));
          return { data: rows.slice(0, op.limit), error: null };
        }
        if (op.op === "delete") {
          for (let i = items.length - 1; i >= 0; i--) {
            if (items[i].job_id === op.eq![1] && (!op.in || op.in[1].includes(items[i].id as string))) items.splice(i, 1);
          }
          return { data: null, error: null };
        }
        if (table === "job_line_item_syncs") {
          const row = op.rows as SyncRow;
          syncs.set(row.job_id, { ...(syncs.get(row.job_id) ?? {}), ...row });
        } else {
          for (const row of op.rows as Record<string, unknown>[]) {
            const at = items.findIndex((i) => i.job_id === row.job_id && i.id === row.id);
            if (at >= 0) items[at] = row;
            else items.push(row);
          }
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
        upsert(rows: unknown, upsertOpts?: unknown) {
          op.op = "upsert";
          op.rows = rows;
          op.upsertOpts = upsertOpts;
          ops.push(op);
          return builder;
        },
        eq(column: string, value: unknown) {
          op.eq = [column, value];
          return builder;
        },
        in(column: string, values: string[]) {
          op.in = [column, values];
          return builder;
        },
        order(column: string, o: unknown) {
          op.order = [column, o];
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
  return {
    supabase: client as unknown as SupabaseClient,
    jobs,
    ops,
    syncs,
    items,
    failOn: (f: { table: string; op: Op["op"] } | null) => {
      failOn = f;
    },
    writes: () => ops.filter((o) => o.op !== "select"),
    itemWrites: () => ops.filter((o) => o.op !== "select" && o.table === "job_line_items"),
  };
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

const notFound = () => new HcpRequestError(404, "not found");

function hcpWith(
  items: Record<string, HcpLineItem[] | Error | DOMException>,
  fallback: HcpLineItem[] | Error = []
): LineItemSource & {
  calls: string[];
  timeouts: (number | undefined)[];
  items: Record<string, HcpLineItem[] | Error | DOMException>;
} {
  const calls: string[] = [];
  const timeouts: (number | undefined)[] = [];
  return {
    calls,
    timeouts,
    items,
    async listJobLineItems(jobId: string, opts?: { timeoutMs?: number }) {
      calls.push(jobId);
      timeouts.push(opts?.timeoutMs);
      const v = items[jobId] ?? fallback;
      // Not `instanceof Error`: a DOMException (an abort) isn't one everywhere.
      if (!Array.isArray(v)) throw v;
      return v;
    },
  };
}

// Synthetic jobs with distinct updated_at values, newest first within a month.
const jobsList = (n: number, prefix = "job", month = 12) =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}_${String(i).padStart(2, "0")}`,
    updated_at: `2026-${String(month).padStart(2, "0")}-01T00:${String(59 - i).padStart(2, "0")}:00Z`,
  }));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("mapLineItem", () => {
  it("keeps the searchable and money fields, and the raw item", () => {
    expect(mapLineItem("job_1", WATER_HEATER, 0)).toMatchObject({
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
  it("upserts keyed on (job_id, id), marks the job stored and clears failures", async () => {
    const db = fakeDb([]);
    expect(await storeJobLineItems(db.supabase, "job_1", "2026-12-01T10:00:00Z", [WATER_HEATER])).toBe(1);
    expect(db.writes().map((o) => `${o.table}:${o.op}`)).toEqual(["job_line_items:upsert", "job_line_item_syncs:upsert"]);
    const [ins, mark] = db.writes();
    expect(ins.upsertOpts).toEqual({ onConflict: "job_id,id" });
    expect(mark.rows).toMatchObject({
      job_id: "job_1",
      job_updated_at: "2026-12-01T10:00:00Z",
      item_count: 1,
      attempts: 0,
      last_error: null,
      next_try_at: null,
      failed_for_updated_at: null,
    });
  });

  it("marks a job with no line items without inserting anything", async () => {
    const db = fakeDb([]);
    await storeJobLineItems(db.supabase, "job_2", null, []);
    expect(db.writes().map((o) => `${o.table}:${o.op}`)).toEqual(["job_line_item_syncs:upsert"]);
  });

  it("removes only the job's line items that are no longer in HCP, after the upsert", async () => {
    const db = fakeDb([]);
    const old = { ...WATER_HEATER, id: "li_old", name: "Old tank" };
    await storeJobLineItems(db.supabase, "job_1", "v1", [WATER_HEATER, old]);
    await storeJobLineItems(db.supabase, "job_9", "v1", [old]); // same HCP id on another job
    await storeJobLineItems(db.supabase, "job_1", "v2", [WATER_HEATER]);
    expect(db.items.map((i) => `${i.job_id}/${i.id}`).sort()).toEqual(["job_1/li_1", "job_9/li_old"]);
    const writes = db.itemWrites().slice(-2);
    expect(writes.map((o) => o.op)).toEqual(["upsert", "delete"]);
    expect(writes[1]).toMatchObject({ eq: ["job_id", "job_1"], in: ["id", ["li_old"]] });
  });

  it("keeps the old line items, and doesn't mark the job, when storing the new ones fails", async () => {
    const db = fakeDb([]);
    await storeJobLineItems(db.supabase, "job_1", "v1", [WATER_HEATER]);
    db.failOn({ table: "job_line_items", op: "upsert" });
    await expect(
      storeJobLineItems(db.supabase, "job_1", "v2", [{ ...WATER_HEATER, id: "li_2", name: "New boiler" }])
    ).rejects.toThrow("job_line_items upsert failed for job_1");
    expect(db.items.map((i) => i.name)).toEqual(["Navien NPE-240A2 tankless install"]);
    expect(db.syncs.get("job_1")!.job_updated_at).toBe("v1");
  });
});

describe("recordLineItemFailure", () => {
  const NOW = Date.parse("2026-12-19T15:00:00Z");

  it("starts at one attempt and a 15-minute wait, then doubles for the same job version", async () => {
    const db = fakeDb([]);
    const job = { id: "job_1", job_updated_at: "v1", failed_for_updated_at: null, attempts: 0 };
    expect(await recordLineItemFailure(db.supabase, job, "boom", NOW)).toBe(1);
    expect(db.syncs.get("job_1")).toMatchObject({
      failed_for_updated_at: "v1",
      attempts: 1,
      last_error: "boom",
      next_try_at: "2026-12-19T15:15:00.000Z",
    });
    expect(await recordLineItemFailure(db.supabase, { ...job, failed_for_updated_at: "v1", attempts: 2 }, "boom", NOW)).toBe(3);
    expect(db.syncs.get("job_1")!.next_try_at).toBe("2026-12-19T16:00:00.000Z");
  });

  it("starts again at one when the job changed in HCP since the last failures", async () => {
    const db = fakeDb([]);
    const job = { id: "job_1", job_updated_at: "v2", failed_for_updated_at: "v1", attempts: 5 };
    expect(await recordLineItemFailure(db.supabase, job, "boom", NOW)).toBe(1);
  });

  it("never parks a job for the all-404 guard", async () => {
    const db = fakeDb([]);
    const job = { id: "job_1", job_updated_at: "v1", failed_for_updated_at: "v1", attempts: MAX_FAILED_ATTEMPTS - 1 };
    expect(await recordLineItemFailure(db.supabase, job, "404", NOW, { park: false })).toBe(MAX_FAILED_ATTEMPTS - 1);
    expect(await recordLineItemFailure(db.supabase, job, "500", NOW)).toBe(MAX_FAILED_ATTEMPTS);
  });

  it("caps the wait at a day", () => {
    expect(backoffMs(1)).toBe(15 * 60_000);
    expect(backoffMs(4)).toBe(2 * 3_600_000);
    expect(backoffMs(20)).toBe(24 * 3_600_000);
  });
});

describe("listPendingLineItemJobs", () => {
  it("with a limit, asks the view for the most recently changed jobs first", async () => {
    const db = fakeDb(jobsList(3));
    expect(await listPendingLineItemJobs(db.supabase, { limit: 2 })).toHaveLength(2);
    expect(db.ops[0]).toMatchObject({
      table: "jobs_pending_line_items",
      limit: 2,
      order: ["job_updated_at", { ascending: false, nullsFirst: false }],
    });
  });

  it("without a limit, pages until an empty page, even when the server returns short pages", async () => {
    const all = Array.from({ length: 1500 }, (_, i) => ({ id: `job_${String(i).padStart(4, "0")}`, updated_at: null }));
    const db = fakeDb(all);
    expect(await listPendingLineItemJobs(db.supabase)).toHaveLength(1500);
    expect(db.ops.map((o) => o.range)).toEqual([
      [0, 999],
      [1000, 1999],
      [1500, 2499],
    ]);
    const short = fakeDb(all, { maxRows: 400 });
    const rows = await listPendingLineItemJobs(short.supabase);
    expect(new Set(rows.map((r) => r.id)).size).toBe(1500);
  });

  it("stops after 100 pages, loudly, if the server ignores the range", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const all = Array.from({ length: 1000 }, (_, i) => ({ id: `job_${String(i).padStart(4, "0")}`, updated_at: null }));
    const db = fakeDb(all, { ignoreRange: true });
    await listPendingLineItemJobs(db.supabase);
    expect(db.ops).toHaveLength(100);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("stopped after 100 pages"));
  });
});

describe("syncPendingJobLineItems (the cron pass)", () => {
  const two = [
    { id: "job_new", updated_at: "2026-12-18T15:00:00Z" },
    { id: "job_changed", updated_at: "2026-12-18T14:00:00Z" },
  ];

  it("fetches only pending jobs, newest change first, and stores their line items", async () => {
    const db = fakeDb(two);
    const hcp = hcpWith({ job_new: [WATER_HEATER] });
    const result = await syncPendingJobLineItems(db.supabase, hcp, { max: 40 });
    expect(hcp.calls).toEqual(["job_new", "job_changed"]);
    expect(result).toEqual({ pending: 2, stored: 2, items: 1, failed: 0, stoppedEarly: null });
    expect(db.syncs.get("job_new")).toMatchObject({ job_updated_at: "2026-12-18T15:00:00Z", item_count: 1 });
    expect(db.syncs.get("job_changed")).toMatchObject({ item_count: 0 });
    // Stored jobs leave the view.
    expect(await listPendingLineItemJobs(db.supabase, { limit: 40 })).toEqual([]);
  });

  it("makes no HCP calls when nothing is pending, and nothing at all when the cap is 0", async () => {
    const empty = fakeDb([]);
    const hcp = hcpWith({});
    expect(await syncPendingJobLineItems(empty.supabase, hcp, { max: 40 })).toMatchObject({ pending: 0 });
    const db = fakeDb(two);
    await syncPendingJobLineItems(db.supabase, hcp, { max: 0 });
    expect(db.ops).toEqual([]);
    expect(hcp.calls).toEqual([]);
  });

  it("records a failing job with a backoff and carries on", async () => {
    const db = fakeDb(two);
    const hcp = hcpWith({ job_new: new HcpRequestError(500, "boom") });
    const result = await syncPendingJobLineItems(db.supabase, hcp, { max: 40 });
    expect(result).toMatchObject({ stored: 1, failed: 1, stoppedEarly: null });
    expect(db.syncs.get("job_new")).toMatchObject({ attempts: 1, failed_for_updated_at: "2026-12-18T15:00:00Z", last_error: "boom" });
    expect(db.syncs.get("job_new")!.item_count).toBeUndefined();
    // Backing off: not pending again until next_try_at.
    expect(await listPendingLineItemJobs(db.supabase, { limit: 40 })).toEqual([]);
  });

  it("counts a timeout as a failed job, and gives each fetch no more than the time left", async () => {
    let t = 0;
    const db = fakeDb(two);
    const hcp = hcpWith({ job_new: new DOMException("The operation was aborted due to timeout", "TimeoutError") });
    const result = await syncPendingJobLineItems(db.supabase, hcp, { max: 40, deadlineMs: 30_000, nowMs: () => (t += 1000) });
    expect(result).toMatchObject({ failed: 1, stored: 1 });
    expect(db.syncs.get("job_new")!.last_error).toContain("timeout");
    expect(hcp.timeouts.every((ms) => ms !== undefined && ms <= 30_000)).toBe(true);
  });

  it("stores a 404 as no line items once another job in the run fetched fine", async () => {
    const db = fakeDb([...two, { id: "job_gone", updated_at: "2026-12-18T13:00:00Z" }]);
    const hcp = hcpWith({ job_new: notFound(), job_changed: [WATER_HEATER], job_gone: notFound() });
    const result = await syncPendingJobLineItems(db.supabase, hcp, { max: 40 });
    expect(result).toMatchObject({ stored: 3, failed: 0, items: 1 });
    expect(db.syncs.get("job_new")).toMatchObject({ item_count: 0 });
    expect(db.syncs.get("job_gone")).toMatchObject({ item_count: 0 });
  });

  it("records 404s as failures, not as 'no line items', when nothing in the run fetched fine", async () => {
    const db = fakeDb(two);
    const hcp = hcpWith({}, notFound());
    const result = await syncPendingJobLineItems(db.supabase, hcp, { max: 40 });
    expect(result).toMatchObject({ stored: 0, failed: 2, stoppedEarly: null });
    expect(db.syncs.get("job_new")).toMatchObject({ attempts: 1 });
    expect(db.syncs.get("job_new")!.item_count).toBeUndefined();
  });

  it("stops loudly when every fetch returns 404, backing those jobs off without marking them as having no line items", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = fakeDb(jobsList(12));
    const hcp = hcpWith({}, notFound());
    const result = await syncPendingJobLineItems(db.supabase, hcp, { max: 40 });
    expect(result.stoppedEarly).toBe("all_not_found");
    expect(hcp.calls).toHaveLength(5);
    expect(db.itemWrites()).toEqual([]);
    expect(Array.from(db.syncs.values()).every((r) => r.item_count === undefined && r.attempts === 1)).toBe(true);
    expect(errors).toHaveBeenCalledWith(NOT_FOUND_WARNING);
  });

  it("gets past 5 permanently missing jobs at the head of the queue to the good ones", async () => {
    let now = Date.parse("2026-12-19T15:00:00Z");
    const clock = () => now;
    const missing = jobsList(5, "gone", 12);
    const good = jobsList(5, "good", 11);
    const db = fakeDb([...missing, ...good], { clock });
    const hcp = hcpWith(Object.fromEntries(good.map((g) => [g.id, [WATER_HEATER]])), notFound());

    const first = await syncPendingJobLineItems(db.supabase, hcp, { max: 40, nowMs: clock });
    expect(first.stoppedEarly).toBe("all_not_found");
    now += 15 * 60_000 - 1; // next cron run, still inside the 15-minute backoff
    const second = await syncPendingJobLineItems(db.supabase, hcp, { max: 40, nowMs: clock });
    expect(second).toMatchObject({ stored: 5, stoppedEarly: null });
    for (const g of good) expect(db.syncs.get(g.id)).toMatchObject({ item_count: 1 });

    // Once their backoff ends, a run that also fetches a good job vouches for
    // the 404s, and they are stored as having no line items.
    db.jobs.push({ id: "good_new", updated_at: "2026-12-30T00:00:00Z" });
    hcp.items.good_new = [WATER_HEATER];
    now += 60 * 60_000;
    await syncPendingJobLineItems(db.supabase, hcp, { max: 40, nowMs: clock });
    for (const m of missing) expect(db.syncs.get(m.id)).toMatchObject({ item_count: 0 });
  });

  it("never marks anything as having no line items when the endpoint itself 404s, run after run", async () => {
    let now = Date.parse("2026-12-19T15:00:00Z");
    const clock = () => now;
    const db = fakeDb(jobsList(30), { clock });
    const hcp = hcpWith({}, notFound());
    for (let i = 0; i < 20; i++) {
      await syncPendingJobLineItems(db.supabase, hcp, { max: 40, nowMs: clock });
      now += 15 * 60_000;
    }
    expect(db.itemWrites()).toEqual([]);
    const rows = Array.from(db.syncs.values());
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.every((r) => r.item_count === undefined && (r.attempts as number) < MAX_FAILED_ATTEMPTS)).toBe(true);
  });

  it("gets a job with no HCP updated_at back after its backoff", async () => {
    let now = Date.parse("2026-12-19T15:00:00Z");
    const clock = () => now;
    const db = fakeDb([{ id: "job_undated", updated_at: null }], { clock });
    const hcp = hcpWith({ job_undated: new HcpRequestError(500, "boom") });
    await syncPendingJobLineItems(db.supabase, hcp, { max: 40, nowMs: clock });
    expect(await listPendingLineItemJobs(db.supabase, { limit: 40 })).toEqual([]);
    now += 16 * 60_000;
    expect((await listPendingLineItemJobs(db.supabase, { limit: 40 })).map((j) => j.id)).toEqual(["job_undated"]);
  });

  it("stops the run at a rate limit", async () => {
    const db = fakeDb(two);
    const hcp = hcpWith({ job_new: new HcpRequestError(429, "slow down") });
    const result = await syncPendingJobLineItems(db.supabase, hcp, { max: 40 });
    expect(result.stoppedEarly).toBe("rate_limited");
    expect(hcp.calls).toEqual(["job_new"]);
    expect(db.writes()).toEqual([]);
  });

  it("stops at the deadline, and doesn't start a fetch with under 2s left", async () => {
    const db = fakeDb(two);
    const hcp = hcpWith({});
    let t = 0;
    // Deadline at 3.7s; before job_new 2.3s are left, before job_changed 1.6s.
    const result = await syncPendingJobLineItems(db.supabase, hcp, { max: 40, deadlineMs: 3000, nowMs: () => (t += 700) });
    expect(result.stoppedEarly).toBe("deadline");
    expect(hcp.calls).toEqual(["job_new"]);
    expect(result.failed).toBe(0);
  });

  it("doesn't let 45 always-failing jobs block the others", async () => {
    let now = Date.parse("2026-12-19T15:00:00Z");
    const clock = () => now;
    const failing = jobsList(45, "bad", 12); // changed most recently, so first in line
    const good = jobsList(5, "good", 11);
    const db = fakeDb([...failing, ...good], { clock });
    const hcp = hcpWith(
      Object.fromEntries(good.map((g) => [g.id, [WATER_HEATER]])),
      new HcpRequestError(500, "server error")
    );

    const first = await syncPendingJobLineItems(db.supabase, hcp, { max: 40, nowMs: clock });
    expect(first).toMatchObject({ pending: 40, failed: 40, stored: 0 });

    now += 60_000; // the next cron run, well inside every 15-minute backoff
    const second = await syncPendingJobLineItems(db.supabase, hcp, { max: 40, nowMs: clock });
    expect(second).toMatchObject({ pending: 10, failed: 5, stored: 5 });
    for (const g of good) expect(db.syncs.get(g.id)).toMatchObject({ item_count: 1 });
  });

  it("gives up on a job after 5 failures until it changes in HCP", async () => {
    let now = Date.parse("2026-12-19T15:00:00Z");
    const clock = () => now;
    const job = { id: "job_bad", updated_at: "v1" };
    const db = fakeDb([job], { clock });
    const hcp = hcpWith({}, new HcpRequestError(500, "server error"));

    for (let i = 0; i < 8; i++) {
      await syncPendingJobLineItems(db.supabase, hcp, { max: 40, nowMs: clock });
      now += 2 * 24 * 3_600_000; // past any backoff
    }
    expect(hcp.calls).toHaveLength(MAX_FAILED_ATTEMPTS);
    expect(db.syncs.get("job_bad")).toMatchObject({ attempts: 5 });

    job.updated_at = "v2"; // changed in HCP
    await syncPendingJobLineItems(db.supabase, hcp, { max: 40, nowMs: clock });
    expect(hcp.calls).toHaveLength(MAX_FAILED_ATTEMPTS + 1);
    expect(db.syncs.get("job_bad")).toMatchObject({ attempts: 1, failed_for_updated_at: "v2" });
  });
});

describe("backfillJobLineItems", () => {
  const five = jobsList(5);

  it("dry run: previews a sample with the HTTP status and response keys, and writes nothing", async () => {
    const db = fakeDb(five);
    const inspected: string[] = [];
    const hcp: LineItemSource = {
      async listJobLineItems() {
        throw new Error("dry run should inspect");
      },
      async inspectJobLineItems(jobId: string): Promise<LineItemsInspection> {
        inspected.push(jobId);
        const items = jobId === five[0].id ? [WATER_HEATER] : [];
        return { status: 200, topLevelKeys: ["url", "data"], firstItemKeys: items[0] ? Object.keys(items[0]) : [], items };
      },
    };
    const lines: string[] = [];
    const summary = await backfillJobLineItems(db.supabase, hcp, { apply: false, log: (l) => lines.push(l) });

    expect(summary).toMatchObject({ dryRun: true, pending: 5, planned: 5, processed: 3, items: 1, stored: 0 });
    expect(inspected).toEqual(five.slice(0, 3).map((j) => j.id));
    expect(db.writes()).toEqual([]);
    expect(lines[0]).toBe("5 jobs need their line items fetched; this run covers 5 (5 HCP API calls).");
    expect(lines).toContain(
      `  ${five[0].id}: HTTP 200; top-level keys: url, data; first item keys: ${Object.keys(WATER_HEATER).join(", ")}`
    );
    expect(lines).toContain(`  ${five[1].id}: HTTP 200; top-level keys: url, data; first item keys: (none)`);
    expect(lines).toContain("    - Navien NPE-240A2 tankless install | Removed 40 gal tank");
    expect(lines).toContain(SHAPE_ADVICE);
    expect(lines.at(-1)).toBe("Dry run: nothing was written. Re-run with --apply to store line items.");
  });

  it("dry run: shows a 404 status rather than failing", async () => {
    const db = fakeDb(five.slice(0, 1));
    const lines: string[] = [];
    await backfillJobLineItems(
      db.supabase,
      {
        listJobLineItems: async () => [],
        inspectJobLineItems: async () => ({ status: 404, topLevelKeys: [], firstItemKeys: [], items: [] }),
      },
      { apply: false, log: (l) => lines.push(l) }
    );
    expect(lines).toContain(`  ${five[0].id}: HTTP 404; top-level keys: (none); first item keys: (none)`);
  });

  it("apply: stores every pending job up to the limit", async () => {
    const db = fakeDb(five);
    const hcp = hcpWith({ [five[0].id]: [WATER_HEATER], [five[2].id]: notFound() });
    const summary = await backfillJobLineItems(db.supabase, hcp, { apply: true, limit: 3, log: () => {} });
    expect(summary).toMatchObject({ dryRun: false, planned: 3, processed: 3, stored: 3, gone: 1, items: 1, failed: 0 });
    expect(hcp.calls).toEqual(five.slice(0, 3).map((j) => j.id));
  });

  it("apply: stops when the first 5 fetches all return 404, without marking any job as having no line items", async () => {
    const db = fakeDb(jobsList(20));
    const lines: string[] = [];
    const summary = await backfillJobLineItems(db.supabase, hcpWith({}, notFound()), {
      apply: true,
      log: (l) => lines.push(l),
    });
    expect(summary).toMatchObject({ aborted: true, stored: 0 });
    expect(db.itemWrites()).toEqual([]);
    expect(Array.from(db.syncs.values()).every((r) => r.item_count === undefined)).toBe(true);
    expect(lines).toContain(NOT_FOUND_WARNING);
  });

  it("apply: backs off on a rate limit and retries the same job", async () => {
    const db = fakeDb(five.slice(0, 1));
    let calls = 0;
    const hcp: LineItemSource = {
      async listJobLineItems() {
        calls += 1;
        if (calls === 1) throw new HcpRequestError(429, "slow down");
        return [WATER_HEATER];
      },
    };
    const sleeps: number[] = [];
    const summary = await backfillJobLineItems(db.supabase, hcp, {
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
    const db = fakeDb(five);
    const hcp = hcpWith({}, new HcpRequestError(429, "slow down"));
    const summary = await backfillJobLineItems(db.supabase, hcp, {
      apply: true,
      log: () => {},
      maxRetries: 2,
      backoffMs: 1,
      sleep: async () => {},
    });
    expect(summary).toMatchObject({ aborted: true, stored: 0 });
    expect(hcp.calls).toEqual([five[0].id, five[0].id, five[0].id]);
    expect(db.writes()).toEqual([]);
  });
});
