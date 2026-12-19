// Domain registration status from RDAP, the free public successor to WHOIS.
// No account or API key.
//
// Only .com and .net are supported, and they go straight to Verisign, the
// registry that runs them. A 404 counts as "not registered" only when it is
// the registry itself saying so: it came from rdap.verisign.com, its
// Content-Type is application/rdap+json, and its body is either empty or an
// RDAP error with errorCode 404. Verisign's real not-found reply (checked
// 2026-12-19, .com and .net) is a 404 with that content type and an EMPTY
// body. (A redirector such as rdap.org also answers 404 for endings it has no
// registry for, which would read as a false "available", so it is not used.)
//
// Anything else THROWS: a timeout, a 5xx, a 429, a 404 from elsewhere or with
// another content type (an HTML error page from a proxy or CDN), a JSON 404
// with another errorCode, a garbled body or a record for another name must
// never read as "not registered", or the watcher would post a false
// "available" alert.
//
// RDAP shows the registry record only. It cannot see registrar auctions,
// backorders or sale listings.
const TIMEOUT_MS = 10_000;
const REGISTRY_HOST = "rdap.verisign.com";

export const SUPPORTED_TLDS = new Set(["com", "net"]);

export type DomainState = {
  registered: boolean;
  /** RDAP status codes, lower-case and sorted ("client hold", "pending delete" …). */
  statuses: string[];
  /** ISO 8601, or null when the registry gives no expiration event. */
  expiresAt: string | null;
  registrar: string | null;
  /**
   * The registry's "last changed" event, ISO 8601: when the registrar last
   * edited the record. Not "last update of RDAP database", which moves daily.
   */
  lastChangedAt: string | null;
};

export const UNREGISTERED: DomainState = {
  registered: false,
  statuses: [],
  expiresAt: null,
  registrar: null,
  lastChangedAt: null,
};

export class RdapLookupError extends Error {
  constructor(domain: string, reason: string) {
    super(`[domain-watch] RDAP lookup for ${domain} failed: ${reason}`);
    this.name = "RdapLookupError";
  }
}

export function tldOf(domain: string): string {
  return domain.slice(domain.lastIndexOf(".") + 1);
}

export function rdapUrl(domain: string): string {
  const tld = tldOf(domain);
  if (!SUPPORTED_TLDS.has(tld)) throw new RdapLookupError(domain, `.${tld} is not supported (only .com and .net)`);
  return `https://rdap.verisign.com/${tld}/v1/domain/${domain}`;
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

function eventDate(events: unknown, action: string): string | null {
  if (!Array.isArray(events)) return null;
  for (const ev of events) {
    if (ev?.eventAction === action && typeof ev.eventDate === "string") {
      const ms = Date.parse(ev.eventDate);
      if (!Number.isNaN(ms)) return new Date(ms).toISOString();
    }
  }
  return null;
}

/** Why a 404 is not the registry's not-found reply, or null if it is. */
async function notFoundProblem(res: Response, requestedUrl: string): Promise<string | null> {
  // res.url is the final URL after any redirect; empty for a hand-built Response.
  let host: string;
  try {
    host = new URL(res.url || requestedUrl).hostname;
  } catch {
    return "404 from an unreadable URL";
  }
  if (host !== REGISTRY_HOST) return `404 from ${host}, not ${REGISTRY_HOST}`;

  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/rdap+json") return `404 with content type '${type || "none"}'`;

  let text: string;
  try {
    text = await res.text();
  } catch {
    return "404 body could not be read";
  }
  if (text.trim() === "") return null;

  try {
    const body = JSON.parse(text) as { errorCode?: unknown } | null;
    if (body?.errorCode === 404) return null;
    return `404 with errorCode ${String(body?.errorCode)}`;
  } catch {
    return "404 body is not JSON";
  }
}

export async function lookupDomain(
  domain: string,
  fetchImpl: typeof fetch = fetch
): Promise<DomainState> {
  const url = rdapUrl(domain);

  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { Accept: "application/rdap+json, application/json" },
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new RdapLookupError(domain, err instanceof Error ? err.message : String(err));
  }

  if (res.status === 404) {
    const problem = await notFoundProblem(res, url);
    if (problem === null) return { ...UNREGISTERED };
    throw new RdapLookupError(domain, problem);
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
    expiresAt: eventDate(body.events, "expiration"),
    registrar: registrarName(body.entities),
    lastChangedAt: eventDate(body.events, "last changed"),
  };
}
