// Reads a job's text and says what it did to which piece of equipment:
// installed it, maintained it, repaired it, removed it, or only mentioned it.
// Pure: no I/O. HCP has no field for any of this, so wording is all there is.
//
// When the wording can go two ways the answer is "unclear", which sends the
// unit to manual review instead of guessing.
import { MANUFACTURERS, OTHER_BRANDS, type EquipmentType, type Manufacturer } from "./catalog";

export type EvidenceSource =
  | "job line item"
  | "invoice line item"
  | "job description"
  | "job type"
  | "job note"
  | "job tag";

export interface Segment {
  source: EvidenceSource;
  text: string;
  quantity?: number | null;
}

export type EquipmentEvent = "installation" | "maintenance" | "repair" | "removed" | "unclear" | "mention";

export interface EquipmentRef {
  manufacturer: string;
  family: string | null; // "NPE"
  size: string | null; // "240", "240/130"
  suffix: string | null; // "A", "A2", "H"
  type: EquipmentType | null;
}

export interface RefFact {
  ref: EquipmentRef;
  event: EquipmentEvent;
  source: EvidenceSource;
  text: string;
  why?: string; // for "unclear": what a person should check
  several?: boolean; // the text says there is more than one
  versions?: string[]; // one job named these versions of one model as installed
}

export interface JobFacts {
  refs: RefFact[];
  // Maintenance wording that names no known equipment. type is null when it
  // doesn't even say what kind of equipment ("annual maintenance").
  // unsure: a "Schedule ..." job, which may only have been a reminder.
  looseMaintenance: { type: EquipmentType | null; source: EvidenceSource; text: string; unsure?: true } | null;
}

const PART =
  "(?:parts?|sensors?|igniters?|ignitors?|valves?|pcb|boards?|fan|blower|flame\\s?rod|electrodes?|gaskets?|o-?rings?|pump|circulator|thermistors?|filters?|kits?|cartridge|exchanger|neutralizer|controls?|controller|remote|thermostat|vent(?:ing)?|pipes?|piping|motor|manifold|trap|hose|coil|relay|switch|harness|adapter|cover|panel|intake|burner)";
const PART_RE = new RegExp(`\\b${PART}\\b`, "i");
// Words that describe the unit itself and can sit between brand and part.
// Each number and each word can match only one way: two ways to split
// "199,000" would double the work with every digit in a long note.
const NOUN =
  "(?:tankless|on[\\s-]?demand|instant(?:aneous)?|hot|water|heaters?|heating|combi(?:nation)?|condensing|boilers?|gas|natural|propane|ng|lp|units?|system|high|efficiency|indoor|outdoor|series|model|stainless|wall|hung|mounted|flow|inlet|outlet|air|flame|mixing|relief|pressure|heat|dual|venturi|front|side|access|\\d+(?:[.,]\\d+)*k?(?:btus?)?(?![.,]\\d)|btus?)(?![a-z0-9])";
const PART_FOLLOWS = new RegExp(`^[\\s,()#:-]*(?:${NOUN}[\\s,()#:-]*)*${PART}\\b`, "i");
// The unit itself is what was removed or replaced: only describing words
// between the verb and the unit, and nothing but a new phrase after it.
const DIRECT_BEFORE = new RegExp(
  `^[\\s,()#:-]*(?:(?:${NOUN}|(?:the|a|an|of|out|away|up|and|old|existing|current|failed|failing|leaking|broken|dead|customer'?s?)(?![a-z0-9]))[\\s,()#:-]*)*$`,
  "i"
);
const DIRECT_AFTER = new RegExp(
  `^[\\s,()#:-]*(?:${NOUN}[\\s,()#:-]*)*(?:$|[.;&+/]|(?:and|with|from|due|then|in|for|to|by|install\\w*|replac\\w*)\\b)`,
  "i"
);
const PUT_BACK = /\b(?:re-?connect\w*|re-?install\w*|re-?mount\w*|put\s+back|clean\w*)\b/i;
// "expansion tank near Navien": the unit only says where the work was.
const BESIDE = /\b(?:near|for|on|onto|at|beside|next\s+to|above|below|under|behind|serving|feeding|from|by)\b/i;
const OTHER_OBJECT = /\b(?:expansion|softener|recirc\w*|filtration|faucet|toilet|sink)\b/i;

