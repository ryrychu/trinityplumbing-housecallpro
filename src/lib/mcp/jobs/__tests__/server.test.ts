import { describe, it, expect, vi, afterEach } from "vitest";
import {
  CUSTOMER_CANDIDATE,
  GYM_CUSTOMER,
  NOW,
  SYNCED_AT,
  connect,
  gymJobs,
  jobCandidate,
  scheduleRow,
  stubDeps,
  text,
} from "./fixtures";
import { SERVER_INSTRUCTIONS, type JobsDeps } from "../server";

afterEach(() => vi.restoreAllMocks());

describe("createJobsMcpServer: customers and jobs", () => {
  it("marks every tool read-only", async () => {
    const client = await connect(stubDeps().deps);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const t of tools) {
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it("returns a customer's history with dates and money", async () => {
    const { deps, freshnessCalls } = stubDeps();
    const client = await connect(deps);
    const body = JSON.parse(
      text(await client.callTool({ name: "get_customer_history", arguments: { customerId: "cus_1" } }))
    );
    expect(body.found).toBe(true);
    expect(body.customer).toMatchObject({ id: "cus_1", name: "Pat Example", email: "pat@example.com" });
    expect(body).toMatchObject({ lifetime: "$525.00", lifetimeCents: 52500, jobCount: 2 });
    expect(body.jobs[0]).toEqual({
      id: "job_1",
      date: "2026-11-10",
      scheduledStart: "2026-11-10T14:30:00Z",
      address: "12 Elm St, Averill Park",
      service: "Drain cleaning",
      status: "Completed",
      amount: "$175.00",
      amountCents: 17500,
      lineItems: ["2 x Navien NPE-240A2: Tankless water heater", "Haul away old tank"],
    });
    expect(body.jobs[1].lineItems).toEqual([]);
    expect(body.note).toBeUndefined();
    expect(body.jobs[1]).toMatchObject({ date: null, amount: "n/a", amountCents: null });
    expect(freshnessCalls).toEqual([["customers", "jobs"]]);
  });

  it("says when a customer doesn't exist, without an error", async () => {
    const client = await connect(stubDeps().deps);
    const res = await client.callTool({ name: "get_customer_history", arguments: { customerId: "nope" } });
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(text(res));
    expect(body.found).toBe(false);
    expect(body.note).toMatch(/find_customer/);
  });

  it("returns one job with its local time, invoice and notes", async () => {
    const { deps, freshnessCalls } = stubDeps();
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "get_job", arguments: { jobId: "job_1" } })));
    expect(body.found).toBe(true);
    expect(body.job).toMatchObject({
      id: "job_1",
      customerName: "Pat Example",
      technician: "Dan Tech",
      date: "2026-11-10",
      time: "9:30 AM",
      amount: "$175.00",
      amountCents: 17500,
      invoice: { id: "inv_1", status: "paid", amount: "$175.00", amountCents: 17500 },
    });
    expect(body.job.notes).toEqual([
      { content: "Cabled the main line.", author: "Dan Tech", createdAt: "2026-11-10T16:05:00Z" },
    ]);
    expect(body.job.lineItems).toEqual([
      { name: "Navien NPE-240A2", description: "Tankless water heater", kind: "materials", quantity: 2, amount: "$4,500.00", amountCents: 450000, source: "job" },
      { name: "Haul away old tank", description: null, kind: null, quantity: null, amount: "n/a", amountCents: null, source: "invoice" },
    ]);
    expect(freshnessCalls).toEqual([["jobs", "invoices"]]);
  });

  it("says when a job doesn't exist, without an error", async () => {
    const client = await connect(stubDeps().deps);
    const res = await client.callTool({ name: "get_job", arguments: { jobId: "nope" } });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(text(res)).found).toBe(false);
  });

  it("hides the raw error when a query fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps } = stubDeps({
      getCustomerDetail: async () => {
        throw new Error("customers query failed: Pat Example, 12 Elm St");
      },
    });
    const client = await connect(deps);
    const res = await client.callTool({ name: "get_customer_history", arguments: { customerId: "cus_1" } });
    expect(res.isError).toBe(true);
    expect(text(res)).not.toMatch(/Pat Example|Elm/);
    expect(text(res)).toMatch(/Try again/);
  });

  it("still answers when the sync time can't be read", async () => {
    const { deps } = stubDeps({ mirrorSyncedAt: async () => null });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "find_customer", arguments: { query: "pat" } })));
    expect(body.dataAsOf).toBeNull();
  });
});

