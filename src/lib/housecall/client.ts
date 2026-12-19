// Housecall Pro API client.
//
// Confirmed API shape (Task 0): base URL, list response envelope, and
// pagination params are recorded here once verified against the live account.
// Assumptions from the Phase 1 plan until Task 0 confirms otherwise:
//   - Base URL: https://api.housecallpro.com
//   - Auth: Authorization: Bearer <HOUSECALL_API_KEY>
//   - Pagination: ?page=<n>&page_size=<n>
//   - List envelope: { <resource>: [...], page, total_pages }
// If the live check finds different values, update BASE_URL and the request()
// method below; the rest of the codebase depends only on this file's interface.
import { HcpCustomer, HcpEmployee, HcpJob, HcpEstimate, HcpInvoice, HcpLead, HcpLineItem } from "./types";

const BASE_URL = "https://api.housecallpro.com";

export class HcpRequestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "HcpRequestError";
  }
}

interface ListResult<T> {
  items: T[];
  page: number;
  totalPages: number;
}

export class HousecallClient {
  private apiKey: string;

  constructor() {
    const key = process.env.HOUSECALL_API_KEY;
    if (!key) throw new Error("Missing env var: HOUSECALL_API_KEY");
    this.apiKey = key;
  }

  private async request<T>(
    path: string,
    resourceKey: string,
    page = 1,
    sorted = false,
    expand: readonly string[] = []
  ): Promise<ListResult<T>> {
    // HCP has no modified-since filter but honors sort_by/sort_direction (Task 0
    // / item 4 probe). Newest-first ordering lets the cron stop paging early once
    // it reaches records older than its cursor.
    const sort = sorted ? "&sort_by=updated_at&sort_direction=desc" : "";
    // Nested resources are omitted entirely unless named here — the OpenAPI
    // Attachment schema says "Only present if expanded with attachments". Sent as
    // repeated `expand[]` params (unencoded brackets, verified live).
    const expansions = expand.map((e) => `&expand[]=${e}`).join("");
    const res = await fetch(`${BASE_URL}${path}?page=${page}&page_size=50${sort}${expansions}`, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: "application/json",
      },
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Housecall Pro API error ${res.status} on ${path}: ${body}`);
    }

    const json = await res.json();
    return {
      items: (json[resourceKey] ?? []) as T[],
      page: json.page ?? page,
      totalPages: json.total_pages ?? page,
    };
  }

  // The four incremental resources are fetched newest-first so the cron can
  // stop early at its cursor. Employees (6 rows) stay a plain full resync.
  // Customers and jobs are the two resources that carry attachments, and HCP
  // returns them only when expanded — without this the attachments table can
  // never populate from the polling path.
  listCustomers(page = 1) {
    return this.request<HcpCustomer>("/customers", "customers", page, true, ["attachments"]);
  }

  listEmployees(page = 1) {
    return this.request<HcpEmployee>("/employees", "employees", page);
  }

  listJobs(page = 1) {
    return this.request<HcpJob>("/jobs", "jobs", page, true, ["attachments"]);
  }

  listEstimates(page = 1) {
    return this.request<HcpEstimate>("/estimates", "estimates", page, true);
  }

  listInvoices(page = 1) {
    return this.request<HcpInvoice>("/invoices", "invoices", page, true);
  }

  listLeads(page = 1) {
    return this.request<HcpLead>("/leads", "leads", page, true);
  }

  // One job's line items: GET /jobs/{job_id}/line_items. One API call per job,
  // so the cron only asks for jobs that are new or changed since their line
  // items were last fetched (src/lib/sync/lineItems.ts). The spec returns
  // { url, data: [...] } with no paging. Throws HcpRequestError so a caller can
  // tell a deleted job (404) or a rate limit (429) from other failures.
  async listJobLineItems(jobId: string): Promise<HcpLineItem[]> {
    const path = `/jobs/${encodeURIComponent(jobId)}/line_items`;
    const res = await fetch(`${BASE_URL}${path}`, {
      headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json" },
    });
    if (!res.ok) {
      throw new HcpRequestError(res.status, `Housecall Pro API error ${res.status} on ${path}: ${await res.text()}`);
    }
    const json = await res.json();
    const items = json?.data ?? json?.line_items ?? [];
    return Array.isArray(items) ? (items as HcpLineItem[]) : [];
  }

  // Targeted paid-invoice poll (spec: "Targeted invoice polling"). The generic
  // incremental path is useless for invoices — they carry no `updated_at`, so
  // the cursor never advances and every run re-pages all ~2.9k invoices (58
  // calls, ~70s), which is why the full reconcile is gated to once per 20h.
  // Filtering server-side on status + paid_at makes this ONE call per run, so
  // 15-minute latency is cheaper than the 20-hour reconcile, not costlier.
  //
  // Bypasses the shared request() helper: that method hardcodes
  // sort_by=updated_at, which invoices have nothing to sort by.
  //
  // `status[]=paid`, not `status=paid`: the live API returns 422 "must be an
  // array" for the bare form (probe, 2026-07-29). Unencoded brackets, matching
  // the `expand[]` convention in request() above.
  //
  // sort_direction=asc is REQUIRED, not incidental (I5 fix). The caller
  // (route.ts) only ever fetches page 1 of this call and advances its
  // watermark to the max paid_at it sees there. Sorted descending, page 1 is
  // the 50 NEWEST paid invoices — any invoice paid after the old watermark
  // but outside that newest-50 window would never be fetched, yet the
  // watermark would still jump past it, permanently skipping it. Sorted
  // ascending, page 1 is the 50 OLDEST unprocessed invoices, so the watermark
  // can only ever advance to a paid_at that was actually fetched and passed
  // to notifyPaidInvoices; a backlog bigger than one page is caught up over
  // successive 15-minute runs instead of silently dropped.
  async listPaidInvoicesSince(
    paidAtMin: string | null,
    page = 1
  ): Promise<{ items: HcpInvoice[]; page: number; totalPages: number }> {
    const since = paidAtMin ? `&paid_at_min=${encodeURIComponent(paidAtMin)}` : "";
    const res = await fetch(
      `${BASE_URL}/invoices?page=${page}&page_size=50&status[]=paid&sort_by=paid_at&sort_direction=asc${since}`,
      { headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json" } }
    );

    if (!res.ok) {
      throw new Error(`Housecall Pro API error ${res.status} on /invoices (paid): ${await res.text()}`);
    }

    const json = await res.json();
    return {
      items: (json.invoices ?? []) as HcpInvoice[],
      page: json.page ?? page,
      totalPages: json.total_pages ?? page,
    };
  }
}
