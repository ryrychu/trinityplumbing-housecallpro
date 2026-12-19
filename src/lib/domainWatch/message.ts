// What a domain's registration record means for someone waiting to buy it, in
// plain words for Slack.
//
// The .com life cycle this follows:
//   1. Registered, expiry date in the future.
//   2. The expiry date passes. Verisign extends the name a year by itself, so
//      the expiry date jumps forward whether or not the owner paid. It may add
//      "auto renew period", but it does not always show (the live record on
//      2026-12-19 rolled from Dec 8, 2026 to Dec 8, 2027 with no such status).
//      The registrar may put the name on "client hold" and may sell it at its
//      own expired-domain auction (GoDaddy Auctions for GoDaddy names).
//   3. "redemption period", 30 days: the registrar deleted it; only the owner
//      can restore it ("pending restore" while they do). "pending delete" may
//      be listed alongside it.
//   4. "pending delete" alone, 5 days, then it drops and anyone can register it.
//   5. Not registered (RDAP not-found).
//
// RDAP cannot see auctions, so no message ever says there is nothing to bid on.
// Step 2 is invisible in RDAP except through the dates, so it is reported as
// possible, never certain, unless a hold status backs it up.
import type { DomainState } from "./rdap";

export type Phase =
  | "unregistered"
  | "pending_restore"
  | "redemption"
  | "pending_delete"
  | "expired_hold"
  | "maybe_expired"
  | "hold"
  | "registered";

const TZ = "America/New_York";
const DAY_MS = 86_400_000;
// Verisign's auto-renew grace period. GoDaddy's expired-domain auctions and
// the move to redemption both happen inside it.
const GRACE_DAYS = 45;

const AUCTION_NOTE =
  "RDAP shows only the registry record. It cannot see auctions or backorders, so check GoDaddy Auctions " +
  "(auctions.godaddy.com) directly.";

function has(s: DomainState, status: string): boolean {
  return s.statuses.includes(status);
}

function ms(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

function onHold(s: DomainState): boolean {
  return has(s, "client hold") || has(s, "server hold");
}

/**
 * The expiry date moved to `year`, same month, day and time. A Feb 29 date
 * becomes Feb 28 in a non-leap year (setUTCFullYear would roll it to Mar 1).
 */
function inYear(exp: Date, year: number): Date {
  const month = exp.getUTCMonth();
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month,
      Math.min(exp.getUTCDate(), daysInMonth),
      exp.getUTCHours(),
      exp.getUTCMinutes(),
      exp.getUTCSeconds(),
      exp.getUTCMilliseconds()
    )
  );
}

/** The most recent anniversary of the expiry date that is not in the future. */
export function lastExpiryAnniversary(s: DomainState, now: Date): Date | null {
  const exp = ms(s.expiresAt);
  if (exp === null) return null;
  const d = inYear(new Date(exp), now.getUTCFullYear());
  return d.getTime() > now.getTime() ? inYear(new Date(exp), now.getUTCFullYear() - 1) : d;
}

/**
 * The registry itself shows the name past expiry: the expiry date is behind
 * us, or "auto renew period" is listed. The other signals (a roll-forward, a
 * recent anniversary) are inferred from dates and could be an on-time renewal.
 */
function expiryConfirmed(cur: DomainState, now: Date): boolean {
  const exp = ms(cur.expiresAt);
  return (exp !== null && exp < now.getTime()) || has(cur, "auto renew period");
}

/**
 * Why the name may have expired, in words, or null if nothing points that way.
 * `prev` is the last saved state (null on the first check).
 */
function expirySignal(prev: DomainState | null, cur: DomainState, now: Date): string | null {
  const exp = ms(cur.expiresAt);
  const prevExp = prev ? ms(prev.expiresAt) : null;

  if (exp !== null && exp < now.getTime()) {
    return `its expiry date (${day(cur.expiresAt)}) has passed`;
  }
  if (prev && prevExp !== null && exp !== null && prevExp <= now.getTime() && exp > prevExp) {
    return `its expiry date moved from ${day(prev.expiresAt)} to ${day(cur.expiresAt)} after the old date had passed`;
  }
  if (has(cur, "auto renew period")) {
    return "the registry lists it in the auto-renew period, which starts when a name reaches its expiry date";
  }
  const anniversary = lastExpiryAnniversary(cur, now);
  if (anniversary) {
    const daysAgo = Math.floor((now.getTime() - anniversary.getTime()) / DAY_MS);
    if (daysAgo <= GRACE_DAYS) {
      const ago = daysAgo === 0 ? "today" : `${daysAgo} day${daysAgo === 1 ? "" : "s"} ago`;
      return `its yearly expiry date (${day(anniversary.toISOString())}) passed ${ago}`;
    }
  }
  return null;
}

export function phaseOf(prev: DomainState | null, cur: DomainState, now: Date): Phase {
  if (!cur.registered) return "unregistered";
  if (has(cur, "pending restore")) return "pending_restore";
  // Redemption is checked before pending delete: in EPP a name in redemption
  // already carries pendingDelete, so RDAP can list "pending delete" alongside
  // "redemption period" for the whole 30 days.
  if (has(cur, "redemption period")) return "redemption";
  if (has(cur, "pending delete")) return "pending_delete";
  if (expirySignal(prev, cur, now) !== null) {
    // "Expired and not renewed" needs both the registry showing it past expiry
    // and a hold. A hold with only an inferred expiry stays "may have expired".
    return onHold(cur) && expiryConfirmed(cur, now) ? "expired_hold" : "maybe_expired";
  }
  if (onHold(cur)) return "hold";
  return "registered";
}

