// The service follow-up rule behind list_service_follow_ups. Pure: no I/O.
//
// Dave, 2026-12-13: "I want to find all the ones that I missed ... I missed
// service appointments for ... all the ones that we missed I want to have Ella
// reach out to and get scheduled and make reoccurring appointments."
//
// Rule (decided with the owner): any install, repair or maintenance job with
// no visit in the N months after it (12 by default). HCP has no install /
// repair / maintenance label, and every job Trinity does is one of those, so
// any job that wasn't canceled counts. Estimates are a separate resource and
// never count. Each job that wasn't canceled is one of:
//
//   - a visit: completed (dated by its scheduled start, else when it was
//     completed, else created), or not completed but with a scheduled start
//     that has passed (dated by that start);
//   - booked: not completed and either scheduled in the future or not
//     scheduled at all ("needs scheduling"). Someone is already on it.
//
// Worked per location, so a property manager's lapsed site isn't hidden by
// work at another of its sites. A location is listed when its latest visit is
// older than the window and nothing there is booked. It is left out when:
//   - it had a visit inside the window, or has a booked job;
//   - the same customer has a visit inside the window, or a booked job, at the
//     same street number and street name, whatever the city or unit says
//     (HCP addresses for one place are not always spelled the same);
//   - the same customer has a visit inside the window, or a booked job, with
//     no address at all: it can't be placed, so it counts for every location.
// A customer whose jobs have no address at all is listed as one row.
//
// Customers marked do not contact ("DNC") are dropped by the tool itself,
// because the mark is on the customer record, which this file never sees.
import { isCanceledJob } from "@/lib/dashboard/queries";

export interface VisitJob {
  id: string;
  customerId: string | null;
  scheduledStart: string | null;
  completedAt: string | null;
  createdAt: string | null;
  workStatus: string | null;
  street: string | null;
  city: string | null;
  description: string | null;
  jobType: string | null;
  doNotContact?: boolean; // a note or description on the job says so
}

export interface LapsedLocation {
  customerId: string;
  street: string | null;
  city: string | null;
  lastJob: VisitJob;
  lastVisit: string; // the date that placed lastJob
  jobCount: number; // jobs (not canceled) at this location
}

// Same list as search.ts's street suffixes, so "Aviation Rd" and "Aviation
// Road" are one location.
const STREET_SUFFIXES = new Set([
  "rd", "road", "st", "street", "ave", "av", "avenue", "dr", "drive", "ln", "lane", "blvd", "boulevard",
  "ct", "court", "pl", "way", "hwy", "highway", "rte", "route", "pkwy", "parkway", "tpke", "turnpike",
  "ext", "extension", "cir", "circle", "ter", "terrace",
]);

// Words that start the unit part of a street line ("12 Elm St Apt 3").
const UNIT_MARKERS = new Set(["apt", "apartment", "unit", "ste", "suite", "fl", "floor", "rm", "room", "bldg", "building", "lot"]);

