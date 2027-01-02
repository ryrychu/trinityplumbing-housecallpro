// The MCP server for the ChatGPT jobs & customers connector: read-only lookups
// over Trinity's Supabase copy of HouseCall Pro. Every tool wraps an existing
// query function; nothing here queries the database itself.
// Spec: docs/superpowers/specs/2026-11-17-chatgpt-jobs-connector-design.md
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CustomerDetail } from "@/lib/mobile/customers";
import type { JobDetail } from "@/lib/mobile/jobDetail";
import type { EstimateHit, InvoiceHit } from "@/lib/mobile/money";
import type { MirrorResource } from "@/lib/mobile/mirrorFreshness";
import type { DashboardSnapshot, TodayScheduleRow } from "@/lib/dashboard/queries";
import { localDateKey } from "@/lib/notifications/schedule";
import { dayLabelFromKey, timeLabel } from "@/lib/slack/format";
import { formatMoney } from "@/lib/mcp/pricebook";
import { scheduleStatus } from "@/lib/dashboard/queries";
import {
  JOB_MATCH_LIMIT,
  customerName,
  formatAddress,
  itemLabel,
  matchCustomer,
  matchJob,
  rankCustomers,
  rankJobs,
  searchNote,
  searchTerms,
  splitByMatch,
  termsMatched,
  type CustomerCandidate,
  type CustomerMatch,
  type JobCandidate,
  type JobMatchOn,
  type Match,
} from "./search";
import type { Candidates } from "./searchQueries";
import type { TrafficLookup } from "@/lib/analytics/monthly";
import { findLapsedLocations, monthsBefore, wholeMonthsBetween, type VisitJob } from "./followUps";
import type { FollowUpCustomer } from "./followUpQueries";
import type { EquipmentHistory } from "./equipmentQueries";
import type { JobRecord } from "./jobRecordQueries";
import { MAINTENANCE_INSTRUCTIONS, registerMaintenanceTools } from "./maintenanceTools";

export interface ScheduleDay {
  dateKey: string;
  rows: TodayScheduleRow[];
}

export type Revenue = Pick<DashboardSnapshot, "revenueBookedThisWeekCents" | "revenueScheduledNextWeekCents">;

// Injected so tests can stub every lookup without touching Supabase.
export interface JobsDeps {
  findCustomerCandidates(terms: string[], phoneDigits: string | null): Promise<Candidates<CustomerCandidate>>;
  findJobCandidates(terms: string[]): Promise<Candidates<JobCandidate>>;
  getCustomerDetail(id: string): Promise<CustomerDetail | null>;
  getJobDetail(id: string): Promise<JobDetail | null>;
  getJobRecords(jobIds: string[]): Promise<Map<string, JobRecord>>;
  getScheduleDays(anchor: Date, days: number): Promise<ScheduleDay[]>;
  listOpenEstimates(): Promise<EstimateHit[]>;
  listUnpaidInvoices(): Promise<InvoiceHit[]>;
  getRevenue(): Promise<Revenue>;
  mirrorSyncedAt(resources: MirrorResource[]): Promise<string | null>;
  getSiteTraffic(opts: { unit: "month" | "week"; ago: number; site?: string }): Promise<TrafficLookup>;
  listVisitHistory(): Promise<VisitJob[]>;
  getFollowUpCustomers(ids: string[]): Promise<FollowUpCustomer[]>;
  loadEquipmentHistory(): Promise<EquipmentHistory>;
  now(): Date;
}

export const CUSTOMER_MATCH_LIMIT = 25;
export const FOLLOW_UP_LIMIT = 50;
const FOLLOW_UP_DEFAULT_MONTHS = 12;
const FOLLOW_UP_DESCRIPTION_MAX = 200;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const SOURCE_NOTE =
  "Data comes from Trinity's copy of HouseCall Pro, updated about every 15 minutes; dataAsOf is when it was last synced. Read-only.";

