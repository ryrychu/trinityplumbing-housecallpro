// RDAP domain responses shaped like the Verisign .com server's
// (https://rdap.verisign.com/com/v1/domain/<name>). Trimmed to the fields the
// watcher reads plus a few it must ignore. Not captured from the live server.
export function rdapDomain(opts: {
  name?: string;
  status?: string[];
  expiration?: string | null;
  registrar?: string | null;
  lastChanged?: string;
} = {}) {
  const name = (opts.name ?? "trinityplumbingandhvac.com").toUpperCase();
  const events: Array<{ eventAction: string; eventDate: string }> = [
    { eventAction: "registration", eventDate: "2019-01-05T18:22:10Z" },
    { eventAction: "last changed", eventDate: opts.lastChanged ?? "2026-01-06T09:00:00Z" },
  ];
  if (opts.expiration !== null) {
    events.push({ eventAction: "expiration", eventDate: opts.expiration ?? "2027-01-05T18:22:10Z" });
  }
  events.push({ eventAction: "last update of RDAP database", eventDate: "2026-12-19T12:00:00Z" });

  const entities =
    opts.registrar === null
      ? []
      : [
          {
            objectClassName: "entity",
            handle: "146",
            roles: ["registrar"],
            publicIds: [{ type: "IANA Registrar ID", identifier: "146" }],
            vcardArray: [
              "vcard",
              [
                ["version", {}, "text", "4.0"],
                ["fn", {}, "text", opts.registrar ?? "GoDaddy.com, LLC"],
              ],
            ],
            entities: [
              {
                objectClassName: "entity",
                roles: ["abuse"],
                vcardArray: ["vcard", [["version", {}, "text", "4.0"], ["fn", {}, "text", "Abuse desk"]]],
              },
            ],
          },
        ];

  return {
    objectClassName: "domain",
    handle: "2345678901_DOMAIN_COM-VRSN",
    ldhName: name,
    links: [],
    status: opts.status ?? ["client delete prohibited", "client renew prohibited", "client transfer prohibited"],
    entities,
    events,
    secureDNS: { delegationSigned: false },
    nameservers: [{ objectClassName: "nameserver", ldhName: "NS1.PARKED.EXAMPLE" }],
    rdapConformance: ["rdap_level_0"],
    notices: [],
  };
}

// The live Verisign record for trinityplumbingandhvac.com as the coordinator
// read it on 2026-12-19 (status codes, events and registrar name as given; the
// rest of the body is filler). The name passed its Dec 8 expiry, the registry
// rolled the expiry forward a year with no "auto renew period" status, and
// GoDaddy changed the record the day before.
export function liveRecord20261219() {
  return {
    objectClassName: "domain",
    handle: "LIVE_RECORD_HANDLE_NOT_CAPTURED",
    ldhName: "TRINITYPLUMBINGANDHVAC.COM",
    links: [],
    status: [
      "client delete prohibited",
      "client renew prohibited",
      "client transfer prohibited",
      "client update prohibited",
    ],
    entities: [
      {
        objectClassName: "entity",
        roles: ["registrar"],
        vcardArray: ["vcard", [["version", {}, "text", "4.0"], ["fn", {}, "text", "GoDaddy.com, LLC"]]],
      },
    ],
    events: [
      { eventAction: "registration", eventDate: "2020-12-08T14:23:46Z" },
      { eventAction: "expiration", eventDate: "2027-12-08T14:23:46Z" },
      { eventAction: "last changed", eventDate: "2026-12-18T12:13:21Z" },
      { eventAction: "last update of RDAP database", eventDate: "2026-12-19T06:19:05Z" },
    ],
    rdapConformance: ["rdap_level_0"],
    notices: [],
  };
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/rdap+json" },
  });
}

// Verisign's real not-found reply for .com and .net (checked 2026-12-19):
// 404, Content-Type application/rdap+json, EMPTY body.
export function notFoundResponse(): Response {
  return new Response(null, { status: 404, headers: { "Content-Type": "application/rdap+json" } });
}

// An RDAP error body with errorCode 404, which the RDAP spec allows.
export function notFoundJsonResponse(): Response {
  return jsonResponse({ errorCode: 404, title: "Not Found" }, 404);
}