describe("get_schedule", () => {
  function recording() {
    const calls: { anchor: string; days: number }[] = [];
    const getScheduleDays: JobsDeps["getScheduleDays"] = async (anchor, days) => {
      calls.push({ anchor: anchor.toISOString(), days });
      return [
        {
          dateKey: "2026-11-17",
          rows: [
            scheduleRow({ id: "job_a", technicianName: "Dan Tech" }),
            scheduleRow({ id: "job_b", technicianName: "Mike Other", scheduledStart: null }),
          ],
        },
        { dateKey: "2026-11-18", rows: [] },
      ];
    };
    return { calls, getScheduleDays };
  }

  it("defaults to 7 days from now", async () => {
    const { calls, getScheduleDays } = recording();
    const { deps, freshnessCalls } = stubDeps({ getScheduleDays });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "get_schedule", arguments: {} })));
    expect(calls).toEqual([{ anchor: NOW.toISOString(), days: 7 }]);
    expect(body).toMatchObject({ days: 7, technician: null, totalJobs: 2, dataAsOf: SYNCED_AT });
    expect(freshnessCalls).toEqual([["jobs", "customers"]]);
  });

  it("anchors a start date inside that Eastern day and labels each day", async () => {
    const { calls, getScheduleDays } = recording();
    const client = await connect(stubDeps({ getScheduleDays }).deps);
    const body = JSON.parse(
      text(await client.callTool({ name: "get_schedule", arguments: { startDate: "2026-11-17", days: 2 } }))
    );
    expect(calls).toEqual([{ anchor: "2026-11-17T16:00:00.000Z", days: 2 }]);
    expect(body.startDate).toBe("2026-11-17");
    expect(body.schedule.map((d: { label: string }) => d.label)).toEqual(["Tue Nov 17", "Wed Nov 18"]);
    expect(body.schedule[0].jobs[0]).toEqual({
      id: "job_a",
      time: "9:30 AM",
      scheduledStart: "2026-11-17T14:30:00Z",
      customer: "Pat Example",
      phone: "5185550142",
      address: "12 Elm St, Averill Park",
      service: "Drain cleaning",
      technician: "Dan Tech",
      status: "Scheduled",
      zone: "Averill Park",
    });
    expect(body.schedule[0].jobs[1].time).toBe("Time TBD");
  });

  it("filters by technician name, case-insensitively", async () => {
    const { getScheduleDays } = recording();
    const client = await connect(stubDeps({ getScheduleDays }).deps);
    const body = JSON.parse(
      text(await client.callTool({ name: "get_schedule", arguments: { technician: "dan" } }))
    );
    expect(body.totalJobs).toBe(1);
    expect(body.schedule[0]).toMatchObject({ jobCount: 1 });
    expect(body.schedule[0].jobs[0].id).toBe("job_a");
  });

  it("rejects a date that doesn't exist without querying", async () => {
    const { calls, getScheduleDays } = recording();
    const client = await connect(stubDeps({ getScheduleDays }).deps);
    const res = await client.callTool({ name: "get_schedule", arguments: { startDate: "2026-02-30" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/isn't a real date/);
    expect(calls).toHaveLength(0);
  });

  it("refuses more than 14 days without querying", async () => {
    const { calls, getScheduleDays } = recording();
    const client = await connect(stubDeps({ getScheduleDays }).deps);
    const res = await client
      .callTool({ name: "get_schedule", arguments: { days: 30 } })
      .catch(() => ({ isError: true }));
    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("refuses a start date outside 2000-2099 without querying", async () => {
    const { calls, getScheduleDays } = recording();
    const client = await connect(stubDeps({ getScheduleDays }).deps);
    const res = await client
      .callTool({ name: "get_schedule", arguments: { startDate: "9999-12-25" } })
      .catch(() => ({ isError: true }));
    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("refuses a whitespace-only technician without querying", async () => {
    const { calls, getScheduleDays } = recording();
    const client = await connect(stubDeps({ getScheduleDays }).deps);
    const res = await client
      .callTool({ name: "get_schedule", arguments: { technician: "   " } })
      .catch(() => ({ isError: true }));
    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("trims the technician before filtering and echoing", async () => {
    const { getScheduleDays } = recording();
    const client = await connect(stubDeps({ getScheduleDays }).deps);
    const body = JSON.parse(
      text(await client.callTool({ name: "get_schedule", arguments: { technician: " dan " } }))
    );
    expect(body.technician).toBe("dan");
    expect(body.totalJobs).toBe(1);
    expect(body.schedule[0].jobs[0].id).toBe("job_a");
  });

  it("hides the raw error when the schedule query fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const client = await connect(
      stubDeps({
        getScheduleDays: async () => {
          throw new Error("jobs query failed: Pat Example");
        },
      }).deps
    );
    const res = await client.callTool({ name: "get_schedule", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).not.toMatch(/Pat Example/);
  });
});

describe("get_money_summary", () => {
  it("totals open estimates, unpaid invoices and revenue", async () => {
    const { deps, freshnessCalls } = stubDeps({
      listOpenEstimates: async () => [
        { id: "est_1", customerId: "cus_1", customerName: "Pat Example", amountCents: 125000, status: null },
      ],
      listUnpaidInvoices: async () => [
        { id: "inv_2", customerId: "cus_1", customerName: "Pat Example", amountCents: 40000, status: "open", dueDate: "2026-11-01", overdueDays: 16 },
        { id: "inv_3", customerId: null, customerName: null, amountCents: null, status: "open", dueDate: null, overdueDays: null },
      ],
      getRevenue: async () => ({ revenueBookedThisWeekCents: 350000, revenueScheduledNextWeekCents: 0 }),
    });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "get_money_summary", arguments: {} })));

    expect(body.openEstimates).toMatchObject({ count: 1, total: "$1,250.00", totalCents: 125000, missingAmountCount: 0 });
    expect(body.openEstimates.items[0]).toMatchObject({ id: "est_1", amount: "$1,250.00", amountCents: 125000 });
    expect(body.unpaidInvoices).toMatchObject({ count: 2, overdueCount: 1, total: "$400.00", totalCents: 40000, missingAmountCount: 1 });
    expect(body.unpaidInvoices.items[1]).toMatchObject({ id: "inv_3", amount: "n/a", amountCents: null });
    expect(body).toMatchObject({
      revenueBookedThisWeek: "$3,500.00",
      revenueBookedThisWeekCents: 350000,
      revenueScheduledNextWeek: "$0.00",
      revenueScheduledNextWeekCents: 0,
      dataAsOf: SYNCED_AT,
    });
    expect(freshnessCalls).toEqual([["estimates", "invoices", "jobs"]]);
  });

  it("hides the raw error when a money query fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const client = await connect(
      stubDeps({
        listUnpaidInvoices: async () => {
          throw new Error("invoices query failed: Pat Example");
        },
      }).deps
    );
    const res = await client.callTool({ name: "get_money_summary", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).not.toMatch(/Pat Example/);
  });

  it("registers exactly the eight tools", async () => {
    const client = await connect(stubDeps().deps);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "find_customer",
      "get_customer_history",
      "get_job",
      "get_money_summary",
      "get_schedule",
      "get_site_traffic",
      "list_service_follow_ups",
      "search_jobs",
    ]);
  });

  // ChatGPT has an open compatibility problem with these JSON Schema keywords.
  it("keeps every input schema plain: no anyOf, oneOf or exclusiveMinimum", async () => {
    const client = await connect(stubDeps().deps);
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(JSON.stringify(t.inputSchema)).not.toMatch(/anyOf|oneOf|allOf|exclusiveMinimum|exclusiveMaximum/);
    }
  });
});

