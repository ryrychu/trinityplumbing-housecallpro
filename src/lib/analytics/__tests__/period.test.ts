import { describe, it, expect } from "vitest";
import { reportMonths, reportPeriods, reportWeeks } from "../period";

describe("reportMonths (the default)", () => {
  it("on the 1st reports the month just ended against the one before", () => {
    // Tue Dec 1 2026, 9:00 AM EST.
    expect(reportPeriods(new Date("2026-12-01T14:00:00Z"))).toEqual({
      unit: "month",
      period: { startDate: "2026-11-01", endDate: "2026-11-30", label: "November 2026", key: "2026-11" },
      previousPeriod: { startDate: "2026-10-01", endDate: "2026-10-31", label: "October 2026", key: "2026-10" },
    });
  });

  it("decides the month in Eastern time, not UTC", () => {
    // 11:30 PM Nov 30 in Albany is already Dec 1 in UTC: November isn't over yet.
    expect(reportMonths(new Date("2026-12-01T04:30:00Z")).period.key).toBe("2026-10");
    // 12:30 AM Dec 1 in Albany.
    expect(reportMonths(new Date("2026-12-01T05:30:00Z")).period.key).toBe("2026-11");
  });

  it("covers a whole month across the fall-back change (Sun Nov 1 2026)", () => {
    const m = reportMonths(new Date("2026-11-02T14:00:00Z"));
    expect(m.period).toMatchObject({ startDate: "2026-10-01", endDate: "2026-10-31" });
    expect(m.previousPeriod).toMatchObject({ startDate: "2026-09-01", endDate: "2026-09-30" });
  });

  it("handles February and the turn of the year", () => {
    expect(reportMonths(new Date("2027-03-01T14:00:00Z")).period).toMatchObject({ startDate: "2027-02-01", endDate: "2027-02-28" });
    const jan = reportMonths(new Date("2027-01-01T14:00:00Z"));
    expect(jan.period).toMatchObject({ startDate: "2026-12-01", endDate: "2026-12-31", label: "December 2026" });
    expect(jan.previousPeriod.key).toBe("2026-11");
  });

  it("goes back whole months with ago, across a year", () => {
    const m = reportMonths(new Date("2026-12-01T14:00:00Z"), 12);
    expect(m.period).toMatchObject({ startDate: "2025-11-01", endDate: "2025-11-30" });
    expect(m.previousPeriod).toMatchObject({ startDate: "2025-10-01", endDate: "2025-10-31" });
  });

  it("mid-month still reports the last full month", () => {
    expect(reportMonths(new Date("2026-12-17T17:00:00Z")).period.key).toBe("2026-11");
  });
});

describe("reportWeeks (ChatGPT, when asked about a week)", () => {
  it("on a Monday morning reports the Mon–Sun just ended against the one before", () => {
    // Mon Nov 23 2026, 9:00 AM EST.
    expect(reportPeriods(new Date("2026-11-23T14:00:00Z"), "week")).toEqual({
      unit: "week",
      period: { startDate: "2026-11-16", endDate: "2026-11-22", label: "Nov 16–22", key: "2026-11-16" },
      previousPeriod: { startDate: "2026-11-09", endDate: "2026-11-15", label: "Nov 9–15", key: "2026-11-09" },
    });
  });

  it("decides the day in Eastern time, not UTC", () => {
    // 11:30 PM Sunday Nov 22 in Albany is already Monday in UTC.
    expect(reportWeeks(new Date("2026-11-23T04:30:00Z")).period.startDate).toBe("2026-11-09");
    // 12:30 AM Monday Nov 23 in Albany.
    expect(reportWeeks(new Date("2026-11-23T05:30:00Z")).period.startDate).toBe("2026-11-16");
  });

  it("handles the fall-back week (clocks change Sun Nov 1 2026)", () => {
    const w = reportWeeks(new Date("2026-11-02T14:00:00Z")); // Mon 9:00 AM EST
    expect(w.period).toEqual({ startDate: "2026-10-26", endDate: "2026-11-01", label: "Oct 26–Nov 1", key: "2026-10-26" });
    expect(w.previousPeriod).toMatchObject({ startDate: "2026-10-19", endDate: "2026-10-25" });
  });

  it("handles the spring-forward week (clocks change Sun Mar 8 2026)", () => {
    const w = reportWeeks(new Date("2026-03-09T14:00:00Z")); // Mon 10:00 AM EDT
    expect(w.period).toMatchObject({ startDate: "2026-03-02", endDate: "2026-03-08" });
    expect(w.previousPeriod).toMatchObject({ startDate: "2026-02-23", endDate: "2026-03-01", label: "Feb 23–Mar 1" });
  });

  it("goes back whole weeks with ago, across a DST change", () => {
    const w = reportWeeks(new Date("2026-11-23T14:00:00Z"), 12);
    expect(w.period).toMatchObject({ startDate: "2026-08-24", endDate: "2026-08-30" });
    expect(w.previousPeriod).toMatchObject({ startDate: "2026-08-17", endDate: "2026-08-23" });
  });

  it("mid-week still reports the last full week", () => {
    // Thu Nov 26 2026.
    expect(reportWeeks(new Date("2026-11-26T17:00:00Z")).period.startDate).toBe("2026-11-16");
  });
});
