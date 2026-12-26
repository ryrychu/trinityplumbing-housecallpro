// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

const { supabaseMock } = vi.hoisted(() => ({ supabaseMock: vi.fn() }));
vi.mock("@/lib/supabase/client", () => ({ getSupabaseServerClient: supabaseMock }));

import type { EquipmentJob } from "@/lib/equipment/units";
import { canSeeMaintenance } from "../deps";
import { loadEquipmentHistory, type EquipmentHistory } from "../equipmentQueries";
import { saysDoNotContact } from "../followUpQueries";
import { excerpt, redact } from "../maintenanceTools";
import { connect, stubDeps, text } from "./fixtures";

// Synthetic data only. The fixtures' "now" is 2026-11-17.
function job(id: string, date: string, words: string, over: Partial<EquipmentJob> = {}): EquipmentJob {
  return {
    id,
    customerId: `cus_${id}`,
    addressId: null,
    street: "12 Elm St",
    unitLine: null,
    city: "Troy",
    zip: "12180",
    scheduledStart: `${date}T15:00:00Z`,
    completedAt: null,
    createdAt: null,
    workStatus: "complete unrated",
    segments: [{ source: "job line item", text: words }],
    ...over,
  };
}
const history = (jobs: EquipmentJob[], over: Partial<EquipmentHistory> = {}): EquipmentHistory => ({
  jobs,
  jobsMissingLineItems: 0,
  jobsWithoutCustomer: 0,
  earliestJob: "2019-03-04T15:00:00Z",
  ...over,
});
const customers = async (ids: string[]) =>
  ids.map((id) => ({ id, firstName: "Pat", lastName: id, company: null, phone: "5185550142", doNotContact: id.startsWith("cus_dnc") }));

async function call(name: string, args: Record<string, unknown>, h: EquipmentHistory) {
  const { deps } = stubDeps({ loadEquipmentHistory: async () => h, getFollowUpCustomers: customers });
  const client = await connect(deps, { maintenance: true, origin: "https://ops.example.com" });
  return JSON.parse(text(await client.callTool({ name, arguments: args })));
}

const MIXED = [
  job("tankless", "2024-05-02", "Install Navien NPE-240A. $4,800. Gate code 4417."),
  job("boiler", "2023-01-10", "Install Navien NFB-175"),
  job("serviced", "2022-01-10", "Install Navien NPE-180A"),
  job("serviced2", "2025-06-01", "Descale Navien NPE-180A", { customerId: "cus_serviced" }),
  job("soon", "2025-12-01", "Install Navien NPE-240A"),
  job("vague", "2024-02-01", "Install Navien tankless"),
  job("booked", "2024-03-01", "Install Navien NPE-240A"),
  job("booked2", "2027-01-05", "Navien maintenance", { customerId: "cus_booked", workStatus: "scheduled" }),
];

describe("access to the maintenance tools", () => {
  const TOOLS = ["get_equipment_history", "list_maintenance_opportunities"];

  it("hides them, and refuses a direct call, unless the caller is allowed", async () => {
    const load = vi.fn();
    const client = await connect(stubDeps({ loadEquipmentHistory: load }).deps);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toHaveLength(8);
    expect(names.filter((x) => TOOLS.includes(x))).toEqual([]);
    const res = await client.callTool({ name: TOOLS[1], arguments: {} }).catch(() => ({ isError: true }));
    expect(res.isError).toBe(true);
    expect(load).not.toHaveBeenCalled();
  });

  it("lists them, read-only, for an allowed caller", async () => {
    const client = await connect(stubDeps().deps, { maintenance: true });
    const tools = (await client.listTools()).tools;
    expect(tools).toHaveLength(10);
    for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(client.getInstructions()).toContain("list_maintenance_opportunities");
  });

  it("allows Dave and Ella each by id, and nobody when unset", () => {
    vi.stubEnv("MCP_MAINTENANCE_USERS", "");
    expect(canSeeMaintenance("u_dave")).toBe(false);
    vi.stubEnv("MCP_MAINTENANCE_USERS", "u_dave:Dave, u_ella:Ella");
    expect(["u_dave", "u_ella", "u_tech"].map(canSeeMaintenance)).toEqual([true, true, false]);
    vi.unstubAllEnvs();
  });
});