describe("find_customer", () => {
  it("finds a customer by any saved address and says which words matched", async () => {
    const calls: Array<[string[], string | null]> = [];
    const { deps, freshnessCalls } = stubDeps({
      findCustomerCandidates: async (terms, phone) => {
        calls.push([terms, phone]);
        return { candidates: [CUSTOMER_CANDIDATE, GYM_CUSTOMER], capped: false };
      },
    });
    const client = await connect(deps);
    const body = JSON.parse(
      text(await client.callTool({ name: "find_customer", arguments: { query: "planet fitness on aviation rd" } }))
    );

    expect(calls).toEqual([[["planet", "fitness", "aviation"], null]]);
    expect(body).toMatchObject({
      query: "planet fitness on aviation rd",
      terms: ["planet", "fitness", "aviation"],
      matchedTerms: ["aviation"],
      unmatchedTerms: ["planet", "fitness"],
      count: 1,
      truncated: false,
      dataAsOf: SYNCED_AT,
    });
    expect(body.customers).toEqual([
      {
        id: "cus_gym",
        name: "Kay Example",
        company: "Gymco",
        phone: null,
        address: "10 Main St, Albany",
        addressCount: 13,
        matchedAddresses: ["99 Aviation Road, Queensbury"],
        matched: [{ term: "aviation", on: "address" }],
      },
    ]);
    expect(body.note).toBe(
      'Nothing in Trinity\'s records mentions "planet", "fitness". These customers matched "aviation". Show them to the user, say which words matched, and ask whether these are what they meant before treating them as the answer.'
    );
    expect(freshnessCalls).toEqual([["customers"]]);
  });

  it("still finds a customer by phone number", async () => {
    const calls: Array<[string[], string | null]> = [];
    const { deps } = stubDeps({
      findCustomerCandidates: async (terms, phone) => {
        calls.push([terms, phone]);
        return { candidates: [CUSTOMER_CANDIDATE], capped: false };
      },
    });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "find_customer", arguments: { query: "518-555-0142" } })));
    expect(calls).toEqual([[[], "5185550142"]]);
    expect(body.terms).toEqual(["5185550142"]);
    expect(body.customers[0]).toMatchObject({ id: "cus_1", matched: [{ term: "5185550142", on: "phone" }] });
    expect(body.note).toBeUndefined();
  });

  it("flags results past the match cap", async () => {
    const { deps } = stubDeps({
      findCustomerCandidates: async () => ({
        candidates: Array.from({ length: 30 }, (_, i) => ({ ...CUSTOMER_CANDIDATE, id: `cus_${i}`, lastName: "Smith" })),
        capped: false,
      }),
    });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "find_customer", arguments: { query: "smith" } })));
    expect(body.count).toBe(25);
    expect(body.truncated).toBe(true);
    expect(body.note).toBe("Showing the first 25; ask the user for the customer's name or street to narrow it down.");
  });

  it("marks the result truncated and incomplete when a query hit its cap", async () => {
    const { deps } = stubDeps({
      findCustomerCandidates: async () => ({ candidates: [GYM_CUSTOMER], capped: true }),
    });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "find_customer", arguments: { query: "aviation" } })));
    expect(body.truncated).toBe(true);
    expect(body.note).toContain("this list may be incomplete; ask the user for the customer's name or street");
  });

  it("asks for something to search when the question is only filler, without querying", async () => {
    let queried = false;
    const { deps } = stubDeps({
      findCustomerCandidates: async () => {
        queried = true;
        return { candidates: [], capped: false };
      },
    });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "find_customer", arguments: { query: "find the customer" } })));
    expect(queried).toBe(false);
    expect(body).toMatchObject({ count: 0, customers: [], note: "Give a name, business, street, town or phone number to search for." });
  });

  it("hides the raw error when the search fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps } = stubDeps({
      findCustomerCandidates: async () => {
        throw new Error("customer search failed: Pat Example, 12 Elm St");
      },
    });
    const client = await connect(deps);
    const res = await client.callTool({ name: "find_customer", arguments: { query: "pat" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("Couldn't search customers just now. Try again in a minute.");
  });
});

