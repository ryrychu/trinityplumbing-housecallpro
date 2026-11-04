import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const { claimMock, releaseMock, postSlackMock, alertsMock } = vi.hoisted(() => ({
  claimMock: vi.fn(),
  releaseMock: vi.fn(),
  postSlackMock: vi.fn(),
  alertsMock: vi.fn(),
}));

vi.mock("@/lib/notifications/dedupe", () => ({ claim: claimMock, release: releaseMock }));
vi.mock("@/lib/slack/client", () => ({ postSlack: postSlackMock, slackAlertsEnabled: alertsMock }));

import {
  newsletterReminderDue,
  nextNewsletterIssue,
  postNewsletterReminderNow,
  renderNewsletterReminder,
  runNewsletterReminderPass,
} from "../reminder";

const WEBHOOK = "https://hooks.slack.com/services/NEWSLETTER";
const supabase = {} as SupabaseClient;
// 07:00 Eastern on the given date: EST in winter is 12:00 UTC.
const morning = (date: string) => new Date(`${date}T12:00:00Z`);

describe("newsletterReminderDue", () => {
  it.each([
    ["2026-11-24", "2026-12-01"],
    ["2027-02-22", "2027-03-01"],
    ["2027-05-25", "2027-06-01"],
    ["2027-08-25", "2027-09-01"],
  ])("on the morning of %s it is due for the %s issue", (date, issue) => {
    expect(newsletterReminderDue(morning(date))).toBe(issue);
  });

  it("is not due on other days", () => {
    expect(newsletterReminderDue(morning("2026-11-23"))).toBeNull();
    expect(newsletterReminderDue(morning("2026-11-25"))).toBeNull();
  });

  it("is not due outside the morning window", () => {
    expect(newsletterReminderDue(new Date("2026-11-24T22:00:00Z"))).toBeNull();
  });

  it("uses the Eastern date, not UTC", () => {
    // 02:00 UTC on Nov 25 is still 21:00 on Nov 24 in Eastern, after the window.
    expect(newsletterReminderDue(new Date("2026-11-25T02:00:00Z"))).toBeNull();
  });
});

describe("nextNewsletterIssue", () => {
  it.each([
    ["2026-11-04", "2026-12-01"],
    ["2026-12-01", "2026-12-01"],
    ["2026-12-02", "2027-03-01"],
    ["2027-01-15", "2027-03-01"],
  ])("from %s it is %s", (date, issue) => {
    expect(nextNewsletterIssue(morning(date))).toBe(issue);
  });
});

describe("runNewsletterReminderPass", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SLACK_WEBHOOK_NEWSLETTER = WEBHOOK;
    claimMock.mockResolvedValue(true);
    releaseMock.mockResolvedValue(undefined);
    postSlackMock.mockResolvedValue(true);
  });
  afterEach(() => {
    delete process.env.SLACK_WEBHOOK_NEWSLETTER;
  });

  it("claims per issue and posts to the newsletter channel", async () => {
    await runNewsletterReminderPass(supabase, morning("2026-11-24"));
    expect(claimMock).toHaveBeenCalledWith(supabase, "newsletter_reminder", "2026-12-01");
    expect(postSlackMock).toHaveBeenCalledWith(WEBHOOK, renderNewsletterReminder("2026-12-01"));
  });

  it("posts nothing when an earlier run already claimed it", async () => {
    claimMock.mockResolvedValue(false);
    await runNewsletterReminderPass(supabase, morning("2026-11-24"));
    expect(postSlackMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it("does not use up the claim when the channel isn't configured", async () => {
    delete process.env.SLACK_WEBHOOK_NEWSLETTER;
    await runNewsletterReminderPass(supabase, morning("2026-11-24"));
    expect(claimMock).not.toHaveBeenCalled();
    expect(postSlackMock).not.toHaveBeenCalled();
  });

  it("gives the claim back when the post fails, so the next run retries", async () => {
    postSlackMock.mockResolvedValue(false);
    await runNewsletterReminderPass(supabase, morning("2026-11-24"));
    expect(releaseMock).toHaveBeenCalledWith(supabase, "newsletter_reminder", "2026-12-01");
  });

  it("does nothing on a day with no reminder", async () => {
    await runNewsletterReminderPass(supabase, morning("2026-11-20"));
    expect(claimMock).not.toHaveBeenCalled();
  });
});

describe("postNewsletterReminderNow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SLACK_WEBHOOK_NEWSLETTER = WEBHOOK;
    alertsMock.mockReturnValue(true);
    postSlackMock.mockResolvedValue(true);
  });
  afterEach(() => {
    delete process.env.SLACK_WEBHOOK_NEWSLETTER;
  });

  it("posts the same text as the scheduled reminder and records no claim", async () => {
    const reply = await postNewsletterReminderNow(morning("2026-11-04"));
    expect(postSlackMock).toHaveBeenCalledWith(WEBHOOK, renderNewsletterReminder("2026-12-01"));
    expect(claimMock).not.toHaveBeenCalled();
    expect(reply).toMatch(/^Posted/);
  });

  it("honours the Slack alerts kill switch", async () => {
    alertsMock.mockReturnValue(false);
    expect(await postNewsletterReminderNow(morning("2026-11-04"))).toMatch(/turned off/);
    expect(postSlackMock).not.toHaveBeenCalled();
  });

  it("says so when the channel isn't set up", async () => {
    delete process.env.SLACK_WEBHOOK_NEWSLETTER;
    expect(await postNewsletterReminderNow(morning("2026-11-04"))).toMatch(/not set up yet/);
    expect(postSlackMock).not.toHaveBeenCalled();
  });

  it("reports a failed post", async () => {
    postSlackMock.mockResolvedValue(false);
    expect(await postNewsletterReminderNow(morning("2026-11-04"))).toMatch(/couldn't post/);
  });
});

describe("renderNewsletterReminder", () => {
  it("names the issue date and promises no email", () => {
    const text = renderNewsletterReminder("2026-12-01");
    expect(text).toContain("Dec 1");
    expect(text).not.toMatch(/subscriber/i);
  });
});
