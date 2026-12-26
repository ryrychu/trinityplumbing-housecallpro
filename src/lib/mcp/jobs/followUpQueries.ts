// Supabase reads behind list_service_follow_ups. The rule itself is pure and
// lives in followUps.ts; these only load what it needs.
import { getSupabaseServerClient } from "@/lib/supabase/client";
import type { VisitJob } from "./followUps";

// PostgREST returns at most 1000 rows per request, so every job is paged in.
// ~3k jobs today: a few small requests, and `raw` itself is never sent back.
const PAGE_SIZE = 1000;
// A server that ignores range() would otherwise page forever. 100 pages is
// 100k jobs, ~30 times Trinity's history.
export const MAX_PAGES = 100;
const ID_CHUNK = 200;

const VISIT_COLUMNS =
  "id, customer_id, scheduled_start, work_status, notes, street:raw->address->>street, city:raw->address->>city, description:raw->>description, job_type:raw->job_fields->job_type->>name, created_at:raw->>created_at, completed_at:raw->work_timestamps->>completed_at";

interface VisitRow {
  id: string;
  customer_id: string | null;
  scheduled_start: string | null;
  work_status: string | null;
  notes: string | null;
  street: string | null;
  city: string | null;
  description: string | null;
  job_type: string | null;
  created_at: string | null;
  completed_at: string | null;
}

export interface FollowUpCustomer {
  id: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  phone: string | null;
  // The name, tags or customer notes say not to contact them.
  doNotContact?: boolean;
}

// HCP has no field for this. Trinity writes "(DNC)" in the first name, and
// sometimes spells it out in a note.
const DO_NOT_CONTACT = /\bd\.?n\.?c\b|\b(?:do\s+not|don['\u2019]?t)\s+(?:contact|call|text|e-?mail)\b/i;
export const saysDoNotContact = (...texts: (string | null | undefined)[]) => texts.some((t) => !!t && DO_NOT_CONTACT.test(t));

export async function listVisitHistory(): Promise<VisitJob[]> {
  const supabase = getSupabaseServerClient();
  const out: VisitJob[] = [];
  // Moves on by the rows actually returned and stops only at an empty page:
  // if PostgREST's max-rows is ever set below PAGE_SIZE, a short page is not
  // the end, and stepping by PAGE_SIZE would skip rows.
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) {
      // A partial history would list customers who were served since.
      throw new Error(`job history stopped after ${MAX_PAGES} pages (${out.length} jobs); is range() being ignored?`);
    }
    const { data, error } = await supabase
      .from("jobs")
      .select(VISIT_COLUMNS)
      .order("id", { ascending: true })
      .range(out.length, out.length + PAGE_SIZE - 1);
    if (error) throw new Error(`follow-up query failed: ${error.message}`);
    const rows = (data ?? []) as unknown as VisitRow[];
    if (rows.length === 0) break;
    for (const r of rows) {
      out.push({
        id: r.id,
        customerId: r.customer_id,
        scheduledStart: r.scheduled_start,
        completedAt: r.completed_at,
        createdAt: r.created_at,
        workStatus: r.work_status,
        street: r.street,
        city: r.city,
        description: r.description,
        jobType: r.job_type,
        // Only the answer leaves here, never the note.
        ...(saysDoNotContact(r.notes, r.description, r.job_type) && { doNotContact: true }),
      });
    }
  }
  return out;
}

// `phone` is the mobile number the mirror keeps; home and work numbers are
// only in raw, so fall back to them for customers with no mobile.
export async function getFollowUpCustomers(ids: string[]): Promise<FollowUpCustomer[]> {
  const supabase = getSupabaseServerClient();
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) chunks.push(ids.slice(i, i + ID_CHUNK));
  const read = (chunk: string[]) =>
    supabase
      .from("customers")
      .select("id, first_name, last_name, company, phone, tags, notes, home:raw->>home_number, work:raw->>work_number")
      .in("id", chunk);
  const out: FollowUpCustomer[] = [];
  // Together, not in turn: the follow-up list looks up a thousand or so.
  for (const { data, error } of await Promise.all(chunks.map(read))) {
    if (error) throw new Error(`follow-up query failed: ${error.message}`);
    for (const r of (data ?? []) as unknown as Array<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      company: string | null;
      phone: string | null;
      home: string | null;
      work: string | null;
      tags: string[] | null;
      notes: string | null;
    }>) {
      out.push({
        id: r.id,
        firstName: r.first_name,
        lastName: r.last_name,
        company: r.company,
        phone: r.phone?.trim() || r.home?.trim() || r.work?.trim() || null,
        doNotContact: saysDoNotContact(r.first_name, r.last_name, r.company, r.notes, ...(r.tags ?? [])),
      });
    }
  }
  return out;
}
