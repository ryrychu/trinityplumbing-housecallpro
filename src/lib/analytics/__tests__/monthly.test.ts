import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const { claimMock, isClaimedMock } = vi.hoisted(() => ({
  claimMock: vi.fn(),
  isClaimedMock: vi.fn(),
}));
vi.mock("@/lib/notifications/dedupe", () => ({ claim: claimMock, isClaimed: isClaimedMock }));
// The live defaults would call Google or Slack; every test passes its own.
vi.mock("@/lib/slack/web", () => ({
  postMessage: () => {
    throw new Error("tests must not reach Slack");
  },
}));
vi.mock("../google", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../google")>()),
  getAccessToken: () => {
    throw new Error("tests must not reach Google");
  },
  runReport: () => {
    throw new Error("tests must not reach Google");
  },
}));

import {
  USAGE_TEXT,
  lookupTraffic,
  parseTraffic,
  renderTraffic,
  runAnalyticsMonthlyPass,
  type TrafficSource,
  type MonthlyDeps,
} from "../monthly";
import { GaApiError } from "../google";
import type { TrafficReport } from "../report";
import type { ReportPeriods } from "../period";
import { FIRST_9AM, sampleReport } from "./fixtures";

const KEY_JSON = JSON.stringify({
  client_email: "ga-reader@example.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----\n",
});

const supabase = {} as SupabaseClient;

function source(report: () => Promise<TrafficReport> = async () => sampleReport()) {
  const fetch = vi.fn<TrafficSource["fetch"]>(async () => report());
  const s: TrafficSource = { fetch };
  return { s, fetch };
}

function setEnv() {
  vi.stubEnv("ANALYTICS_REPORT_ENABLED", "true");
  vi.stubEnv("GA_SERVICE_ACCOUNT_JSON", KEY_JSON);
  vi.stubEnv("GA_PROPERTIES", "Trinity Plumbing=100000001,Albany Rooter=100000002,Troy Water Heaters=100000003");
  vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test-not-real");
  vi.stubEnv("SLACK_ANALYTICS_CHANNEL_ID", "C_TRAFFIC");
}

