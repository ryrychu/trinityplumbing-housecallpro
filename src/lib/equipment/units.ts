// Turns job history into units (one Navien at one service location) and says
// which are due for maintenance. Pure: no I/O.
//
// Only an installation or qualifying maintenance sets a unit's due date. A
// repair, a drain cleaning or any other visit never does. When the records
// don't settle which unit was worked on, no unit is reset: each one gets a
// reason and goes to manual review.
import { isCanceledJob } from "@/lib/dashboard/queries";
import { localDateKey } from "@/lib/notifications/schedule";
import { locationKey, visitDate } from "@/lib/mcp/jobs/followUps";
import { findManufacturer, OTHER_BRANDS } from "./catalog";
import {
  analyzeJob,
  compatible,
  equipmentTypeIn,
  findRefs,
  isReminder,
  maybeReminder,
  mergeRefs,
  mentionsMaintenance,
  modelName,
  otherBrandInstalled,
  typesCompatible,
  type EquipmentEvent,
  type EquipmentRef,
  type EvidenceSource,
  type Segment,
} from "./classify";

export interface EquipmentJob {
  id: string;
  customerId: string | null;
  addressId: string | null;
  street: string | null;
  unitLine: string | null; // HCP's street_line_2: "Apt 3"
  city: string | null;
  zip: string | null;
  scheduledStart: string | null;
  completedAt: string | null;
  createdAt: string | null;
  workStatus: string | null;
  segments: Segment[];
}

export interface Evidence {
  jobId: string;
  date: string | null; // YYYY-MM-DD, Eastern
  event: EquipmentEvent;
  source: EvidenceSource;
  text: string;
}

export interface Booking {
  jobId: string;
  date: string | null; // null: waiting to be scheduled
  matches: "this unit" | "maybe this unit" | "other work";
  reminder?: true; // only a note to call the customer: no visit is booked
  unconfirmed?: true; // a "Schedule ..." job: a booked visit or only a reminder
}

interface Reason {
  date: string | null; // settled by any later install or maintenance; null: never
  text: string;
}

export interface Unit {
  customerId: string;
  street: string | null;
  city: string | null;
  ref: EquipmentRef;
  installedOn: string | null;
  lastMaintenance: string | null;
  evidence: Evidence[];
  reasons: Reason[];
  bookings: Booking[];
  retired: boolean;
}

// Visits this close together are one installation, not two units.
const SAME_INSTALL_DAYS = 60;

const isComplete = (status: string | null) => (status ?? "").toLowerCase().startsWith("complete");
const dayNumber = (key: string) => Date.parse(`${key}T00:00:00Z`) / 86_400_000;
export const daysBetween = (from: string, to: string) => Math.round(dayNumber(to) - dayNumber(from));

// Calendar months on, clamped to the month's last day (Aug 31 + 6 = Feb 28).
export function addMonths(key: string, months: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0));
  const day = Math.min(d, last.getUTCDate());
  return new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), day)).toISOString().slice(0, 10);
}

const label = (r: EquipmentRef) => `${r.manufacturer} ${modelName(r) ?? r.type ?? "unit"}`;

interface Place {
  customerId: string;
  key: string; // "" when the job has no street
  // The address leaves out its apartment or ZIP, and the customer has more
  // than one place it could be.
  vague: boolean;
  street: string;
  jobs: EquipmentJob[];
}

interface Address {
  street: string;
  zip: string;
  city: string;
  inner: string; // apartment or unit
}

