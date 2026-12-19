import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// vi.hoisted(): referenced from inside vi.mock() factories below, which are
// themselves hoisted above the module's top-level code. Plain top-level
// consts worked for the two pre-existing mocks only by accident of ordering;
// once route.ts imports enough additional mocked modules, plain consts throw
// "Cannot access before initialization". vi.hoisted() is the documented, safe
// way to share a mock reference with a vi.mock() factory regardless of
// declaration order.
const {
  upsertMock,
  selectMock,
  fromMock,
  listPaidInvoicesSinceMock,
  claimMock,
  notifyPaidInvoicesMock,
  notifyApprovedEstimatesMock,
  listEstimatesMock,
  postSlackMock,
  slackAlertsEnabledMock,
  getDashboardSnapshotMock,
  getWeekAheadScheduleMock,
} = vi.hoisted(() => {
  const upsertMock = vi.fn().mockResolvedValue({ error: null });
  // sync_cursors read: from("sync_cursors").select(...) resolves to no
  // cursors, so every resource does a full backfill in this test.
  const selectMock = vi.fn().mockResolvedValue({ data: [], error: null });
  const fromMock = vi.fn(() => ({ upsert: upsertMock, select: selectMock }));
  return {
    upsertMock,
    selectMock,
    fromMock,
    // Shared reference (rather than a fresh vi.fn() per `new HousecallClient()`
    // call) so tests can assert on call args/count directly.
    listPaidInvoicesSinceMock: vi.fn().mockResolvedValue({ items: [], page: 1, totalPages: 1 }),
    listEstimatesMock: vi.fn().mockResolvedValue({ items: [{ id: "es1" }], page: 1, totalPages: 1 }),
    claimMock: vi.fn().mockResolvedValue(true),
    notifyPaidInvoicesMock: vi.fn().mockResolvedValue(0),
    notifyApprovedEstimatesMock: vi.fn().mockResolvedValue(0),
    postSlackMock: vi.fn().mockResolvedValue(true),
    slackAlertsEnabledMock: vi.fn().mockReturnValue(true),
    getDashboardSnapshotMock: vi.fn().mockResolvedValue({ todaySchedule: [] }),
    getWeekAheadScheduleMock: vi.fn().mockResolvedValue([]),
  };
});

vi.mock("@/lib/supabase/client", () => ({
  getSupabaseServerClient: () => ({ from: fromMock }),
}));

vi.mock("@/lib/housecall/client", () => ({
  HousecallClient: vi.fn().mockImplementation(function () {
    return {
      listCustomers: vi.fn().mockResolvedValue({ items: [{ id: "c1" }], page: 1, totalPages: 1 }),
      listEmployees: vi.fn().mockResolvedValue({ items: [{ id: "e1" }], page: 1, totalPages: 1 }),
      listJobs: vi.fn().mockResolvedValue({ items: [{ id: "j1", tags: [] }], page: 1, totalPages: 1 }),
      listEstimates: listEstimatesMock,
      listInvoices: vi.fn().mockResolvedValue({ items: [{ id: "i1" }], page: 1, totalPages: 1 }),
      listLeads: vi.fn().mockResolvedValue({ items: [{ id: "lead_1" }], page: 1, totalPages: 1 }),
      listPaidInvoicesSince: listPaidInvoicesSinceMock,
      listJobLineItems: vi.fn().mockResolvedValue([]),
    };
  }),
}));

vi.mock("@/lib/notifications/dedupe", () => ({
  claim: claimMock,
  release: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/notifications/dispatch", () => ({
  notifyPaidInvoices: notifyPaidInvoicesMock,
  notifyApprovedEstimates: notifyApprovedEstimatesMock,
}));

vi.mock("@/lib/slack/client", () => ({
  postSlack: postSlackMock,
  slackAlertsEnabled: slackAlertsEnabledMock,
}));

vi.mock("@/lib/dashboard/queries", () => ({
  getDashboardSnapshot: getDashboardSnapshotMock,
  getWeekAheadSchedule: getWeekAheadScheduleMock,
}));

const { runDeclinedReportPassMock, runDeclinedMonthlyReportPassMock } = vi.hoisted(() => ({
  runDeclinedReportPassMock: vi.fn().mockResolvedValue(false),
  runDeclinedMonthlyReportPassMock: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/declined/declined", () => ({
  runDeclinedReportPass: runDeclinedReportPassMock,
  runDeclinedMonthlyReportPass: runDeclinedMonthlyReportPassMock,
}));

const { runFieldyChecklistPassesMock } = vi.hoisted(() => ({
  runFieldyChecklistPassesMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/tasks/cron", () => ({
  runFieldyChecklistPasses: runFieldyChecklistPassesMock,
}));

