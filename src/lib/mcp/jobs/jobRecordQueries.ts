// What a job's record says was done and where: its line items, the items on
// its invoices, and its address. Used by get_job and get_customer_history.
import { getSupabaseServerClient } from "@/lib/supabase/client";

const PAGE_SIZE = 1000;
const ID_CHUNK = 200;

export interface JobLineItem {
  name: string | null;
  description: string | null;
  kind: string | null;
  quantity: number | null;
  amountCents: number | null;
  source: "job" | "invoice";
}

export interface JobRecord {
  street: string | null;
  city: string | null;
  lineItems: JobLineItem[];
  // False when HouseCall Pro's line items for this job were never copied, so
  // an empty list doesn't mean nothing was on the job.
  lineItemsStored: boolean;
}

interface ItemRow {
  job_id: string;
  name: string | null;
  description: string | null;
  kind: string | null;
  quantity: number | string | null;
  amount_cents: number | string | null;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
// Postgres numerics can arrive as strings.
const num = (v: unknown) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
const same = (a: string | null, b: string | null) =>
  (a ?? "").replace(/\s+/g, " ").toLowerCase() === (b ?? "").replace(/\s+/g, " ").toLowerCase();

// Every matching row, or an error: a short read must not pass as the full list.
async function readAll<T>(table: string, columns: string, idColumn: string, ids: string[], orderBy: string[]): Promise<T[]> {
  const supabase = getSupabaseServerClient();
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK);
    let read = 0;
    let total: number | null = null;
    do {
      let query = supabase.from(table).select(columns, { count: "exact" }).in(idColumn, chunk);
      for (const column of orderBy) query = query.order(column, { ascending: true });
      const { data, error, count } = await query.range(read, read + PAGE_SIZE - 1);
      if (error) throw new Error(`job record query failed on ${table}: ${error.message}`);
      if (count === null) throw new Error(`job record query on ${table} returned no row count`);
      total ??= count;
      const rows = (data ?? []) as unknown as T[];
      if (rows.length === 0 && read < total) throw new Error(`job record query on ${table} stopped at ${read} of ${total} rows`);
      read += rows.length;
      out.push(...rows);
    } while (read < total);
  }
  return out;
}

export async function getJobRecords(jobIds: string[]): Promise<Map<string, JobRecord>> {
  const ids = Array.from(new Set(jobIds));
  if (ids.length === 0) return new Map();
  const [jobs, items, syncs, invoices] = await Promise.all([
    readAll<{ id: string; street: string | null; city: string | null }>(
      "jobs",
      "id, street:raw->address->>street, city:raw->address->>city",
      "id",
      ids,
      ["id"]
    ),
    readAll<ItemRow>(
      "job_line_items",
      "job_id, name, description, kind, quantity, amount_cents",
      "job_id",
      ids,
      ["job_id", "position", "id"]
    ),
    readAll<{ job_id: string; item_count: number | null }>("job_line_item_syncs", "job_id, item_count", "job_id", ids, ["job_id"]),
    readAll<{ job_id: string; status: string | null; items: unknown }>(
      "invoices",
      "id, job_id, status, items:raw->items",
      "job_id",
      ids,
      ["id"]
    ),
  ]);

  const stored = new Set(syncs.filter((s) => s.item_count !== null).map((s) => s.job_id));
  const out = new Map<string, JobRecord>();
  for (const j of jobs) {
    out.set(j.id, { street: str(j.street), city: str(j.city), lineItems: [], lineItemsStored: stored.has(j.id) });
  }
  for (const it of items) {
    out.get(it.job_id)?.lineItems.push({
      name: str(it.name),
      description: str(it.description),
      kind: str(it.kind),
      quantity: num(it.quantity),
      amountCents: num(it.amount_cents),
      source: "job",
    });
  }
  for (const inv of invoices) {
    // Work on a canceled or voided invoice may never have been done.
    if (["canceled", "voided"].includes((inv.status ?? "").toLowerCase()) || !Array.isArray(inv.items)) continue;
    const list = out.get(inv.job_id)?.lineItems;
    for (const it of inv.items as Array<{ name?: unknown; description?: unknown } | null>) {
      const name = str(it?.name);
      const description = str(it?.description);
      // An invoice normally repeats the job's items; only add what's new.
      if (!list || (!name && !description)) continue;
      if (list.some((x) => same(x.name, name) && same(x.description, description))) continue;
      list.push({ name, description, kind: null, quantity: null, amountCents: null, source: "invoice" });
    }
  }
  return out;
}
