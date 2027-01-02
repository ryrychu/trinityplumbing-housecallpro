import { beforeEach, describe, expect, it, vi } from "vitest";

const { supabaseMock } = vi.hoisted(() => ({ supabaseMock: vi.fn() }));
vi.mock("@/lib/supabase/client", () => ({ getSupabaseServerClient: supabaseMock }));

import { getJobRecords } from "../jobRecordQueries";

type Row = Record<string, unknown>;

// Answers .in() and .range() like PostgREST, at most `maxRows` rows at a time.
function fake(tables: Record<string, Row[]>, opts: { maxRows?: number; fail?: string } = {}) {
  supabaseMock.mockReturnValue({
    from(table: string) {
      let rows = tables[table] ?? [];
      const b = {
        select: () => b,
        in: (column: string, ids: string[]) => ((rows = rows.filter((r) => ids.includes(r[column] as string))), b),
        order: () => b,
        range: async (from: number, to: number) =>
          opts.fail === table
            ? { data: null, error: { message: "boom" }, count: null }
            : { data: rows.slice(from, Math.min(to + 1, from + (opts.maxRows ?? 1000))), error: null, count: rows.length },
      };
      return b;
    },
  });
}

const JOB = { id: "j1", street: "12 Elm St ", city: "Troy" };
const item = (over: Row = {}) => ({ job_id: "j1", name: "Navien NPE-240A", description: null, kind: "materials", quantity: "1", amount_cents: "450000", ...over });

beforeEach(() => vi.clearAllMocks());

describe("getJobRecords", () => {
  it("reads a job's address and line items, and adds only what's new from its invoice", async () => {
    fake({
      jobs: [JOB],
      job_line_items: [item()],
      job_line_item_syncs: [{ job_id: "j1", item_count: 1 }],
      invoices: [
        { job_id: "j1", status: "paid", items: [{ name: "navien  npe-240a", description: "" }, { name: "Gas line", description: "20 ft" }, null] },
        { job_id: "j1", status: "voided", items: [{ name: "Never done" }] },
      ],
    });
    expect((await getJobRecords(["j1", "j1"])).get("j1")).toEqual({
      street: "12 Elm St",
      city: "Troy",
      lineItemsStored: true,
      lineItems: [
        { name: "Navien NPE-240A", description: null, kind: "materials", quantity: 1, amountCents: 450000, source: "job" },
        { name: "Gas line", description: "20 ft", kind: null, quantity: null, amountCents: null, source: "invoice" },
      ],
    });
  });

  it("marks a job whose line items were never stored", async () => {
    fake({ jobs: [JOB, { ...JOB, id: "j2" }], job_line_item_syncs: [{ job_id: "j1", item_count: null }] });
    const out = await getJobRecords(["j1", "j2"]);
    expect([out.get("j1")!.lineItemsStored, out.get("j2")!.lineItemsStored]).toEqual([false, false]);
  });

  it("keeps reading past a short page", async () => {
    fake({ jobs: [JOB], job_line_items: Array.from({ length: 25 }, (_, i) => item({ name: `Item ${i}` })) }, { maxRows: 10 });
    expect((await getJobRecords(["j1"])).get("j1")!.lineItems).toHaveLength(25);
  });

  it("fails rather than return part of the record", async () => {
    fake({ jobs: [JOB] }, { fail: "job_line_items" });
    await expect(getJobRecords(["j1"])).rejects.toThrow("job record query failed on job_line_items: boom");
  });

  it("asks for nothing when there are no jobs", async () => {
    expect((await getJobRecords([])).size).toBe(0);
    expect(supabaseMock).not.toHaveBeenCalled();
  });
});
