// The maintenance tools on the Trinity Jobs connector, for the people named in
// MCP_MAINTENANCE_USERS. Read-only: they list and explain, and never contact a
// customer, book a job or change Housecall Pro.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { localDateKey } from "@/lib/notifications/schedule";
import { findManufacturer, MANUFACTURERS } from "@/lib/equipment/catalog";
import { modelName } from "@/lib/equipment/classify";
import { assess, findUnits, intervalMonths, type Evidence, type Opportunity, type Unit } from "@/lib/equipment/units";
import type { MirrorResource } from "@/lib/mobile/mirrorFreshness";
import type { EquipmentHistory } from "./equipmentQueries";
import { saysDoNotContact, type FollowUpCustomer } from "./followUpQueries";
import { streetCore } from "./followUps";
import { customerName, formatAddress } from "./search";

export interface MaintenanceDeps {
  loadEquipmentHistory(): Promise<EquipmentHistory>;
  getFollowUpCustomers(ids: string[]): Promise<FollowUpCustomer[]>;
  mirrorSyncedAt(resources: MirrorResource[]): Promise<string | null>;
  now(): Date;
}

export const OPPORTUNITY_PAGE = 25;
const EVIDENCE_ROWS = 3;
const EXCERPT_MAX = 160;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export const MAINTENANCE_INSTRUCTIONS =
  " For Navien or other equipment that is due or overdue for maintenance, use list_maintenance_opportunities: it works per unit and only an installation or real maintenance counts, so prefer it over list_service_follow_ups (which counts any visit) whenever equipment or maintenance is mentioned. Use get_equipment_history to explain one customer's units. Always tell the user how many units need review and pass on any coverage warning. These are lists for a person to check: never suggest contacting a customer marked doNotContact, never say a customer has been contacted or booked, and never say a customer isn't on a service plan, because the records don't show it.";

const SERVICE_PLAN_NOTE = "Housecall Pro's API doesn't share service plans; check the customer's plan in Housecall Pro before calling.";

// What people write in job notes and descriptions that no list needs. When a
// number could be private it goes; model numbers and error codes stay.
const PLACE = "gate|door|garage|lock\\s?box|alarm|entry|key\\s?pad|access|buzzer|building|lobby|basement|front|back|side";
const DIGITS = "[#*]?[a-z]?\\d(?:[\\s,.#*-]{0,3}\\d)*[a-z]?\\b[#*]?";
const IS = "\\s*(?:is|was|:|=|-|#)?\\s*";
// "gate code 1234", "PIN 4455", "code to the gate is 12-34"; not "error code 003".
const CODE = new RegExp(
  `(?<!\\b(?:error|fault|err|trouble)\\s{0,2})\\b(?:(?:${PLACE})\\s*)?(?:codes?|pin|passcode|password|combo|combination)(?:\\s+(?:to|for|at|the|${PLACE})\\b){0,4}${IS}${DIGITS}`,
  "gi"
);
// "garage 4417", "lock box - 4 5 6 7". Three digits at least, so "door 2" stays.
const PLACE_NUMBER = new RegExp(`\\b(?:${PLACE})${IS}[#*]?\\d(?:[\\s,.#*-]{0,3}\\d){2,}\\b[#*]?`, "gi");

export function redact(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[\w.+-]{1,64}@[\w-]+\.[\w.]+/g, "[email removed]")
    .replace(/\b[\w.+-]{1,64} \(?at\)? [\w-]+ \(?dot\)? [a-z]{2,}\b/gi, "[email removed]")
    .replace(/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, "[phone removed]")
    .replace(/(?<![\w-])\d{3}[.-]\d{4}\b/g, "[phone removed]")
    .replace(CODE, "[access code removed]")
    .replace(PLACE_NUMBER, "[access code removed]")
    .replace(/\b(?:hidden\s+|spare\s+)?keys?\s+(?:is\s+|are\s+)?(?:under|in|inside|behind|on|above|at)\b[^.;,]{0,40}/gi, "[key location removed] ")
    .replace(/\$\s?\d[\d,.]*k?/gi, "[amount removed]")
    .replace(/\b(?:usd|balance|total|paid|owes?|owed|price|cost|charged?|deposit)\s*(?:of|is|was|:)?\s*\d[\d,.]*/gi, "[amount removed]")
    .replace(/(?<![\d,.])\d[\d,.]*\s?(?:dollars|bucks|usd)\b/gi, "[amount removed]")
    .replace(/(?<![\d,.])\d[\d,]*\.\d{2}\b(?![.\d])/g, "[amount removed]")
    .trim();
}