describe("search_jobs", () => {
  it("finds the gym's jobs by street and asks to confirm the business name", async () => {
    const calls: string[][] = [];
    const { deps, freshnessCalls } = stubDeps({
      findJobCandidates: async (terms) => {
        calls.push(terms);
        return { candidates: gymJobs(), capped: false };
      },
    });
    const client = await connect(deps);
    const body = JSON.parse(
      text(
        await client.callTool({
          name: "search_jobs",
          arguments: { query: "find the jobs we did at planet fitness on aviation rd" },
        })
      )
    );

    expect(calls).toEqual([["planet", "fitness", "aviation"]]);
    expect(body).toMatchObject({
      terms: ["planet", "fitness", "aviation"],
      matchedTerms: ["aviation"],
      unmatchedTerms: ["planet", "fitness"],
      count: 10,
      truncated: false,
      dataAsOf: SYNCED_AT,
    });
    expect(body.jobs.map((j: { id: string }) => j.id)).toEqual(gymJobs().map((j) => j.id));
    expect(body.jobs[0]).toEqual({
      id: "job_g1",
      date: "2026-11-23",
      time: "1:00 PM",
      status: "Scheduled",
      service: "Commercial Service Call Fee",
      address: "99 Aviation Road, Queensbury",
      customer: "Kay Example",
      company: "Gymco",
      customerId: "cus_gym",
      amount: "$250.00",
      amountCents: 25000,
      matched: [{ term: "aviation", on: "job address" }],
    });
    expect(body.jobs[1].status).toBe("Completed");
    expect(body.note).toBe(
      'Nothing in Trinity\'s records mentions "planet", "fitness". These jobs matched "aviation". Show them to the user, say which words matched, and ask whether these are what they meant before treating them as the answer.'
    );
    expect(freshnessCalls).toEqual([["jobs", "customers"]]);
  });

  it("puts jobs matching more of the words first", async () => {
    const { deps } = stubDeps({
      findJobCandidates: async () => ({
        candidates: [
          ...gymJobs(),
          jobCandidate({ id: "job_p", scheduledStart: "2024-01-01T15:00:00Z", description: "Planet Fitness locker room" }),
        ],
        capped: false,
      }),
    });
    const client = await connect(deps);
    const body = JSON.parse(
      text(await client.callTool({ name: "search_jobs", arguments: { query: "planet fitness aviation" } }))
    );
    expect(body.jobs[0].id).toBe("job_p");
    expect(body.unmatchedTerms).toEqual([]);
    expect(body.note).toBeUndefined();
  });

  it("asks for another detail when nothing matches", async () => {
    const { deps } = stubDeps({ findJobCandidates: async () => ({ candidates: [jobCandidate({ id: "job_z" })], capped: false }) });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "search_jobs", arguments: { query: "zebra" } })));
    expect(body).toMatchObject({ count: 0, jobs: [], unmatchedTerms: ["zebra"] });
    expect(body.note).toBe(
      'Nothing in Trinity\'s records matched "zebra". Ask the user for another detail: the street or town, the customer\'s name, or roughly when the work was done.'
    );
  });

  it("caps at 50 jobs and says so", async () => {
    const { deps } = stubDeps({
      findJobCandidates: async () => ({
        candidates: Array.from({ length: 60 }, (_, i) => jobCandidate({ id: `job_${i}` })),
        capped: false,
      }),
    });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "search_jobs", arguments: { query: "aviation" } })));
    expect(body.count).toBe(50);
    expect(body.truncated).toBe(true);
    expect(body.note).toBe("Showing the first 50; ask the user for a date, house number or customer name to narrow it down.");
  });

  it("marks the result truncated and incomplete when a query hit its cap", async () => {
    const { deps } = stubDeps({
      findJobCandidates: async () => ({ candidates: gymJobs(), capped: true }),
    });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "search_jobs", arguments: { query: "aviation" } })));
    expect(body.truncated).toBe(true);
    expect(body.note).toContain("this list may be incomplete; ask the user for a date, house number or customer name");
  });

  it("asks for something to search when the question is only filler, without querying", async () => {
    let queried = false;
    const { deps } = stubDeps({
      findJobCandidates: async () => {
        queried = true;
        return { candidates: [], capped: false };
      },
    });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "search_jobs", arguments: { query: "show me the jobs" } })));
    expect(queried).toBe(false);
    expect(body).toMatchObject({ count: 0, jobs: [], note: "Give a street, town, business or customer name, or kind of work to search for. To find jobs by phone number, use find_customer, then get_customer_history." });
  });

  it("hides the raw error when the search fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps } = stubDeps({
      findJobCandidates: async () => {
        throw new Error("job search failed: Kay Example, 99 Aviation Road");
      },
    });
    const client = await connect(deps);
    const res = await client.callTool({ name: "search_jobs", arguments: { query: "aviation" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("Couldn't search jobs just now. Try again in a minute.");
  });
});