const INSTALL_VERB = /\b(?:install(?:ed|ing|ation|s)?|re-?install(?:ed|ing)?|put\s+in|upgrad(?:e|ed|ing)\s+to|convert(?:ed|ing)?\s+to)\b/i;
const REPLACE_VERB = /\b(?:replac(?:e|ed|ing|ement)|swap(?:ped|ping)?|chang(?:ed|ing)\s+out)\b/i;
const REMOVE_VERB = /\b(?:remov(?:e|ed|ing|al)|demo(?:ed)?|disconnect(?:ed)?|haul(?:ed)?(?:\s+away)?|old|existing)\b/i;
const ANY_VERB = new RegExp(`${INSTALL_VERB.source}|${REPLACE_VERB.source}|${REMOVE_VERB.source}`, "gi");

// Talk of work that isn't the work itself: a quote, or a payment towards it.
const PROPOSAL =
  /\b(?:deposit|down\s?payment|estimates?|quot(?:e|ed|es)|proposals?|recommend(?:s|ed|ing)?|suggest(?:s|ed)?|interested\s+in|wants?\s+to|would\s+like|consult(?:ation)?|discuss(?:ed)?|options?\s+for|declin(?:e|ed))\b/i;
const BY_OTHERS = /\b(?:installed\s+(?:by|in\s+(?:19|20)\d\d|(?:\w+\s+){0,2}years?\s+ago)|(?:was|were|previously|originally|already)\s+installed)\b/i;

const MAINTENANCE =
  /\b(?:de-?scal(?:e|ed|ing)|de-?lim(?:e|ed|ing)|flush(?:ed|ing)?|tune[\s-]?ups?|maintenance|maintained|(?:annual|yearly)\s+(?:boiler\s+|tankless\s+|water\s+heater\s+|heater\s+)?(?:service|servicing|inspection|cleaning|check(?:[\s-]?up)?)|clean(?:ed)?\s+(?:and|&)\s+(?:service[d]?|check(?:ed)?|tune[d]?))\b/gi;
const NOT_DONE_BEFORE =
  /\b(?:recommend(?:s|ed|ing)?|suggest(?:s|ed)?|due\s+for|needs?|requir(?:e|es|ed|ing)|should|declin(?:e|ed)|quot(?:e|ed)|estimates?|offer(?:ed)?|discuss(?:ed)?|schedule|future|next|remind(?:er|ed)?|warranty|regular|without|no|never|lack\s+of)\b[^.;\n]{0,40}$/i;
const NOT_DONE_AFTER = /^\W*(?:kits?|valves?|free|plans?|agreements?|is\s+)?\s*(?:required|recommended|due|needed|kits?|valves?|free|plans?|agreements?)\b/i;