// The words around the equipment or the work, not the start of a long note.
export function excerpt(text: string): string {
  const clean = redact(text);
  if (clean.length <= EXCERPT_MAX) return clean;
  const at = Math.max(0, clean.search(/nav(?:ie|ei)n|\b(?:NPE|NPN|NHW|NCB|NFC|NFB|NHB)\b|descal|flush|maintenance|tune.?up/i));
  const start = Math.max(0, Math.min(at - 50, clean.length - EXCERPT_MAX));
  const cut = clean.slice(start, start + EXCERPT_MAX).trim();
  return `${start > 0 ? "…" : ""}${cut}${start + EXCERPT_MAX < clean.length ? "…" : ""}`;
}

const jobLink = (origin: string, id: string) => `${origin}/app/jobs/${encodeURIComponent(id)}`;

// The records that set the due date come first, then the newest.
function keyEvidence(u: Unit): Evidence[] {
  const sets = (e: Evidence) =>
    (e.event === "maintenance" && e.date === u.lastMaintenance) || (e.event === "installation" && e.date === u.installedOn) ? 1 : 0;
  return [...u.evidence].sort((a, b) => sets(b) - sets(a) || (b.date ?? "").localeCompare(a.date ?? ""));
}

// Job notes say it too, and one note covers the customer's every unit.
function jobsSayDoNotContact(h: EquipmentHistory): Set<string> {
  return new Set(
    h.jobs.filter((j) => j.customerId && saysDoNotContact(...j.segments.map((s) => s.text))).map((j) => j.customerId!)
  );
}

function unitRow(o: Opportunity, c: FollowUpCustomer | undefined, doNotContact: boolean, origin: string, evidenceLimit: number) {
  const u = o.unit;
  const callable = !doNotContact && o.action === "review_for_outreach" && o.state !== "not_due" && !u.retired;
  const bookings = [...u.bookings].sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999"));
  return {
    customerId: u.customerId,
    customer: c ? customerName(c) : null,
    company: c?.company?.trim() || null,
    // Only when the row is ready for a call.
    ...(callable && { phone: c?.phone ?? null }),
    location: formatAddress({ street: u.street, city: u.city }),
    unit: {
      manufacturer: u.ref.manufacturer,
      model: modelName(u.ref),
      type: u.ref.type,
      unitId: null, // serial numbers live in HCP's Property Profile, which its API doesn't share
    },
    installedOn: u.installedOn,
    lastQualifyingService: u.lastMaintenance,
    intervalMonths: intervalMonths(u),
    nextDue: o.nextDue,
    dueState: o.state,
    overdueDays: o.overdueDays,
    upcomingAppointments: bookings.map((b) => ({ ...b, link: jobLink(origin, b.jobId) })),
    recommendedAction: u.retired ? "none" : doNotContact ? "do_not_contact" : o.state === "not_due" && o.action === "review_for_outreach" ? "not_due_yet" : o.action,
    ...(doNotContact && { doNotContact: true }),
    reviewReasons: u.retired
      ? ["The records say this unit was removed."]
      : [...(doNotContact ? ["The records say not to contact this customer."] : []), ...o.reasons],
    evidence: keyEvidence(u)
      .slice(0, evidenceLimit)
      .map((e) => ({ jobId: e.jobId, date: e.date, event: e.event, source: e.source, text: excerpt(e.text), link: jobLink(origin, e.jobId) })),
  };
}

export function coverage(h: EquipmentHistory) {
  const notes: string[] = [];
  if (h.jobsMissingLineItems > 0) {
    notes.push(`${h.jobsMissingLineItems} of ${h.jobs.length} jobs have no line items synced yet, so some units or services may be missing.`);
  }
  if (h.jobsWithoutCustomer > 0) notes.push(`${h.jobsWithoutCustomer} jobs have no customer and were left out.`);
  return {
    complete: notes.length === 0,
    jobsChecked: h.jobs.length,
    jobsMissingLineItems: h.jobsMissingLineItems,
    earliestJob: h.earliestJob ? localDateKey(new Date(h.earliestJob)) : null,
    ...(notes.length > 0 && { note: notes.join(" ") }),
  };
}