describe("line items that aren't known", () => {
  const ask = async (getJobRecords: JobsDeps["getJobRecords"]) => {
    const client = await connect(stubDeps({ getJobRecords }).deps);
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(text(await client.callTool({ name, arguments: args })));
    return {
      job: await call("get_job", { jobId: "job_1" }),
      history: await call("get_customer_history", { customerId: "cus_1" }),
    };
  };

  it("still answers when they can't be read, and says so without the raw error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, history } = await ask(async () => {
      throw new Error("12 Elm St");
    });
    expect([job.job.lineItems, history.jobs[0].lineItems, history.jobs[0].address]).toEqual([null, null, null]);
    for (const body of [job, history]) {
      expect(body.found).toBe(true);
      expect(body.note).toMatch(/couldn't be read/);
      expect(body.note).not.toMatch(/Elm/);
    }
  });

  it("doesn't pass off a job that was never copied as having none", async () => {
    const empty = { street: null, city: null, lineItems: [], lineItemsStored: false };
    const { job, history } = await ask(async (ids) => new Map(ids.map((id) => [id, empty])));
    expect([job.job.lineItems, history.jobs[0].lineItems]).toEqual([null, null]);
    for (const body of [job, history]) expect(body.note).toMatch(/haven't been copied/);
  });
});