describe("list_maintenance_opportunities", () => {
  it("lists overdue units ready for a call, most overdue first, and counts the rest", async () => {
    const body = await call("list_maintenance_opportunities", {}, history(MIXED));
    expect(body.opportunities.map((o: { customerId: string }) => o.customerId)).toEqual(["cus_boiler", "cus_tankless", "cus_serviced"]);
    expect(body.totals).toEqual({ unitsFound: 6, reviewForOutreach: 3, alreadyScheduled: 1, needsReview: 1, doNotContact: 0, removedUnits: 0 });
    expect(body.coverage).toEqual({ complete: true, jobsChecked: 8, jobsMissingLineItems: 0, earliestJob: "2019-03-04" });
    expect(body.opportunities[1]).toMatchObject({
      customer: "Pat cus_tankless",
      phone: "5185550142",
      location: "12 Elm St, Troy",
      unit: { manufacturer: "Navien", model: "NPE-240A", type: "tankless", unitId: null },
      installedOn: "2024-05-02",
      lastQualifyingService: null,
      nextDue: "2025-05-02",
      recommendedAction: "review_for_outreach",
      evidence: [{ jobId: "tankless", event: "installation", link: "https://ops.example.com/app/jobs/tankless" }],
    });
  });

  it("never returns amounts, access codes or emails", async () => {
    const raw = JSON.stringify(await call("list_maintenance_opportunities", { include: "all", window: "both" }, history(MIXED)));
    expect(raw).not.toMatch(/4,800|4417|@/);
    expect(raw).toContain("[access code removed]");
  });

  it("filters by equipment, model, window and maintenance on record", async () => {
    const ids = async (args: Record<string, unknown>) =>
      (await call("list_maintenance_opportunities", args, history(MIXED))).opportunities.map((o: { customerId: string }) => o.customerId);
    expect(await ids({ equipment: "boiler" })).toEqual(["cus_boiler"]);
    expect(await ids({ model: "npe 240" })).toEqual(["cus_tankless"]);
    expect(await ids({ window: "due_soon" })).toEqual(["cus_soon"]);
    expect(await ids({ noMaintenanceOnRecord: true })).toEqual(["cus_boiler", "cus_tankless"]);
    expect(await ids({ include: "scheduled" })).toEqual(["cus_booked"]);
  });

  it("gives review rows their reasons and no phone number", async () => {
    const body = await call("list_maintenance_opportunities", { include: "needs_review" }, history(MIXED));
    expect(body.opportunities).toHaveLength(1);
    expect(body.opportunities[0].reviewReasons.join()).toMatch(/don't give a model/);
    expect(body.opportunities[0]).not.toHaveProperty("phone");
  });

  it("keeps customers who must not be contacted off every call list", async () => {
    const jobs = [
      ...MIXED,
      job("dnc", "2024-01-10", "Install Navien NPE-240A"),
      job("noted", "2024-01-10", "Install Navien NPE-240A"),
      job("noted2", "2024-06-10", "Faucet repair", {
        customerId: "cus_noted",
        segments: [{ source: "job note", text: "Do not contact this customer" }],
      }),
    ];
    for (const include of ["outreach", "needs_review", "scheduled"]) {
      const body = await call("list_maintenance_opportunities", { include }, history(jobs));
      expect(body.totals).toMatchObject({ reviewForOutreach: 3, doNotContact: 2 });
      expect(JSON.stringify(body.opportunities)).not.toMatch(/cus_dnc|cus_noted/);
    }
    const all = await call("list_maintenance_opportunities", { include: "all" }, history(jobs));
    const one = await call("get_equipment_history", { customerId: "cus_dnc" }, history(jobs));
    const rows = all.opportunities.filter((o: { doNotContact?: boolean }) => o.doNotContact);
    expect(rows).toHaveLength(2);
    for (const row of [...rows, ...one.units]) {
      expect(row.recommendedAction).toBe("do_not_contact");
      expect(row).not.toHaveProperty("phone");
    }
  });

  it("knows the ways the records say it", () => {
    for (const t of ["(DNC) Pat", "DNC", "D.N.C.", "do not call", "Don't contact"]) expect(saysDoNotContact(t), t).toBe(true);
    for (const t of ["Pat Duncan", "Do not use side door", "Call first", null, ""]) expect(saysDoNotContact(t), String(t)).toBe(false);
  });

  it("pages through everything exactly once", async () => {
    const many = history(Array.from({ length: 60 }, (_, i) => job(`p${i}`, "2024-01-10", "Install Navien NPE-240A")));
    const seen: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const body: { total: number; nextOffset?: number; opportunities: { customerId: string }[] } = await call(
        "list_maintenance_opportunities",
        { offset },
        many
      );
      expect(body.total).toBe(60);
      seen.push(...body.opportunities.map((o) => o.customerId));
      offset = body.nextOffset;
    }
    expect(new Set(seen).size).toBe(60);
    expect(seen).toHaveLength(60);
  });

  it("warns about jobs with no line items", async () => {
    const body = await call("list_maintenance_opportunities", {}, history(MIXED, { jobsMissingLineItems: 5 }));
    expect(body.coverage).toMatchObject({ complete: false, jobsMissingLineItems: 5 });
    expect(body.coverage.note).toMatch(/5 of 8 jobs/);
  });

  it("returns an error, not a partial list, when the read fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps } = stubDeps({ loadEquipmentHistory: async () => Promise.reject(new Error("row: Pat Example")) });
    const client = await connect(deps, { maintenance: true });
    const res = await client.callTool({ name: "list_maintenance_opportunities", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).not.toContain("Pat Example");
    log.mockRestore();
  });
});