beforeEach(() => {
  vi.clearAllMocks();
  claimMock.mockResolvedValue(true);
  isClaimedMock.mockResolvedValue(false);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("runAnalyticsMonthlyPass", () => {
  beforeEach(setEnv);

  function run(now = FIRST_9AM, s = source()) {
    const post = vi.fn<MonthlyDeps["post"]>(async () => {});
    return { post, s, result: runAnalyticsMonthlyPass(supabase, now, { source: s.s, post }) };
  }

  it("posts last month's report to the channel on the 1st, claimed by that month", async () => {
    const r = run();
    expect(await r.result).toBe(true);
    expect(r.s.fetch).toHaveBeenCalledTimes(1);
    const [props, periods] = r.s.fetch.mock.calls[0] as [unknown, ReportPeriods];
    expect(props).toEqual([
      { site: "Trinity Plumbing", propertyId: "100000001" },
      { site: "Albany Rooter", propertyId: "100000002" },
      { site: "Troy Water Heaters", propertyId: "100000003" },
    ]);
    expect(periods.period.startDate).toBe("2026-11-01");
    expect(isClaimedMock).toHaveBeenCalledWith(supabase, "analytics_monthly", "2026-11");
    expect(claimMock).toHaveBeenCalledWith(supabase, "analytics_monthly", "2026-11");
    expect(r.post).toHaveBeenCalledTimes(1);
    const message = r.post.mock.calls[0][0];
    expect(message.text).toMatch(/^Website traffic, November 2026/);
    expect(JSON.stringify(message.blocks)).not.toContain("Preview");
  });

  it.each([undefined, "", "TRUE", "1"])(
    "with ANALYTICS_REPORT_ENABLED=%j makes no Google call, no claim and no post",
    async (value) => {
      if (value === undefined) vi.stubEnv("ANALYTICS_REPORT_ENABLED", undefined as unknown as string);
      else vi.stubEnv("ANALYTICS_REPORT_ENABLED", value);
      const r = run();
      expect(await r.result).toBe(false);
      expect(r.s.fetch).not.toHaveBeenCalled();
      expect(isClaimedMock).not.toHaveBeenCalled();
      expect(claimMock).not.toHaveBeenCalled();
      expect(r.post).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["the 1st before 9", "2026-12-01T13:45:00Z"],
    ["the 1st at noon", "2026-12-01T17:00:00Z"],
    ["Tuesday morning", "2026-11-24T14:00:00Z"],
  ])("does nothing on %s", async (_label, iso) => {
    const r = run(new Date(iso));
    expect(await r.result).toBe(false);
    expect(r.s.fetch).not.toHaveBeenCalled();
    expect(r.post).not.toHaveBeenCalled();
  });

  it("skips the Google calls entirely once the week has been posted", async () => {
    isClaimedMock.mockResolvedValue(true);
    const r = run();
    expect(await r.result).toBe(false);
    expect(r.s.fetch).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
    expect(r.post).not.toHaveBeenCalled();
  });

  it("does not post twice when another run claimed the week first", async () => {
    claimMock.mockResolvedValue(false);
    const r = run();
    expect(await r.result).toBe(false);
    expect(r.post).not.toHaveBeenCalled();
  });

  it.each([
    ["GA_SERVICE_ACCOUNT_JSON", "GA_SERVICE_ACCOUNT_JSON is not set"],
    ["GA_PROPERTIES", "GA_PROPERTIES is not set"],
    ["SLACK_BOT_TOKEN", "SLACK_BOT_TOKEN is not set"],
    ["SLACK_ANALYTICS_CHANNEL_ID", "SLACK_ANALYTICS_CHANNEL_ID is not set"],
  ])("skips with a warning and claims nothing while %s is missing", async (name, warning) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv(name, "");
    const r = run();
    expect(await r.result).toBe(false);
    expect(warn).toHaveBeenCalledWith(`[analytics] monthly post skipped: ${warning}`);
    expect(r.s.fetch).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
    expect(r.post).not.toHaveBeenCalled();
  });

  it("refuses a user token in SLACK_BOT_TOKEN", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxp-user-token");
    expect(await run().result).toBe(false);
  });

  it("when no site loads, throws before claiming so the next run retries", async () => {
    const all = sampleReport();
    const broken: TrafficReport = {
      ...all,
      sites: all.sites.map((s) => ({ site: s.site, propertyId: s.propertyId, status: "unavailable", reason: "http_503" })),
      unavailableCount: 3,
    };
    const r = run(FIRST_9AM, source(async () => broken));
    await expect(r.result).rejects.toThrow(/no site could be read/);
    expect(claimMock).not.toHaveBeenCalled();
    expect(r.post).not.toHaveBeenCalled();
  });

  it("when Google refuses the token, throws before claiming", async () => {
    const r = run(FIRST_9AM, source(async () => { throw new GaApiError("token", "invalid_grant"); }));
    await expect(r.result).rejects.toThrow(/invalid_grant/);
    expect(claimMock).not.toHaveBeenCalled();
  });

  it("posts with one site unavailable", async () => {
    const r = run();
    expect(await r.result).toBe(true);
    expect(JSON.stringify(r.post.mock.calls[0][0].blocks)).toContain("Troy Water Heaters");
  });
});