export function sameState(a: DomainState, b: DomainState): boolean {
  const sa = [...a.statuses].sort();
  const sb = [...b.statuses].sort();
  return (
    a.registered === b.registered &&
    sa.length === sb.length &&
    sa.every((s, i) => s === sb[i]) &&
    ms(a.expiresAt) === ms(b.expiresAt) &&
    ms(a.lastChangedAt) === ms(b.lastChangedAt) &&
    (a.registrar ?? null) === (b.registrar ?? null)
  );
}

function day(iso: string | null): string {
  if (!iso) return "no date listed";
  return new Date(iso).toLocaleDateString("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" });
}

function dayTime(iso: string | null): string {
  if (!iso) return "no date listed";
  return (
    new Date(iso).toLocaleString("en-US", {
      timeZone: TZ,
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })
      // Newer ICU puts a narrow no-break space before AM/PM.
      .replace(/ /g, " ") + " Eastern"
  );
}

function statusList(s: DomainState): string {
  return s.statuses.length ? s.statuses.join(", ") : "none listed";
}

function meaning(prev: DomainState | null, cur: DomainState, now: Date): string {
  const why = expirySignal(prev, cur, now);
  switch (phaseOf(prev, cur, now)) {
    case "unregistered":
      return (
        "Nobody owns it. It can be registered now, first come first served, at any registrar " +
        "(GoDaddy included) for the normal price. Register it today before someone else does."
      );
    case "pending_restore":
      return (
        "The owner has asked to restore it from the redemption period, so it is going back to them. " +
        "A backorder placed now will most likely be wasted."
      );
    case "redemption":
      return (
        "Its registrar has deleted it. For about 30 days only the current owner can pay to restore it. If " +
        "they don't, it moves to pending delete and drops about 5 days after that, roughly 35 days from " +
        "when this started. A backorder is the usual way to try for it from here."
      );
    case "pending_delete":
      return (
        "It is in pending delete, the last step before the registry releases it. Nobody can renew it now. " +
        "It drops about 5 days after this status appeared, and then whoever registers it first gets it. " +
        "Backorder services (GoDaddy Backorders, DropCatch, SnapNames) try to grab names the second they " +
        "drop; place a backorder now for the best chance. If several people backorder it at the same " +
        "service, that service auctions it among them."
      );
    case "expired_hold":
      return (
        `It has expired and not been renewed: ${why}, and the registrar has put it on hold, so any website ` +
        "or email on it has stopped working. GoDaddy may list it in its expired-domain auction now (usually " +
        "3 to 5 weeks after expiry). The owner can still renew it until the registrar deletes it."
      );
    case "maybe_expired":
      return (
        `It may have expired: ${why}` +
        (onHold(cur) ? ", and the registrar has put it on hold, so any website or email on it has stopped working" : "") +
        ". When a name expires the registry moves the expiry date forward a " +
        "year by itself, so the new date does not prove the owner renewed. If they did not, the name is " +
        "in the registrar's hands and GoDaddy may list it in its expired-domain auction, usually 3 to 5 " +
        "weeks after expiry. Check GoDaddy Auctions now."
      );
    case "hold":
      return (
        "It is on hold, so any website or email on it has stopped working. Registrars usually do this " +
        "when a name is not renewed."
      );
    case "registered": {
      const exp = ms(cur.expiresAt);
      if (exp === null) return "RDAP shows it registered, with no hold or deletion status.";
      const days = Math.ceil((exp - now.getTime()) / DAY_MS);
      return (
        `RDAP shows it registered until ${day(cur.expiresAt)} (in ${days} day${days === 1 ? "" : "s"}), ` +
        "with no hold or deletion status."
      );
    }
  }
}

function snapshot(s: DomainState): string {
  if (!s.registered) return "not registered.";
  return (
    `registered with ${s.registrar ?? "an unnamed registrar"}; expires ${day(s.expiresAt)}; ` +
    `status: ${statusList(s)}; record last changed ${dayTime(s.lastChangedAt)}.`
  );
}

function changes(prev: DomainState, cur: DomainState, now: Date): string[] {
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

  if (cur.registered) {
    const pe = ms(prev.expiresAt);
    const ce = ms(cur.expiresAt);
    if (pe !== ce) {
      let note = "";
      if (pe !== null && ce !== null && ce > pe) {
        note =
          pe <= now.getTime()
            ? " (moved after the old date passed: the registry does this by itself at expiry, so it is not proof of renewal)"
            : " (moved before the old date: the owner renewed early)";
      }
      lines.push(`• Expiry: ${day(prev.expiresAt)} → ${day(cur.expiresAt)}${note}`);
    }

    if (ms(prev.lastChangedAt) !== ms(cur.lastChangedAt)) {
      lines.push(
        `• Record last changed: ${dayTime(prev.lastChangedAt)} → ${dayTime(cur.lastChangedAt)} (the registrar edited the record)`
      );
    }

    if ((prev.registrar ?? null) !== (cur.registrar ?? null)) {
      lines.push(`• Registrar: ${prev.registrar ?? "none listed"} → ${cur.registrar ?? "none listed"}`);
    }
  }

  return lines;
}

/**
 * The Slack text. `prev` null = the first time this domain is checked.
 */
export function buildMessage(domain: string, prev: DomainState | null, cur: DomainState, now: Date): string {
  const what = [`What it means: ${meaning(prev, cur, now)}`, ...(cur.registered ? [AUCTION_NOTE] : [])];
  if (!prev) {
    return [
      `*Domain watch:* Now watching ${domain}. I'll post here when its registration record changes.`,
      `Right now: ${snapshot(cur)}`,
      ...what,
    ].join("\n");
  }
  return [`*Domain watch:* ${domain} changed.`, ...changes(prev, cur, now), ...what].join("\n");
}
