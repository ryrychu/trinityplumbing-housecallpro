// The service follow-up rule behind list_service_follow_ups. Pure: no I/O.
//
// Dave, 2026-12-13: "I want to find all the ones that I missed ... I missed
// service appointments for ... all the ones that we missed I want to have Ella
// reach out to and get scheduled and make reoccurring appointments."
//
// Rule (decided with the owner): any install, repair or maintenance job with
// no visit in the N months after it (12 by default). HCP has no install /
// repair / maintenance label, and every job Trinity does is one of those, so
// every job that wasn't canceled counts, both as the job and as a later visit.
// Estimates are a separate resource and never count. Worked per location, so a
// property manager's lapsed site isn't hidden by work at another of its sites.
// For each location, the latest job decides: if it is older than the window,
// the location is listed with that job; if it is inside the window or still
// ahead (booked, or waiting to be scheduled), the location is left out.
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
}

export interface LapsedLocation {
  customerId: string;
  street: string | null;
  city: string | null;
  lastJob: VisitJob;
  lastVisit: string; // the date that placed lastJob: scheduled, else completed, else created
  jobCount: number; // jobs (not canceled) at this location
}

// Same list as search.ts's street suffixes, so "Aviation Rd" and "Aviation
// Road" are one location.
const STREET_SUFFIXES = new Set([
  "rd", "road", "st", "street", "ave", "av", "avenue", "dr", "drive", "ln", "lane", "blvd", "boulevard",
  "ct", "court", "pl", "way", "hwy", "highway", "rte", "route", "pkwy", "parkway", "tpke", "turnpike",
  "ext", "extension", "cir", "circle", "ter", "terrace",
]);

const words = (s: string | null) => (s ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? [];

// "" when the job has no street: see findLapsedLocations for how those count.
export function locationKey(street: string | null, city: string | null): string {
  const s = words(street).filter((w) => !STREET_SUFFIXES.has(w));
  if (s.length === 0) return "";
  return `${s.join(" ")}|${words(city).join(" ")}`;
}

export function visitDate(j: VisitJob): string | null {
  return j.scheduledStart ?? j.completedAt ?? j.createdAt;
}

export function monthsBefore(now: Date, months: number): Date {
  const d = new Date(now.getTime());
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}

export function wholeMonthsBetween(from: Date, to: Date): number {
  let months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth());
  if (monthsBefore(to, months).getTime() < from.getTime()) months -= 1;
  return Math.max(0, months);
}

const time = (iso: string | null) => (iso ? Date.parse(iso) : NaN);

interface Group {
  customerId: string;
  key: string;
  jobs: VisitJob[];
}

export function findLapsedLocations(jobs: VisitJob[], now: Date, months: number, service?: string): LapsedLocation[] {
  const cutoff = monthsBefore(now, months).getTime();
  const needle = service?.trim().toLowerCase() || null;

  const groups = new Map<string, Group>();
  for (const j of jobs) {
    if (!j.customerId || isCanceledJob({ work_status: j.workStatus })) continue;
    const key = locationKey(j.street, j.city);
    const id = `${j.customerId}\u0000${key}`;
    const g = groups.get(id) ?? { customerId: j.customerId, key, jobs: [] };
    g.jobs.push(j);
    groups.set(id, g);
  }

  // A job with no address can't be placed, so it counts as a visit to every
  // location of its customer, and its own group is only listed when the
  // customer has no addressed jobs at all (else it would double-list them).
  const hasAddress = new Set<string>();
  const addresslessLatest = new Map<string, number>();
  const latestOf = new Map<Group, { job: VisitJob; t: number }>();
  for (const g of Array.from(groups.values())) {
    let last = { job: g.jobs[0], t: -Infinity };
    for (const j of g.jobs) {
      const parsed = time(visitDate(j));
      // An undated job (none seen live) is treated as still ahead.
      const t = Number.isNaN(parsed) ? Infinity : parsed;
      if (t > last.t) last = { job: j, t };
    }
    latestOf.set(g, last);
    if (g.key === "") addresslessLatest.set(g.customerId, last.t);
    else hasAddress.add(g.customerId);
  }

  const out: LapsedLocation[] = [];
  for (const g of Array.from(groups.values())) {
    if (g.key === "" && hasAddress.has(g.customerId)) continue;
    const { job: last, t: lastT } = latestOf.get(g)!;
    if (lastT >= cutoff) continue;
    if ((addresslessLatest.get(g.customerId) ?? -Infinity) >= cutoff) continue;
    if (needle && ![last.jobType, last.description].some((v) => (v ?? "").toLowerCase().includes(needle))) continue;
    out.push({
      customerId: g.customerId,
      street: g.key === "" ? null : last.street,
      city: g.key === "" ? null : last.city,
      lastJob: last,
      lastVisit: visitDate(last)!,
      jobCount: g.jobs.length,
    });
  }
  return out.sort((a, b) => Date.parse(b.lastVisit) - Date.parse(a.lastVisit) || a.customerId.localeCompare(b.customerId));
}