// Sent to ChatGPT when it connects. MCP can't make ChatGPT ask the user
// anything; this, the tool descriptions and each result's note are how the
// connector gets it to check partial matches before answering.
export const SERVER_INSTRUCTIONS =
  "Trinity Jobs searches Trinity Plumbing's copy of HouseCall Pro. People ask in plain language by business name or street (\"the jobs at Planet Fitness on Aviation Rd\"), and customers are often filed under an owner or company name instead. Use search_jobs for questions about work at a place, and find_customer for questions about a customer. search_jobs also searches every job's line items, invoice line items, tags and notes, so use it for equipment, brands, parts and model numbers (\"which customers have a Navien NPE-240A\") and for anything written on past jobs. For \"how many\", answer with total, never with partialMatches, and set completedOnly when they ask about work that was done (total otherwise includes canceled and scheduled jobs). Put years and dates in dateFrom and dateTo, not in query. For what was installed or done at a place, find the job or customer, then read lineItems from get_job or get_customer_history. When a result has unmatchedTerms, tell the user which words didn't match, show what did match, and ask them to confirm before answering. When nothing matches, ask for a street, town, customer name or rough date. Never invent jobs or customers that aren't in a result. To find customers who are due or overdue for service, missed follow-ups, or who to call to set up recurring maintenance, use list_service_follow_ups (12 months by default; pass months when the user gives another span). For website visitors, where they came from, and calls or bookings from Trinity's marketing sites, use get_site_traffic.";

const TRAFFIC_NOTE =
  "unit says whether period and previousPeriod are calendar months or Mon–Sun weeks, Eastern time. current is the period asked about and previous the one before it. visitors are Google Analytics active users and visits are sessions, per site. changePct compares with previousPeriod and is null when previousPeriod was zero. topSources are GA's default channel groups (label is the plain-English name). phoneClicks, bookingClicks, formRequests and emailClicks count the sites' phone_click, booking_click, generate_lead and email_click events. totals add the sites that loaded, so someone who visited two sites counts on each. A site with status unavailable couldn't be read from Google; say so instead of guessing its numbers.";

// A plain pattern, so ChatGPT can read the schema.
const DATE_KEY = z.string().regex(/^20\d{2}-\d{2}-\d{2}$/);

type ToolResult = { isError?: boolean; content: { type: "text"; text: string }[] };

function dateOf(iso: string | null): string | null {
  return iso ? localDateKey(new Date(iso)) : null;
}

// Every successful result carries the age of the data it came from.
async function ok(deps: JobsDeps, resources: MirrorResource[], body: Record<string, unknown>): Promise<ToolResult> {
  const dataAsOf = await deps.mirrorSyncedAt(resources).catch(() => null);
  return { content: [{ type: "text", text: JSON.stringify({ ...body, dataAsOf }, null, 2) }] };
}

// A fixed message for ChatGPT; the real error goes to the server log only. The
// query layer's error text can include customer rows, so it never leaves here.
function fail(tool: string, message: string, err: unknown): ToolResult {
  console.error(`[mcp-jobs] ${tool} failed: ${err instanceof Error ? err.message : String(err)}`);
  return { isError: true, content: [{ type: "text", text: message }] };
}

const LINE_ITEMS_UNREADABLE =
  "Line items couldn't be read just now, so lineItems is null. Say so; don't say there are none.";
const LINE_ITEMS_NOT_STORED =
  "Line items for at least one job (lineItems null) haven't been copied from HouseCall Pro yet. Say so; don't say there are none.";

