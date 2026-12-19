import { describe, it, expect, vi } from "vitest";
import { lookupDomain, rdapUrl, RdapLookupError } from "../rdap";
import { rdapDomain, jsonResponse, notFoundResponse } from "./fixtures";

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

  it("uses the rdap.org redirector for other endings", () => {
    expect(rdapUrl("example.org")).toBe("https://rdap.org/domain/example.org");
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
    });
  });

  it("treats a 404 from the registry as not registered", async () => {
    const state = await lookupDomain("trinityplumbingandhvac.com", fetchReturning(notFoundResponse()));
    expect(state).toEqual({ registered: false, statuses: [], expiresAt: null, registrar: null });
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
