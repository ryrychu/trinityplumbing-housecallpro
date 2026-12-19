import { describe, it, expect, vi } from "vitest";
import { lookupDomain, rdapUrl, RdapLookupError } from "../rdap";
import { rdapDomain, jsonResponse, notFoundResponse, notFoundJsonResponse, liveRecord20261219 } from "./fixtures";

function fetchReturning(res: Response | Error) {
  return vi.fn(async () => {
    if (res instanceof Error) throw res;
    return res;
  });
}

describe("rdapUrl", () => {
  it("asks the Verisign registry directly for .com and .net", () => {
    expect(rdapUrl("trinityplumbingandhvac.com")).toBe(
      "https://rdap.verisign.com/com/v1/domain/trinityplumbingandhvac.com"
    );
    expect(rdapUrl("example.net")).toBe("https://rdap.verisign.com/net/v1/domain/example.net");
  });

  it("refuses other endings rather than trust a redirector's 404", () => {
    expect(() => rdapUrl("example.org")).toThrow(RdapLookupError);
  });
});

describe("lookupDomain", () => {
  it("reads registration, status codes, expiry and registrar", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse(rdapDomain({ status: ["client hold", "auto renew period"], expiration: "2026-12-01T05:00:00Z" }))
    );

    const state = await lookupDomain("trinityplumbingandhvac.com", fetchImpl);

    expect(state).toEqual({
      registered: true,
      statuses: ["auto renew period", "client hold"],
      expiresAt: "2026-12-01T05:00:00.000Z",
      registrar: "GoDaddy.com, LLC",
      lastChangedAt: "2026-01-06T09:00:00.000Z",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://rdap.verisign.com/com/v1/domain/trinityplumbingandhvac.com",
      expect.objectContaining({ headers: { Accept: "application/rdap+json, application/json" } })
    );
  });

  it("lower-cases status codes and tolerates a missing expiry and registrar", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse(rdapDomain({ status: ["Pending Delete"], expiration: null, registrar: null }))
    );
    expect(await lookupDomain("trinityplumbingandhvac.com", fetchImpl)).toEqual({
      registered: true,
      statuses: ["pending delete"],
      expiresAt: null,
      registrar: null,
      lastChangedAt: "2026-01-06T09:00:00.000Z",
    });
  });

  it("reads the live 2026-12-19 record", async () => {
    const state = await lookupDomain("trinityplumbingandhvac.com", fetchReturning(jsonResponse(liveRecord20261219())));
    expect(state).toEqual({
      registered: true,
      statuses: [
        "client delete prohibited",
        "client renew prohibited",
        "client transfer prohibited",
        "client update prohibited",
      ],
      expiresAt: "2027-12-08T14:23:46.000Z",
      registrar: "GoDaddy.com, LLC",
      lastChangedAt: "2026-12-18T12:13:21.000Z",
    });
  });

  const NOT_REGISTERED = { registered: false, statuses: [], expiresAt: null, registrar: null, lastChangedAt: null };

  it("treats Verisign's real not-found reply (404, rdap+json, empty body) as not registered", async () => {
    const state = await lookupDomain("trinityplumbingandhvac.com", fetchReturning(notFoundResponse()));
    expect(state).toEqual(NOT_REGISTERED);
  });

  it("the same for .net", async () => {
    expect(await lookupDomain("example.net", fetchReturning(notFoundResponse()))).toEqual(NOT_REGISTERED);
  });

  it("treats a 404 with an RDAP errorCode 404 body as not registered", async () => {
    const state = await lookupDomain("trinityplumbingandhvac.com", fetchReturning(notFoundJsonResponse()));
    expect(state).toEqual(NOT_REGISTERED);
  });

  it("accepts the rdap+json content type with a charset", async () => {
    const res = new Response("", { status: 404, headers: { "Content-Type": "application/rdap+json; charset=utf-8" } });
    expect(await lookupDomain("trinityplumbingandhvac.com", fetchReturning(res))).toEqual(NOT_REGISTERED);
  });

  it.each<[string, () => Response]>([
    ["an HTML page", () => new Response("<html>Not Found</html>", { status: 404, headers: { "Content-Type": "text/html" } })],
    ["an empty body and no content type", () => new Response(null, { status: 404 })],
    ["an empty body and text/plain", () => new Response("", { status: 404, headers: { "Content-Type": "text/plain" } })],
    ["an empty body and plain application/json", () => new Response("", { status: 404, headers: { "Content-Type": "application/json" } })],
    ["rdap+json without errorCode", () => jsonResponse({ title: "Not Found" }, 404)],
    ["rdap+json with a different errorCode", () => jsonResponse({ errorCode: 400 }, 404)],
    [
      "rdap+json and a body that is not JSON",
      () => new Response("Not Found", { status: 404, headers: { "Content-Type": "application/rdap+json" } }),
    ],
  ])("throws on a 404 with %s", async (_label, make) => {
    await expect(lookupDomain("trinityplumbingandhvac.com", fetchReturning(make()))).rejects.toBeInstanceOf(
      RdapLookupError
    );
  });

  it("throws on a not-found reply that ended up on another host after a redirect", async () => {
    const res = notFoundResponse();
    Object.defineProperty(res, "url", { value: "https://rdap.example.net/domain/trinityplumbingandhvac.com" });
    await expect(lookupDomain("trinityplumbingandhvac.com", fetchReturning(res))).rejects.toThrow(
      /404 from rdap\.example\.net/
    );
  });

  it("throws for an unsupported ending without calling the network", async () => {
    const fetchImpl = fetchReturning(notFoundResponse());
    await expect(lookupDomain("example.org", fetchImpl)).rejects.toBeInstanceOf(RdapLookupError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([500, 502, 503, 429, 400, 403])("throws on HTTP %i, never reports 'not registered'", async (status) => {
    await expect(
      lookupDomain("trinityplumbingandhvac.com", fetchReturning(jsonResponse({ errorCode: status }, status)))
    ).rejects.toBeInstanceOf(RdapLookupError);
  });

  it("throws on a network error", async () => {
    await expect(
      lookupDomain("trinityplumbingandhvac.com", fetchReturning(new TypeError("fetch failed")))
    ).rejects.toThrow(/fetch failed/);
  });

  it("throws when the 200 body is not JSON", async () => {
    const res = new Response("<html>maintenance</html>", { status: 200 });
    await expect(lookupDomain("trinityplumbingandhvac.com", fetchReturning(res))).rejects.toBeInstanceOf(
      RdapLookupError
    );
  });

  it("throws when the answer is for a different domain", async () => {
    const fetchImpl = fetchReturning(jsonResponse(rdapDomain({ name: "someoneelse.com" })));
    await expect(lookupDomain("trinityplumbingandhvac.com", fetchImpl)).rejects.toBeInstanceOf(RdapLookupError);
  });

  it("throws when the answer is not a domain object", async () => {
    const fetchImpl = fetchReturning(jsonResponse({ objectClassName: "entity", ldhName: "TRINITYPLUMBINGANDHVAC.COM" }));
    await expect(lookupDomain("trinityplumbingandhvac.com", fetchImpl)).rejects.toBeInstanceOf(RdapLookupError);
  });
});