describe("renderTraffic (the /trinity traffic preview)", () => {
  beforeEach(setEnv);

  it("shows the post the 1st would send, marked as a preview, without claiming or posting", async () => {
    const s = source();
    const reply = await renderTraffic({ kind: "trafficPreview" }, FIRST_9AM, s.s);
    expect(typeof reply).toBe("object");
    const { text, blocks } = reply as { text: string; blocks: { type: string; elements?: { text: string }[] }[] };
    expect(text).toMatch(/^Website traffic, November 2026/);
    expect(blocks[0].elements![0].text).toMatch(/^Preview, only you can see this/);
    expect(claimMock).not.toHaveBeenCalled();
    expect(isClaimedMock).not.toHaveBeenCalled();
  });

  it("works before the monthly post is switched on, so it can be checked first", async () => {
    vi.stubEnv("ANALYTICS_REPORT_ENABLED", "");
    vi.stubEnv("SLACK_ANALYTICS_CHANNEL_ID", "");
    const reply = await renderTraffic({ kind: "trafficPreview" }, FIRST_9AM, source().s);
    expect(typeof reply).toBe("object");
  });

  it("mid-month previews the same last full month", async () => {
    const s = source();
    await renderTraffic({ kind: "trafficPreview" }, new Date("2026-12-17T17:00:00Z"), s.s);
    expect((s.fetch.mock.calls[0][1] as ReportPeriods).period.startDate).toBe("2026-11-01");
  });

  it("says analytics isn't set up yet, by variable name, without calling Google", async () => {
    vi.stubEnv("GA_PROPERTIES", "");
    const s = source();
    expect(await renderTraffic({ kind: "trafficPreview" }, FIRST_9AM, s.s)).toBe(
      "Website traffic isn't set up yet: GA_PROPERTIES is not set. See docs/SLACK-ROLLOUT.md (Website traffic)."
    );
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("explains a Google token failure in one line", async () => {
    const s = source(async () => { throw new GaApiError("token", "invalid_grant"); });
    expect(await renderTraffic({ kind: "trafficPreview" }, FIRST_9AM, s.s)).toMatch(
      /^Couldn't sign in to Google Analytics: invalid_grant\. /
    );
  });

  it("shows usage for anything else", async () => {
    expect(await renderTraffic({ kind: "trafficUsage" }, FIRST_9AM, source().s)).toBe(USAGE_TEXT);
  });
});

describe("parseTraffic", () => {
  it.each([
    ["preview", { kind: "trafficPreview" }],
    [" PREVIEW ", { kind: "trafficPreview" }],
    ["", { kind: "trafficUsage" }],
    ["week", { kind: "trafficUsage" }],
  ])("parses %j", (rest, cmd) => {
    expect(parseTraffic(rest)).toEqual(cmd);
  });
});

describe("lookupTraffic (for ChatGPT)", () => {
  beforeEach(setEnv);

  it("says analytics isn't set up when the GA variables are missing", async () => {
    vi.stubEnv("GA_SERVICE_ACCOUNT_JSON", "");
    const s = source();
    expect(await lookupTraffic(FIRST_9AM, { unit: "month", ago: 0 }, s.s)).toEqual({
      status: "not_configured",
      missing: "GA_SERVICE_ACCOUNT_JSON is not set",
    });
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("doesn't need the monthly post's switch or channel", async () => {
    vi.stubEnv("ANALYTICS_REPORT_ENABLED", "");
    vi.stubEnv("SLACK_ANALYTICS_CHANNEL_ID", "");
    expect((await lookupTraffic(FIRST_9AM, { unit: "month", ago: 0 }, source().s)).status).toBe("ok");
  });

  it("goes back `ago` months", async () => {
    const s = source();
    await lookupTraffic(FIRST_9AM, { unit: "month", ago: 2 }, s.s);
    expect((s.fetch.mock.calls[0][1] as ReportPeriods).period).toMatchObject({ startDate: "2026-09-01", endDate: "2026-09-30" });
  });

  it("reports by Mon–Sun week when asked", async () => {
    const s = source();
    await lookupTraffic(FIRST_9AM, { unit: "week", ago: 1 }, s.s);
    // Tue Dec 1: the last full week is Nov 23–29, one before that Nov 16–22.
    const periods = s.fetch.mock.calls[0][1] as ReportPeriods;
    expect(periods.unit).toBe("week");
    expect(periods.period).toMatchObject({ startDate: "2026-11-16", endDate: "2026-11-22" });
  });

  it("fetches only the sites whose name contains the filter, ignoring case", async () => {
    const s = source();
    await lookupTraffic(FIRST_9AM, { unit: "month", ago: 0, site: "  rooter " }, s.s);
    expect(s.fetch.mock.calls[0][0]).toEqual([{ site: "Albany Rooter", propertyId: "100000002" }]);
  });

  it("lists the site names when the filter matches none, without calling Google", async () => {
    const s = source();
    expect(await lookupTraffic(FIRST_9AM, { unit: "month", ago: 0, site: "Schenectady" }, s.s)).toEqual({
      status: "no_match",
      site: "Schenectady",
      sites: ["Trinity Plumbing", "Albany Rooter", "Troy Water Heaters"],
    });
    expect(s.fetch).not.toHaveBeenCalled();
  });
});