describe("get_equipment_history", () => {
  it("explains one customer's units and nobody else's", async () => {
    const body = await call("get_equipment_history", { customerId: "cus_serviced", address: "12 Elm Street, Troy" }, history(MIXED));
    expect(body.units).toHaveLength(1);
    expect(body.units[0]).toMatchObject({ installedOn: "2022-01-10", lastQualifyingService: "2025-06-01", nextDue: "2026-06-01" });
    expect(body.units[0].evidence.map((e: { event: string }) => e.event)).toEqual(["maintenance", "installation"]);
  });

  it("says when there is nothing to show", async () => {
    expect((await call("get_equipment_history", { customerId: "nope" }, history(MIXED))).found).toBe(false);
  });
});

describe("redact and excerpt", () => {
  it("keeps model numbers and error codes", () => {
    expect(redact("Garage Navien NPE-240A, error code 003")).toBe("Garage Navien NPE-240A, error code 003");
    expect(redact("Call 518-555-0142 or pat@example.com")).toBe("Call [phone removed] or [email removed]");
  });

  it.each([
    "PIN 4455", "lockbox code 12-34", "lock box - 4 5 6 7", "key under mat, code 5567", "buzzer 123", "garage code: 12",
    "Gate code 1234, 5678", "code to the gate is 1234", "Call 555-0100", "john at gmail dot com", "1,200 dollars", "balance 350.00", "USD 400", "$4,800.00",
  ])("removes %s", (text) => {
    const out = redact(`Navien NPE-240A. ${text}`);
    expect(out).toContain("Navien NPE-240A");
    expect(out.replace("NPE-240A", "")).not.toMatch(/\d|mat|gmail/);
  });

  it("stays fast on a long note", () => {
    const start = Date.now();
    for (const s of ["1 ", "1,", "a", "code ", "gate ", "key in "]) redact(s.repeat(3000));
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("shortens a long note around the equipment", () => {
    const out = excerpt(`${"word ".repeat(100)}Navien NPE-240A ${"more ".repeat(100)}`);
    expect(out).toContain("NPE-240A");
    expect(out.length).toBeLessThanOrEqual(162);
  });
});

describe("loadEquipmentHistory", () => {
  function fake(tables: Record<string, unknown[]>, maxRows = 1000, breakAt?: { table: string; from: number; how: "error" | "empty" }) {
    supabaseMock.mockReturnValue({
      from(table: string) {
        const rows = tables[table] ?? [];
        const builder = {
          select: () => builder,
          order: () => builder,
          range: async (from: number, to: number) => {
            if (breakAt && breakAt.table === table && from >= breakAt.from) {
              return breakAt.how === "error"
                ? { data: null, error: { message: "timeout" }, count: null }
                : { data: [], error: null, count: rows.length };
            }
            return { data: rows.slice(from, Math.min(to + 1, from + maxRows)), error: null, count: rows.length };
          },
        };
        return builder;
      },
    });
  }
  const row = (id: string) => ({
    id,
    customer_id: "cus_1",
    scheduled_start: "2024-05-01T15:00:00Z",
    work_status: "complete rated",
    notes: "Left a note",
    address: { id: "adr_1", street: "12 Elm St", street_line_2: "", city: "Troy", zip: "12180" },
    description: "Heater",
    job_type: null,
    created_at: null,
    completed_at: null,
    job_tags: [{ name: "Navien" }],
  });

  beforeEach(() => vi.clearAllMocks());

  it("reads every page, joins items and skips canceled invoices", async () => {
    fake(
      {
        jobs: Array.from({ length: 1203 }, (_, i) => row(`job_${i}`)),
        job_line_items: [{ job_id: "job_0", name: "Navien NPE-240A", description: "Install", quantity: 1 }],
        job_line_item_syncs: [
          { job_id: "job_0", item_count: 1 },
          { job_id: "job_1", item_count: null },
        ],
        invoices: [
          { job_id: "job_0", status: "paid", items: [{ name: "Install heater" }] },
          { job_id: "job_0", status: "canceled", items: [{ name: "Never done" }] },
        ],
      },
      500
    );
    const h = await loadEquipmentHistory();
    expect(h.jobs).toHaveLength(1203);
    expect(h.jobsMissingLineItems).toBe(1202);
    expect(h.jobs[0].segments).toEqual([
      { source: "job line item", text: "Navien NPE-240A: Install", quantity: 1 },
      { source: "invoice line item", text: "Install heater" },
      { source: "job description", text: "Heater" },
      { source: "job note", text: "Left a note" },
      { source: "job tag", text: "navien" },
    ]);
  });

  it.each(["error", "empty"] as const)("fails when a later page comes back %s", async (how) => {
    fake({ jobs: Array.from({ length: 1203 }, (_, i) => row(`job_${i}`)) }, 1000, { table: "jobs", from: 1000, how });
    await expect(loadEquipmentHistory()).rejects.toThrow(/jobs/);
  });
});