// The job or customer is still worth showing without its line items.
async function jobRecords(deps: JobsDeps, tool: string, ids: string[]): Promise<Map<string, JobRecord> | null> {
  try {
    return await deps.getJobRecords(ids);
  } catch (err) {
    console.error(`[mcp-jobs] ${tool} line items failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

// null, not an empty list, when what was on the job isn't known.
const knownItems = (r: JobRecord | undefined) => (r && (r.lineItemsStored || r.lineItems.length > 0) ? r.lineItems : null);

function lineItemsNote(records: Map<string, JobRecord> | null, ids: string[]): string | undefined {
  if (!records) return LINE_ITEMS_UNREADABLE;
  return ids.some((id) => knownItems(records.get(id)) === null) ? LINE_ITEMS_NOT_STORED : undefined;
}

function scheduleJob(r: TodayScheduleRow) {
  return {
    id: r.id,
    time: timeLabel(r.scheduledStart),
    scheduledStart: r.scheduledStart,
    customer: r.customerName,
    phone: r.customerPhone,
    address: r.address,
    service: r.service,
    technician: r.technicianName,
    status: r.status,
    zone: r.zone,
  };
}

function customerResult(c: CustomerCandidate, m: CustomerMatch) {
  return {
    id: c.id,
    name: customerName(c),
    company: c.company?.trim() || null,
    phone: c.phone,
    address: c.addresses[0] ? formatAddress(c.addresses[0]) : null,
    addressCount: c.addresses.length,
    matchedAddresses: m.matchedAddresses,
    matched: m.matched,
  };
}

const oneLine = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

function followUpNote(months: number, service: string | null, total: number, offset: number, count: number): string {
  const rule = `Each row is a customer location whose most recent visit was more than ${months} months ago, with no visit since and nothing booked. A visit is any job (install, repair, maintenance, service call) that was completed, or whose scheduled date has passed; a job scheduled ahead or waiting to be scheduled counts as booked. Canceled jobs don't count, and estimates aren't jobs.`;
  if (total === 0) {
    return `No customer locations have gone ${months} months without a job${service ? ` where the last job mentions "${service}"` : ""}. ${rule}`;
  }
  const parts = [rule, "Before calling, a quick get_customer_history check catches a customer served under another record."];
  if (count === 0) {
    parts.push(`There are only ${total}; offset ${offset} is past the end. Use offset 0 to start over.`);
  } else if (total > FOLLOW_UP_LIMIT || offset > 0) {
    const next = offset + count;
    parts.push(
      `Showing ${offset + 1}-${next} of ${total}, most recent first.` +
        (next < total ? ` Call again with offset ${next} for the next ones.` : "")
    );
  }
  return parts.join(" ");
}

function jobResult(j: JobCandidate, matched: Match<JobMatchOn>[]) {
  return {
    id: j.id,
    date: dateOf(j.scheduledStart),
    time: j.scheduledStart ? timeLabel(j.scheduledStart) : null,
    status: scheduleStatus({ work_status: j.workStatus, raw: { work_timestamps: { on_my_way_at: j.onMyWayAt } } }),
    service: j.jobType?.trim() || j.description?.split("\n")[0]?.trim() || null,
    address: formatAddress({ street: j.street, city: j.city }),
    customer: j.customer?.name ?? null,
    company: j.customer?.company ?? null,
    customerId: j.customerId,
    amount: formatMoney(j.amountCents),
    amountCents: j.amountCents,
    matched,
  };
}

export interface JobsServerOptions {
  // True only for a caller named in MCP_MAINTENANCE_USERS. Everyone else's
  // server never has the maintenance tools: not listed, and not callable.
  maintenance?: boolean;
  /** This deployment's public address, for links to job pages. */
  origin?: string;
}

export function createJobsMcpServer(deps: JobsDeps, opts: JobsServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: "trinity-jobs", version: "1.0.0" },
    { instructions: opts.maintenance ? SERVER_INSTRUCTIONS + MAINTENANCE_INSTRUCTIONS : SERVER_INSTRUCTIONS }
  );
  if (opts.maintenance) registerMaintenanceTools(server, deps, opts.origin ?? "");

  server.registerTool(
    "find_customer",
    {
      title: "Find customer",
      description: `Find customers by name, company, any saved address, town, tag, note or phone number. Pass the user's words as they said them. Each customer lists which words matched, which saved addresses matched, and the id that get_customer_history needs. Returns up to ${CUSTOMER_MATCH_LIMIT}. ${SOURCE_NOTE}`,
      inputSchema: {
        query: z
          .string()
          .min(1)
          .max(200)
          .describe("The user's words, e.g. 'Smith', 'planet fitness on aviation rd' or '518 555 0142'."),
      },
      annotations: READ_ONLY,
    },
    async ({ query }) => {
      const words = searchTerms(query);
      // The phone number counts as one more search word when reporting.
      const terms = words.phoneDigits ? [...words.terms, words.phoneDigits] : words.terms;
      if (terms.length === 0) {
        return ok(deps, ["customers"], {
          query,
          terms,
          matchedTerms: [],
          unmatchedTerms: [],
          count: 0,
          truncated: false,
          customers: [],
          note: searchNote("customers", [], [], [], 0, null, false),
        });
      }
      try {
        const { candidates, capped } = await deps.findCustomerCandidates(words.terms, words.phoneDigits);
        const ranked = rankCustomers(
          candidates
            .map((customer) => ({ customer, ...matchCustomer(customer, words.terms, words.phoneDigits) }))
            .filter((r) => r.matched.length > 0)
        );
        const shown = ranked.slice(0, CUSTOMER_MATCH_LIMIT);
        const truncated = ranked.length > CUSTOMER_MATCH_LIMIT || capped;
        const { matchedTerms, unmatchedTerms } = termsMatched(terms, ranked.map((r) => r.matched));
        const note = searchNote(
          "customers",
          terms,
          matchedTerms,
          unmatchedTerms,
          shown.length,
          ranked.length > CUSTOMER_MATCH_LIMIT ? CUSTOMER_MATCH_LIMIT : null,
          capped
        );
        return await ok(deps, ["customers"], {
          query,
          terms,
          matchedTerms,
          unmatchedTerms,
          count: shown.length,
          truncated,
          customers: shown.map((r) => customerResult(r.customer, r)),
          ...(note && { note }),
        });
      } catch (err) {
        return fail("find_customer", "Couldn't search customers just now. Try again in a minute.", err);
      }
    }
  );

  server.registerTool(
    "get_customer_history",
    {
      title: "Customer history",
      description: `One customer's contact details, lifetime spend and every job Trinity has done or scheduled for them, each with its address and line items (what was installed or done, shortened; get_job has them in full). Get the id from find_customer. ${SOURCE_NOTE}`,
      inputSchema: {
        customerId: z.string().min(1).max(100).describe("The customer id from find_customer."),
      },
      annotations: READ_ONLY,
    },
    async ({ customerId }) => {
      try {
        const c = await deps.getCustomerDetail(customerId);
        if (!c) {
          return await ok(deps, ["customers"], {
            found: false,
            customerId,
            note: "No customer with that id. Use find_customer to look up the id.",
          });
        }
        const ids = c.jobs.map((j) => j.id);
        const records = await jobRecords(deps, "get_customer_history", ids);
        const note = lineItemsNote(records, ids);
        return await ok(deps, ["customers", "jobs"], {
          found: true,
          customer: { id: c.id, name: c.name, company: c.company, phone: c.phone, email: c.email, address: c.address },
          lifetime: formatMoney(c.lifetimeCents),
          lifetimeCents: c.lifetimeCents,
          jobCount: c.jobs.length,
          jobs: c.jobs.map((j) => ({
            id: j.id,
            date: dateOf(j.scheduledStart),
            scheduledStart: j.scheduledStart,
            address: formatAddress(records?.get(j.id) ?? { street: null, city: null }),
            service: j.service,
            status: j.status,
            amount: formatMoney(j.amountCents),
            amountCents: j.amountCents,
            lineItems:
              knownItems(records?.get(j.id))?.map(
                (it) => `${it.quantity !== null && it.quantity !== 1 ? `${it.quantity} x ` : ""}${itemLabel(it)}`
              ) ?? null,
          })),
          ...(note && { note }),
        });
      } catch (err) {
        return fail("get_customer_history", "Couldn't read that customer's history just now. Try again in a minute.", err);
      }
    }
  );

  server.registerTool(
    "get_job",
    {
      title: "Job details",
      description: `One job in full: customer, address, technician, date and time (Eastern), service, status, amount, invoice, line items (what was installed or done; source says whether each came from the job or only from its invoice) and the notes written on it. Job ids come from get_customer_history or get_schedule. ${SOURCE_NOTE}`,
      inputSchema: {
        jobId: z.string().min(1).max(100).describe("The job id from get_customer_history or get_schedule."),
      },
      annotations: READ_ONLY,
    },
    async ({ jobId }) => {
      try {
        const j = await deps.getJobDetail(jobId);
        if (!j) {
          return await ok(deps, ["jobs"], {
            found: false,
            jobId,
            note: "No job with that id. Job ids come from get_customer_history or get_schedule.",
          });
        }
        const records = await jobRecords(deps, "get_job", [jobId]);
        const note = lineItemsNote(records, [jobId]);
        return await ok(deps, ["jobs", "invoices"], {
          found: true,
          job: {
            id: j.id,
            customerId: j.customerId,
            customerName: j.customerName,
            customerPhone: j.customerPhone,
            address: j.address,
            technician: j.technicianName,
            service: j.service,
            status: j.status,
            date: dateOf(j.scheduledStart),
            time: j.scheduledStart ? timeLabel(j.scheduledStart) : null,
            scheduledStart: j.scheduledStart,
            scheduledEnd: j.scheduledEnd,
            amount: formatMoney(j.amountCents),
            amountCents: j.amountCents,
            invoice: j.invoice
              ? {
                  id: j.invoice.id,
                  status: j.invoice.status,
                  amount: formatMoney(j.invoice.amountCents),
                  amountCents: j.invoice.amountCents,
                }
              : null,
            lineItems:
              knownItems(records?.get(jobId))?.map((it) => ({
                name: it.name,
                description: it.description,
                kind: it.kind,
                quantity: it.quantity,
                amount: formatMoney(it.amountCents),
                amountCents: it.amountCents,
                source: it.source,
              })) ?? null,
            notes: j.notes,
          },
          ...(note && { note }),
        });
      } catch (err) {
        return fail("get_job", "Couldn't read that job just now. Try again in a minute.", err);
      }
    }
  );

  server.registerTool(
    "get_schedule",
    {
      title: "Schedule",
      description: `Trinity's jobs day by day (Eastern time), the same schedule as the dashboard and /trinity week. Canceled jobs are left out. Optionally only one technician's jobs. ${SOURCE_NOTE}`,
      inputSchema: {
        startDate: z
          .string()
          .regex(/^20\d{2}-\d{2}-\d{2}$/)
          .optional()
          .describe("First day, as YYYY-MM-DD in Eastern time, 2000-2099. Defaults to today."),
        days: z.number().int().min(1).max(14).optional().describe("How many days, 1 to 14. Defaults to 7."),
        technician: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .optional()
          .describe("Only jobs whose technician name contains this text, e.g. 'Dan'."),
      },
      annotations: READ_ONLY,
    },
    async ({ startDate, days, technician }) => {
      // 16:00 UTC is midday Eastern under either offset, so the anchor always
      // falls inside the requested day (the same trick as /trinity in
      // src/lib/slack/commands.ts). Round-tripping through localDateKey also
      // catches dates like 2026-02-30 that the regex lets through.
      let anchor = deps.now();
      if (startDate) {
        anchor = new Date(`${startDate}T16:00:00Z`);
        if (Number.isNaN(anchor.getTime()) || localDateKey(anchor) !== startDate) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: `"${startDate}" isn't a real date. Use YYYY-MM-DD, e.g. 2026-11-17.` }],
          };
        }
      }
      const dayCount = days ?? 7;
      const needle = technician?.trim().toLowerCase();

      try {
        const schedule = (await deps.getScheduleDays(anchor, dayCount)).map((d) => {
          const rows = needle
            ? d.rows.filter((r) => (r.technicianName ?? "").toLowerCase().includes(needle))
            : d.rows;
          return { date: d.dateKey, label: dayLabelFromKey(d.dateKey), jobCount: rows.length, jobs: rows.map(scheduleJob) };
        });
        return await ok(deps, ["jobs", "customers"], {
          startDate: schedule[0]?.date ?? startDate ?? localDateKey(anchor),
          days: dayCount,
          technician: technician ?? null,
          totalJobs: schedule.reduce((n, d) => n + d.jobCount, 0),
          schedule,
        });
      } catch (err) {
        return fail("get_schedule", "Couldn't read the schedule just now. Try again in a minute.", err);
      }
    }
  );

  server.registerTool(
    "get_money_summary",
    {
      title: "Money summary",
      description: `Open estimates, unpaid and overdue invoices (most overdue first), and revenue booked this week and scheduled next week. Totals leave out items with no amount; missingAmountCount says how many. ${SOURCE_NOTE}`,
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const [estimates, invoices, revenue] = await Promise.all([
          deps.listOpenEstimates(),
          deps.listUnpaidInvoices(),
          deps.getRevenue(),
        ]);
        const sum = (rows: { amountCents: number | null }[]) => rows.reduce((t, r) => t + (r.amountCents ?? 0), 0);
        const missing = (rows: { amountCents: number | null }[]) => rows.filter((r) => r.amountCents === null).length;
        const estimatesCents = sum(estimates);
        const invoicesCents = sum(invoices);
        return await ok(deps, ["estimates", "invoices", "jobs"], {
          openEstimates: {
            count: estimates.length,
            total: formatMoney(estimatesCents),
            totalCents: estimatesCents,
            missingAmountCount: missing(estimates),
            items: estimates.map((e) => ({ ...e, amount: formatMoney(e.amountCents) })),
          },
          unpaidInvoices: {
            count: invoices.length,
            overdueCount: invoices.filter((i) => i.overdueDays !== null).length,
            total: formatMoney(invoicesCents),
            totalCents: invoicesCents,
            missingAmountCount: missing(invoices),
            items: invoices.map((i) => ({ ...i, amount: formatMoney(i.amountCents) })),
          },
          revenueBookedThisWeek: formatMoney(revenue.revenueBookedThisWeekCents),
          revenueBookedThisWeekCents: revenue.revenueBookedThisWeekCents,
          revenueScheduledNextWeek: formatMoney(revenue.revenueScheduledNextWeekCents),
          revenueScheduledNextWeekCents: revenue.revenueScheduledNextWeekCents,
        });
      } catch (err) {
        return fail("get_money_summary", "Couldn't read estimates and invoices just now. Try again in a minute.", err);
      }
    }
  );

  server.registerTool(
    "search_jobs",
    {
      title: "Search jobs",
      description: `Find jobs, past or scheduled, by place, business, kind of work, equipment, brand, part or model number. Searches the job's street, town, description, job type, tags, notes and line items, the line items on its invoices, and the customer's name, company or tag. Pass the user's words as they said them; a model number like NPE-240A is searched as its parts (npe, 240a). Each job lists which words matched it and where (e.g. "job line item", "invoice line item", "job note", "job tag"), with the text that matched. Canceled jobs are included and marked Canceled. Returns ${JOB_MATCH_LIMIT} at a time, newest first: nextOffset is the offset for the next page. total is how many jobs match every word that was found (words found nowhere are in unmatchedTerms), so use it for "how many". Jobs matching only some of the words are counted in partialMatches and left out, unless includePartial is true or no job matches them all; then total is 0 and the closest jobs are listed. ${SOURCE_NOTE}`,
      inputSchema: {
        query: z
          .string()
          .min(1)
          .max(200)
          .describe("The user's words, e.g. 'planet fitness on aviation rd' or 'water heater in Troy'."),
        dateFrom: DATE_KEY.optional().describe("Only jobs scheduled on or after this day, YYYY-MM-DD Eastern. Use this for a year or month instead of putting it in query."),
        dateTo: DATE_KEY.optional().describe("Only jobs scheduled on or before this day, YYYY-MM-DD Eastern."),
        completedOnly: z.boolean().optional().describe("true: only completed jobs. Use it for questions about work that was done."),
        includePartial: z.boolean().optional().describe("true: also list jobs that match only some of the words, after the full matches."),
        offset: z.number().int().min(0).max(10000).optional().describe("Skip this many jobs, for the next page. Defaults to 0."),
      },
      annotations: READ_ONLY,
    },
    async ({ query, dateFrom, dateTo, completedOnly, includePartial, offset }) => {
      // Jobs have no phone field, so a phone number in the question is ignored here.
      const { terms } = searchTerms(query);
      if (terms.length === 0) {
        return ok(deps, ["jobs", "customers"], {
          query,
          terms,
          matchedTerms: [],
          unmatchedTerms: [],
          count: 0,
          truncated: false,
          jobs: [],
          note: searchNote("jobs", [], [], [], 0, null, false),
        });
      }
      try {
        const { candidates, capped } = await deps.findJobCandidates(terms);
        const ranked = rankJobs(
          candidates
            .filter((job) => {
              if (completedOnly && !(job.workStatus ?? "").toLowerCase().startsWith("complete")) return false;
              if (!dateFrom && !dateTo) return true;
              const day = dateOf(job.scheduledStart);
              return day !== null && (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo);
            })
            .map((job) => ({ job, matched: matchJob(job, terms) }))
            .filter((r) => r.matched.length > 0)
        );
        const { matchedTerms, unmatchedTerms } = termsMatched(terms, ranked.map((r) => r.matched));
        const { full, partial } = splitByMatch(ranked, matchedTerms);
        const noFullMatch = full.length === 0 && partial.length > 0;
        const listed = includePartial || noFullMatch ? [...full, ...partial] : full;
        const skip = offset ?? 0;
        const shown = listed.slice(skip, skip + JOB_MATCH_LIMIT);
        const next = skip + shown.length;
        const more = next < listed.length;
        const truncated = more || capped;
        const note = searchNote(
          "jobs",
          terms,
          matchedTerms,
          unmatchedTerms,
          ranked.length,
          more && skip === 0 ? JOB_MATCH_LIMIT : null,
          capped,
          noFullMatch
        );
        return await ok(deps, ["jobs", "customers"], {
          query,
          terms,
          matchedTerms,
          unmatchedTerms,
          total: full.length,
          partialMatches: partial.length,
          offset: skip,
          count: shown.length,
          truncated,
          ...(more && { nextOffset: next }),
          jobs: shown.map((r) => jobResult(r.job, r.matched)),
          ...(note && { note }),
        });
      } catch (err) {
        return fail("search_jobs", "Couldn't search jobs just now. Try again in a minute.", err);
      }
    }
  );

  server.registerTool(
    "list_service_follow_ups",
    {
      title: "Service follow-ups",
      description: `Customers Trinity hasn't been back to: every customer location whose last visit (a completed install, repair, maintenance or service call job, or one whose scheduled date has passed; canceled jobs don't count) was more than ${FOLLOW_UP_DEFAULT_MONTHS} months ago, or the number of months asked for, with no visit since and nothing booked or waiting to be scheduled. Customers marked do not contact (DNC) are left out; doNotContactLeftOut counts those locations. Use it to find missed service and maintenance, so someone can call and book them, or set up recurring appointments. Each row has the customer's name, phone, the address, and the last job's date, type, description and status. Most recently lapsed first, ${FOLLOW_UP_LIMIT} at a time: total says how many there are, and nextOffset is the offset for the next ${FOLLOW_UP_LIMIT}. ${SOURCE_NOTE}`,
      inputSchema: {
        months: z
          .number()
          .int()
          .min(1)
          .max(60)
          .optional()
          .describe(`Months with no visit, 1 to 60. Defaults to ${FOLLOW_UP_DEFAULT_MONTHS}.`),
        service: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .optional()
          .describe("Only locations whose last job's type or description contains this text, e.g. 'boiler' or 'water heater'."),
        offset: z
          .number()
          .int()
          .min(0)
          .max(10000)
          .optional()
          .describe("Skip this many rows, for the next page. Defaults to 0."),
      },
      annotations: READ_ONLY,
    },
    async ({ months, service, offset }) => {
      const span = months ?? FOLLOW_UP_DEFAULT_MONTHS;
      const skip = offset ?? 0;
      const now = deps.now();
      try {
        const history = await deps.listVisitHistory();
        const found = findLapsedLocations(history, now, span, service);
        // Looked up for every row, not just this page, so customers who must
        // not be contacted are out before anything is counted or paged.
        const ids = Array.from(new Set(found.map((l) => l.customerId)));
        const customers = new Map(
          (ids.length > 0 ? await deps.getFollowUpCustomers(ids) : []).map((c) => [c.id, c])
        );
        const noted = new Set(history.filter((j) => j.doNotContact).map((j) => j.customerId));
        const lapsed = found.filter((l) => !noted.has(l.customerId) && !customers.get(l.customerId)?.doNotContact);
        const page = lapsed.slice(skip, skip + FOLLOW_UP_LIMIT);
        const next = skip + page.length;
        return await ok(deps, ["jobs", "customers"], {
          months: span,
          cutoffDate: localDateKey(monthsBefore(now, span)),
          service: service ?? null,
          total: lapsed.length,
          doNotContactLeftOut: found.length - lapsed.length,
          offset: skip,
          count: page.length,
          truncated: next < lapsed.length,
          ...(next < lapsed.length && { nextOffset: next }),
          followUps: page.map((l) => {
            const c = customers.get(l.customerId);
            const j = l.lastJob;
            const description = oneLine(j.description);
            return {
              customerId: l.customerId,
              customer: c ? customerName(c) : null,
              company: c?.company?.trim() || null,
              phone: c?.phone ?? null,
              address: formatAddress({ street: l.street, city: l.city }),
              lastJob: {
                id: j.id,
                date: dateOf(l.lastVisit),
                service: j.jobType?.trim() || j.description?.split("\n")[0]?.trim() || null,
                description: description
                  ? description.length > FOLLOW_UP_DESCRIPTION_MAX
                    ? `${description.slice(0, FOLLOW_UP_DESCRIPTION_MAX - 1).trimEnd()}…`
                    : description
                  : null,
                status: scheduleStatus({ work_status: j.workStatus, raw: { work_timestamps: { on_my_way_at: null } } }),
              },
              monthsSinceLastJob: wholeMonthsBetween(new Date(l.lastVisit), now),
              jobsAtAddress: l.jobCount,
            };
          }),
          note: followUpNote(span, service ?? null, lapsed.length, skip, page.length),
        });
      } catch (err) {
        return fail("list_service_follow_ups", "Couldn't build the follow-up list just now. Try again in a minute.", err);
      }
    }
  );

  server.registerTool(
    "get_site_traffic",
    {
      title: "Website traffic",
      description:
        "Traffic for Trinity's marketing websites, from Google Analytics, by calendar month (the default) or Mon–Sun week: visitors and visits on each site with the change from the period before, the top 3 places visitors came from, and phone, booking, form and email clicks, with totals across all sites. Sites are listed busiest first. Eastern time. Read-only; not from HouseCall Pro.",
      inputSchema: {
        period: z
          .enum(["month", "week"])
          .optional()
          .describe("'month' (the default) for calendar months, the way the Slack report runs; 'week' for Mon–Sun weeks."),
        periods_ago: z
          .number()
          .int()
          .min(0)
          .max(12)
          .optional()
          .describe("0 (the default) is the last full month (or week), 1 the one before that, up to 12."),
        site: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("Only sites whose name contains this text, e.g. 'Albany Rooter' or 'rooter'. Leave out for every site."),
      },
      annotations: READ_ONLY,
    },
    async ({ period, periods_ago, site }) => {
      try {
        const result = await deps.getSiteTraffic({ unit: period ?? "month", ago: periods_ago ?? 0, site });
        let body: Record<string, unknown>;
        if (result.status === "not_configured") {
          body = {
            configured: false,
            message: `Website analytics isn't set up yet, so there are no traffic numbers to show. Tell the user it's waiting on Google Analytics access being added to the ops app (${result.missing}).`,
          };
        } else if (result.status === "no_match") {
          body = {
            configured: true,
            site: result.site,
            sites: result.sites,
            note: `No site name contains "${result.site}". Ask the user which of these sites they mean.`,
          };
        } else {
          body = { configured: true, periodsAgo: periods_ago ?? 0, ...result.report, note: TRAFFIC_NOTE };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] };
      } catch (err) {
        return fail(
          "get_site_traffic",
          "Couldn't get the website numbers from Google Analytics just now. Try again in a few minutes.",
          err
        );
      }
    }
  );

  return server;
}
