// How good are Trinity's records for the maintenance tools? Counts only: no
// names, addresses, phone numbers, job ids or job text are printed. Reads the
// production database and writes nothing.
//
// Usage (from the repo root):
//   npx tsx scripts/measure-equipment-evidence.mts
//
// Reads NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from .env.local
// (real values, not Vercel's [SENSITIVE]).
import { existsSync, readFileSync } from "node:fs";

if (existsSync(".env.local")) {
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) process.env[m[1]] ??= m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
}
const unusable = ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"].filter(
  (k) => !process.env[k] || process.env[k] === "[SENSITIVE]"
);
if (unusable.length > 0) {
  console.error(`Set real values in .env.local for: ${unusable.join(", ")} (Supabase dashboard -> Project Settings -> API).`);
  process.exit(1);
}

const { loadEquipmentHistory } = await import("@/lib/mcp/jobs/equipmentQueries");
const { coverage } = await import("@/lib/mcp/jobs/maintenanceTools");
const { analyzeJob, modelName } = await import("@/lib/equipment/classify");
const { assess, findUnits } = await import("@/lib/equipment/units");

const count = (values: string[]) => {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
};
// Dates and models are cut, so nothing printed identifies a job.
const generic = (reason: string) =>
  reason.replace(/\d{4}-\d{2}-\d{2}/g, "<date>").replace(/Navien [A-Z]{3}[A-Z0-9/-]*/g, "Navien <model>");

const now = new Date();
const history = await loadEquipmentHistory();
const jobsWithRefs = history.jobs.map((j) => analyzeJob(j.segments).refs).filter((refs) => refs.length > 0);
const refs = jobsWithRefs.flat();
const units = findUnits(history.jobs, now);
const active = units.filter((u) => !u.retired).map((u) => assess(u, now, 30));

console.log(
  JSON.stringify(
    {
      coverage: coverage(history),
      jobsWithNoText: history.jobs.filter((j) => j.segments.length === 0).length,
      jobsNamingNavien: jobsWithRefs.length,
      whatThoseJobsSay: count(refs.map((r) => r.event)),
      whereItWasFound: count(refs.map((r) => r.source)),
      mentionsWithAModel: refs.filter((r) => modelName(r.ref)).length,
      units: {
        found: units.length,
        removed: units.length - active.length,
        withAModel: active.filter((o) => modelName(o.unit.ref)).length,
        byType: count(active.map((o) => o.unit.ref.type ?? "unknown")),
        byDueStateAndAction: count(active.map((o) => `${o.state}: ${o.action}`)),
        reviewReasons: count(active.flatMap((o) => o.reasons).map(generic)),
      },
    },
    null,
    2
  )
);
