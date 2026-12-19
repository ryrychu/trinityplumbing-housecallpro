import { describe, it, expect } from "vitest";
import { mapCustomer, mapJob, mapEstimate, mapInvoice } from "../mappers";

describe("mapCustomer", () => {
  it("flattens the first address into lat/lng and address fields", () => {
    const row = mapCustomer({
      id: "c1",
      first_name: "Jane",
      last_name: "Doe",
      email: "jane@example.com",
      addresses: [
        {
          street: "123 Main St",
          city: "Delmar",
          state: "NY",
          zip: "12054",
          latitude: 42.6217,
          longitude: -73.8365,
        },
      ],
    });

    expect(row.id).toBe("c1");
    expect(row.city).toBe("Delmar");
    expect(row.lat).toBe(42.6217);
    expect(row.lng).toBe(-73.8365);
  });
});

describe("mapJob", () => {
  it("flags a job as emergency based on its tags", () => {
    const row = mapJob({
      id: "j1",
      work_status: "scheduled",
      tags: [{ id: "t1", name: "Emergency" }],
      customer: { id: "c1" },
    });

    expect(row.is_emergency).toBe(true);
    expect(row.customer_id).toBe("c1");
  });

  it("flags a job as commercial based on its tags", () => {
    const row = mapJob({
      id: "j2",
      work_status: "scheduled",
      tags: [{ id: "t2", name: "Commercial" }],
    });

    expect(row.is_commercial).toBe(true);
  });
});

describe("mapEstimate", () => {
  // Live API (Task 0): estimates expose `work_status`, not `status`, and their
  // dollar amount lives on the first option's `total_amount` (cents), not on
  // the estimate itself.
  it("maps work_status into status and options[0].total_amount into amount_cents", () => {
    const row = mapEstimate({
      id: "e1",
      customer: { id: "c1" },
      work_status: "scheduled",
      options: [{ total_amount: 150000, approval_status: "pending" }],
    });

    expect(row.id).toBe("e1");
    expect(row.customer_id).toBe("c1");
    expect(row.status).toBe("scheduled");
    expect(row.amount_cents).toBe(150000);
  });

  it("defaults status and amount_cents to null when the fields are absent", () => {
    const row = mapEstimate({ id: "e2" });

    expect(row.status).toBeNull();
    expect(row.amount_cents).toBeNull();
    expect(row.job_id).toBeNull();
    expect(row.customer_id).toBeNull();
  });
});

describe("mapInvoice", () => {
  // Live API (Task 0): the invoice total field is `amount` (cents), not
  // `total_amount`.
  it("maps amount into amount_cents, job_id passthrough, and truncates due_at to a date", () => {
    const row = mapInvoice({
      id: "i1",
      // Live invoices (probe) carry job_id directly — unlike estimates, this is
      // the reliable invoice->job link, no derivation needed.
      job_id: "job_a955",
      customer: { id: "c1" },
      status: "pending",
      amount: 30000,
      due_at: "2026-08-01T00:00:00Z",
    });

    expect(row.id).toBe("i1");
    expect(row.job_id).toBe("job_a955");
    expect(row.customer_id).toBe("c1");
    expect(row.status).toBe("pending");
    expect(row.amount_cents).toBe(30000);
    expect(row.due_date).toBe("2026-08-01");
  });

  it("defaults amount_cents and due_date to null when absent", () => {
    const row = mapInvoice({ id: "i2" });

    expect(row.amount_cents).toBeNull();
    expect(row.due_date).toBeNull();
  });
});

import { mapLead } from "../mappers";

describe("mapCustomer tags/notes", () => {
  it("maps tag names to a lowercased tags array and passes notes through", () => {
    const row = mapCustomer({
      id: "c1",
      notes: "Gate code 1234",
      tags: [{ id: "t1", name: "VIP" }, { id: "t2", name: "Navien" }],
    });
    expect(row.tags).toEqual(["vip", "navien"]);
    expect(row.notes).toBe("Gate code 1234");
  });

  it("defaults tags to [] and notes to null when absent", () => {
    const row = mapCustomer({ id: "c2" });
    expect(row.tags).toEqual([]);
    expect(row.notes).toBeNull();
  });
});

describe("mapJob tags/notes", () => {
  it("stores all tag names lowercased and joins note contents", () => {
    const row = mapJob({
      id: "j1",
      tags: [{ id: "t1", name: "Emergency" }, { id: "t2", name: "Commercial" }],
      notes: [
        { id: "n1", content: "Called ahead", created_at: "2026-07-01T00:00:00Z" },
        { id: "n2", content: "Needs permit", created_at: "2026-07-02T00:00:00Z" },
      ],
    });
    expect(row.tags).toEqual(["emergency", "commercial"]);
    expect(row.is_emergency).toBe(true);
    expect(row.is_commercial).toBe(true);
    expect(row.notes).toBe("Called ahead\nNeeds permit");
  });

  it("defaults tags to [] and notes to null when absent", () => {
    const row = mapJob({ id: "j2" });
    expect(row.tags).toEqual([]);
    expect(row.notes).toBeNull();
  });

  // housecall.v1.yaml types job tags as plain strings, unlike the objects the
  // sync was built against. Either shape must fill the tags column.
  it("accepts tags as plain strings and drops blanks", () => {
    const row = mapJob({ id: "j3", tags: ["Emergency", " HomeServe ", ""] });
    expect(row.tags).toEqual(["emergency", "homeserve"]);
    expect(row.is_emergency).toBe(true);
  });

  it("skips empty notes when joining", () => {
    const row = mapJob({
      id: "j4",
      notes: [
        { id: "n1", content: "", created_at: "2026-07-01T00:00:00Z" },
        { id: "n2", content: "Replaced PRV", created_at: "2026-07-02T00:00:00Z" },
      ],
    });
    expect(row.notes).toBe("Replaced PRV");
  });

  // Trinity's staff were told the emergency/commercial tags are typed by hand
  // and that capitalization does not matter. A trailing space is the same class
  // of slip, and dropping the tag would undercount the dashboard with no
  // visible cause.
  it("trims stray whitespace so a hand-typed tag still registers", () => {
    const row = mapJob({
      id: "j3",
      tags: [{ id: "t1", name: " Emergency " }, { id: "t2", name: "COMMERCIAL" }],
    });
    expect(row.tags).toEqual(["emergency", "commercial"]);
    expect(row.is_emergency).toBe(true);
    expect(row.is_commercial).toBe(true);
  });

  // A descriptive tag alongside the plain one must not interfere — exactly the
  // arrangement staff were told to use when they want more detail.
  it("still flags when a descriptive tag sits beside the plain one", () => {
    const row = mapJob({
      id: "j4",
      tags: [{ id: "t1", name: "emergency" }, { id: "t2", name: "emergency call - no heat" }],
    });
    expect(row.is_emergency).toBe(true);
  });
});

describe("mapLead", () => {
  it("maps id, customer link, status, source, timestamps", () => {
    const row = mapLead({
      id: "lead_1",
      customer: { id: "c1" },
      status: "new",
      lead_source: "My Website",
      created_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-02T00:00:00Z",
    });
    expect(row.id).toBe("lead_1");
    expect(row.customer_id).toBe("c1");
    expect(row.status).toBe("new");
    expect(row.source).toBe("My Website");
  });

  it("defaults optional fields to null", () => {
    const row = mapLead({ id: "lead_2" });
    expect(row.customer_id).toBeNull();
    expect(row.status).toBeNull();
    expect(row.source).toBeNull();
  });
});
