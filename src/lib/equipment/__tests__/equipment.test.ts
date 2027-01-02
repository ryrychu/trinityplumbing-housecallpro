import { describe, it, expect } from "vitest";
import { analyzeJob, findRefs, modelName, otherBrandInstalled, saysMaintenanceDone, type EvidenceSource, type Segment } from "../classify";
import { addMonths, assess, findUnits, type EquipmentJob } from "../units";

// Synthetic data only.
const NOW = new Date("2026-12-26T15:00:00Z");
const seg = (text: string, source: EvidenceSource = "job line item", quantity?: number): Segment => ({ source, text, quantity });

let n = 0;
function job(date: string | null, texts: (string | Segment)[], over: Partial<EquipmentJob> = {}): EquipmentJob {
  n += 1;
  return {
    id: `job_${n}`,
    customerId: "cus_1",
    addressId: null,
    street: "12 Elm St",
    unitLine: null,
    city: "Troy",
    zip: "12180",
    scheduledStart: date && `${date}T15:00:00Z`,
    completedAt: null,
    createdAt: null,
    workStatus: "complete unrated",
    segments: texts.map((t) => (typeof t === "string" ? seg(t) : t)),
    ...over,
  };
}
const run = (...jobs: EquipmentJob[]) => findUnits(jobs, NOW).filter((u) => !u.retired).map((u) => assess(u, NOW, 30));
const summary = (...jobs: EquipmentJob[]) => run(...jobs).map((o) => [modelName(o.unit.ref), o.state, o.action]);

describe("findRefs", () => {
  it.each([
    ["Navien NPE-240A", ["NPE-240A"]],
    ["NAVIEN npe240a2 tankless", ["NPE-240A2"]],
    ["Navien tankless water heater NPE 240", ["NPE-240"]],
    ["Navien NCB-240/130H combi", ["NCB-240/130H"]],
    ["NFB-175 boiler", ["NFB-175"]],
    ["Replaced Navien NPE-210A with NPE-240A", ["NPE-210A", "NPE-240A"]],
    ["Navien NPE", ["NPE"]],
    ["Navien unit", [null]],
    ["Kitchen sink", []],
  ])("%s", (text, models) => {
    expect(findRefs(text).map((r) => modelName(r.ref))).toEqual(models);
  });
});

