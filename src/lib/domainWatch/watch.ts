// Daily domain watch: look each domain up in RDAP, compare with the last state
// saved in domain_watch (migration 0012), and post to Slack only when it
// changed, plus once the first time a domain is checked.
//
// POST FIRST, SAVE SECOND, the reverse of notifications_sent. Here a lost alert
// is the expensive mistake (the name drops and someone else gets it), and a
// repeat is cheap (one extra message the next day). So the new state is saved
// only after Slack accepts the post; a failed post leaves the old state and the
// next run posts again.
//
// A failed lookup changes nothing: no post, no save, not even checked_at, so a
// stale checked_at is the sign the lookups are failing.
import type { SupabaseClient } from "@supabase/supabase-js";
import { postSlack, slackAlertsEnabled } from "@/lib/slack/client";
import { lookupDomain, SUPPORTED_TLDS, tldOf, type DomainState } from "./rdap";
import { buildMessage, sameState } from "./message";

const TABLE = "domain_watch";
const DEFAULT_DOMAINS = ["trinityplumbingandhvac.com"];
// A watch list, not a portfolio scan: each domain is one sequential lookup
// with a 10s timeout inside one function run.
const MAX_DOMAINS = 20;
// Letters, digits and hyphens per label, at least two labels. Rejects URLs,
// paths and anything else that should not be pasted into the RDAP URL.
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export type StoredRow = {
  domain: string;
  registered: boolean;
  statuses: string[];
  expires_at: string | null;
  registrar: string | null;
  last_changed_at: string | null;
  checked_at: string;
  changed_at: string;
};

export type Outcome = "posted" | "unchanged" | "lookup_failed" | "post_failed" | "alerts_off";

export type DomainResult = { domain: string; outcome: Outcome };

/** Outcomes that mean the run did not do its job for that domain. */
export function isFailure(outcome: Outcome): boolean {
  return outcome === "lookup_failed" || outcome === "post_failed";
}

/**
 * DOMAIN_WATCH_DOMAINS, comma-separated; unset or blank = trinityplumbingandhvac.com.
 * .com and .net only (see rdap.ts); anything else is skipped with a log line.
 */
export function watchedDomains(): string[] {
  const raw = process.env.DOMAIN_WATCH_DOMAINS?.trim();
  if (!raw) return [...DEFAULT_DOMAINS];

  const out: string[] = [];
  for (const entry of raw.split(",")) {
    const d = entry.trim().toLowerCase().replace(/\.$/, "");
    if (!d) continue;
    if (!DOMAIN_RE.test(d)) {
      console.warn(`[domain-watch] skipped '${entry.trim()}': not a plain domain name`);
      continue;
    }
    if (!SUPPORTED_TLDS.has(tldOf(d))) {
      console.warn(`[domain-watch] skipped '${d}': only .com and .net can be checked reliably`);
      continue;
    }
    if (!out.includes(d)) out.push(d);
  }
  if (out.length > MAX_DOMAINS) {
    console.warn(`[domain-watch] watching the first ${MAX_DOMAINS} of ${out.length} domains`);
    return out.slice(0, MAX_DOMAINS);
  }
  return out;
}

function slackWebhook(): string | undefined {
  return process.env.DOMAIN_WATCH_SLACK_WEBHOOK || process.env.SLACK_WEBHOOK_SCHEDULE;
}

function fromRow(r: StoredRow): DomainState {
  return {
    registered: r.registered,
    statuses: [...(r.statuses ?? [])].sort(),
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    registrar: r.registrar,
    lastChangedAt: r.last_changed_at ? new Date(r.last_changed_at).toISOString() : null,
  };
}

/**
 * THROWS if the saved state cannot be read: posting without it would treat
 * every domain as a first run and post again.
 */
async function loadStates(supabase: SupabaseClient, domains: string[]): Promise<Map<string, StoredRow>> {
  const { data, error } = await supabase
    .from(TABLE)
    .select("domain, registered, statuses, expires_at, registrar, last_changed_at, checked_at, changed_at")
    .in("domain", domains);
  if (error) throw new Error(`[domain-watch] could not read ${TABLE}: ${error.message}`);
  return new Map(((data ?? []) as StoredRow[]).map((r) => [r.domain, r]));
}

async function checkOne(
  supabase: SupabaseClient,
  domain: string,
  saved: StoredRow | undefined,
  now: Date
): Promise<Outcome> {
  let cur: DomainState;
  try {
    cur = await lookupDomain(domain);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return "lookup_failed";
  }

  const prev = saved ? fromRow(saved) : null;
  const nowIso = now.toISOString();

  if (prev && sameState(prev, cur)) {
    const { error } = await supabase.from(TABLE).update({ checked_at: nowIso }).eq("domain", domain);
    if (error) console.error(`[domain-watch] could not stamp checked_at for ${domain}: ${error.message}`);
    return "unchanged";
  }

  if (!slackAlertsEnabled()) {
    // Saving here would swallow the alert for good: once alerts are on, the
    // state would already match and nothing would post.
    console.log(`[domain-watch] ${domain} ${prev ? "changed" : "first check"}; not posted, SLACK_ALERTS_ENABLED is off`);
    return "alerts_off";
  }

  const posted = await postSlack(slackWebhook(), buildMessage(domain, prev, cur, now));
  if (!posted) return "post_failed";

  const row: StoredRow = {
    domain,
    registered: cur.registered,
    statuses: cur.statuses,
    expires_at: cur.expiresAt,
    registrar: cur.registrar,
    last_changed_at: cur.lastChangedAt,
    checked_at: nowIso,
    changed_at: nowIso,
  };
  const { error } = await supabase.from(TABLE).upsert(row, { onConflict: "domain" });
  if (error) {
    // Posted but not saved: tomorrow's run posts the same change again.
    console.error(`[domain-watch] posted but could not save ${domain}: ${error.message}`);
  }
  return "posted";
}

export async function runDomainWatch(supabase: SupabaseClient, now: Date): Promise<DomainResult[]> {
  const domains = watchedDomains();
  if (domains.length === 0) return [];

  const saved = await loadStates(supabase, domains);
  const results: DomainResult[] = [];
  for (const domain of domains) {
    results.push({ domain, outcome: await checkOne(supabase, domain, saved.get(domain), now) });
  }
  return results;
}
