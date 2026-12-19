// What a domain's registration state means for someone waiting to buy it, in
// plain words for Slack.
//
// The .com life cycle this follows (other registries are similar):
//   1. Registered, expiry date in the future: nothing to do.
//   2. Expiry passes without renewal. Verisign extends the name a year on its
//      own and marks it "auto renew period" for up to 45 days, so the expiry
//      date jumps forward even though the owner did not pay. The registrar
//      usually puts it on "client hold" and may sell it at its own
//      expired-domain auction (GoDaddy Auctions for names GoDaddy registered).
//   3. "redemption period", 30 days: the registrar deleted it; only the owner
//      can restore it. "pending delete" may be listed alongside it.
//   4. "pending delete" alone, 5 days, then it drops and anyone can register it.
//   5. Not registered (RDAP 404).
import type { DomainState } from "./rdap";

export type Phase = "unregistered" | "pending_delete" | "redemption" | "expired" | "hold" | "active";

const TZ = "America/New_York";
const DAY_MS = 86_400_000;

function has(s: DomainState, status: string): boolean {
  return s.statuses.includes(status);
}

function expiryMs(s: DomainState): number | null {
  if (!s.expiresAt) return null;
  const ms = Date.parse(s.expiresAt);
  return Number.isNaN(ms) ? null : ms;
}

export function phaseOf(s: DomainState, now: Date): Phase {
  if (!s.registered) return "unregistered";
  // Redemption is checked first: in EPP a name in redemption already carries
  // the pendingDelete status, so RDAP can list "pending delete" alongside
  // "redemption period" for the whole 30 days. Only "pending delete" without
  // "redemption period" is the final 5 days.
  if (has(s, "redemption period") || has(s, "pending restore")) return "redemption";
  if (has(s, "pending delete")) return "pending_delete";
  const exp = expiryMs(s);
  if (has(s, "auto renew period") || (exp !== null && exp < now.getTime())) return "expired";
  if (has(s, "client hold") || has(s, "server hold")) return "hold";
  return "active";
}

export function sameState(a: DomainState, b: DomainState): boolean {
  const sa = [...a.statuses].sort();
  const sb = [...b.statuses].sort();
  return (
    a.registered === b.registered &&
    sa.length === sb.length &&
    sa.every((s, i) => s === sb[i]) &&
    expiryMs(a) === expiryMs(b) &&
    (a.registrar ?? null) === (b.registrar ?? null)
  );
}

function day(iso: string | null): string {
  if (!iso) return "no expiry date listed";
  return new Date(iso).toLocaleDateString("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" });
}

function statusList(s: DomainState): string {
  return s.statuses.length ? s.statuses.join(", ") : "none listed";
}

function meaning(s: DomainState, now: Date): string {
  switch (phaseOf(s, now)) {
    case "unregistered":
      return (
        "Nobody owns it. It can be registered now, first come first served, at any registrar " +
        "(GoDaddy included) for the normal price. Register it today before someone else does."
      );
    case "pending_delete":
      return (
        "It is in pending delete, the last step before the registry releases it. Nobody can renew or " +
        "auction it now. It drops about 5 days after this status appeared, and then whoever registers it " +
        "first gets it. Backorder services (GoDaddy Backorders, DropCatch, SnapNames) try to grab names the " +
        "second they drop; place a backorder now for the best chance. If several people backorder it at the " +
        "same service, that service auctions it among them."
      );
    case "redemption":
      return (
        "Its registrar has deleted it. For about 30 days only the current owner can pay to restore it. If " +
        "they don't, it moves to pending delete and drops about 5 days after that, roughly 35 days from " +
        "when this started. There is no public auction at this stage; a backorder is the way to try for it."
      );
    case "expired":
      return (
        "It has expired and the owner has not renewed it. This is when the registrar can sell it at an " +
        "expired-domain auction, usually 3 to 5 weeks after the expiry date (GoDaddy Auctions if GoDaddy is " +
        "the registrar). Check the registrar's auction listings and be ready to bid. The owner can still " +
        "renew it until the registrar deletes it."
      );
    case "hold":
      return (
        "It is on hold, so any website or email on it has stopped working. Registrars usually do this when " +
        "a name is not renewed. Nothing to bid on yet; the next steps are an expired-domain auction or the " +
        "redemption period."
      );
    case "active": {
      const exp = expiryMs(s);
      if (exp === null) return "It is registered. Nothing to bid on yet.";
      const days = Math.ceil((exp - now.getTime()) / DAY_MS);
      return `It is registered and expires ${day(s.expiresAt)}, in ${days} day${days === 1 ? "" : "s"}. Nothing to bid on yet.`;
    }
  }
}

function snapshot(s: DomainState): string {
  if (!s.registered) return "not registered.";
  return `registered with ${s.registrar ?? "an unnamed registrar"}; expires ${day(s.expiresAt)}; status: ${statusList(s)}.`;
}

function changes(prev: DomainState, cur: DomainState): string[] {
  const lines: string[] = [];

  if (prev.registered !== cur.registered) {
    lines.push(`• Registration: ${prev.registered ? "registered → not registered" : "not registered → registered"}`);
  }

  const added = cur.statuses.filter((s) => !prev.statuses.includes(s));
  const removed = prev.statuses.filter((s) => !cur.statuses.includes(s));
  if (added.length || removed.length) {
    const parts: string[] = [];
    if (added.length) parts.push(`added ${added.join(", ")}`);
    if (removed.length) parts.push(`removed ${removed.join(", ")}`);
    lines.push(`• Status: ${parts.join("; ")} (now: ${statusList(cur)})`);
  }

  const pe = expiryMs(prev);
  const ce = expiryMs(cur);
  if (pe !== ce && cur.registered) {
    let note = "";
    if (pe !== null && ce !== null && ce > pe) {
      // The registry's automatic one-year extension after expiry looks exactly
      // like a renewal in the date alone.
      note = has(cur, "auto renew period")
        ? " (the registry's automatic extension after expiry, not a renewal by the owner)"
        : " (renewed)";
    }
    lines.push(`• Expiry: ${day(prev.expiresAt)} → ${day(cur.expiresAt)}${note}`);
  }

  if ((prev.registrar ?? null) !== (cur.registrar ?? null) && cur.registered) {
    lines.push(`• Registrar: ${prev.registrar ?? "none listed"} → ${cur.registrar ?? "none listed"}`);
  }

  return lines;
}

/**
 * The Slack text. `prev` null = the first time this domain is checked.
 */
export function buildMessage(domain: string, prev: DomainState | null, cur: DomainState, now: Date): string {
  const what = `What it means: ${meaning(cur, now)}`;
  if (!prev) {
    return [
      `*Domain watch:* Now watching ${domain}. I'll post here when its registration changes.`,
      `Right now: ${snapshot(cur)}`,
      what,
    ].join("\n");
  }
  return [`*Domain watch:* ${domain} changed.`, ...changes(prev, cur), what].join("\n");
}