const UNIT_IN_STREET = /[\s,]+(?:(?:apt|apartment|unit|ste|suite)\b\.?\s*#?|#)\s*([a-z0-9-]+)\s*$/i;
const innerKey = (s: string) => s.toLowerCase().replace(/\b(?:apt|apartment|unit|ste|suite|no)\b|[^a-z0-9]/g, "");

function addressOf(j: EquipmentJob): Address {
  const inStreet = UNIT_IN_STREET.exec(j.street ?? "");
  const street = inStreet ? j.street!.slice(0, inStreet.index) : j.street;
  return {
    street: locationKey(street, null).split("|")[0],
    zip: j.zip?.slice(0, 5) ?? "",
    city: (j.city ?? "").toLowerCase().replace(/[^a-z]/g, ""),
    inner: innerKey(j.unitLine ?? "") || innerKey(inStreet?.[1] ?? ""),
  };
}

const distinct = (values: string[]) => Array.from(new Set(values.filter(Boolean)));

function groupByPlace(jobs: EquipmentJob[]): Place[] {
  const placed = jobs.filter((j) => j.customerId);
  // An address edited in HCP keeps its id, so its jobs stay together. The
  // first spelling is kept; later ones only fill in what it leaves out.
  const byId = new Map<string, Address>();
  const own = placed.map((j) => ({ j, a: addressOf(j), id: j.addressId && `${j.customerId}\u0000${j.addressId}` }));
  for (const { a, id } of own) {
    if (!id || !a.street) continue;
    const first = byId.get(id);
    if (!first) byId.set(id, { ...a });
    else if (first.street === a.street) {
      first.zip ||= a.zip;
      first.city ||= a.city;
      first.inner ||= a.inner;
    }
  }
  const rows = own.map(({ j, a, id }) => ({ j, a: (id && byId.get(id)) || a }));

  // Everything this customer has on one street, to fill in a missing ZIP or
  // apartment when only one answer is possible.
  const streets = new Map<string, Address[]>();
  for (const { j, a } of rows) {
    const k = `${j.customerId}\u0000${a.street}`;
    const list = streets.get(k) ?? [];
    list.push(a);
    streets.set(k, list);
  }
  const sameTown = (x: string, y: string) => !x || !y || x.startsWith(y) || y.startsWith(x);

  // ZIP rather than town where there is one: one place's town isn't always
  // spelled the same.
  const whereOf = (a: Address, near: Address[]): { where: string; vague: boolean } => {
    if (a.zip) return { where: a.zip, vague: false };
    const zips = distinct(near.filter((b) => sameTown(a.city, b.city)).map((b) => b.zip));
    if (zips.length > 0) return { where: zips.length === 1 ? zips[0] : "?", vague: zips.length > 1 };
    if (a.city) return { where: a.city, vague: false };
    const towns = distinct(near.map((b) => b.city));
    return { where: towns.length === 1 ? towns[0] : "?", vague: towns.length > 1 };
  };
  const inners = new Map<string, Set<string>>();
  const located = rows.map(({ j, a }) => {
    const k = `${j.customerId}\u0000${a.street}`;
    const { where, vague } = whereOf(a, streets.get(k)!);
    const spot = `${k}|${where}`;
    if (a.inner) inners.set(spot, (inners.get(spot) ?? new Set<string>()).add(a.inner));
    return { j, a, where, vague, spot };
  });

  const places = new Map<string, Place>();
  for (const { j, a, where, vague, spot } of located) {
    const known = Array.from(inners.get(spot) ?? []);
    const inner = a.inner || (known.length === 1 ? known[0] : "");
    const key = a.street && `${a.street}|${where}|${inner}`;
    const id = `${j.customerId}\u0000${key}`;
    const place = places.get(id) ?? {
      customerId: j.customerId!,
      key,
      vague: key !== "" && (vague || (!inner && known.length > 1)),
      street: a.street,
      jobs: [],
    };
    place.jobs.push(j);
    places.set(id, place);
  }
  return Array.from(places.values());
}

export function findUnits(jobs: EquipmentJob[], now: Date): Unit[] {
  const places = groupByPlace(jobs.filter((j) => !isCanceledJob({ work_status: j.workStatus })));
  const byCustomer = new Map<string, Place[]>();
  for (const p of places) byCustomer.set(p.customerId, [...(byCustomer.get(p.customerId) ?? []), p]);
  return places.flatMap((p) => {
    // Jobs that could belong here but don't say so: no address at all, or this
    // street without the apartment or ZIP.
    const unsure = byCustomer
      .get(p.customerId)!
      .filter((o) => o !== p && p.key !== "" && (o.key === "" || (o.vague && o.street === p.street)));
    return unitsAt(p, unsure.flatMap((o) => o.jobs), now);
  });
}

function unitsAt(place: Place, unplacedJobs: EquipmentJob[], now: Date): Unit[] {
  const past: { job: EquipmentJob; at: string | null; date: string | null }[] = [];
  const booked: EquipmentJob[] = [];
  for (const job of place.jobs) {
    const at = visitDate(job, now);
    if (at === null && !isComplete(job.workStatus)) booked.push(job);
    else past.push({ job, at, date: at && !Number.isNaN(Date.parse(at)) ? localDateKey(new Date(at)) : null });
  }
  past.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "") || a.job.id.localeCompare(b.job.id));

  const units: Unit[] = [];
  const create = (ref: EquipmentRef, job: EquipmentJob): Unit => {
    const u: Unit = {
      customerId: place.customerId,
      street: job.street,
      city: job.city,
      ref,
      installedOn: null,
      lastMaintenance: null,
      evidence: [],
      reasons:
        place.key === ""
          ? [{ date: null, text: "The job has no service address." }]
          : place.vague
            ? [{ date: null, text: "The address leaves out the apartment or ZIP, and this customer has more than one there." }]
            : [],
      bookings: [],
      retired: false,
    };
    units.push(u);
    return u;
  };

  for (const { job, date } of past) {
    const facts = analyzeJob(job.segments);
    const closed = isComplete(job.workStatus);
    // Units as they stood before this job, so two models installed on one job
    // don't look like one replacing the other.
    const before = units.filter((u) => !u.retired);
    const touched: Unit[] = [];

    for (const f of facts.refs) {
      const ev: Evidence = { jobId: job.id, date, event: f.event, source: f.source, text: f.text };
      const matches = units.filter((u) => !u.retired && !touched.includes(u) && compatible(u.ref, f.ref));
      const settled = f.event === "installation" || f.event === "maintenance" || f.event === "removed";
      const problem =
        f.event === "unclear"
          ? `A job${date ? ` on ${date}` : ""} may have changed this: it ${f.why}.`
          : settled && !date
            ? `A completed job (${f.event}) has no date.`
            : settled && !closed
              ? `The ${f.event} job on ${date} was never marked complete.`
              : null;

      if (f.event === "installation" && !problem) {
        const same = matches.filter((u) => u.installedOn && daysBetween(u.installedOn, date!) <= SAME_INSTALL_DAYS);
        const u = same[0] ?? create(f.ref, job);
        if (same[0]) u.ref = mergeRefs(u.ref, f.ref);
        else u.installedOn = date;
        u.evidence.push(ev);
        touched.push(u);
        if (f.several) u.reasons.push({ date: null, text: "The job may have installed more than one of these." });
        if (f.versions) {
          u.reasons.push({ date: null, text: `One job names ${f.versions.join(" and ")}: one unit written two ways, or two units.` });
        }
        if (same[0]) continue;
        for (const old of before) {
          if (compatible(old.ref, f.ref) && old.installedOn) {
            const text = `Installed on ${old.installedOn} and again on ${date}: two units, or a replacement.`;
            old.reasons.push({ date: null, text });
            u.reasons.push({ date: null, text });
          } else if (typesCompatible(old.ref.type, f.ref.type)) {
            old.reasons.push({ date: null, text: `May have been replaced by the ${label(f.ref)} installed on ${date}.` });
          }
        }
        continue;
      }

      if (f.event === "removed" && !problem) {
        const earlier = matches.filter((u) => before.includes(u));
        if (earlier.length === 1) {
          earlier[0].retired = true;
          earlier[0].evidence.push(ev);
        }
        for (const u of earlier.length > 1 ? earlier : []) {
          u.evidence.push(ev);
          u.reasons.push({ date: null, text: `A ${label(f.ref)} was removed on ${date}; the job doesn't say which.` });
        }
        continue;
      }

      if (f.event === "removed" && matches.length === 0) continue;
      if (matches.length > 1) {
        for (const u of matches) {
          if (f.event === "maintenance" || problem) {
            u.evidence.push(ev);
            u.reasons.push({
              date,
              text: problem ?? `Maintenance on ${date} doesn't say which of ${matches.length} units it was for.`,
            });
          }
        }
        continue;
      }
      const u = matches[0] ?? create(f.ref, job);
      u.ref = mergeRefs(u.ref, f.ref);
      u.evidence.push(ev);
      touched.push(u);
      if (problem) u.reasons.push({ date, text: problem });
      else if (f.event === "maintenance") u.lastMaintenance = date;
    }

    const other = otherBrandIn(job);
    if (other) {
      for (const u of before) {
        if (u.retired || touched.some((t) => t === u && t.installedOn === date) || !typesCompatible(u.ref.type, other.type)) continue;
        // Later maintenance on this unit shows it is still there.
        u.reasons.push({ date, text: `May have been replaced: a job${date ? ` on ${date}` : ""} put in another brand.` });
      }
    }

    const loose = facts.looseMaintenance;
    if (loose) {
      const ev: Evidence = { jobId: job.id, date, event: "maintenance", source: loose.source, text: loose.text };
      const active = units.filter((u) => !u.retired && typesCompatible(u.ref.type, loose.type));
      if (loose.unsure) {
        for (const u of active) {
          u.evidence.push({ ...ev, event: "unclear" });
          u.reasons.push({ date, text: `A job${date ? ` on ${date}` : ""} says "schedule", so it may have been the visit or only a reminder.` });
        }
      } else if (loose.type && active.length === 1 && date && closed) {
        active[0].lastMaintenance = date;
        active[0].evidence.push(ev);
      } else {
        for (const u of active) {
          u.evidence.push({ ...ev, event: "unclear" });
          u.reasons.push({ date, text: `Maintenance${date ? ` on ${date}` : ""} doesn't name the equipment; it may have been this unit.` });
        }
      }
    }
  }

  const active = units.filter((u) => !u.retired);
  for (const job of booked) for (const u of active) u.bookings.push(bookingFor(job, u, active));
  for (const job of unplacedJobs) {
    const at = visitDate(job, now);
    if (at !== null || isComplete(job.workStatus)) {
      const facts = analyzeJob(job.segments);
      const other = otherBrandIn(job);
      const date = at && !Number.isNaN(Date.parse(at)) ? localDateKey(new Date(at)) : null;
      for (const u of active) {
        const about =
          facts.refs.some((f) => f.event !== "mention" && f.event !== "repair" && compatible(f.ref, u.ref)) ||
          (facts.looseMaintenance && typesCompatible(facts.looseMaintenance.type, u.ref.type)) ||
          (other && typesCompatible(other.type, u.ref.type));
        if (about) u.reasons.push({ date, text: `A job${date ? ` on ${date}` : ""} with an incomplete address may have been for this unit.` });
      }
      continue;
    }
    for (const u of active) {
      const b = bookingFor(job, u, active);
      if (b.matches !== "other work") u.bookings.push({ ...b, matches: "maybe this unit" });
    }
  }
  return units;
}

