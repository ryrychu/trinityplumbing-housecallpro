import { describe, it, expect } from "vitest";
import { findLapsedLocations, locationKey, monthsBefore, wholeMonthsBetween, type VisitJob } from "../followUps";

// Synthetic data only.
const NOW = new Date("2026-12-19T15:00:00Z");

function visit(over: Partial<VisitJob> = {}): VisitJob {
  return {
    id: "job_1",
    customerId: "cus_1",
    scheduledStart: "2025-06-10T14:00:00Z",
    completedAt: null,
    createdAt: "2025-06-01T12:00:00Z",
    workStatus: "complete rated",
    street: "12 Elm St",
    city: "Averill Park",
    description: "Annual boiler service",
    jobType: "Boiler Maintenance",
    ...over,
  };
}

const ids = (rows: { lastJob: { id: string } }[]) => rows.map((r) => r.lastJob.id);

describe("monthsBefore / wholeMonthsBetween", () => {
  it("steps back calendar months", () => {
    expect(monthsBefore(NOW, 12).toISOString()).toBe("2025-12-19T15:00:00.000Z");
    expect(monthsBefore(NOW, 18).toISOString()).toBe("2025-06-19T15:00:00.000Z");
  });

  it("counts whole months", () => {
    expect(wholeMonthsBetween(new Date("2025-06-10T14:00:00Z"), NOW)).toBe(18);
    expect(wholeMonthsBetween(new Date("2025-12-20T14:00:00Z"), NOW)).toBe(11);
  });
});

describe("locationKey", () => {
  it("treats Rd and Road, case and punctuation as the same place", () => {
    expect(locationKey("578 Aviation Rd.", "Queensbury")).toBe(locationKey("578  aviation road", "QUEENSBURY"));
    expect(locationKey("578 Aviation Rd", "Queensbury")).not.toBe(locationKey("578 Aviation Rd", "Glens Falls"));
  });
});

describe("findLapsedLocations", () => {
  it("lists a location whose last job is older than the window", () => {
    const rows = findLapsedLocations([visit()], NOW, 12);
    expect(rows).toEqual([
      {
        customerId: "cus_1",
        street: "12 Elm St",
        city: "Averill Park",
        lastJob: visit(),
        lastVisit: "2025-06-10T14:00:00Z",
        jobCount: 1,
      },
    ]);
  });

  it("leaves out a location with a later visit inside the window", () => {
    const rows = findLapsedLocations(
      [visit({ id: "job_old" }), visit({ id: "job_recent", scheduledStart: "2026-09-01T14:00:00Z" })],
      NOW,
      12
    );
    expect(rows).toEqual([]);
  });

  it("leaves out a location with a job already booked in the future", () => {
    const rows = findLapsedLocations(
      [visit({ id: "job_old" }), visit({ id: "job_next", scheduledStart: "2027-01-05T14:00:00Z", workStatus: "scheduled" })],
      NOW,
      12
    );
    expect(rows).toEqual([]);
  });

  it("reports the latest job when an earlier one had a later visit that has itself lapsed", () => {
    const rows = findLapsedLocations(
      [
        visit({ id: "job_2023", scheduledStart: "2023-04-01T14:00:00Z" }),
        visit({ id: "job_2025", scheduledStart: "2025-03-01T14:00:00Z" }),
      ],
      NOW,
      12
    );
    expect(ids(rows)).toEqual(["job_2025"]);
    expect(rows[0].jobCount).toBe(2);
  });

  it("does not count a canceled job as a visit", () => {
    const rows = findLapsedLocations(
      [
        visit({ id: "job_old" }),
        visit({ id: "job_canceled", scheduledStart: "2026-10-01T14:00:00Z", workStatus: "user canceled" }),
      ],
      NOW,
      12
    );
    expect(ids(rows)).toEqual(["job_old"]);
    expect(rows[0].jobCount).toBe(1);
  });

  it("uses the months asked for", () => {
    const jobs = [visit({ id: "job_8mo", scheduledStart: "2026-04-10T14:00:00Z" })];
    expect(findLapsedLocations(jobs, NOW, 12)).toEqual([]);
    expect(ids(findLapsedLocations(jobs, NOW, 6))).toEqual(["job_8mo"]);
  });

  it("dates an unscheduled job by when it was created", () => {
    const rows = findLapsedLocations(
      [visit({ id: "job_old" }), visit({ id: "job_open", scheduledStart: null, createdAt: "2026-11-30T12:00:00Z", workStatus: "needs scheduling" })],
      NOW,
      12
    );
    expect(rows).toEqual([]);
  });

  it("keeps each location of a multi-site customer apart", () => {
    const rows = findLapsedLocations(
      [
        visit({ id: "job_main", street: "10 Main St", city: "Albany", scheduledStart: "2025-01-10T14:00:00Z" }),
        visit({ id: "job_aviation", street: "578 Aviation Road", city: "Queensbury", scheduledStart: "2026-11-01T14:00:00Z" }),
        visit({ id: "job_aviation_old", street: "578 Aviation Rd", city: "Queensbury", scheduledStart: "2024-01-01T14:00:00Z" }),
      ],
      NOW,
      12
    );
    expect(ids(rows)).toEqual(["job_main"]);
  });

  it("counts a job with no address as a visit to every location of that customer", () => {
    const rows = findLapsedLocations(
      [visit({ id: "job_old" }), visit({ id: "job_noaddr", street: null, city: null, scheduledStart: "2026-08-01T14:00:00Z" })],
      NOW,
      12
    );
    expect(rows).toEqual([]);
  });

  it("lists a customer whose jobs have no address only when none of their jobs has one", () => {
    const rows = findLapsedLocations(
      [visit({ id: "job_noaddr", customerId: "cus_2", street: null, city: null })],
      NOW,
      12
    );
    expect(ids(rows)).toEqual(["job_noaddr"]);
    expect(rows[0]).toMatchObject({ street: null, city: null });
  });

  it("skips jobs with no customer", () => {
    expect(findLapsedLocations([visit({ customerId: null })], NOW, 12)).toEqual([]);
  });

  it("sorts newest lapse first", () => {
    const rows = findLapsedLocations(
      [
        visit({ id: "job_a", customerId: "cus_a", scheduledStart: "2023-01-01T14:00:00Z" }),
        visit({ id: "job_b", customerId: "cus_b", scheduledStart: "2025-10-01T14:00:00Z" }),
        visit({ id: "job_c", customerId: "cus_c", scheduledStart: "2024-05-01T14:00:00Z" }),
      ],
      NOW,
      12
    );
    expect(ids(rows)).toEqual(["job_b", "job_c", "job_a"]);
  });

  it("filters on the last job's type or description when asked", () => {
    const jobs = [
      visit({ id: "job_boiler", customerId: "cus_a" }),
      visit({ id: "job_drain", customerId: "cus_b", jobType: "Drain Cleaning", description: "Kitchen sink" }),
    ];
    expect(ids(findLapsedLocations(jobs, NOW, 12, "BOILER"))).toEqual(["job_boiler"]);
    expect(ids(findLapsedLocations(jobs, NOW, 12, "sink"))).toEqual(["job_drain"]);
  });
});
