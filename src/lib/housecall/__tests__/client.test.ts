import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { HcpRequestError, HousecallClient } from "../client";

const originalFetch = global.fetch;

describe("HousecallClient", () => {
  beforeEach(() => {
    process.env.HOUSECALL_API_KEY = "test-key";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.clearAllMocks();
  });

  it("sends the API key as a Bearer token", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ customers: [{ id: "c1" }], page: 1, total_pages: 1 }),
    });

    const client = new HousecallClient();
    await client.listCustomers();

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("https://api.housecallpro.com/customers"),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
      })
    );
  });

  it("returns items, page, and totalPages from the response envelope", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ customers: [{ id: "c1" }, { id: "c2" }], page: 1, total_pages: 3 }),
    });

    const client = new HousecallClient();
    const result = await client.listCustomers();

    expect(result.items).toHaveLength(2);
    expect(result.page).toBe(1);
    expect(result.totalPages).toBe(3);
  });

  it("throws a descriptive error on a non-ok response", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => "invalid token",
    });

    const client = new HousecallClient();
    await expect(client.listCustomers()).rejects.toThrow(/401/);
  });

  it("throws immediately if HOUSECALL_API_KEY is not set", () => {
    delete process.env.HOUSECALL_API_KEY;
    expect(() => new HousecallClient()).toThrow(/HOUSECALL_API_KEY/);
  });

  // HCP omits attachments from list responses unless explicitly expanded
  // ("Only present if expanded with attachments" — OpenAPI Attachment schema).
  // Without this, every synced record carried no attachments key at all and the
  // attachments table could never populate from the cron path.
  it("expands attachments for jobs and customers", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ jobs: [], customers: [], page: 1, total_pages: 1 }),
    });

    const client = new HousecallClient();
    await client.listJobs();
    await client.listCustomers();

    const urls = vi.mocked(global.fetch).mock.calls.map((c) => String(c[0]));
    expect(urls).toHaveLength(2);
    for (const url of urls) expect(url).toContain("expand[]=attachments");
  });

  it("does not expand attachments for resources that carry none", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ estimates: [], invoices: [], leads: [], employees: [], page: 1, total_pages: 1 }),
    });

    const client = new HousecallClient();
    await client.listEstimates();
    await client.listInvoices();
    await client.listLeads();
    await client.listEmployees();

    for (const call of vi.mocked(global.fetch).mock.calls) {
      expect(String(call[0])).not.toContain("expand[]");
    }
  });

  it("listLeads fetches /leads with the leads resource key", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ leads: [{ id: "lead_1" }], page: 1, total_pages: 1 }),
    });

    const client = new HousecallClient();
    const result = await client.listLeads(1);

    expect(result.items).toEqual([{ id: "lead_1" }]);
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/leads"),
      expect.anything()
    );
  });

  describe("listPaidInvoicesSince", () => {
    // ASCENDING is load-bearing, not incidental (I5 finding). The route only
    // ever fetches page 1 and advances the watermark to the max paid_at seen
    // in that page. Sorted DESCENDING, page 1 is the 50 NEWEST paid invoices —
    // any invoice paid after the old watermark but outside those 50 newest
    // would be skipped, and the watermark would jump past it forever (it is
    // never re-queried). Sorted ASCENDING, page 1 is the 50 OLDEST
    // unprocessed invoices, so the watermark can only advance to a point that
    // was actually fetched and passed to notifyPaidInvoices; a backlog larger
    // than one page is simply caught up over several 15-minute runs instead
    // of silently dropped.
    it("requests only paid invoices at or after the watermark, oldest first", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ invoices: [{ id: "inv_1" }], page: 1, total_pages: 1 }),
      });

      const client = new HousecallClient();
      const result = await client.listPaidInvoicesSince("2026-07-29T00:00:00Z");

      expect(result.items).toEqual([{ id: "inv_1" }]);
      const url = vi.mocked(global.fetch).mock.calls[0][0] as string;
      expect(url).toContain("/invoices?");
      // Array form, unencoded brackets. Bare `status=paid` returns 422
      // "must be an array" on the live API (probe, 2026-07-29).
      expect(url).toContain("status[]=paid");
      expect(url).toContain("paid_at_min=2026-07-29T00%3A00%3A00Z");
      expect(url).toContain("sort_by=paid_at");
      expect(url).toContain("sort_direction=asc");
    });

    it("omits paid_at_min entirely on a null watermark", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ invoices: [], page: 1, total_pages: 1 }),
      });

      await new HousecallClient().listPaidInvoicesSince(null);
      expect(vi.mocked(global.fetch).mock.calls[0][0]).not.toContain("paid_at_min");
    });
  });
  describe("job line items", () => {
    it("fetches one job's line items with a 10s timeout, or less if the caller has less time", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ url: "/jobs/job_1/line_items", data: [{ id: "li_1", name: "Navien" }] }),
      });
      const client = new HousecallClient();

      expect(await client.listJobLineItems("job_1")).toEqual([{ id: "li_1", name: "Navien" }]);
      expect(vi.mocked(global.fetch).mock.calls[0][0]).toBe("https://api.housecallpro.com/jobs/job_1/line_items");
      expect(vi.mocked(global.fetch).mock.calls[0][1]).toMatchObject({ signal: expect.any(AbortSignal) });
      expect(timeout).toHaveBeenLastCalledWith(10_000);

      await client.listJobLineItems("job_1", { timeoutMs: 2_500 });
      expect(timeout).toHaveBeenLastCalledWith(2_500);
      await client.listJobLineItems("job_1", { timeoutMs: 60_000 });
      expect(timeout).toHaveBeenLastCalledWith(10_000);
      timeout.mockRestore();
    });

    it("throws an HcpRequestError carrying the status", async () => {
      global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404, text: async () => "Not found" });
      const err = await new HousecallClient().listJobLineItems("job_x").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HcpRequestError);
      expect((err as HcpRequestError).status).toBe(404);
    });

    it("lets a timeout surface as an error", async () => {
      global.fetch = vi.fn().mockRejectedValue(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      await expect(new HousecallClient().listJobLineItems("job_1", { timeoutMs: 1 })).rejects.toThrow("timeout");
    });

    it("inspect reports the status and keys instead of throwing", async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ url: "/x", data: [{ id: "li_1", name: "Navien", unit_price: 100 }] }),
        })
        .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "Not found" });
      const client = new HousecallClient();
      expect(await client.inspectJobLineItems("job_1")).toEqual({
        status: 200,
        topLevelKeys: ["url", "data"],
        firstItemKeys: ["id", "name", "unit_price"],
        items: [{ id: "li_1", name: "Navien", unit_price: 100 }],
      });
      expect(await client.inspectJobLineItems("job_2")).toEqual({ status: 404, topLevelKeys: [], firstItemKeys: [], items: [] });
    });
  });
});
