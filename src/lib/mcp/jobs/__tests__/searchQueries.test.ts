import { describe, it, expect, vi, beforeEach } from "vitest";

const { supabaseMock } = vi.hoisted(() => ({ supabaseMock: vi.fn() }));
vi.mock("@/lib/supabase/client", () => ({ getSupabaseServerClient: supabaseMock }));

import { findCustomerCandidates, findJobCandidates } from "../searchQueries";

interface Call {
  table: string;
  select?: string;
  or?: string;
  in?: [string, string[]];
  order?: [string, unknown];
  limit?: number;
}
type Reply = { data: unknown[] | null; error: { message: string } | null };

// A stand-in Supabase client: records each query and answers it with
// `respond`. Every builder method returns the builder; awaiting it resolves.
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
        or(filter: string) {
          call.or = filter;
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
        limit(n: number) {
          call.limit = n;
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

const JOB_ROW = {
  id: "job_1",
  customer_id: "cus_gym",
  scheduled_start: "2026-03-09T17:00:00Z",
  work_status: "complete rated",
  total_amount_cents: 25000,
  street: "99 Aviation Road",
  city: "Queensbury",
  description: "Replace toilet flange",
  job_type: null,
  on_my_way_at: null,
  notes: null,
  job_tags: [],
};

beforeEach(() => vi.clearAllMocks());

describe("findJobCandidates", () => {
  it("searches job fields and customer names, then attaches customers", async () => {
    const calls = fakeSupabase((c) => {
      if (c.table === "jobs" && c.or) return { data: [JOB_ROW], error: null };
      if (c.table === "customers" && c.or) return { data: [{ id: "cus_two" }], error: null };
      if (c.table === "jobs" && c.in) {
        return { data: [JOB_ROW, { ...JOB_ROW, id: "job_2", customer_id: "cus_two" }], error: null };
      }
      if (c.table === "customers" && c.in) {
        return {
          data: [
            { id: "cus_gym", first_name: "Kay ", last_name: "Example", company: "Gymco ", tags: ["planet fitness"] },
            { id: "cus_two", first_name: null, last_name: null, company: null, tags: null },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });

    const { candidates: result, capped } = await findJobCandidates(["aviation"]);
    expect(capped).toBe(false);

    const jobSearch = calls.find((c) => c.table === "jobs" && c.or)!;
    expect(jobSearch.or).toBe(
      "raw->address->>street.ilike.%aviation%,raw->address->>city.ilike.%aviation%,raw->>description.ilike.%aviation%,raw->job_fields->job_type->>name.ilike.%aviation%,notes.ilike.%aviation%,raw->>tags.ilike.%aviation%"
    );
    expect(jobSearch.select).toContain("notes");
    expect(jobSearch.select).toContain("job_tags:raw->tags");
    expect(jobSearch.select).toContain("street:raw->address->>street");
    expect(jobSearch.select).toContain("on_my_way_at:raw->work_timestamps->>on_my_way_at");
    expect(jobSearch.limit).toBe(1000);
    expect(jobSearch.order).toEqual(["scheduled_start", { ascending: false, nullsFirst: false }]);

    const customerSearch = calls.find((c) => c.table === "customers" && c.or)!;
    expect(customerSearch.or).toBe(
      "first_name.ilike.%aviation%,last_name.ilike.%aviation%,company.ilike.%aviation%,raw->>tags.ilike.%aviation%"
    );
    expect(customerSearch.limit).toBe(50);

    const theirJobs = calls.find((c) => c.table === "jobs" && c.in?.[0] === "customer_id")!;
    expect(theirJobs.in).toEqual(["customer_id", ["cus_two"]]);
    expect(theirJobs.limit).toBe(300);
    expect(theirJobs.order).toEqual(["scheduled_start", { ascending: false, nullsFirst: false }]);

    // job_1 came back from both searches but appears once.
    expect(result.map((j) => j.id)).toEqual(["job_1", "job_2"]);
    expect(result[0]).toEqual({
      id: "job_1",
      customerId: "cus_gym",
      scheduledStart: "2026-03-09T17:00:00Z",
      workStatus: "complete rated",
      onMyWayAt: null,
      amountCents: 25000,
      street: "99 Aviation Road",
      city: "Queensbury",
      description: "Replace toilet flange",
      jobType: null,
      customer: { id: "cus_gym", name: "Kay Example", company: "Gymco", tags: ["planet fitness"] },
      tags: [],
      notes: null,
      lineItems: [],
      invoiceItems: [],
    });
    expect(result[1].customer).toEqual({ id: "cus_two", name: null, company: null, tags: [] });
  });

  it("finds jobs by job line items and invoice line items, and keeps the items that matched", async () => {
    const calls = fakeSupabase((c) => {
      if (c.table === "job_line_items") {
        return {
          data: [
            { job_id: "job_li", name: "Navien NPE-240A2", description: "Tankless install" },
            { job_id: "job_li", name: "Navien NPE-240A2", description: "Tankless install" },
            { job_id: "job_1", name: "Navien vent kit", description: null },
          ],
          error: null,
        };
      }
      if (c.table === "invoices") {
        return {
          data: [
            {
              id: "inv_1",
              job_id: "job_inv",
              items: [
                { name: "Navien service", description: "Flushed heat exchanger", unit_price: 1 },
                { name: "Trip charge", description: null },
              ],
            },
            { id: "inv_2", job_id: null, items: [{ name: "Navien part" }] },
          ],
          error: null,
        };
      }
      if (c.table === "jobs" && c.or) return { data: [JOB_ROW], error: null };
      if (c.table === "jobs" && c.in?.[0] === "id") {
        return {
          data: [
            { ...JOB_ROW, id: "job_li", notes: "Annual service", job_tags: [{ id: "t", name: "HomeServe" }, "VIP"] },
            { ...JOB_ROW, id: "job_inv" },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });

    const { candidates, capped } = await findJobCandidates(["navien"]);
    expect(capped).toBe(false);

    const li = calls.find((c) => c.table === "job_line_items")!;
    expect(li.or).toBe("name.ilike.%navien%,description.ilike.%navien%");
    expect(li.select).toBe("job_id, name, description");
    expect(li.limit).toBe(1000);

    const inv = calls.find((c) => c.table === "invoices")!;
    expect(inv.or).toBe("items_text.ilike.%navien%");
    expect(inv.select).toBe("id, job_id, items:raw->items");
    expect(inv.limit).toBe(1000);

    // job_1 was already found by its own fields, so only the other two are fetched by id.
    const byId = calls.find((c) => c.table === "jobs" && c.in?.[0] === "id")!;
    expect(byId.in![1].sort()).toEqual(["job_inv", "job_li"]);

    const byJob = new Map(candidates.map((j) => [j.id, j]));
    expect(byJob.get("job_li")).toMatchObject({
      notes: "Annual service",
      tags: ["homeserve", "vip"],
      lineItems: [{ name: "Navien NPE-240A2", description: "Tankless install" }],
      invoiceItems: [],
    });
    expect(byJob.get("job_1")!.lineItems).toEqual([{ name: "Navien vent kit", description: null }]);
    expect(byJob.get("job_inv")!.invoiceItems).toEqual([
      { name: "Navien service", description: "Flushed heat exchanger" },
      { name: "Trip charge", description: null },
    ]);
    expect(candidates).toHaveLength(3);
  });

  it("leaves JSON key words out of the job tag filter", async () => {
    const calls = fakeSupabase(() => ({ data: [], error: null }));
    await findJobCandidates(["name"]);
    const jobSearch = calls.find((c) => c.table === "jobs" && c.or)!;
    expect(jobSearch.or).toContain("notes.ilike.%name%");
    expect(jobSearch.or).not.toContain("raw->>tags");
  });

  it("reports capped when the line item or invoice query returns exactly its limit", async () => {
    fakeSupabase((c) =>
      c.table === "job_line_items"
        ? { data: Array.from({ length: 1000 }, (_, i) => ({ job_id: `job_${i}`, name: "navien", description: null })), error: null }
        : { data: [], error: null }
    );
    expect((await findJobCandidates(["navien"])).capped).toBe(true);
    fakeSupabase((c) =>
      c.table === "invoices"
        ? { data: Array.from({ length: 1000 }, (_, i) => ({ id: `inv_${i}`, job_id: `job_${i}`, items: [] })), error: null }
        : { data: [], error: null }
    );
    expect((await findJobCandidates(["navien"])).capped).toBe(true);
  });

  it("fails the search when the line item query fails", async () => {
    fakeSupabase((c) => (c.table === "job_line_items" ? { data: null, error: { message: "no such table" } } : { data: [], error: null }));
    await expect(findJobCandidates(["navien"])).rejects.toThrow("job search failed: no such table");
  });

  it("skips the customer-jobs query when no customer matched", async () => {
    const calls = fakeSupabase((c) => (c.table === "jobs" && c.or ? { data: [JOB_ROW], error: null } : { data: [], error: null }));
    await findJobCandidates(["aviation"]);
    expect(calls.some((c) => c.table === "jobs" && c.in)).toBe(false);
  });

  it("reports capped when the jobs query returns exactly its limit", async () => {
    fakeSupabase((c) =>
      c.table === "jobs" && c.or
        ? { data: Array.from({ length: 1000 }, (_, i) => ({ ...JOB_ROW, id: `job_${i}` })), error: null }
        : { data: [], error: null }
    );
    expect((await findJobCandidates(["aviation"])).capped).toBe(true);
  });

  it("reports capped when the customers query returns exactly its limit", async () => {
    fakeSupabase((c) =>
      c.table === "customers" && c.or
        ? { data: Array.from({ length: 50 }, (_, i) => ({ id: `cus_${i}` })), error: null }
        : { data: [], error: null }
    );
    expect((await findJobCandidates(["aviation"])).capped).toBe(true);
  });

  it("reports capped when the customers' jobs query returns exactly its limit", async () => {
    fakeSupabase((c) => {
      if (c.table === "customers" && c.or) return { data: [{ id: "cus_two" }], error: null };
      if (c.table === "jobs" && c.in) {
        return { data: Array.from({ length: 300 }, (_, i) => ({ ...JOB_ROW, id: `job_${i}` })), error: null };
      }
      return { data: [], error: null };
    });
    expect((await findJobCandidates(["aviation"])).capped).toBe(true);
  });

  it("throws on a query error", async () => {
    fakeSupabase((c) => (c.table === "jobs" ? { data: null, error: { message: "boom" } } : { data: [], error: null }));
    await expect(findJobCandidates(["aviation"])).rejects.toThrow("job search failed: boom");
  });

  it("fails the search when the customer lookup fails, instead of dropping jobs", async () => {
    fakeSupabase((c) => {
      if (c.table === "jobs") return { data: [JOB_ROW], error: null };
      if (c.table === "customers" && c.in) return { data: null, error: { message: "lookup down" } };
      return { data: [], error: null };
    });
    await expect(findJobCandidates(["aviation"])).rejects.toThrow("job search failed: lookup down");
  });

  it("does not query when there are no words", async () => {
    const calls = fakeSupabase(() => ({ data: [], error: null }));
    expect(await findJobCandidates([])).toEqual({ candidates: [], capped: false });
    expect(calls).toHaveLength(0);
  });
});

describe("findCustomerCandidates", () => {
  const CUSTOMER_ROW = {
    id: "cus_gym",
    first_name: "Kay ",
    last_name: "Example",
    company: "Gymco ",
    phone: "5185550142",
    city: "Albany",
    notes: null,
    tags: ["planet fitness"],
    addresses: [
      { street: "10 Main St", city: "Albany", zip: "12205" },
      { street: "99 Aviation Road", city: "Queensbury" },
    ],
  };

  it("searches every saved address, tags and notes, one query per word", async () => {
    const calls = fakeSupabase(() => ({ data: [CUSTOMER_ROW], error: null }));
    const { candidates: result, capped } = await findCustomerCandidates(["aviation", "gymco"], null);
    expect(capped).toBe(false);

    expect(calls).toHaveLength(2);
    expect(calls[0].or).toBe(
      "first_name.ilike.%aviation%,last_name.ilike.%aviation%,company.ilike.%aviation%,city.ilike.%aviation%,notes.ilike.%aviation%,address_line1.ilike.%aviation%,raw->>addresses.ilike.%aviation%,raw->>tags.ilike.%aviation%"
    );
    expect(calls[0].select).toContain("addresses:raw->addresses");
    expect(calls[0].limit).toBe(50);

    // Same customer from both words appears once.
    expect(result).toEqual([
      {
        id: "cus_gym",
        firstName: "Kay ",
        lastName: "Example",
        company: "Gymco ",
        phone: "5185550142",
        city: "Albany",
        notes: null,
        tags: ["planet fitness"],
        addresses: [
          { street: "10 Main St", city: "Albany" },
          { street: "99 Aviation Road", city: "Queensbury" },
        ],
      },
    ]);
  });

  it("leaves JSON key words out of the address and tag filter", async () => {
    const calls = fakeSupabase(() => ({ data: [], error: null }));
    await findCustomerCandidates(["state", "aviation"], null);
    expect(calls[0].or).toContain("address_line1.ilike.%state%");
    expect(calls[0].or).not.toContain("raw->>addresses");
    expect(calls[0].or).not.toContain("raw->>tags");
    expect(calls[1].or).toContain("address_line1.ilike.%aviation%");
    expect(calls[1].or).toContain("raw->>addresses.ilike.%aviation%");
    expect(calls[1].or).toContain("raw->>tags.ilike.%aviation%");
  });

  it("reports capped when a customers query returns exactly its limit", async () => {
    fakeSupabase(() => ({
      data: Array.from({ length: 50 }, (_, i) => ({ ...CUSTOMER_ROW, id: `cus_${i}` })),
      error: null,
    }));
    expect((await findCustomerCandidates(["gymco"], null)).capped).toBe(true);
    fakeSupabase(() => ({ data: [CUSTOMER_ROW], error: null }));
    expect((await findCustomerCandidates(["gymco"], null)).capped).toBe(false);
  });

  it("uses the last 10 digits of an 11-digit phone with a leading 1", async () => {
    const calls = fakeSupabase(() => ({ data: [], error: null }));
    await findCustomerCandidates([], "15185550142");
    expect(calls[0].or).toBe("phone.ilike.%5185550142%,phone.ilike.%5%1%8%5%5%5%0%1%4%2%");
  });

  it("searches the phone the same two ways the mobile search does", async () => {
    const calls = fakeSupabase(() => ({ data: [], error: null }));
    await findCustomerCandidates([], "5185550142");
    expect(calls).toHaveLength(1);
    expect(calls[0].or).toBe("phone.ilike.%5185550142%,phone.ilike.%5%1%8%5%5%5%0%1%4%2%");
  });

  it("treats a missing or malformed address list as no addresses", async () => {
    fakeSupabase(() => ({ data: [{ ...CUSTOMER_ROW, addresses: null, tags: null }], error: null }));
    const {
      candidates: [c],
    } = await findCustomerCandidates(["gymco"], null);
    expect(c.addresses).toEqual([]);
    expect(c.tags).toEqual([]);
  });

  it("throws on a query error", async () => {
    fakeSupabase(() => ({ data: null, error: { message: "boom" } }));
    await expect(findCustomerCandidates(["gymco"], null)).rejects.toThrow("customer search failed: boom");
  });

  it("does not query when there is nothing to search", async () => {
    const calls = fakeSupabase(() => ({ data: [], error: null }));
    expect(await findCustomerCandidates([], null)).toEqual({ candidates: [], capped: false });
    expect(calls).toHaveLength(0);
  });
});
