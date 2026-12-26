// Supabase reads behind the maintenance tools. Every job, line item and
// invoice item is read, and a failed or short read is an error: a list with
// customers silently missing is worse than no list.
import { getSupabaseServerClient } from "@/lib/supabase/client";
import { tagNames } from "@/lib/sync/mappers";
import type { EquipmentJob } from "@/lib/equipment/units";
import type { Segment } from "@/lib/equipment/classify";

const PAGE_SIZE = 1000;

export interface EquipmentHistory {
  jobs: EquipmentJob[];
  // Jobs whose line items were never fetched from HCP, so equipment named only
  // there can't be seen.
  jobsMissingLineItems: number;
  jobsWithoutCustomer: number;
  earliestJob: string | null; // ISO
}

interface JobRow {
  id: string;
  customer_id: string | null;
  scheduled_start: string | null;
  work_status: string | null;
  notes: string | null;
  address: { id?: unknown; street?: unknown; street_line_2?: unknown; city?: unknown; zip?: unknown } | null;
  description: string | null;
  job_type: string | null;
  created_at: string | null;
  completed_at: string | null;
  job_tags: unknown;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

async function readAll<T>(table: string, columns: string, orderBy: string[]): Promise<T[]> {
  const supabase = getSupabaseServerClient();
  const out: T[] = [];
  let total: number | null = null;
  do {
    let query = supabase.from(table).select(columns, { count: "exact" });
    for (const column of orderBy) query = query.order(column, { ascending: true });
    const { data, error, count } = await query.range(out.length, out.length + PAGE_SIZE - 1);
    if (error) throw new Error(`equipment query failed on ${table}: ${error.message}`);
    if (count === null) throw new Error(`equipment query on ${table} returned no row count`);
    total ??= count;
    const rows = (data ?? []) as unknown as T[];
    if (rows.length === 0 && out.length < total) {
      throw new Error(`equipment query on ${table} stopped at ${out.length} of ${total} rows`);
    }
    out.push(...rows);
  } while (out.length < total);
  return out;
}

export async function loadEquipmentHistory(): Promise<EquipmentHistory> {
  const [jobs, items, syncs, invoices] = await Promise.all([
    readAll<JobRow>(
      "jobs",
      "id, customer_id, scheduled_start, work_status, notes, address:raw->address, description:raw->>description, job_type:raw->job_fields->job_type->>name, created_at:raw->>created_at, completed_at:raw->work_timestamps->>completed_at, job_tags:raw->tags",
      ["id"]
    ),
    readAll<{ job_id: string; name: string | null; description: string | null; quantity: number | null }>(
      "job_line_items",
      "job_id, name, description, quantity",
      ["job_id", "id"]
    ),
    readAll<{ job_id: string; item_count: number | null }>("job_line_item_syncs", "job_id, item_count", ["job_id"]),
    readAll<{ job_id: string | null; status: string | null; items: unknown }>(
      "invoices",
      "id, job_id, status, items:raw->items",
      ["id"]
    ),
  ]);

  const byJob = new Map<string, Segment[]>();
  const add = (jobId: string | null, seg: Segment) => {
    if (!jobId || !seg.text) return;
    const list = byJob.get(jobId) ?? [];
    list.push(seg);
    byJob.set(jobId, list);
  };
  const itemText = (name: unknown, description: unknown) => [str(name), str(description)].filter(Boolean).join(": ");

  for (const it of items) {
    add(it.job_id, { source: "job line item", text: itemText(it.name, it.description), quantity: it.quantity });
  }
  for (const inv of invoices) {
    // Work on a canceled or voided invoice may never have been done.
    if (["canceled", "voided"].includes((inv.status ?? "").toLowerCase()) || !Array.isArray(inv.items)) continue;
    for (const it of inv.items as Array<{ name?: unknown; description?: unknown } | null>) {
      add(inv.job_id, { source: "invoice line item", text: itemText(it?.name, it?.description) });
    }
  }

  const fetched = new Set(syncs.filter((s) => s.item_count !== null).map((s) => s.job_id));
  let earliest: string | null = null;
  const out = jobs.map((j): EquipmentJob => {
    if (j.scheduled_start && (!earliest || Date.parse(j.scheduled_start) < Date.parse(earliest))) earliest = j.scheduled_start;
    const own: Segment[] = [];
    if (str(j.description)) own.push({ source: "job description", text: j.description! });
    if (str(j.job_type)) own.push({ source: "job type", text: j.job_type! });
    if (str(j.notes)) own.push({ source: "job note", text: j.notes! });
    for (const tag of Array.isArray(j.job_tags) ? tagNames(j.job_tags) : []) own.push({ source: "job tag", text: tag });
    return {
      id: j.id,
      customerId: j.customer_id,
      addressId: str(j.address?.id),
      street: str(j.address?.street),
      unitLine: str(j.address?.street_line_2),
      city: str(j.address?.city),
      zip: str(j.address?.zip),
      scheduledStart: j.scheduled_start,
      completedAt: j.completed_at,
      createdAt: j.created_at,
      workStatus: j.work_status,
      segments: [...(byJob.get(j.id) ?? []), ...own],
    };
  });
  return {
    jobs: out,
    jobsMissingLineItems: jobs.filter((j) => !fetched.has(j.id)).length,
    jobsWithoutCustomer: jobs.filter((j) => !j.customer_id).length,
    earliestJob: earliest,
  };
}