describe("what a job did", () => {
  it.each([
    ["Installed new Navien NPE-240A tankless water heater", "installation"],
    ["Navien NPE-240A tankless installation", "installation"],
    ["Install Navien NCB-240 with isolation valves and venting", "installation"],
    ["Replaced Rheem tank with Navien NPE-240A", "installation"],
    ["Removed old water heater and installed Navien NPE-240A. Requires annual maintenance.", "installation"],
    ["Annual descale and flush, Navien NPE-240A", "maintenance"],
    ["Navien NPE-240A maintenance", "maintenance"],
    ["Descaled existing Navien NPE-240A", "maintenance"],
    ["Installed new igniter on Navien NPE-240A", "repair"],
    ["Replaced Navien NPE-240A flow sensor", "repair"],
    ["Navien NPE-240A error code 003", "repair"],
    ["Replaced old Navien NPE-210A with Rinnai RU199", "removed"],
    ["Navien NPE-240A replacement", "unclear"],
    ["Serviced Navien NPE-240A", "unclear"],
    ["Estimate to install Navien NPE-240A", "mention"],
    ["Recommend descaling Navien NPE-240A next year", "mention"],
    ["50% deposit for Navien NPE-240A install", "mention"],
    ["Navien NPE-240A", "mention"],
    ["Removed old Navien NPE-240A", "removed"],
    ["Removed and hauled away Navien NPE-240A", "removed"],
    ["Removed scale from Navien NPE-240A", "unclear"],
    ["Removed debris from Navien intake", "repair"],
    ["Disconnected Navien NPE-240A, painted wall, reconnected", "unclear"],
    ["Existing Navien NPE-240A, installed new shutoff", "unclear"],
    ["Install new expansion tank near Navien NPE-240A", "mention"],
    ["Installed water softener for Navien NPE-240A", "mention"],
    ["Installed on-demand Navien NPE-240A", "installation"],
  ])("%s -> %s", (text, event) => {
    expect(analyzeJob([seg(text)]).refs.map((r) => r.event)).toEqual([event]);
  });

  it("never retires a unit that was only opened up", () => {
    const [fact] = analyzeJob([seg("Removed Navien front cover and cleaned burner")]).refs;
    expect(fact.event).not.toBe("removed");
  });

  it("stays fast on long runs of numbers and commas", () => {
    const start = Date.now();
    for (const run of [",".repeat(5000), "1".repeat(5000), "1,".repeat(2500), "199,000 ".repeat(700), "199 btu ".repeat(700), "water heater ".repeat(400)]) {
      for (const text of [`Navien ${run} ok`, `Removed ${run} Navien x`, `Installed Rinnai ${run} ok`]) {
        analyzeJob([seg(text)]);
        otherBrandInstalled(text);
      }
    }
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("tells the old unit from the new one", () => {
    for (const text of ["Swap out Navien NCB-240E for Navien NFC-200", "Replaced Navien NCB-240E with Navien NFC-200"]) {
      const said = analyzeJob([seg(text)]).refs.map((r) => [modelName(r.ref), r.event]);
      expect(said.sort()).toEqual([["NCB-240E", "removed"], ["NFC-200", "installation"]]);
    }
  });

  it("never takes an installation from a note or tag alone", () => {
    expect(analyzeJob([seg("Installed Navien NPE-240A", "job note")]).refs[0].event).toBe("unclear");
    expect(analyzeJob([seg("navien", "job tag")]).refs[0].event).toBe("mention");
  });

  it("joins a bare product line with the job's own words", () => {
    const install = analyzeJob([seg("Water heater installation", "job type"), seg("Navien NPE-240A")]);
    expect(install.refs.map((r) => r.event)).toEqual(["installation"]);
    const service = analyzeJob([seg("Annual maintenance", "job description"), seg("Navien NPE-240A")]);
    expect(service.refs.map((r) => r.event)).toEqual(["maintenance"]);
  });

  it("knows done from recommended", () => {
    expect(saysMaintenanceDone("Annual maintenance performed")).toBe(true);
    expect(saysMaintenanceDone("Customer declined maintenance")).toBe(false);
    expect(saysMaintenanceDone("Installed maintenance kit")).toBe(false);
  });
});

describe("due dates", () => {
  it("adds calendar months", () => {
    expect(addMonths("2025-05-02", 12)).toBe("2026-05-02");
    expect(addMonths("2024-02-29", 12)).toBe("2025-02-28");
  });

  it("lists an installation 14 months old with no maintenance", () => {
    const [o] = run(job("2025-10-20", ["Install Navien NPE-240A"]));
    expect(o).toMatchObject({ state: "overdue", nextDue: "2026-10-20", overdueDays: 67, action: "review_for_outreach", reasons: [] });
  });

  it("leaves a new installation and a recent descale alone", () => {
    expect(summary(job("2026-09-20", ["Install Navien NPE-240A"]))[0][1]).toBe("not_due");
    expect(
      summary(job("2022-01-10", ["Install Navien NPE-240A"]), job("2026-07-20", ["Descale Navien NPE-240A"]))[0][1]
    ).toBe("not_due");
  });

  it("finds units coming due", () => {
    expect(summary(job("2026-01-10", ["Install Navien NPE-240A"]))[0][1]).toBe("due_soon");
  });

  it("isn't reset by a repair or unrelated work", () => {
    const old = [job("2024-01-10", ["Install Navien NPE-240A"]), job("2025-04-20", ["Descale Navien NPE-240A"])];
    for (const recent of ["Repair Navien NPE-240A leak", "Main drain cleaning and flush", "Rinnai descale", "AC tune-up"]) {
      expect(summary(...old, job("2026-10-20", [recent]))).toEqual([["NPE-240A", "overdue", "review_for_outreach"]]);
    }
  });

  it("counts a tankless descale that names no brand when there is one unit there", () => {
    const [o] = run(job("2024-01-10", ["Install Navien NPE-240A"]), job("2026-08-01", ["Tankless water heater descale"]));
    expect(o.unit.lastMaintenance).toBe("2026-08-01");
  });

  it("asks a person about maintenance that names no equipment at all", () => {
    const [o] = run(job("2024-01-10", ["Install Navien NPE-240A"]), job("2026-08-01", ["Annual maintenance"]));
    expect(o).toMatchObject({ state: "overdue", action: "insufficient_evidence" });
    expect(o.reasons.join()).toMatch(/2026-08-01 doesn't name the equipment/);
  });
});

describe("telling units apart", () => {
  const two = () => [job("2023-05-01", ["Install Navien NPE-240A", "Install Navien NFB-175 boiler"])];

  it("services one model without touching the other", () => {
    expect(summary(...two(), job("2026-08-01", ["Descale Navien NPE-240A"]))).toEqual([
      ["NPE-240A", "not_due", "review_for_outreach"],
      ["NFB-175", "overdue", "review_for_outreach"],
    ]);
  });

  it("resets neither when the job doesn't say which", () => {
    const rows = run(...two(), job("2026-08-01", ["Navien maintenance"]));
    expect(rows.map((o) => [o.state, o.action])).toEqual([
      ["overdue", "insufficient_evidence"],
      ["overdue", "insufficient_evidence"],
    ]);
    expect(rows[0].reasons.join()).toMatch(/which of 2 units/);
  });

  it("counts one installation once across its invoice and a follow-up job", () => {
    const rows = summary(
      job("2024-05-01", ["Install Navien NPE-240A", seg("Install Navien NPE-240A", "invoice line item")]),
      job("2024-05-10", ["Finish install Navien NPE-240A"])
    );
    expect(rows).toEqual([["NPE-240A", "overdue", "review_for_outreach"]]);
  });

  it("counts two versions of one model on one job once, for review", () => {
    const [o, ...rest] = run(job("2021-06-21", ["Furnish and install Navien NCB-H 210 boiler. Install new Navien NCB-E 210 boiler"]));
    expect(rest).toEqual([]);
    expect(modelName(o.unit.ref)).toBe("NCB-210");
    expect(o).toMatchObject({ state: "overdue", action: "insufficient_evidence" });
    expect(o.reasons.join()).toMatch(/NCB-210[HE] and NCB-210[HE]/);
    // A replacement, two sizes, and a service of both stay separate.
    expect(summary(job("2021-06-21", ["Replaced Navien NPE-210A with Navien NPE-210A2"])).map((r) => r[0])).toEqual(["NPE-210A2"]);
    expect(run(job("2021-06-21", ["Install Navien NPE-210A", "Install Navien NPE-240A"]))).toHaveLength(2);
    expect(run(job("2021-06-21", ["Descale Navien NPE-240A", "Descale Navien NPE-240S"]))).toHaveLength(2);
  });

  it("flags a second installation of the same model, and a quantity of two", () => {
    const again = run(job("2020-05-01", ["Install Navien NPE-240A"]), job("2024-05-01", ["Install Navien NPE-240A"]));
    expect(again.map((o) => o.action)).toEqual(["insufficient_evidence", "insufficient_evidence"]);
    const [qty] = run(job("2024-05-01", [seg("Install Navien NPE-240A", "job line item", 2)]));
    expect(qty.reasons.join()).toMatch(/more than one/);
  });

  it("flags an older unit that a new one may have replaced", () => {
    const rows = run(job("2018-05-01", ["Install Navien NPE-210A"]), job("2025-05-01", ["Install Navien NPE-240A"]));
    expect(rows.map((o) => o.action)).toEqual(["insufficient_evidence", "review_for_outreach"]);
  });

  it("drops a unit the records say was replaced by another brand", () => {
    expect(summary(job("2016-05-01", ["Install Navien NPE-240A"]), job("2024-05-01", ["Replaced old Navien with Rinnai"]))).toEqual([]);
    expect(summary(job("2024-05-01", ["Replaced old Navien with Rinnai"]))).toEqual([]);
  });

  it("asks a person when another brand may have replaced it", () => {
    for (const text of [
      "Removed existing tankless and installed Rinnai RU199",
      "Install Rinnai RU199 tankless water heater",
      "Convert from Navien to Rinnai",
    ]) {
      const rows = run(job("2020-05-01", ["Install Navien NPE-240A"]), job("2024-05-01", [text]));
      expect(rows.map((o) => o.action), text).toEqual(["insufficient_evidence"]);
      expect(rows[0].reasons.join()).toMatch(/another brand/);
    }
    for (const text of ["Replaced Rinnai RU199 igniter", "Install Weil-McLain boiler", "Estimate to install Rinnai tankless"]) {
      expect(summary(job("2020-05-01", ["Install Navien NPE-240A"]), job("2024-05-01", [text]))[0][2], text).toBe("review_for_outreach");
    }
  });

  it("matches an address that leaves out the apartment or ZIP", () => {
    const install = (over = {}) => job("2024-05-02", ["Install Navien NPE-240A"], { addressId: "a1", ...over });
    for (const [first, second] of [
      [{ unitLine: "Apt 1" }, {}],
      [{ street: "12 Elm St Apt 1" }, {}],
      [{}, { zip: null }],
    ] as Partial<EquipmentJob>[][]) {
      const later = { addressId: "a2", ...second };
      const done = run(install(first), job("2026-08-01", ["Navien descale"], later));
      expect(done.map((o) => o.state)).toEqual(["not_due"]);
      const booked = job("2027-01-04", ["Navien descale"], { ...later, workStatus: "scheduled" });
      expect(run(install(first), booked).map((o) => o.action)).toEqual(["already_scheduled"]);
    }
  });

  it("asks a person when the missing apartment could be either of two", () => {
    const apts = ["Apt 1", "Apt 2"].map((unitLine) => job("2024-05-02", ["Install Navien NPE-240A"], { unitLine }));
    const done = run(...apts, job("2026-08-01", ["Descale Navien NPE-240A"]));
    expect(done.filter((o) => o.state === "overdue").map((o) => o.action)).toEqual(["insufficient_evidence", "insufficient_evidence"]);
    const booked = run(...apts, job("2027-01-04", ["Navien descale"], { workStatus: "scheduled" }));
    expect(booked.map((o) => o.action)).toEqual(["insufficient_evidence", "insufficient_evidence"]);
  });

  it("keeps properties and apartments apart, but not spellings of one address", () => {
    const install = ["Install Navien NPE-240A"];
    expect(run(job("2024-05-01", install), job("2024-05-01", install, { street: "9 Oak Ave" }))).toHaveLength(2);
    expect(run(job("2024-05-01", install, { unitLine: "Apt 1" }), job("2024-05-01", install, { unitLine: "Apt 2" }))).toHaveLength(2);
    expect(
      run(job("2024-05-01", install), job("2026-08-01", ["Descale Navien NPE-240A"], { street: "12 Elm Street", city: "Troy NY" }))
    ).toHaveLength(1);
  });
});

describe("bookings and weak records", () => {
  const install = () => job("2024-05-01", ["Install Navien NPE-240A"]);
  const booked = (text: string, over: Partial<EquipmentJob> = {}) => job("2027-01-04", [text], { workStatus: "scheduled", ...over });

  it("marks a unit with matching work booked or waiting to be scheduled", () => {
    expect(summary(install(), booked("Navien maintenance"))[0][2]).toBe("already_scheduled");
    expect(summary(install(), booked("Annual maintenance"))[0][2]).toBe("already_scheduled");
    expect(
      summary(install(), job(null, ["Tankless descale"], { workStatus: "needs scheduling", createdAt: "2026-12-01T12:00:00Z" }))[0][2]
    ).toBe("already_scheduled");
  });

  it("reads a booking's reason for the visit, not just finished work", () => {
    for (const text of ["Needs annual maintenance", "Customer needs descale", "Due for descale", "Regular maintenance", "Warranty descale"]) {
      expect(summary(install(), booked(text))[0][2], text).toBe("already_scheduled");
    }
    const noteOnly = job("2027-01-04", ["Faucet repair", seg("Recommend annual maintenance", "job note")], { workStatus: "scheduled" });
    expect(summary(install(), noteOnly)[0][2]).toBe("insufficient_evidence");
  });

  it("still lists a unit when only unrelated work is booked, and shows the booking", () => {
    const [o] = run(install(), booked("Drain cleaning"));
    expect(o.action).toBe("review_for_outreach");
    expect(o.unit.bookings).toMatchObject([{ date: "2027-01-04", matches: "other work" }]);
  });

  it("asks a person when a booking has no address", () => {
    expect(summary(install(), booked("Navien maintenance", { street: null }))[0][2]).toBe("insufficient_evidence");
  });

  it("ignores canceled jobs", () => {
    expect(run(job("2024-05-01", ["Install Navien NPE-240A"], { workStatus: "user canceled" }))).toEqual([]);
  });

  it("sends missing models, dates and closed-out status to review", () => {
    const review = (...jobs: EquipmentJob[]) => expect(run(...jobs)[0].action).toBe("insufficient_evidence");
    review(job("2024-05-01", ["Install Navien tankless"]));
    review(job(null, ["Install Navien NPE-240A"]));
    review(job("2024-05-01", ["Install Navien NPE-240A"], { workStatus: "scheduled" }));
    review(job("2024-05-01", [seg("Installed Navien NPE-240A", "job note")]));
    review(job("2024-05-01", ["Repair Navien NPE-240A leak"]));
  });
});

// Trinity keeps jobs such as "Call to set up navien service" on the calendar.
// They tell the office to ring the customer; nobody is going out.
describe("reminders to call", () => {
  const install = () => job("2024-05-01", ["Install Navien NPE-240A"]);
  const ahead = (...texts: (string | Segment)[]) => job("2027-01-04", texts, { workStatus: "scheduled" });
  const WORDINGS = [
    "Heating - Call to set up navien service",
    "Call to schedule navien flush and service",
    "Call to schedule tankless flush",
    "call to set up navien flush",
    "Call to service navien",
    "Reminder call for navien flush",
  ];

  it.each(WORDINGS)("isn't a booking: %s", (text) => {
    const [o] = run(install(), ahead(text, seg(text.replace("Heating - ", ""), "job description")));
    expect([o.state, o.action]).toEqual(["overdue", "review_for_outreach"]);
    expect(o.unit.bookings).toMatchObject([{ date: "2027-01-04", reminder: true }]);
  });

  it.each(WORDINGS)("isn't maintenance, even when closed: %s", (text) => {
    const [o] = run(install(), job("2026-10-01", [text]));
    expect([o.unit.lastMaintenance, o.state, o.action]).toEqual([null, "overdue", "review_for_outreach"]);
  });

  it("counts the flush when it was done on the reminder job", () => {
    const [o] = run(install(), job("2026-10-01", ["Reminder call for navien flush", "Flush tankless water heater from pre installed valves."]));
    expect([o.unit.lastMaintenance, o.state]).toEqual(["2026-10-01", "not_due"]);
  });

  it("is a booking once the visit itself is on the job", () => {
    const [o] = run(install(), ahead("Call to set up navien service", "Flush tankless water heater"));
    expect(o.action).toBe("already_scheduled");
    expect(o.unit.bookings[0].reminder).toBeUndefined();
  });

  it("doesn't hide a real booking beside it", () => {
    expect(run(install(), ahead("Call to set up navien service"), ahead("Navien maintenance"))[0].action).toBe("already_scheduled");
  });

  // "Schedule ..." jobs are sometimes the visit itself, so a person has to look.
  const UNSURE = ["Heating - Schedule navien service", "Schedule navien service", "Schedule navien flush", "Schedule annual maintenance", "Schedule tankless flush"];

  it.each(UNSURE)("asks for a check when the booked job may be either: %s", (text) => {
    const [o] = run(install(), ahead(text));
    expect([o.state, o.action]).toEqual(["overdue", "insufficient_evidence"]);
    expect(o.reasons).toEqual(['The job on 2027-01-04 says "schedule": check whether it is a booked visit or only a reminder.']);
    expect(o.unit.bookings).toMatchObject([{ date: "2027-01-04", unconfirmed: true }]);
    expect(o.unit.bookings[0].reminder).toBeUndefined();
  });

  it.each(UNSURE)("asks for a check when a past job may be either: %s", (text) => {
    for (const workStatus of ["complete unrated", "scheduled"]) {
      const [o] = run(install(), job("2026-10-01", [text], { workStatus }));
      expect([o.unit.lastMaintenance, o.state, o.action], workStatus).toEqual([null, "overdue", "insufficient_evidence"]);
      expect(o.reasons).toHaveLength(1);
      expect(o.reasons[0]).toContain("2026-10-01");
    }
  });

  it.each(UNSURE)("counts the flush when it was done on the same job: %s", (text) => {
    const [o] = run(install(), job("2026-10-01", [text, "Flush Navien tankless water heater"]));
    expect([o.unit.lastMaintenance, o.state, o.action]).toEqual(["2026-10-01", "not_due", "review_for_outreach"]);
  });

  it("still counts a confirmed visit beside an unsure one", () => {
    expect(run(install(), ahead("Schedule navien service"), ahead("Navien maintenance"))[0].action).toBe("already_scheduled");
  });

  it("stays a reminder when the job also says to call", () => {
    const [o] = run(install(), ahead("Heating - Call to set up navien service", "Schedule navien service"));
    expect(o.action).toBe("review_for_outreach");
    expect(o.unit.bookings[0].reminder).toBe(true);
  });

  it("leaves service calls alone", () => {
    expect(run(install(), ahead("Service Call - Flush tankless water heater"))[0].action).toBe("already_scheduled");
  });
});