const words = (s: string | null): string[] => (s ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? [];

// Drops only the trailing street type ("Rd", "Road"), and only when a street
// name is left: "12 Court St" is "12 court" and "12 Circle Dr" is
// "12 circle", two different places, and "12 Court" stays "12 court".
function streetWords(street: string | null, cutAtUnit: boolean): string[] {
  let w = words(street);
  if (cutAtUnit) {
    const unit = w.findIndex((x, i) => i > 0 && UNIT_MARKERS.has(x));
    if (unit > 0) w = w.slice(0, unit);
  }
  const rest = w.slice(0, -1);
  if (w.length > 1 && STREET_SUFFIXES.has(w[w.length - 1]) && rest.some((x) => /[a-z]/.test(x))) return rest;
  return w;
}

// "" when the job has no street: see the module comment for how those count.
export function locationKey(street: string | null, city: string | null): string {
  const s = streetWords(street, false);
  if (s.length === 0) return "";
  return `${s.join(" ")}|${words(city).join(" ")}`;
}

// Street number and street name only: no street type, unit or city.
export function streetCore(street: string | null): string {
  return streetWords(street, true).join(" ");
}

const isComplete = (status: string | null) => (status ?? "").toLowerCase().startsWith("complete");
const time = (iso: string | null) => (iso ? Date.parse(iso) : NaN);

// When the job happened, or null if it is booked (still ahead).
export function visitDate(
  j: Pick<VisitJob, "workStatus" | "scheduledStart" | "completedAt" | "createdAt">,
  now: Date
): string | null {
  if (isComplete(j.workStatus)) return j.scheduledStart ?? j.completedAt ?? j.createdAt;
  const start = time(j.scheduledStart);
  return !Number.isNaN(start) && start <= now.getTime() ? j.scheduledStart : null;
}

// Calendar months back, keeping the day where the target month has it and
// clamping to its last day where it doesn't (Mar 31 minus 1 month = Feb 28).
export function monthsBefore(now: Date, months: number): Date {
  const target = new Date(now.getTime());
  target.setUTCDate(1);
  target.setUTCMonth(target.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(now.getUTCDate(), lastDay));
  return target;
}

export function wholeMonthsBetween(from: Date, to: Date): number {
  let months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth());
  if (monthsBefore(to, months).getTime() < from.getTime()) months -= 1;
  return Math.max(0, months);
}

interface Group {
  customerId: string;
  key: string;
  jobs: VisitJob[];
  last: { job: VisitJob; at: string } | null; // latest visit
  latest: number; // latest visit time, Infinity if anything is booked
}

const later = (map: Map<string, number>, key: string, t: number) => map.set(key, Math.max(map.get(key) ?? -Infinity, t));

export function findLapsedLocations(jobs: VisitJob[], now: Date, months: number, service?: string): LapsedLocation[] {
  const cutoff = monthsBefore(now, months).getTime();
  const needle = service?.trim().toLowerCase() || null;

  const groups = new Map<string, Group>();
  const byCore = new Map<string, number>(); // customer + street core -> latest
  const addressless = new Map<string, number>(); // customer -> latest, jobs with no street
  const hasAddress = new Set<string>();

  for (const j of jobs) {
    if (!j.customerId || isCanceledJob({ work_status: j.workStatus })) continue;
    const at = visitDate(j, now);
    const parsed = time(at);
    // Booked, or a visit with no usable date (none seen live): treated as recent.
    const t = at === null || Number.isNaN(parsed) ? Infinity : parsed;

    const key = locationKey(j.street, j.city);
    const id = `${j.customerId}\u0000${key}`;
    const g = groups.get(id) ?? { customerId: j.customerId, key, jobs: [], last: null, latest: -Infinity };
    g.jobs.push(j);
    g.latest = Math.max(g.latest, t);
    if (at !== null && t !== Infinity && (!g.last || t > time(g.last.at))) g.last = { job: j, at };
    groups.set(id, g);

    if (key === "") later(addressless, j.customerId, t);
    else {
      hasAddress.add(j.customerId);
      later(byCore, `${j.customerId}\u0000${streetCore(j.street)}`, t);
    }
  }

  const out: LapsedLocation[] = [];
  for (const g of Array.from(groups.values())) {
    if (g.key === "" && hasAddress.has(g.customerId)) continue;
    if (!g.last || g.latest >= cutoff) continue;
    if ((addressless.get(g.customerId) ?? -Infinity) >= cutoff) continue;
    if (g.key !== "" && (byCore.get(`${g.customerId}\u0000${streetCore(g.last.job.street)}`) ?? -Infinity) >= cutoff) continue;
    const last = g.last.job;
    if (needle && ![last.jobType, last.description].some((v) => (v ?? "").toLowerCase().includes(needle))) continue;
    out.push({
      customerId: g.customerId,
      street: g.key === "" ? null : last.street,
      city: g.key === "" ? null : last.city,
      lastJob: last,
      lastVisit: g.last.at,
      jobCount: g.jobs.length,
    });
  }
  return out.sort((a, b) => Date.parse(b.lastVisit) - Date.parse(a.lastVisit) || a.customerId.localeCompare(b.customerId));
}
