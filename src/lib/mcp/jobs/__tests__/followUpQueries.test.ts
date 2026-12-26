import { describe, it, expect, vi, beforeEach } from "vitest";

const { supabaseMock } = vi.hoisted(() => ({ supabaseMock: vi.fn() }));
vi.mock("@/lib/supabase/client", () => ({ getSupabaseServerClient: supabaseMock }));

import { getFollowUpCustomers, listVisitHistory } from "../followUpQueries";

interface Call {
  table: string;
  select?: string;
  in?: [string, string[]];
  order?: [string, unknown];
  range?: [number, number];
}
type Reply = { data: unknown[] | null; error: { message: string } | null };

function fakeSupabase(respond: (call: Call) => Reply) {
  const calls: Call[] = [];
  supabaseMock.mockReturnValue({
    from(table: string) {
      const call: Call = { table };
      calls.push(call);
      const builder = {
        select(columns: string) {
          call.select = columns;
          return builder;
        },
        in(column: string, ids: string[]) {
          call.in = [column, ids];
          return builder;
        },
        order(column: string, opts: unknown) {
          call.order = [column, opts];
          return builder;
        },
        range(a: number, b: number) {
          call.range = [a, b];
          return builder;
        },
        then(resolve: (v: Reply) => unknown, reject?: (e: unknown) => unknown) {
          return Promise.resolve(respond(call)).then(resolve, reject);
        },
      };
      return builder;
    },
  });
  return calls;
}

const ROW = {
  id: "job_1",
  customer_id: "cus_1",
  scheduled_start: "2025-06-10T14:00:00Z",
  work_status: "complete rated",
  street: "12 Elm St",
  city: "Averill Park",
  description: "Annual boiler service",
  job_type: "Boiler Maintenance",
  created_at: "2025-06-01T12:00:00Z",
  completed_at: "2025-06-10T16:00:00Z",
};

beforeEach(() => vi.clearAllMocks());

describe("listVisitHistory", () => {
  const all = Array.from({ length: 1003 }, (_, i) => ({ ...ROW, id: `job_${i}` }));
  // Answers a range like PostgREST, returning at most `maxRows` rows.
  const pages = (maxRows: number) => (c: Call) => {
    const [from, to] = c.range!;
    return { data: all.slice(from, Math.min(to + 1, from + maxRows)), error: null };
  };

  it("pages through every job in a stable order, reading only the columns the rule needs", async () => {
    const calls = fakeSupabase(pages(1000));
    const jobs = await listVisitHistory();
    expect(jobs).toHaveLength(1003);
    expect(calls.map((c) => c.range)).toEqual([
      [0, 999],
      [1000, 1999],
      [1003, 2002],
    ]);
    expect(calls[0].order).toEqual(["id", { ascending: true }]);
    expect(calls[0].select).not.toMatch(/(^|, )raw(,|$)/);
    expect(new Set(jobs.map((j) => j.id)).size).toBe(1003);
    expect(jobs[0]).toEqual({
      id: "job_0",
      customerId: "cus_1",
      scheduledStart: "2025-06-10T14:00:00Z",
      completedAt: "2025-06-10T16:00:00Z",
      createdAt: "2025-06-01T12:00:00Z",
      workStatus: "complete rated",
      street: "12 Elm St",
      city: "Averill Park",
      description: "Annual boiler service",
      jobType: "Boiler Maintenance",
    });
  });

  it("flags a do-not-contact note without returning it", async () => {
    const rows = [{ ...ROW, id: "a", notes: "DNC per owner" }, { ...ROW, id: "b", notes: "Dog in yard" }];
    fakeSupabase((c) => ({ data: rows.slice(c.range![0]), error: null }));
    const jobs = await listVisitHistory();
    expect(jobs.map((j) => j.doNotContact ?? false)).toEqual([true, false]);
    expect(JSON.stringify(jobs)).not.toMatch(/per owner|Dog/);
  });

  it("still reads every job when the server returns fewer rows per page than asked", async () => {
    fakeSupabase(pages(400));
    const jobs = await listVisitHistory();
    expect(jobs.map((j) => j.id)).toEqual(all.map((r) => r.id));
  });

  it("fails after 100 pages, rather than return part of the history, if the server ignores the range", async () => {
    const calls = fakeSupabase(() => ({ data: all.slice(0, 1000), error: null }));
    await expect(listVisitHistory()).rejects.toThrow("stopped after 100 pages");
    expect(calls).toHaveLength(100);
  });

  it("throws on a query error", async () => {
    fakeSupabase(() => ({ data: null, error: { message: "boom" } }));
    await expect(listVisitHistory()).rejects.toThrow("follow-up query failed: boom");
  });
});

describe("getFollowUpCustomers", () => {
  it("falls back to the home or work number when there is no mobile", async () => {
    const calls = fakeSupabase(() => ({
      data: [
        { id: "cus_1", first_name: "Pat", last_name: "Example", company: null, phone: "5185550142", home: "5185550000", work: null },
        { id: "cus_2", first_name: null, last_name: null, company: "Example Deli", phone: " ", home: null, work: "5185550199" },
      ],
      error: null,
    }));
    const customers = await getFollowUpCustomers(["cus_1", "cus_2"]);
    expect(calls[0].in).toEqual(["id", ["cus_1", "cus_2"]]);
    expect(customers.map((c) => c.phone)).toEqual(["5185550142", "5185550199"]);
  });

  it("flags do-not-contact from the name, tags or notes, without returning the note", async () => {
    const row = { last_name: "Example", company: null, phone: null, home: null, work: null, tags: [], notes: null };
    fakeSupabase(() => ({
      data: [
        { ...row, id: "a", first_name: "(DNC) Pat" },
        { ...row, id: "b", first_name: "Pat", tags: ["Do Not Contact"] },
        { ...row, id: "c", first_name: "Pat", notes: "Do not call" },
        { ...row, id: "d", first_name: "Pat", notes: "Dog in yard" },
      ],
      error: null,
    }));
    const found = await getFollowUpCustomers(["a", "b", "c", "d"]);
    expect(found.map((c) => c.doNotContact)).toEqual([true, true, true, false]);
    expect(JSON.stringify(found)).not.toContain("Dog");
  });

  it("looks ids up in chunks", async () => {
    const calls = fakeSupabase(() => ({ data: [], error: null }));
    await getFollowUpCustomers(Array.from({ length: 250 }, (_, i) => `cus_${i}`));
    expect(calls.map((c) => c.in![1].length)).toEqual([200, 50]);
  });
});