describe("search_jobs: counting", () => {
  const heater = (id: string) => jobCandidate({ id, lineItems: [{ name: "Navien NPE-240A", description: null }] });
  const other = (id: string) => jobCandidate({ id, lineItems: [{ name: "Navien NPE-210A", description: null }] });
  const search = async (candidates: ReturnType<typeof jobCandidate>[], args: Record<string, unknown>) => {
    const client = await connect(stubDeps({ findJobCandidates: async () => ({ candidates, capped: false }) }).deps);
    return JSON.parse(text(await client.callTool({ name: "search_jobs", arguments: args })));
  };
  const ids = (body: { jobs: { id: string }[] }) => body.jobs.map((j) => j.id);

  it("counts and lists only jobs matching every word", async () => {
    const body = await search([other("b"), heater("a"), other("c")], { query: "NPE-240A" });
    expect(body).toMatchObject({ total: 1, partialMatches: 2, count: 1, truncated: false });
    expect(ids(body)).toEqual(["a"]);
  });

  it("lists the partial matches last when asked, without counting them", async () => {
    const body = await search([other("b"), heater("a")], { query: "NPE-240A", includePartial: true });
    expect(body).toMatchObject({ total: 1, partialMatches: 1, count: 2 });
    expect(ids(body)).toEqual(["a", "b"]);
  });

  it("shows the closest jobs, counted as none, when no job has every word", async () => {
    const body = await search([other("b"), jobCandidate({ id: "d", description: "Boiler repair" })], { query: "navien boiler" });
    expect(body).toMatchObject({ total: 0, partialMatches: 2, count: 2, unmatchedTerms: [] });
    expect(body.note).toMatch(/No single job matched all of "navien", "boiler"/);
  });

  it("leaves a word found nowhere out of the count, and reports it", async () => {
    const body = await search([other("b"), heater("a")], { query: "NPE-240A zebra" });
    expect(body).toMatchObject({ total: 1, unmatchedTerms: ["zebra"] });
    expect(body.note).toMatch(/mentions "zebra"/);
  });

  it("reads a question without searching for its question words", async () => {
    const body = await search([heater("a")], { query: "how many NPE-240A jobs have we ever completed" });
    expect(body).toMatchObject({ terms: ["npe", "240a"], total: 1 });
  });
});

describe("search_jobs: pages and filters", () => {
  const many = Array.from({ length: 70 }, (_, i) =>
    jobCandidate({ id: `job_${i}`, scheduledStart: `2025-01-01T15:${String(i % 60).padStart(2, "0")}:00Z` })
  );
  const search = async (candidates: ReturnType<typeof jobCandidate>[], args: Record<string, unknown>) => {
    const client = await connect(stubDeps({ findJobCandidates: async () => ({ candidates, capped: false }) }).deps);
    return JSON.parse(text(await client.callTool({ name: "search_jobs", arguments: { query: "aviation", ...args } })));
  };

  it("gives the true total and the rest of the jobs on the next page", async () => {
    const first = await search(many, {});
    expect(first).toMatchObject({ total: 70, count: 50, nextOffset: 50, truncated: true });
    const second = await search(many, { offset: 50 });
    expect(second).toMatchObject({ total: 70, count: 20, offset: 50, truncated: false });
    expect(second).not.toHaveProperty("nextOffset");
    expect(new Set([...first.jobs, ...second.jobs].map((j: { id: string }) => j.id)).size).toBe(70);
  });

  it("filters by Eastern day and by completed", async () => {
    const jobs = [
      jobCandidate({ id: "late_dec", scheduledStart: "2025-01-01T03:00:00Z" }), // Dec 31, 10pm Eastern
      jobCandidate({ id: "jan", scheduledStart: "2025-01-15T15:00:00Z" }),
      jobCandidate({ id: "canceled", scheduledStart: "2025-01-16T15:00:00Z", workStatus: "user canceled" }),
      jobCandidate({ id: "undated", scheduledStart: null }),
    ];
    const body = await search(jobs, { dateFrom: "2025-01-01", dateTo: "2025-01-31", completedOnly: true });
    expect(body.jobs.map((j: { id: string }) => j.id)).toEqual(["jan"]);
  });
});

describe("search_jobs: history fields", () => {
  it("finds jobs by line items, invoice items, tags and notes and says which field matched", async () => {
    const { deps } = stubDeps({
      findJobCandidates: async () => ({
        candidates: [
          jobCandidate({
            id: "job_inv",
            scheduledStart: "2025-02-01T15:00:00Z",
            invoiceItems: [{ name: "Navien NPE-240A2", description: "Tankless water heater" }],
          }),
          jobCandidate({
            id: "job_li",
            scheduledStart: "2026-02-01T15:00:00Z",
            lineItems: [{ name: "Navien NPE-240A2", description: null }],
            tags: ["homeserve"],
            notes: "Navien warranty registered",
          }),
        ],
        capped: false,
      }),
    });
    const client = await connect(deps);
    const body = JSON.parse(text(await client.callTool({ name: "search_jobs", arguments: { query: "navien npe-240a2" } })));
    expect(body.terms).toEqual(["navien", "npe", "240a2"]);
    expect(body.jobs.map((j: { id: string }) => j.id)).toEqual(["job_li", "job_inv"]);
    expect(body.jobs[0].matched).toEqual([
      { term: "navien", on: "job note", text: "Navien warranty registered" },
      { term: "navien", on: "job line item", text: "Navien NPE-240A2" },
      { term: "npe", on: "job line item", text: "Navien NPE-240A2" },
      { term: "240a2", on: "job line item", text: "Navien NPE-240A2" },
    ]);
    expect(body.jobs[1].matched).toEqual([
      { term: "navien", on: "invoice line item", text: "Navien NPE-240A2: Tankless water heater" },
      { term: "npe", on: "invoice line item", text: "Navien NPE-240A2: Tankless water heater" },
      { term: "240a2", on: "invoice line item", text: "Navien NPE-240A2: Tankless water heater" },
    ]);
  });

  it("describes the new searchable fields to ChatGPT", async () => {
    const client = await connect(stubDeps().deps);
    const { tools } = await client.listTools();
    const description = tools.find((t) => t.name === "search_jobs")!.description!;
    for (const field of ["line items", "invoice", "tags", "notes", "model"]) expect(description).toContain(field);
  });
});