const isWeak = (s: Segment) => s.source === "job note" || s.source === "job tag";

function otherBrandIn(job: EquipmentJob) {
  for (const s of job.segments) {
    const found = isWeak(s) ? null : otherBrandInstalled(s.text);
    if (found) return found;
  }
  return null;
}

const OTHER_MAINTENANCE = /\b(?:drains?|sewer|septic|softener|sump|a\/?c|air\s+condition\w*|furnace|hvac|heat\s+pump|filtration|backflow)\b/i;

function bookingFor(job: EquipmentJob, u: Unit, all: Unit[]): Booking {
  const start = job.scheduledStart;
  const base = { jobId: job.id, date: start && !Number.isNaN(Date.parse(start)) ? localDateKey(new Date(start)) : null };
  const text = job.segments.map((s) => s.text).join("\n");
  const refs = findRefs(text).map((r) => r.ref);
  const fits = (x: Unit) => {
    if (refs.length > 0) return refs.some((r) => compatible(r, x.ref));
    if (OTHER_BRANDS.test(text)) return false;
    const type = equipmentTypeIn(text);
    if (type) return typesCompatible(type, x.ref.type);
    return mentionsMaintenance(text) && !OTHER_MAINTENANCE.test(text);
  };
  if (!fits(u)) return { ...base, matches: "other work" };
  const own = job.segments.filter((s) => !isWeak(s)).map((s) => s.text);
  const visit = own.filter((t) => !isReminder(t) && !maybeReminder(t)).join("\n");
  const call = own.some(isReminder);
  if ((call || own.some(maybeReminder)) && findRefs(visit).length === 0 && !mentionsMaintenance(visit)) {
    const matches = all.filter(fits).length === 1 ? "this unit" : "maybe this unit";
    return { ...base, matches, ...(call ? { reminder: true } : { unconfirmed: true }) };
  }
  // Only a note brings up maintenance, so it may not be what the visit is for.
  const work = own.join("\n");
  if (refs.length === 0 && !equipmentTypeIn(text) && !mentionsMaintenance(work)) return { ...base, matches: "maybe this unit" };
  // "Navien maintenance" with two Naviens there: which one isn't known.
  return { ...base, matches: all.filter(fits).length === 1 ? "this unit" : "maybe this unit" };
}

