// Resend's REST API, broadcasts and contacts only (fetch, no SDK).
//
// Errors carry the HTTP status and nothing else: response bodies can echo
// addresses, and the key must never reach a log or a chat window.
const BASE = "https://api.resend.com";
const TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;
// Resend rate limits per second, and one confirm makes several calls in a row.
// A 429 means the request was not processed, so retrying is safe even for a send.
const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_WAIT_MS = 1_100;

export interface ResendConfig {
  apiKey: string;
  segmentId: string;
}

// Null means "not set up yet". The segment has no default: a broadcast must never
// fall back to some other list.
export function resendConfig(): ResendConfig | null {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const segmentId = process.env.NEWSLETTER_RESEND_SEGMENT_ID?.trim();
  return apiKey && segmentId ? { apiKey, segmentId } : null;
}

export interface BroadcastSummary {
  id: string;
  name: string | null;
  status: string;
}

export interface Broadcast extends BroadcastSummary {
  subject: string | null;
  html: string | null;
  segment_id?: string | null;
  // The older name for segment_id, still returned by the API.
  audience_id?: string | null;
}

async function request(apiKey: string, method: "GET" | "POST", path: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      ...(method === "POST" ? { body: "{}" } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status !== 429 || attempt >= RATE_LIMIT_RETRIES) return res;
    await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_WAIT_MS));
  }
}

async function getJson<T>(apiKey: string, path: string): Promise<T> {
  const res = await request(apiKey, "GET", path);
  if (!res.ok) throw new Error(`Resend GET failed with status ${res.status}`);
  return (await res.json()) as T;
}

// Follows has_more until the list ends.
async function listAll<T extends { id: string }>(apiKey: string, path: string): Promise<T[]> {
  const out: T[] = [];
  const separator = path.includes("?") ? "&" : "?";
  let after: string | null = null;
  for (;;) {
    const cursor: string = after ? `&after=${encodeURIComponent(after)}` : "";
    const page: { data?: T[]; has_more?: boolean } = await getJson(
      apiKey,
      `${path}${separator}limit=${PAGE_SIZE}${cursor}`
    );
    const rows = page.data ?? [];
    out.push(...rows);
    if (!page.has_more || rows.length === 0) return out;
    after = rows[rows.length - 1].id;
  }
}

export function listBroadcasts(config: ResendConfig): Promise<BroadcastSummary[]> {
  return listAll<BroadcastSummary>(config.apiKey, "/broadcasts");
}

export function getBroadcast(config: ResendConfig, id: string): Promise<Broadcast> {
  return getJson<Broadcast>(config.apiKey, `/broadcasts/${encodeURIComponent(id)}`);
}

// People a broadcast to this segment would reach. Counts only, so no address
// leaves this function.
export async function countSubscribedContacts(config: ResendConfig): Promise<number> {
  const contacts = await listAll<{ id: string; unsubscribed?: boolean }>(
    config.apiKey,
    `/contacts?segment_id=${encodeURIComponent(config.segmentId)}`
  );
  return contacts.filter((c) => c.unsubscribed !== true).length;
}

// "rejected": Resend refused it, so nothing went out and a retry is safe.
// "unknown": a timeout or 5xx, so it may have gone out. Never retry on this.
export type SendOutcome = "sent" | "rejected" | "unknown";

export async function sendBroadcast(config: ResendConfig, id: string): Promise<SendOutcome> {
  try {
    const res = await request(config.apiKey, "POST", `/broadcasts/${encodeURIComponent(id)}/send`);
    if (res.ok) return "sent";
    console.error(`[newsletter] broadcast send failed with status ${res.status}`);
    return res.status >= 400 && res.status < 500 ? "rejected" : "unknown";
  } catch (err) {
    console.error("[newsletter] broadcast send threw:", err instanceof Error ? err.name : "unknown error");
    return "unknown";
  }
}