export function registerMaintenanceTools(server: McpServer, deps: MaintenanceDeps, origin: string) {
  const ok = async (body: Record<string, unknown>) => {
    const dataAsOf = await deps.mirrorSyncedAt(["jobs", "invoices", "customers"]).catch(() => null);
    return { content: [{ type: "text" as const, text: JSON.stringify({ ...body, dataAsOf }, null, 2) }] };
  };
  // The real error goes to the server log only; it can hold customer rows.
  const fail = (tool: string, err: unknown) => {
    console.error(`[mcp-jobs] ${tool} failed: ${err instanceof Error ? err.message : String(err)}`);
    return {
      isError: true,
      content: [{ type: "text" as const, text: "Couldn't read the full job history just now, so no list was made. Try again in a minute." }],
    };
  };
  const unknownMaker = (name: string) =>
    ok({
      supported: false,
      note: `Only ${MANUFACTURERS.map((m) => m.name).join(", ")} equipment is tracked so far, not "${name}". search_jobs can still find jobs that mention it.`,
    });

  server.registerTool(
    "list_maintenance_opportunities",
    {
      title: "Maintenance opportunities",
      description: `Navien tankless water heaters and boilers that are overdue or coming due for maintenance, one row per unit, for Dave and Ella to review. The due date runs from the installation or the last real maintenance (descale, flush, tune-up, annual service); repairs and other visits don't reset it. By default it lists overdue units ready for a call; totals also count units already scheduled and units whose records need a person to check (include "needs_review" to see those). Customers marked do not contact (DNC) are left out and only counted. Each row has the customer, location, model, dates, any booking (reminder: true means only a note on the calendar to call the customer, not a booked visit; unconfirmed: true means a "Schedule ..." job that may be either, so the unit needs review), the evidence with links, and a recommended action. ${OPPORTUNITY_PAGE} at a time, most overdue first. Read-only: it contacts no one and books nothing.`,
      inputSchema: {
        manufacturer: z.string().trim().min(1).max(40).optional().describe("Defaults to Navien, the only one tracked so far."),
        equipment: z.enum(["any", "tankless", "boiler"]).optional().describe("'boiler' includes combi boilers. Defaults to any."),
        model: z.string().trim().min(1).max(30).optional().describe("Only models starting with this, e.g. 'NPE' or 'NPE-240'."),
        window: z.enum(["overdue", "due_soon", "both"]).optional().describe("Defaults to overdue. due_soon is due within dueWithinDays."),
        dueWithinDays: z.number().int().min(1).max(180).optional().describe("For due_soon and both. Defaults to 30."),
        noMaintenanceOnRecord: z
          .boolean()
          .optional()
          .describe("true: only units Trinity installed with no maintenance recorded since."),
        include: z
          .enum(["outreach", "needs_review", "scheduled", "all"])
          .optional()
          .describe("outreach (default): ready to call. needs_review: records unclear. scheduled: matching job already booked."),
        offset: z.number().int().min(0).max(10000).optional().describe("Skip this many rows, for the next page."),
      },
      annotations: READ_ONLY,
    },
    async (args) => {
      const maker = findManufacturer(args.manufacturer ?? "Navien");
      if (!maker) return unknownMaker(args.manufacturer!);
      const window = args.window ?? "overdue";
      const include = args.include ?? "outreach";
      const kind = args.equipment ?? "any";
      const skip = args.offset ?? 0;
      const wantedModel = args.model?.toUpperCase().replace(/[^A-Z0-9]/g, "");
      try {
        const now = deps.now();
        const history = await deps.loadEquipmentHistory();
        const matching = findUnits(history.jobs, now).filter((u) => {
          if (u.ref.manufacturer !== maker.name) return false;
          if (kind !== "any" && (u.ref.type === null || (u.ref.type === "tankless") !== (kind === "tankless"))) return false;
          if (wantedModel && !(modelName(u.ref) ?? "").replace(/[^A-Z0-9]/g, "").startsWith(wantedModel)) return false;
          return !args.noMaintenanceOnRecord || (u.installedOn !== null && u.lastMaintenance === null);
        });
        const inScope = matching.filter((u) => !u.retired).map((u) => assess(u, now, args.dueWithinDays ?? 30));
        // A unit with no date to count from fits no window. It is only ever a
        // record to check, or already booked, so it is kept in every window.
        const due = inScope.filter(
          (o) =>
            o.state === "unknown" ||
            (o.state === "overdue" && window !== "due_soon") ||
            (o.state === "due_soon" && window !== "overdue")
        );
        // Looked up for every due unit, not just this page: customers who must
        // not be contacted come out of the lists before they are counted.
        const ids = Array.from(new Set(due.map((o) => o.unit.customerId)));
        const customers = new Map((ids.length > 0 ? await deps.getFollowUpCustomers(ids) : []).map((c) => [c.id, c]));
        const noted = jobsSayDoNotContact(history);
        const blocked = (o: Opportunity) => noted.has(o.unit.customerId) || customers.get(o.unit.customerId)?.doNotContact === true;
        const of = (action: Opportunity["action"]) => due.filter((o) => o.action === action && !blocked(o));
        const lists = {
          outreach: of("review_for_outreach"),
          scheduled: of("already_scheduled"),
          needs_review: of("insufficient_evidence"),
          all: due,
        };
        const chosen = [...lists[include]].sort(
          (a, b) => (a.nextDue ?? "9999").localeCompare(b.nextDue ?? "9999") || a.unit.customerId.localeCompare(b.unit.customerId)
        );
        const page = chosen.slice(skip, skip + OPPORTUNITY_PAGE);
        const next = skip + page.length;
        return await ok({
          today: localDateKey(now),
          manufacturer: maker.name,
          window,
          include,
          totals: {
            unitsFound: inScope.length,
            reviewForOutreach: lists.outreach.length,
            alreadyScheduled: lists.scheduled.length,
            needsReview: lists.needs_review.length,
            doNotContact: due.filter(blocked).length, // only listed with include "all", never with a phone number
            removedUnits: matching.length - inScope.length, // on record as removed, so never listed
          },
          total: chosen.length,
          offset: skip,
          count: page.length,
          ...(next < chosen.length && { nextOffset: next }),
          coverage: coverage(history),
          servicePlans: SERVICE_PLAN_NOTE,
          opportunities: page.map((o) => unitRow(o, customers.get(o.unit.customerId), blocked(o), origin, EVIDENCE_ROWS)),
        });
      } catch (err) {
        return fail("list_maintenance_opportunities", err);
      }
    }
  );

  server.registerTool(
    "get_equipment_history",
    {
      title: "Equipment history",
      description:
        "One customer's Navien units and what the records say was done to each: installation, maintenance, repairs, removals, the due date and why, and anything unclear. Get the customerId from find_customer or list_maintenance_opportunities. Read-only.",
      inputSchema: {
        customerId: z.string().min(1).max(100).describe("The customer id."),
        address: z.string().trim().min(1).max(120).optional().describe("Only this street address, e.g. '12 Elm St'."),
        manufacturer: z.string().trim().min(1).max(40).optional().describe("Defaults to Navien."),
      },
      annotations: READ_ONLY,
    },
    async ({ customerId, address, manufacturer }) => {
      const maker = findManufacturer(manufacturer ?? "Navien");
      if (!maker) return unknownMaker(manufacturer!);
      try {
        const now = deps.now();
        const history = await deps.loadEquipmentHistory();
        const jobs = history.jobs.filter((j) => j.customerId === customerId);
        // "12 Elm St, Troy": the town isn't part of the street.
        const wanted = address ? streetCore(address.split(",")[0]) : null;
        const units = findUnits(jobs, now).filter(
          (u) => u.ref.manufacturer === maker.name && (!wanted || streetCore(u.street).startsWith(wanted))
        );
        const [c] = jobs.length > 0 ? await deps.getFollowUpCustomers([customerId]) : [];
        const blocked = c?.doNotContact === true || jobsSayDoNotContact({ ...history, jobs }).size > 0;
        return await ok({
          found: jobs.length > 0,
          customerId,
          jobsOnRecord: jobs.length,
          coverage: coverage(history),
          servicePlans: SERVICE_PLAN_NOTE,
          ...(units.length === 0 && {
            note:
              jobs.length === 0
                ? "No jobs for that customer id. Use find_customer to look it up."
                : `None of this customer's jobs${address ? " at that address" : ""} name ${maker.name} equipment.`,
          }),
          units: units.map((u) => unitRow(assess(u, now, 30), c, blocked, origin, 20)),
        });
      } catch (err) {
        return fail("get_equipment_history", err);
      }
    }
  );
}