const { runAnalyticsMonthlyPassMock } = vi.hoisted(() => ({
  runAnalyticsMonthlyPassMock: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/analytics/monthly", () => ({
  runAnalyticsMonthlyPass: runAnalyticsMonthlyPassMock,
}));

const { deleteExpiredChatsMock } = vi.hoisted(() => ({
  deleteExpiredChatsMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/chat/store", () => ({
  deleteExpiredChats: deleteExpiredChatsMock,
}));

const { syncPendingJobLineItemsMock } = vi.hoisted(() => ({
  syncPendingJobLineItemsMock: vi.fn(),
}));
vi.mock("@/lib/sync/lineItems", () => ({
  DEFAULT_LINE_ITEMS_MAX_PER_RUN: 40,
  syncPendingJobLineItems: syncPendingJobLineItemsMock,
}));

import { GET } from "../route";

function authorizedRequest(): Request {
  return new Request("https://example.com/api/cron/sync", {
    headers: { Authorization: "Bearer test-cron-secret" },
  });
}

describe("GET /api/cron/sync", () => {
  beforeEach(() => {
    process.env.CRON_SECRET = "test-cron-secret";
    process.env.SLACK_WEBHOOK_SCHEDULE = "https://hooks.slack.com/services/SCHED";
    vi.clearAllMocks();
    vi.useFakeTimers();
    // Reset defaults explicitly every test: clearAllMocks() wipes call
    // history but not a previous test's non-Once mockResolvedValue override.
    claimMock.mockResolvedValue(true);
    notifyPaidInvoicesMock.mockResolvedValue(0);
    notifyApprovedEstimatesMock.mockResolvedValue(0);
    postSlackMock.mockResolvedValue(true);
    slackAlertsEnabledMock.mockReturnValue(true);
    getDashboardSnapshotMock.mockResolvedValue({ todaySchedule: [] });
    getWeekAheadScheduleMock.mockResolvedValue([]);
    listPaidInvoicesSinceMock.mockResolvedValue({ items: [], page: 1, totalPages: 1 });
    listEstimatesMock.mockResolvedValue({ items: [{ id: "es1" }], page: 1, totalPages: 1 });
    syncPendingJobLineItemsMock.mockResolvedValue({ pending: 1, stored: 1, items: 2, failed: 0, stoppedEarly: null });
    delete process.env.LINE_ITEMS_MAX_PER_RUN;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.SLACK_WEBHOOK_SCHEDULE;
  });

  it("rejects requests without the correct cron secret", async () => {
    const req = new Request("https://example.com/api/cron/sync");
    const res = await GET(req);
    expect(res.status).toBe(401);
  });

  it("upserts every resource type when authorized", async () => {
    const req = new Request("https://example.com/api/cron/sync", {
      headers: { Authorization: "Bearer test-cron-secret" },
    });
    const res = await GET(req);

    expect(res.status).toBe(200);
    expect(fromMock).toHaveBeenCalledWith("customers");
    expect(fromMock).toHaveBeenCalledWith("technicians");
    expect(fromMock).toHaveBeenCalledWith("jobs");
    expect(fromMock).toHaveBeenCalledWith("estimates");
    expect(fromMock).toHaveBeenCalledWith("invoices");
    expect(fromMock).toHaveBeenCalledWith("leads");
  });

  it("fetches line items for new or changed jobs, capped per run, and reports it", async () => {
    const res = await GET(authorizedRequest());
    expect(res.status).toBe(200);
    expect(syncPendingJobLineItemsMock).toHaveBeenCalledTimes(1);
    const [, hcp, opts] = syncPendingJobLineItemsMock.mock.calls[0];
    expect(typeof hcp.listJobLineItems).toBe("function");
    expect(opts).toEqual({ max: 40 });
    expect(await res.json()).toMatchObject({ lineItems: { stored: 1, items: 2 } });
  });

  it("takes the line item cap from LINE_ITEMS_MAX_PER_RUN, and falls back on a bad value", async () => {
    process.env.LINE_ITEMS_MAX_PER_RUN = "0";
    await GET(authorizedRequest());
    expect(syncPendingJobLineItemsMock.mock.calls[0][2]).toEqual({ max: 0 });
    process.env.LINE_ITEMS_MAX_PER_RUN = "lots";
    await GET(authorizedRequest());
    expect(syncPendingJobLineItemsMock.mock.calls[1][2]).toEqual({ max: 40 });
  });

  it("keeps syncing when the line item pass fails (e.g. migration 0013 not applied yet)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    syncPendingJobLineItemsMock.mockRejectedValueOnce(new Error('relation "jobs_pending_line_items" does not exist'));
    const res = await GET(authorizedRequest());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, lineItems: null });
    expect(fromMock).toHaveBeenCalledWith("sync_cursors");
    expect(errSpy).toHaveBeenCalledWith(
      "[cron] job line items pass failed:",
      'relation "jobs_pending_line_items" does not exist'
    );
    errSpy.mockRestore();
  });

  // Invoices have no `updated_at` in the HCP payload, so their cursor can never
  // advance and every run would otherwise re-page all ~2.9k of them. The
  // reconcile is gated on elapsed time instead.
  it("skips the invoice reconcile when one ran within the window", async () => {
    selectMock.mockResolvedValueOnce({
      data: [{ resource: "invoices", last_updated_at: null, synced_at: new Date().toISOString() }],
      error: null,
    });

    const req = new Request("https://example.com/api/cron/sync", {
      headers: { Authorization: "Bearer test-cron-secret" },
    });
    const res = await GET(req);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ invoicesReconciled: false });
    expect(fromMock).toHaveBeenCalledWith("jobs");
    expect(fromMock).not.toHaveBeenCalledWith("invoices");
  });

  it("reconciles invoices when the last run is older than the window", async () => {
    const stale = new Date(Date.now() - 48 * 3_600_000).toISOString();
    selectMock.mockResolvedValueOnce({
      data: [{ resource: "invoices", last_updated_at: null, synced_at: stale }],
      error: null,
    });

    const req = new Request("https://example.com/api/cron/sync", {
      headers: { Authorization: "Bearer test-cron-secret" },
    });
    const res = await GET(req);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ invoicesReconciled: true });
    expect(fromMock).toHaveBeenCalledWith("invoices");
  });

  describe("targeted paid-invoice pass", () => {
    it("runs once per invocation and advances the invoices_paid watermark", async () => {
      listPaidInvoicesSinceMock.mockResolvedValue({
        items: [{ id: "inv_1", paid_at: "2026-07-28T12:00:00Z" }],
        page: 1,
        totalPages: 1,
      });

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(listPaidInvoicesSinceMock).toHaveBeenCalledTimes(1);
      expect(listPaidInvoicesSinceMock).toHaveBeenCalledWith(null);
      expect(notifyPaidInvoicesMock).toHaveBeenCalledWith(expect.anything(), [
        { id: "inv_1", paid_at: "2026-07-28T12:00:00Z" },
      ]);

      const cursorCall = upsertMock.mock.calls.find(
        ([rows]) => Array.isArray(rows) && rows.some((r: { resource: string }) => r.resource === "invoices_paid")
      );
      expect(cursorCall).toBeDefined();
      const invoicesPaidRow = (cursorCall as [Array<{ resource: string; last_updated_at: string | null }>])[0].find(
        (r) => r.resource === "invoices_paid"
      );
      expect(invoicesPaidRow?.last_updated_at).toBe("2026-07-28T12:00:00Z");
    });

    // notifications_sent (claim, mocked away inside notifyPaidInvoices) is the
    // correctness guarantee against duplicates; this watermark is only a fetch
    // optimization, so a failure here must never take down the sync.
    it("does not fail the sync when the paid-invoice pass throws", async () => {
      listPaidInvoicesSinceMock.mockRejectedValue(new Error("HCP down"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
    });

    // C1: the entire paid-invoice block (fetch AND watermark advance) must be
    // gated on the kill switch, not just the Slack post. The rollout runbook
    // explicitly deploys with alerts off for hours/days; if the fetch still
    // ran and the watermark still advanced during that window, every invoice
    // paid in it would be permanently skipped once alerts turn on.
    it("does not fetch or advance the invoices_paid watermark when the kill switch is off", async () => {
      slackAlertsEnabledMock.mockReturnValue(false);

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(listPaidInvoicesSinceMock).not.toHaveBeenCalled();
      const cursorCall = upsertMock.mock.calls.find(
        ([rows]) => Array.isArray(rows) && rows.some((r: { resource: string }) => r.resource === "invoices_paid")
      );
      expect(cursorCall).toBeUndefined();
    });

    // C1: a claim/DB failure inside notifyPaidInvoices (claimMany now throws
    // on a DB error instead of swallowing it) must propagate up into THIS
    // pass's catch, which must never reach `results.push` for
    // `invoices_paid`. Omitting it from `results` is what keeps the cursor
    // at its old value in sync_cursors, so the next run retries the same
    // invoices instead of skipping past them with nothing claimed or posted.
    it("omits the invoices_paid cursor update entirely when notifyPaidInvoices throws (claim failure)", async () => {
      listPaidInvoicesSinceMock.mockResolvedValue({
        items: [{ id: "inv_1", paid_at: "2026-07-28T12:00:00Z" }],
        page: 1,
        totalPages: 1,
      });
      notifyPaidInvoicesMock.mockRejectedValue(new Error("db down"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      const cursorCall = upsertMock.mock.calls.find(
        ([rows]) => Array.isArray(rows) && rows.some((r: { resource: string }) => r.resource === "invoices_paid")
      );
      expect(cursorCall).toBeUndefined();
    });
  });

  // The targeted poll above is a LATENCY optimization, not the correctness
  // guarantee — it can strand itself permanently. Live evidence (2026-08-09):
  // sync_cursors.invoices_paid sat at null while its synced_at tracked every
  // run, which is only reachable if page 1 kept coming back with no usable
  // `paid_at`. `newPaidWatermark` starts at the old watermark and only moves
  // when it sees a truthy paid_at, so null can never bootstrap itself: the
  // poll re-issued the identical query every 15 minutes and learned nothing.
  // Back-dated payments strand it the same way — `paid_at_min=<watermark>`
  // cannot see an invoice paid before the cursor it already passed.
  //
  // The 20-hour reconcile is the only pass that sees EVERY invoice, so it is
  // what makes paid-invoice alerts eventually-correct, exactly as
  // `touchedEstimates` already does for approvals. notifications_sent dedupes
  // the overlap with the poll, so whichever claims first posts.
  describe("paid-invoice reconcile safety net", () => {
    it("feeds the invoices the 20-hour reconcile touched into notifyPaidInvoices", async () => {
      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(notifyPaidInvoicesMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining([expect.objectContaining({ id: "i1" })])
      );
    });

    // Same gate as every other notification pass: the rollout runbook deploys
    // with alerts off for hours or days, and claiming during that window would
    // permanently suppress the alerts it claimed.
    it("does not run the reconcile notification pass when the kill switch is off", async () => {
      slackAlertsEnabledMock.mockReturnValue(false);

      await GET(authorizedRequest());

      expect(notifyPaidInvoicesMock).not.toHaveBeenCalled();
    });

    it("does not fail the sync when the reconcile notification pass throws", async () => {
      notifyPaidInvoicesMock.mockRejectedValue(new Error("db down"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
    });

    // On the ~79 runs out of every 80 that skip the reconcile, there are no
    // touched invoices, so this pass must stay silent rather than re-posting
    // the targeted poll's page on every single run.
    it("does not run the reconcile notification pass on a run that skips the reconcile", async () => {
      selectMock.mockResolvedValueOnce({
        data: [{ resource: "invoices", last_updated_at: null, synced_at: new Date().toISOString() }],
        error: null,
      });

      const res = await GET(authorizedRequest());

      expect(await res.json()).toMatchObject({ invoicesReconciled: false });
      // The targeted poll still runs, but its page is empty in this setup.
      expect(notifyPaidInvoicesMock).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining([expect.objectContaining({ id: "i1" })])
      );
    });
  });

  // Approving an estimate option does NOT bump the parent estimate's
  // `updated_at` in HCP. Confirmed against the live account on 2026-08-09 from
  // estimate #937: the customer approved it Wed 2026-08-05 3:40pm Eastern and
  // it was copied to job #5190 the next day, yet sync_cursors.estimates stayed
  // pinned at 2026-08-05T17:00:06Z (1:00pm Eastern) across ~380 cron runs. The
  // cursor is the max `updated_at` the sync has seen, so it would have moved
  // if either event had touched the field.
  //
  // That breaks the incremental sync's core assumption. Sorted newest-first and
  // stopping at the cursor, an approved estimate whose `updated_at` never moved
  // sits below the stop point forever: it never reaches `touchedEstimates`, so
  // the approval is never detected, AND the mirror keeps the pre-approval
  // options — which is why the dashboard's isOpenEstimate() went on listing an
  // estimate that had already become a job.
  //
  // No cursor can track a field the source does not update, so correctness has
  // to come from a periodic COMPLETE pass, exactly as it does for invoices.
  describe("estimate full-reconcile pass", () => {
    // An estimate older than the cursor is precisely the approved-but-unbumped
    // case. The incremental pass must skip it; the reconcile must catch it.
    const staleEstimate = { id: "es_approved", updated_at: "2026-01-01T00:00:00Z" };
    const cursorRows = (estimatesFullSyncedAt: string | null) => ({
      data: [
        { resource: "estimates", last_updated_at: "2026-06-01T00:00:00Z", synced_at: null },
        ...(estimatesFullSyncedAt
          ? [{ resource: "estimates_full", last_updated_at: null, synced_at: estimatesFullSyncedAt }]
          : []),
      ],
      error: null,
    });

    it("sees an approved estimate whose updated_at never moved, when the reconcile is due", async () => {
      listEstimatesMock.mockResolvedValue({ items: [staleEstimate], page: 1, totalPages: 1 });
      selectMock.mockResolvedValueOnce(cursorRows(null));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(notifyApprovedEstimatesMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining([expect.objectContaining({ id: "es_approved" })])
      );
    });

    // The same estimate on a non-reconcile run: the incremental stop test
    // correctly skips it, which is exactly why the reconcile has to exist.
    it("skips it on an incremental-only run, and records the reconcile marker", async () => {
      listEstimatesMock.mockResolvedValue({ items: [staleEstimate], page: 1, totalPages: 1 });
      selectMock.mockResolvedValueOnce(cursorRows(new Date().toISOString()));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(notifyApprovedEstimatesMock).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining([expect.objectContaining({ id: "es_approved" })])
      );
    });

    it("records an estimates_full marker so the interval gate can advance", async () => {
      selectMock.mockResolvedValueOnce(cursorRows(null));

      await GET(authorizedRequest());

      const cursorCall = upsertMock.mock.calls.find(
        ([rows]) => Array.isArray(rows) && rows.some((r: { resource: string }) => r.resource === "estimates_full")
      );
      expect(cursorCall).toBeDefined();
    });

    // The reconcile must not clobber the real estimates cursor: passing null
    // makes maxUpdated start from nothing, but it still ends at the true max
    // across every estimate, so the incremental runs in between stay correct.
    it("still reports the true max updated_at on the estimates cursor after a full pass", async () => {
      listEstimatesMock.mockResolvedValue({
        items: [staleEstimate, { id: "es_new", updated_at: "2026-07-01T00:00:00Z" }],
        page: 1,
        totalPages: 1,
      });
      selectMock.mockResolvedValueOnce(cursorRows(null));

      await GET(authorizedRequest());

      const cursorCall = upsertMock.mock.calls.find(
        ([rows]) => Array.isArray(rows) && rows.some((r: { resource: string }) => r.resource === "estimates")
      );
      const row = (cursorCall as [Array<{ resource: string; last_updated_at: string | null }>])[0].find(
        (r) => r.resource === "estimates"
      );
      expect(row?.last_updated_at).toBe("2026-07-01T00:00:00Z");
    });
  });

  describe("estimate-approval cron safety net", () => {
    // I2: the cron must ALSO detect approved estimates, as a safety net for a
    // missed webhook delivery (retries exhausted, deploy window, rotated
    // secret, a signature mismatch returning 401). It must feed exactly the
    // estimate records THIS run's incremental sync touched, per the "detect
    // only what sync just touched" design rule.
    it("feeds the estimates the incremental sync touched into notifyApprovedEstimates", async () => {
      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(notifyApprovedEstimatesMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining([expect.objectContaining({ id: "es1" })])
      );
    });

    it("does not run the estimate-approval pass when the kill switch is off", async () => {
      slackAlertsEnabledMock.mockReturnValue(false);

      await GET(authorizedRequest());

      expect(notifyApprovedEstimatesMock).not.toHaveBeenCalled();
    });

    it("does not fail the sync when the estimate-approval pass throws", async () => {
      notifyApprovedEstimatesMock.mockRejectedValue(new Error("db down"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
    });
  });

  describe("schedule digests", () => {
    it("posts the daily digest once inside the morning window, to the schedule webhook", async () => {
      vi.setSystemTime(new Date("2026-07-29T10:00:00Z")); // Wed 06:00 EDT

      await GET(authorizedRequest());

      expect(claimMock).toHaveBeenCalledWith(expect.anything(), "daily_digest", "2026-07-29");
      const dailyCall = postSlackMock.mock.calls.find(([, text]) => String(text).includes("Today —"));
      expect(dailyCall).toBeDefined();
      // Regression guard: a bug that sent schedule data to the wrong webhook
      // (e.g. the invoices channel) would pass every existing assertion here
      // if only the message text were checked.
      expect(dailyCall?.[0]).toBe(process.env.SLACK_WEBHOOK_SCHEDULE);
    });

    it("does not post the digest when the day is already claimed", async () => {
      claimMock.mockResolvedValue(false);
      vi.setSystemTime(new Date("2026-07-29T10:00:00Z"));

      await GET(authorizedRequest());

      expect(postSlackMock.mock.calls.some(([, text]) => String(text).includes("Today —"))).toBe(false);
    });

    it("does not post the digest outside the morning window", async () => {
      vi.setSystemTime(new Date("2026-07-29T20:00:00Z")); // 16:00 EDT

      await GET(authorizedRequest());

      expect(claimMock).not.toHaveBeenCalledWith(expect.anything(), "daily_digest", expect.anything());
    });

    describe("newsletter reminder", () => {
      const NEWSLETTER_WEBHOOK = "https://hooks.slack.com/services/NEWSLETTER";
      afterEach(() => {
        delete process.env.SLACK_WEBHOOK_NEWSLETTER;
      });

      it("posts once to the newsletter channel on a reminder date", async () => {
        process.env.SLACK_WEBHOOK_NEWSLETTER = NEWSLETTER_WEBHOOK;
        vi.setSystemTime(new Date("2026-11-24T12:00:00Z")); // Tue 07:00 EST

        await GET(authorizedRequest());

        expect(claimMock).toHaveBeenCalledWith(expect.anything(), "newsletter_reminder", "2026-12-01");
        const posts = postSlackMock.mock.calls.filter(([url]) => url === NEWSLETTER_WEBHOOK);
        expect(posts).toHaveLength(1);
        expect(String(posts[0][1])).toContain("Newsletter reminder");
      });

      it("posts nothing on a repeat run that finds it claimed", async () => {
        process.env.SLACK_WEBHOOK_NEWSLETTER = NEWSLETTER_WEBHOOK;
        claimMock.mockResolvedValue(false);
        vi.setSystemTime(new Date("2026-11-24T12:00:00Z"));

        await GET(authorizedRequest());

        expect(postSlackMock.mock.calls.filter(([url]) => url === NEWSLETTER_WEBHOOK)).toHaveLength(0);
      });

      it("stays silent with Slack alerts off", async () => {
        process.env.SLACK_WEBHOOK_NEWSLETTER = NEWSLETTER_WEBHOOK;
        slackAlertsEnabledMock.mockReturnValue(false);
        vi.setSystemTime(new Date("2026-11-24T12:00:00Z"));

        await GET(authorizedRequest());

        expect(claimMock).not.toHaveBeenCalledWith(expect.anything(), "newsletter_reminder", expect.anything());
        expect(postSlackMock).not.toHaveBeenCalled();
      });
    });

    it("posts the week-ahead before the daily digest on Monday, both to the schedule webhook", async () => {
      vi.setSystemTime(new Date("2026-07-27T10:00:00Z")); // Mon 06:00 EDT

      await GET(authorizedRequest());

      expect(claimMock).toHaveBeenCalledWith(expect.anything(), "weekly_lookahead", "2026-07-27");
      expect(claimMock).toHaveBeenCalledWith(expect.anything(), "daily_digest", "2026-07-27");

      const weeklyCallIndex = postSlackMock.mock.calls.findIndex(([, text]) => String(text).includes("Week ahead"));
      const dailyCallIndex = postSlackMock.mock.calls.findIndex(([, text]) => String(text).includes("Today —"));
      expect(weeklyCallIndex).toBeGreaterThanOrEqual(0);
      expect(dailyCallIndex).toBeGreaterThan(weeklyCallIndex);
      expect(postSlackMock.mock.calls[weeklyCallIndex][0]).toBe(process.env.SLACK_WEBHOOK_SCHEDULE);
      expect(postSlackMock.mock.calls[dailyCallIndex][0]).toBe(process.env.SLACK_WEBHOOK_SCHEDULE);
    });

    // Also fix (smaller): the weekly and daily passes must be independent.
    // Before this fix they shared one try/catch, so a throw from
    // getWeekAheadSchedule AFTER claim('weekly_lookahead', ...) already
    // succeeded would skip the daily branch too AND permanently lose that
    // week's look-ahead notification (the claim was already recorded, so a
    // retry on the next run would find it pre-claimed and post nothing).
    it("still posts the daily digest when the weekly look-ahead pass throws", async () => {
      vi.setSystemTime(new Date("2026-07-27T10:00:00Z")); // Mon 06:00 EDT
      getWeekAheadScheduleMock.mockRejectedValue(new Error("db down"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(claimMock).toHaveBeenCalledWith(expect.anything(), "daily_digest", "2026-07-27");
      expect(postSlackMock.mock.calls.some(([, text]) => String(text).includes("Today —"))).toBe(true);
    });

    // The kill switch must gate BEFORE claim(): claiming while alerts are off
    // would permanently suppress that day's digest once alerts are turned on.
    it("never calls claim for digests when Slack alerts are disabled", async () => {
      slackAlertsEnabledMock.mockReturnValue(false);
      vi.setSystemTime(new Date("2026-07-27T10:00:00Z")); // Monday morning: both would fire

      await GET(authorizedRequest());

      expect(claimMock).not.toHaveBeenCalled();
      expect(postSlackMock).not.toHaveBeenCalled();
    });

    it("does not fail the sync when the digest pass throws", async () => {
      vi.setSystemTime(new Date("2026-07-29T10:00:00Z"));
      claimMock.mockRejectedValue(new Error("db down"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
    });

    // The pass gates itself (SLACK_DECLINED_ENABLED, Monday morning, claim);
    // the route only has to call it and survive it.
    it("runs the turned-down calls report pass and still posts the digests when it throws", async () => {
      vi.setSystemTime(new Date("2026-07-27T10:00:00Z")); // Mon 06:00 EDT
      runDeclinedReportPassMock.mockRejectedValueOnce(new Error("declined_calls missing"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(runDeclinedReportPassMock).toHaveBeenCalledWith(expect.anything(), new Date("2026-07-27T10:00:00Z"));
      expect(postSlackMock.mock.calls.some(([, text]) => String(text).includes("Week ahead"))).toBe(true);
      expect(postSlackMock.mock.calls.some(([, text]) => String(text).includes("Today —"))).toBe(true);
    });

    it("does not run the turned-down calls report when Slack alerts are disabled", async () => {
      slackAlertsEnabledMock.mockReturnValue(false);
      vi.setSystemTime(new Date("2026-07-27T10:00:00Z"));

      await GET(authorizedRequest());

      expect(runDeclinedReportPassMock).not.toHaveBeenCalled();
      expect(runDeclinedMonthlyReportPassMock).not.toHaveBeenCalled();
    });

    // Same contract for the monthly pass: it gates itself (switch, the 1st,
    // its channel id, claim); the route calls it and survives it.
    it("runs the monthly turned-down calls pass and still posts the digest when it throws", async () => {
      vi.setSystemTime(new Date("2026-07-01T10:00:00Z")); // Wed 1 Jul, 06:00 EDT
      runDeclinedMonthlyReportPassMock.mockRejectedValueOnce(new Error("slack down"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(runDeclinedMonthlyReportPassMock).toHaveBeenCalledWith(expect.anything(), new Date("2026-07-01T10:00:00Z"));
      expect(postSlackMock.mock.calls.some(([, text]) => String(text).includes("Today —"))).toBe(true);
    });

    // Same shape as the declined pass: it gates itself (SLACK_FIELDY_ENABLED,
    // 7-11am Eastern, config, claim); the route calls it and survives it.
    it("runs the Fieldy checklist passes and still posts the digest when it throws", async () => {
      vi.setSystemTime(new Date("2026-07-29T10:00:00Z")); // Wed 06:00 EDT
      runFieldyChecklistPassesMock.mockRejectedValueOnce(new Error("[fieldy] GET /tasks failed: http_503"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(runFieldyChecklistPassesMock).toHaveBeenCalledWith(expect.anything(), new Date("2026-07-29T10:00:00Z"));
      expect(postSlackMock.mock.calls.some(([, text]) => String(text).includes("Today —"))).toBe(true);
    });

    // Same contract: the pass gates itself (ANALYTICS_REPORT_ENABLED, Monday
    // 9-noon Eastern, GA and Slack settings, claim); the route calls it and survives it.
    it("runs the website traffic pass and still posts the digest when it throws", async () => {
      vi.setSystemTime(new Date("2026-11-23T14:00:00Z")); // Mon 09:00 EST
      runAnalyticsMonthlyPassMock.mockRejectedValueOnce(new Error("[analytics] no site could be read"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(runAnalyticsMonthlyPassMock).toHaveBeenCalledWith(expect.anything(), new Date("2026-11-23T14:00:00Z"));
      expect(postSlackMock.mock.calls.some(([, text]) => String(text).includes("Today —"))).toBe(true);
    });

    it("does not run the website traffic pass when Slack alerts are disabled", async () => {
      slackAlertsEnabledMock.mockReturnValue(false);
      vi.setSystemTime(new Date("2026-11-23T14:00:00Z"));

      await GET(authorizedRequest());

      expect(runAnalyticsMonthlyPassMock).not.toHaveBeenCalled();
    });

    it("does not run the Fieldy checklist passes when Slack alerts are disabled", async () => {
      slackAlertsEnabledMock.mockReturnValue(false);
      vi.setSystemTime(new Date("2026-07-29T12:00:00Z"));

      await GET(authorizedRequest());

      expect(runFieldyChecklistPassesMock).not.toHaveBeenCalled();
    });
  });

  // The only way to post a production digest on demand: every secret is a
  // Vercel Sensitive env var, so the local preview script cannot reach
  // production, and no dashboard button re-runs a cron job.
  describe("?force= manual digest", () => {
    function forcedRequest(value: string): Request {
      return new Request(`https://example.com/api/cron/sync?force=${value}`, {
        headers: { Authorization: "Bearer test-cron-secret" },
      });
    }

    it("posts the daily digest outside the morning window", async () => {
      vi.setSystemTime(new Date("2026-08-01T23:50:00Z")); // Sat 7:50pm EDT

      const res = await GET(forcedRequest("digest"));

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ forcedDigest: "posted" });
      expect(postSlackMock.mock.calls.some(([, t]) => String(t).includes("Today —"))).toBe(true);
    });

    it("posts the week-ahead with force=week", async () => {
      vi.setSystemTime(new Date("2026-08-01T23:50:00Z"));

      await GET(forcedRequest("week"));

      expect(getWeekAheadScheduleMock).toHaveBeenCalled();
      expect(postSlackMock.mock.calls.some(([, t]) => String(t).includes("Week ahead"))).toBe(true);
    });

    // Consuming the claim would make a 5am forced digest silently suppress the
    // real 6am one — the exact failure this escape hatch exists to fix.
    it("never consumes the day's claim", async () => {
      vi.setSystemTime(new Date("2026-08-01T23:50:00Z"));

      await GET(forcedRequest("digest"));

      expect(claimMock).not.toHaveBeenCalled();
    });

    // Forcing already posted; letting the window path run too would double-post.
    it("skips the scheduled digest path on a forced run", async () => {
      vi.setSystemTime(new Date("2026-07-29T10:00:00Z")); // inside the window

      await GET(forcedRequest("digest"));

      expect(claimMock).not.toHaveBeenCalled();
      expect(postSlackMock.mock.calls.filter(([, t]) => String(t).includes("Today —"))).toHaveLength(1);
    });

    it("rejects an unknown force value instead of sending the wrong digest", async () => {
      const res = await GET(forcedRequest("daily"));

      expect(res.status).toBe(400);
      expect(postSlackMock).not.toHaveBeenCalled();
    });

    // A forced run reports what happened: the caller is a human waiting on a
    // Slack message, not a scheduler that only cares about ok:true.
    it("reports the kill switch rather than silently posting nothing", async () => {
      slackAlertsEnabledMock.mockReturnValue(false);

      const res = await GET(forcedRequest("digest"));

      expect(await res.json()).toMatchObject({
        forcedDigest: expect.stringContaining("SLACK_ALERTS_ENABLED"),
      });
      expect(postSlackMock).not.toHaveBeenCalled();
    });

    it("reports a failed post without failing the sync", async () => {
      vi.setSystemTime(new Date("2026-08-01T23:50:00Z"));
      getDashboardSnapshotMock.mockRejectedValue(new Error("supabase unreachable"));

      const res = await GET(forcedRequest("digest"));

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        forcedDigest: expect.stringContaining("supabase unreachable"),
      });
    });

    it("omits forcedDigest entirely on a normal scheduled run", async () => {
      vi.setSystemTime(new Date("2026-08-01T23:50:00Z"));

      const res = await GET(authorizedRequest());

      expect(await res.json()).not.toHaveProperty("forcedDigest");
    });
  });

  // Website chat retention (migration 0010). Not a Slack feature, so it runs
  // whether or not alerts are on, and its own try/catch keeps a missing chat
  // table from failing the sync the dashboard depends on.
  describe("website chat retention", () => {
    it("deletes expired chats on every run, even with Slack alerts off", async () => {
      slackAlertsEnabledMock.mockReturnValue(false);
      vi.setSystemTime(new Date("2026-11-26T15:00:00Z"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(deleteExpiredChatsMock).toHaveBeenCalledWith(expect.anything(), new Date("2026-11-26T15:00:00Z"));
    });

    it("still syncs when the retention pass throws", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      deleteExpiredChatsMock.mockRejectedValueOnce(new Error("[chat] retention failed for chat_conversations: relation does not exist"));

      const res = await GET(authorizedRequest());

      expect(res.status).toBe(200);
      expect(errorSpy).toHaveBeenCalledWith(
        "[cron] chat retention pass failed:",
        "[chat] retention failed for chat_conversations: relation does not exist"
      );
      errorSpy.mockRestore();
    });
  });
});
