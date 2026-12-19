// Domain registration status from RDAP, the free public successor to WHOIS.
// No account or API key.
//
// .com and .net go straight to Verisign, the registry that runs them, so a 404
// there is the registry itself saying the name is not registered. Other
// endings go through rdap.org, which redirects to the right registry; its 404
// is trusted the same way, which is only as good as rdap.org's registry list.
//
// Anything other than a clean 200 domain answer or a 404 THROWS: a timeout, a
// 5xx, a 429 or a garbled body must never read as "not registered", or the
// watcher would post a false "available" alert.
const TIMEOUT_MS = 10_000;

const VERISIGN_TLDS = new Set(["com", "net"]);

export type DomainState = {
  registered: boolean;
  /** RDAP status codes, lower-case and sorted ("client hold", "pending delete" …). */
  statuses: string[];
  /** ISO 8601, or null when the registry gives no expiration event. */
  expiresAt: string | null;
  registrar: string | null;
};

export class RdapLookupError extends Error {
  constructor(domain: string, reason: string) {
    super(`[domain-watch] RDAP lookup for ${domain} failed: ${reason}`);
    this.name = "RdapLookupError";
  }
}

export function rdapUrl(domain: string): string {
  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  return VERISIGN_TLDS.has(tld)
    ? `https://rdap.verisign.com/${tld}/v1/domain/${domain}`
    : `https://rdap.org/domain/${domain}`;
}

type RdapEntity = {
  roles?: unknown;
  vcardArray?: unknown;
};

type RdapDomain = {
  objectClassName?: unknown;
  ldhName?: unknown;
  status?: unknown;
  events?: unknown;
  entities?: unknown;
};

function registrarName(entities: unknown): string | null {
  if (!Array.isArray(entities)) return null;
  for (const e of entities as RdapEntity[]) {
    if (!Array.isArray(e?.roles) || !e.roles.includes("registrar")) continue;
    // jCard: ["vcard", [[name, params, type, value], ...]]
    const props = Array.isArray(e.vcardArray) ? e.vcardArray[1] : null;
    if (!Array.isArray(props)) continue;
    for (const p of props) {
      if (Array.isArray(p) && p[0] === "fn" && typeof p[3] === "string" && p[3].trim()) return p[3].trim();
    }
  }
  return null;
}

function expirationDate(events: unknown): string | null {
  if (!Array.isArray(events)) return null;
  for (const ev of events) {
    if (ev?.eventAction === "expiration" && typeof ev.eventDate === "string") {
      const ms = Date.parse(ev.eventDate);
      if (!Number.isNaN(ms)) return new Date(ms).toISOString();
    }
  }
  return null;
}

export async function lookupDomain(
  domain: string,
  fetchImpl: typeof fetch = fetch
): Promise<DomainState> {
  let res: Response;
  try {
    res = await fetchImpl(rdapUrl(domain), {
      headers: { Accept: "application/rdap+json, application/json" },
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new RdapLookupError(domain, err instanceof Error ? err.message : String(err));
  }

  if (res.status === 404) {
    return { registered: false, statuses: [], expiresAt: null, registrar: null };
  }
  if (!res.ok) throw new RdapLookupError(domain, `HTTP ${res.status}`);

  let body: RdapDomain;
  try {
    body = (await res.json()) as RdapDomain;
  } catch {
    throw new RdapLookupError(domain, "response was not JSON");
  }

  if (body?.objectClassName !== "domain") {
    throw new RdapLookupError(domain, "response is not a domain record");
  }
  if (typeof body.ldhName !== "string" || body.ldhName.toLowerCase() !== domain) {
    throw new RdapLookupError(domain, `response is for ${String(body.ldhName)}`);
  }

  const statuses = Array.isArray(body.status)
    ? Array.from(
        new Set(
          body.status.filter((s): s is string => typeof s === "string").map((s) => s.trim().toLowerCase())
        )
      ).sort()
    : [];

  return {
    registered: true,
    statuses,
    expiresAt: expirationDate(body.events),
    registrar: registrarName(body.entities),
  };
}