const REPAIR =
  /\b(?:repair(?:ed|s|ing)?|fix(?:ed|ing)?|troubleshoot(?:ing)?|troubleshot|diagnos(?:e|ed|is|tics?)|error|fault|code|leak(?:s|ing|ed)?|no\s+(?:hot\s+water|heat)|not\s+(?:working|heating|firing|igniting)|broken|won'?t\s+\w+|reset|warranty)\b/i;
const VAGUE_SERVICE = /\bservic(?:e|ed|ing)\b(?!\s*(?:call|fee|charge|valves?|area))/i;

// Other work that uses the same words ("flushed the drain", "AC tune-up").
const OTHER_WORK =
  /\b(?:drains?|sewer|septic|toilets?|softener|sump|a\/?c|air\s+condition\w*|furnace|hvac|heat\s+pump|main\s+line|catch\s+basin|grease|well|filtration|sprinkler|irrigation|backflow)\b/i;

// "Heating - Call to set up navien service": a job kept on the calendar so the
// office rings the customer. It is neither a visit nor work done.
const REMINDER = /^\s*(?:[\w &/]{1,30}\s-\s*)?(?:reminder\b|call(?:ing)?\s+(?:to|for|customer)\b)/i;
// "Schedule navien service": Trinity uses it for reminders and for the visit
// itself, so a person has to check which one it is.
const SCHEDULE = /^\s*(?:[\w &/]{1,30}\s-\s*)?schedule\s/i;
const REMINDER_MAX = 160; // longer text is a scope of work
export const isReminder = (text: string) => text.length <= REMINDER_MAX && REMINDER.test(text);
export const maybeReminder = (text: string) => text.length <= REMINDER_MAX && SCHEDULE.test(text);
const UNSURE_WHY = 'says "schedule", so it may have been the visit or only a reminder';

export function equipmentTypeIn(text: string): EquipmentType | null {
  if (/\bcombi(?:nation)?\b/i.test(text)) return "combi boiler";
  const boiler = /\bboilers?\b/i.test(text);
  const heater = /\b(?:tankless|on[\s-]?demand|water\s+heaters?)\b/i.test(text);
  if (boiler === heater) return null; // neither, or both
  return boiler ? "boiler" : "tankless";
}

const familyOf = (m: Manufacturer, prefix: string) => m.families.find((f) => f.prefix === prefix.toUpperCase()) ?? null;

interface Located {
  ref: EquipmentRef;
  start: number;
  end: number;
}

// Every piece of equipment named in the text. "Navien tankless NPE-240A" is one
// reference; "replaced Navien NPE-210 with NPE-240A" is two.
export function findRefs(text: string): Located[] {
  const out: Located[] = [];
  for (const m of MANUFACTURERS) {
    const prefixes = m.families.map((f) => f.prefix).join("|");
    const model = new RegExp(
      `\\b(${prefixes})(?:-?([A-Z]\\d?))?[\\s-]?(\\d{2,3}(?:\\s?\\/\\s?\\d{2,3})?)(?:-?([A-Z]\\d?))?\\b`,
      "gi"
    );
    const models: Located[] = Array.from(text.matchAll(model)).map((x) => ({
      ref: {
        manufacturer: m.name,
        family: x[1].toUpperCase(),
        size: x[3].replace(/\s/g, ""),
        suffix: (x[4] ?? x[2] ?? null)?.toUpperCase() ?? null,
        type: familyOf(m, x[1])?.type ?? null,
      },
      start: x.index!,
      end: x.index! + x[0].length,
    }));
    const used = new Set<Located>();
    for (const b of Array.from(text.matchAll(m.brand))) {
      const start = b.index!;
      const end = start + b[0].length;
      const next = models.find((x) => !used.has(x) && x.start >= end && x.start - end <= 45);
      const gap = next ? text.slice(end, next.start) : "";
      if (next && !/[.;\n]|\b(?:with|and|to|for)\b/i.test(gap)) {
        used.add(next);
        out.push({ ...next, start });
        continue;
      }
      const prev = models.find((x) => x.end <= start && /^[\s,()/-]*$/.test(text.slice(x.end, start)));
      if (prev) {
        used.add(prev);
        out.push({ ...prev, end });
        continue;
      }
      // "Navien NPE" with no size: the family is still worth keeping.
      const bare = new RegExp(`^[\\s,-]*(${prefixes})\\b`, "i").exec(text.slice(end));
      const family = bare ? familyOf(m, bare[1]) : null;
      out.push({
        ref: {
          manufacturer: m.name,
          family: family?.prefix ?? null,
          size: null,
          suffix: null,
          type: family?.type ?? null,
        },
        start,
        end: bare ? end + bare[0].length : end,
      });
    }
    for (const x of models) if (!used.has(x)) out.push(x);
  }
  out.sort((a, b) => a.start - b.start);
  // A brand on its own takes its type from the words around it, when they
  // only point one way.
  return out.map((x) =>
    x.ref.type ? x : { ...x, ref: { ...x.ref, type: equipmentTypeIn(text.slice(Math.max(0, x.start - 40), x.end + 60)) } }
  );
}

// Maintenance wording that says the work was done, not recommended or sold.
export function saysMaintenanceDone(text: string): boolean {
  for (const m of Array.from(text.matchAll(MAINTENANCE))) {
    const before = text.slice(0, m.index!);
    const after = text.slice(m.index! + m[0].length);
    if (!NOT_DONE_BEFORE.test(before) && !NOT_DONE_AFTER.test(after)) return true;
  }
  return false;
}

// Any maintenance wording, done or not. For booked jobs, where "needs annual
// maintenance" is the reason for the visit.
export const mentionsMaintenance = (text: string) => text.search(MAINTENANCE) !== -1;

// Another brand's unit put in: the one that was there may be gone. The type is
// null when the text doesn't say. Work on that brand's parts doesn't count.
export function otherBrandInstalled(text: string): { type: EquipmentType | null } | null {
  const b = OTHER_BRANDS.exec(text);
  if (!b || PROPOSAL.test(text)) return null;
  const before = text.slice(0, b.index);
  const after = text.slice(b.index + b[0].length).replace(/^[\s,-]*[a-z]{1,5}-?\d[\w-]*/i, "");
  if (PART_FOLLOWS.test(after)) return null;
  const verb = lastVerb(before);
  const put =
    (verb !== null && verb.kind === "install" && !PART_RE.test(verb.between) && !BESIDE.test(verb.between)) ||
    (verb !== null && verb.kind === "replace" && /\b(?:with|to|by|for)\b/i.test(verb.between) && !PART_RE.test(verb.between)) ||
    /\b(?:convert\w*|conversion|switch(?:ed|ing)?|chang(?:e|ed|ing)|upgrad\w*)\b[^.;\n]*\bto\b[^.;\n]*$/i.test(before) ||
    /^[^.;\n]{0,60}\binstall(?:ed|ation)?\b/i.test(after);
  return put ? { type: equipmentTypeIn(text) } : null;
}

function lastVerb(before: string): { kind: "install" | "replace" | "remove" | "old"; between: string } | null {
  const all = Array.from(before.matchAll(ANY_VERB));
  const last = all[all.length - 1];
  if (!last) return null;
  const between = before.slice(last.index! + last[0].length);
  if (INSTALL_VERB.test(last[0])) return { kind: "install", between };
  if (REPLACE_VERB.test(last[0])) return { kind: "replace", between };
  // "replaced old Navien ...": the verb in front of "old" decides.
  const earlier = all[all.length - 2];
  if (/^(?:old|existing)$/i.test(last[0]) && earlier && last.index! - (earlier.index! + earlier[0].length) < 20) {
    const kind = REPLACE_VERB.test(earlier[0]) ? "replace" : INSTALL_VERB.test(earlier[0]) ? "old" : "remove";
    return { kind, between: before.slice(earlier.index! + earlier[0].length) };
  }
  return { kind: /^(?:old|existing)$/i.test(last[0]) ? "old" : "remove", between };
}

function eventFor(text: string, refs: Located[], i: number): { event: EquipmentEvent; why?: string } {
  const { start, end } = refs[i];
  // The clause the equipment is in: up to the nearest sentence break.
  const from = Math.max(...[". ", ";", "\n"].map((s) => text.lastIndexOf(s, start - 1))) + 1;
  const tail = text.slice(end);
  const stop = tail.search(/\.\s|;|\n|\.$/);
  const clauseEnd = stop === -1 ? text.length : end + stop;
  const before = text.slice(from, start);
  const after = text.slice(end, clauseEnd);
  const clause = text.slice(from, clauseEnd);

  const maintained = saysMaintenanceDone(refs.length === 1 ? text : clause);
  if (PROPOSAL.test(clause)) return { event: maintained && !PROPOSAL.test(before) ? "maintenance" : "mention" };

  const otherwise = (): { event: EquipmentEvent; why?: string } => {
    if (maintained) return { event: "maintenance" };
    if (REPAIR.test(text)) return { event: "repair" };
    if (VAGUE_SERVICE.test(clause)) return { event: "unclear", why: "was serviced, but the job doesn't say if it was maintenance or a repair" };
    return { event: "mention" };
  };

  // "Navien flow sensor", "igniter for Navien": work on a part, not the unit.
  const partOfIt = PART_FOLLOWS.test(after);
  const verb = lastVerb(before);
  if (verb) {
    if (partOfIt || PART_RE.test(verb.between)) return maintained ? { event: "maintenance" } : { event: "repair" };
    // "swapped the NCB-240E for an NFC-200": "for" only counts between two units.
    const toThisOne = /\b(?:with|to|by)\b/i.test(verb.between) || (i > 0 && /\bfor\b/i.test(verb.between));
    const forAnother = i + 1 < refs.length && /^[^.;\n]*\bfor\b/i.test(text.slice(end, refs[i + 1].start));
    const beside = BESIDE.test(verb.between.replace(/\bon[\s-]?demand\b/gi, ""));
    const direct = DIRECT_BEFORE.test(verb.between) && DIRECT_AFTER.test(after) && !PUT_BACK.test(clause);
    if (verb.kind === "install") return beside ? otherwise() : { event: "installation" };
    if (verb.kind === "replace" && toThisOne) return { event: "installation" };
    if (toThisOne) return otherwise();
    if (verb.kind === "replace") {
      if (beside) return otherwise();
      return direct && (forAnother || /\b(?:with|install\w*)\b/i.test(after))
        ? { event: "removed" }
        : { event: "unclear", why: "was replaced, or was the replacement; the job doesn't say which" };
    }
    if (maintained) return { event: "maintenance" };
    if (verb.kind === "remove" && direct && !/\bdisconnect/i.test(before)) return { event: "removed" };
    // "Removed scale from Navien", "disconnected Navien", "old Navien,
    // installed new heater": it may still be there.
    if (verb.kind === "remove" || /\b(?:remov|demo|haul)/i.test(before) || INSTALL_VERB.test(after) || REPLACE_VERB.test(after)) {
      return { event: "unclear", why: "may have been removed, or only worked on" };
    }
    return otherwise();
  }
  if (partOfIt) return maintained ? { event: "maintenance" } : { event: "repair" };
  if (BY_OTHERS.test(clause)) return otherwise();
  // "Navien NPE-240A installation". A part in between is a part's install.
  const later = /^(.{0,60}?)\b(install(?:ed|ation)?|replacement)\b/i.exec(after);
  if (later && !PART_RE.test(later[1]) && !OTHER_OBJECT.test(later[1])) {
    if (/replacement/i.test(later[2])) {
      return { event: "unclear", why: "was replaced, or was the replacement; the job doesn't say which" };
    }
    return { event: "installation" };
  }
  return otherwise();
}

const WEAK: EvidenceSource[] = ["job note", "job tag"];

export function classifySegment(seg: Segment): RefFact[] {
  const refs = findRefs(seg.text);
  return refs.map((r, i) => {
    let { event, why } = eventFor(seg.text, refs, i);
    if (isReminder(seg.text)) {
      event = "mention";
      why = undefined;
    } else if (maybeReminder(seg.text) && event !== "repair" && (event !== "mention" || mentionsMaintenance(seg.text))) {
      event = "unclear";
      why = UNSURE_WHY;
    }
    // A note or a tag alone never proves work was done on this visit: it may
    // describe the past, or what someone plans to do.
    if (WEAK.includes(seg.source) && event !== "mention" && event !== "repair") {
      if (event === "removed") {
        why = "a note says it may have been removed";
      } else if (event !== "unclear") {
        why = `only a ${seg.source === "job tag" ? "tag" : "note"} mentions ${event}`;
      }
      event = "unclear";
    }
    const counted = /(?:\b(?:two|three|four)|[(\s]?\b[2-9]\)?\s?x?)\s*$/i.test(seg.text.slice(0, r.start));
    const several = event === "installation" && (counted || (seg.source === "job line item" && (seg.quantity ?? 1) >= 2));
    return { ref: r.ref, event, source: seg.source, text: seg.text, ...(why && { why }), ...(several && { several }) };
  });
}

// Could these two references be the same unit? Anything one of them leaves out
// is no contradiction: "Navien" fits "NPE-240A", "NPE-240" fits "NPE-240A".
export function compatible(a: EquipmentRef, b: EquipmentRef): boolean {
  if (a.manufacturer !== b.manufacturer) return false;
  if (a.family && b.family) {
    if (a.family !== b.family) return false;
    if (a.size && b.size) {
      const [a1, a2] = a.size.split("/");
      const [b1, b2] = b.size.split("/");
      if (a1 !== b1 || (a2 && b2 && a2 !== b2)) return false;
    }
    return !(a.suffix && b.suffix && a.suffix !== b.suffix);
  }
  return typesCompatible(a.type, b.type);
}

// People call a combi boiler a boiler, so those two agree.
export function typesCompatible(a: EquipmentType | null, b: EquipmentType | null): boolean {
  if (!a || !b || a === b) return true;
  return a !== "tankless" && b !== "tankless";
}

export function mergeRefs(a: EquipmentRef, b: EquipmentRef): EquipmentRef {
  const known = a.family ? a : b.family ? b : null;
  return {
    manufacturer: a.manufacturer,
    family: a.family ?? b.family,
    size: [a.size, b.size].filter((s): s is string => !!s).sort((x, y) => y.length - x.length)[0] ?? null,
    suffix: a.suffix ?? b.suffix,
    type: known ? known.type : (a.type ?? b.type),
  };
}

export function modelName(r: EquipmentRef): string | null {
  if (!r.family) return null;
  return r.size ? `${r.family}-${r.size}${r.suffix ?? ""}` : r.family;
}

const STRENGTH: Record<EquipmentEvent, number> = {
  installation: 5,
  removed: 4,
  maintenance: 3,
  unclear: 2,
  repair: 1,
  mention: 0,
};

export function analyzeJob(segments: Segment[]): JobFacts {
  // Specific references first, so a bare "Navien" folds into the model that
  // the same job names somewhere else.
  const facts = segments.flatMap(classifySegment).sort((a, b) => specificity(b.ref) - specificity(a.ref));
  const refs: RefFact[] = [];
  for (const f of facts) {
    const same = refs.filter((r) => compatible(r.ref, f.ref) && (r.event === "removed") === (f.event === "removed"));
    // "Install NCB-H 210 ... new NCB-E 210": one job giving two versions of a
    // model is one unit written two ways more often than two units.
    const twin =
      same.length === 0 && f.event === "installation"
        ? refs.find((r) => r.event === "installation" && compatible({ ...r.ref, suffix: null }, { ...f.ref, suffix: null }))
        : undefined;
    if (twin && twin.ref.family) {
      twin.versions = [...(twin.versions ?? [modelName(twin.ref)!]), modelName(f.ref)!];
      twin.ref = { ...mergeRefs(twin.ref, f.ref), suffix: null };
      if (f.several) twin.several = true;
      continue;
    }
    if (same.length === 0) {
      refs.push({ ...f });
      continue;
    }
    if (same.length > 1) continue; // can't tell which one it repeats
    const r = same[0];
    const several = r.several || f.several;
    const merged = mergeRefs(r.ref, f.ref);
    if (STRENGTH[f.event] > STRENGTH[r.event]) Object.assign(r, { why: undefined }, f);
    r.ref = merged;
    if (several) r.several = true;
  }

  let loose: JobFacts["looseMaintenance"] = null;
  for (const s of segments) {
    if (WEAK.includes(s.source) || findRefs(s.text).length > 0 || OTHER_BRANDS.test(s.text)) continue;
    const unsure = maybeReminder(s.text);
    if (isReminder(s.text) || !(unsure ? mentionsMaintenance(s.text) : saysMaintenanceDone(s.text))) continue;
    const type = equipmentTypeIn(s.text);
    if (!type && OTHER_WORK.test(s.text)) continue;
    if (!loose || (loose.unsure && !unsure) || (!loose.type && type && !unsure === !loose.unsure)) {
      loose = { type, source: s.source, text: s.text, ...(unsure && { unsure }) };
    }
  }

  // The product on a line item and the work in the job's own words: "Navien
  // NPE-240A" under a job called "Water heater installation".
  const live = refs.filter((r) => r.event !== "removed");
  if (live.length === 1 && !WEAK.includes(live[0].source)) {
    const only = live[0];
    if (only.event === "mention") {
      const work = segments.find(
        (s) =>
          (s.source === "job type" || s.source === "job description") &&
          s.text !== only.text &&
          !isReminder(s.text) &&
          !maybeReminder(s.text) &&
          findRefs(s.text).length === 0 &&
          !PART_RE.test(s.text) &&
          !PROPOSAL.test(s.text) &&
          !OTHER_BRANDS.test(s.text) &&
          !OTHER_WORK.test(s.text) &&
          (INSTALL_VERB.test(s.text) || /\breplacement\b/i.test(s.text))
      );
      if (work && !PROPOSAL.test(only.text) && !isReminder(only.text) && !maybeReminder(only.text)) {
        only.event = "installation";
        only.text = `${only.text} (${work.source}: ${work.text})`;
      }
    }
    if (loose?.unsure) {
      if (typesCompatible(loose.type, only.ref.type)) {
        if (only.event === "mention") Object.assign(only, { event: "unclear", why: UNSURE_WHY });
        loose = null;
      }
    } else if (loose && typesCompatible(loose.type, only.ref.type) && only.event !== "installation") {
      only.event = "maintenance";
      only.why = undefined;
      only.text = `${loose.text} (${only.source}: ${only.text})`;
      only.source = loose.source;
      loose = null;
    }
  }
  if (refs.some((r) => r.event === "maintenance" || r.event === "installation")) loose = null;
  return { refs, looseMaintenance: loose };
}

function specificity(r: EquipmentRef): number {
  return (r.family ? 4 : 0) + (r.size ? 2 : 0) + (r.suffix ? 1 : 0);
}