describe("list_service_follow_ups", () => {
  // NOW is 2026-11-17. Synthetic customers and jobs.
  const visits = [
    { id: "job_a", customerId: "cus_a", scheduledStart: "2025-09-10T14:00:00Z", workStatus: "complete rated", street: "12 Elm St", city: "Averill Park", jobType: "Boiler Maintenance", description: "Annual boiler service\nCleaned burners" },
    { id: "job_b_old", customerId: "cus_b", scheduledStart: "2024-03-01T14:00:00Z", workStatus: "complete unrated", street: "5 Oak Ave", city: "Troy", jobType: null, description: "Water heater install" },
    { id: "job_b_new", customerId: "cus_b", scheduledStart: "2026-06-01T14:00:00Z", workStatus: "complete rated", street: "5 Oak Ave", city: "Troy", jobType: "Drain Cleaning", description: null },
    { id: "job_c", customerId: "cus_c", scheduledStart: "2023-01-15T14:00:00Z", workStatus: "complete rated", street: "9 Pine Rd", city: "Albany", jobType: "Water Heater Repair", description: null },
  ].map((v) => ({ completedAt: null, createdAt: null, ...v }));

  const customers = [
    { id: "cus_a", firstName: "Pat", lastName: "Example", company: null, phone: "5185550142" },
    { id: "cus_c", firstName: null, lastName: null, company: "Example Deli", phone: null },
  ];

  function deps(over: Partial<JobsDeps> = {}) {
    const requested: string[][] = [];
    const stub = stubDeps({
      listVisitHistory: async () => visits,
      getFollowUpCustomers: async (ids) => {
        requested.push(ids);
        return customers.filter((c) => ids.includes(c.id));
      },
      ...over,
    });
    return { ...stub, requested };
  }

  it("lists locations with no visit in the last 12 months, newest first, with what Ella needs to call", async () => {
    const { deps: d, freshnessCalls, requested } = deps();
    const client = await connect(d);
    const body = JSON.parse(text(await client.callTool({ name: "list_service_follow_ups", arguments: {} })));

    expect(body).toMatchObject({ months: 12, cutoffDate: "2025-11-17", total: 2, count: 2, offset: 0, truncated: false, dataAsOf: SYNCED_AT });
    expect(body.followUps).toEqual([
      {
        customerId: "cus_a",
        customer: "Pat Example",
        company: null,
        phone: "5185550142",
        address: "12 Elm St, Averill Park",
        lastJob: {
          id: "job_a",
          date: "2025-09-10",
          service: "Boiler Maintenance",
          description: "Annual boiler service Cleaned burners",
          status: "Completed",
        },
        monthsSinceLastJob: 14,
        jobsAtAddress: 1,
      },
      {
        customerId: "cus_c",
        customer: "Example Deli",
        company: "Example Deli",
        phone: null,
        address: "9 Pine Rd, Albany",
        lastJob: { id: "job_c", date: "2023-01-15", service: "Water Heater Repair", description: null, status: "Completed" },
        monthsSinceLastJob: 46,
        jobsAtAddress: 1,
      },
    ]);
    // cus_b had a later visit (June 2026), so it isn't listed or looked up.
    expect(requested).toEqual([["cus_a", "cus_c"]]);
    expect(freshnessCalls).toEqual([["jobs", "customers"]]);
    expect(body.note).toContain("Canceled jobs don't count");
  });

  it("uses the months asked for", async () => {
    const client = await connect(deps().deps);
    const body = JSON.parse(text(await client.callTool({ name: "list_service_follow_ups", arguments: { months: 36 } })));
    expect(body.months).toBe(36);
    expect(body.followUps.map((f: { customerId: string }) => f.customerId)).toEqual(["cus_c"]);
  });

  it("narrows to a kind of work on the last job", async () => {
    const client = await connect(deps().deps);
    const body = JSON.parse(
      text(await client.callTool({ name: "list_service_follow_ups", arguments: { service: "water heater" } }))
    );
    expect(body.followUps.map((f: { customerId: string }) => f.customerId)).toEqual(["cus_c"]);
    expect(body.service).toBe("water heater");
  });

  it("caps the list, says so, and pages with offset", async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      ...visits[0],
      id: `job_${i}`,
      customerId: `cus_${String(i).padStart(2, "0")}`,
      scheduledStart: new Date(Date.UTC(2024, 0, 1 + i, 14)).toISOString(),
    }));
    const { deps: d, requested } = deps({ listVisitHistory: async () => many });
    const client = await connect(d);

    const first = JSON.parse(text(await client.callTool({ name: "list_service_follow_ups", arguments: {} })));
    expect(first).toMatchObject({ total: 60, count: 50, offset: 0, truncated: true, nextOffset: 50 });
    expect(first.followUps[0].customerId).toBe("cus_59");
    expect(first.note).toContain("Showing 1-50 of 60");
    expect(first.note).toContain("offset 50");
    expect(requested[0]).toHaveLength(60); // every row, to leave out do-not-contact customers

    const second = JSON.parse(text(await client.callTool({ name: "list_service_follow_ups", arguments: { offset: 50 } })));
    expect(second).toMatchObject({ total: 60, count: 10, offset: 50, truncated: false });
    expect(second.nextOffset).toBeUndefined();
    expect(second.followUps.at(-1).customerId).toBe("cus_00");
  });

  it("leaves out customers who must not be contacted, before counting and paging", async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      ...visits[0],
      id: `job_${i}`,
      customerId: `cus_${String(i).padStart(2, "0")}`,
      scheduledStart: new Date(Date.UTC(2024, 0, 1 + i, 14)).toISOString(),
      // cus_58: a job note says it. cus_59: the customer record does.
      ...(i === 58 && { doNotContact: true }),
    }));
    const { deps: d } = deps({
      listVisitHistory: async () => many,
      getFollowUpCustomers: async (ids) =>
        ids.map((id) => ({ id, firstName: "Pat", lastName: id, company: null, phone: "5185550142", doNotContact: id === "cus_59" })),
    });
    const client = await connect(d);
    const seen: string[] = [];
    for (const offset of [0, 50]) {
      const body = JSON.parse(text(await client.callTool({ name: "list_service_follow_ups", arguments: { offset } })));
      expect(body).toMatchObject({ total: 58, doNotContactLeftOut: 2 });
      seen.push(...body.followUps.map((f: { customerId: string }) => f.customerId));
    }
    expect(new Set(seen).size).toBe(58);
    expect(seen).not.toContain("cus_58");
    expect(seen).not.toContain("cus_59");
  });

  it("says when nobody is due", async () => {
    const client = await connect(deps({ listVisitHistory: async () => [] }).deps);
    const body = JSON.parse(text(await client.callTool({ name: "list_service_follow_ups", arguments: {} })));
    expect(body).toMatchObject({ total: 0, count: 0, followUps: [] });
    expect(body.note).toContain("No customer locations");
  });

  it("refuses months outside 1 to 60 without querying", async () => {
    let queried = false;
    const client = await connect(
      deps({
        listVisitHistory: async () => {
          queried = true;
          return [];
        },
      }).deps
    );
    const res = await client
      .callTool({ name: "list_service_follow_ups", arguments: { months: 0 } })
      .catch(() => ({ isError: true }));
    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(queried).toBe(false);
  });

  it("hides the raw error when the query fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const client = await connect(
      deps({
        listVisitHistory: async () => {
          throw new Error("follow-up query failed: Pat Example");
        },
      }).deps
    );
    const res = await client.callTool({ name: "list_service_follow_ups", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("Couldn't build the follow-up list just now. Try again in a minute.");
  });
});

describe("server instructions", () => {
  it("tells ChatGPT to confirm partial matches with the user", async () => {
    const client = await connect(stubDeps().deps);
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(SERVER_INSTRUCTIONS).toContain("unmatchedTerms");
    expect(SERVER_INSTRUCTIONS).toContain("search_jobs");
  });

  it("points website traffic questions at get_site_traffic", () => {
    expect(SERVER_INSTRUCTIONS).toContain("get_site_traffic");
  });

  it("points equipment and history questions at search_jobs and missed service at list_service_follow_ups", () => {
    expect(SERVER_INSTRUCTIONS).toContain("list_service_follow_ups");
    expect(SERVER_INSTRUCTIONS).toMatch(/model/);
  });
});