export type DueState = "overdue" | "due_soon" | "not_due" | "unknown";
export type Action = "review_for_outreach" | "already_scheduled" | "insufficient_evidence";

export interface Opportunity {
  unit: Unit;
  state: DueState;
  nextDue: string | null;
  overdueDays: number; // 0 unless overdue
  action: Action;
  reasons: string[];
}

// The date the interval runs from: the later of installation and maintenance.
export function baseline(u: Unit): string | null {
  return [u.installedOn, u.lastMaintenance].filter((d): d is string => !!d).sort().pop() ?? null;
}

export function intervalMonths(u: Unit): number {
  return findManufacturer(u.ref.manufacturer)?.intervalMonths[u.ref.type ?? "unknown"] ?? 12;
}

export function assess(u: Unit, now: Date, dueWithinDays: number): Opportunity {
  const from = baseline(u);
  const nextDue = from && addMonths(from, intervalMonths(u));
  const left = nextDue ? daysBetween(localDateKey(now), nextDue) : null;
  const state: DueState = left === null ? "unknown" : left < 0 ? "overdue" : left <= dueWithinDays ? "due_soon" : "not_due";

  const reasons: string[] = [];
  if (!modelName(u.ref)) reasons.push("The records don't give a model.");
  if (!from) reasons.push("No installation or maintenance is on record, so there is no date to count from.");
  for (const r of u.reasons) if (r.date === null || from === null || r.date > from) reasons.push(r.text);
  for (const b of u.bookings) {
    if (b.unconfirmed) {
      reasons.push(`The job${b.date ? ` on ${b.date}` : " waiting to be scheduled"} says "schedule": check whether it is a booked visit or only a reminder.`);
    }
  }
  const visits = u.bookings.filter((b) => !b.reminder && !b.unconfirmed);
  for (const b of visits) {
    if (b.matches === "maybe this unit") reasons.push(`A booked job${b.date ? ` on ${b.date}` : ""} may cover this unit.`);
  }
  const action: Action = visits.some((b) => b.matches === "this unit")
    ? "already_scheduled"
    : reasons.length > 0
      ? "insufficient_evidence"
      : "review_for_outreach";
  return {
    unit: u,
    state,
    nextDue,
    overdueDays: state === "overdue" ? -left! : 0,
    action,
    reasons: Array.from(new Set(reasons)),
  };
}
