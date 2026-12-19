import { describe, it, expect } from "vitest";
import { buildMessage, phaseOf, sameState } from "../message";
import type { DomainState } from "../rdap";

const NOW = new Date("2026-12-19T15:00:00Z");
const D = "trinityplumbingandhvac.com";

function state(over: Partial<DomainState> = {}): DomainState {
  return {
    registered: true,
    statuses: ["client transfer prohibited"],
    expiresAt: "2027-01-05T18:22:10.000Z",
    registrar: "GoDaddy.com, LLC",
    ...over,
  };
}

const UNREGISTERED: DomainState = { registered: false, statuses: [], expiresAt: null, registrar: null };

describe("phaseOf", () => {
  it.each<[string, DomainState, ReturnType<typeof phaseOf>]>([
    ["not registered", UNREGISTERED, "unregistered"],
    ["pending delete", state({ statuses: ["pending delete"] }), "pending_delete"],
    ["redemption period", state({ statuses: ["redemption period", "client hold"] }), "redemption"],
    // EPP keeps pendingDelete on for the whole redemption period too.
    ["redemption period with pending delete", state({ statuses: ["pending delete", "redemption period"] }), "redemption"],
    ["auto renew period", state({ statuses: ["auto renew period", "client hold"], expiresAt: "2027-12-01T05:00:00.000Z" }), "expired"],
    ["expiry date passed", state({ expiresAt: "2026-12-01T05:00:00.000Z" }), "expired"],
    ["on hold", state({ statuses: ["client hold"] }), "hold"],
    ["normal", state(), "active"],
  ])("%s", (_label, s, phase) => {
    expect(phaseOf(s, NOW)).toBe(phase);
  });
});

describe("sameState", () => {
  it("ignores status order and the expiry's timestamp format", () => {
    expect(
      sameState(
        state({ statuses: ["a", "b"], expiresAt: "2027-01-05T18:22:10Z" }),
        state({ statuses: ["b", "a"], expiresAt: "2027-01-05T18:22:10.000+00:00" })
      )
    ).toBe(true);
  });

  it.each<[string, Partial<DomainState>]>([
    ["status", { statuses: ["client hold"] }],
    ["expiry", { expiresAt: "2028-01-05T18:22:10.000Z" }],
    ["registrar", { registrar: "Someone Else, Inc." }],
    ["registration", { registered: false }],
  ])("sees a %s change", (_label, over) => {
    expect(sameState(state(), state(over))).toBe(false);
  });
});

describe("buildMessage", () => {
  it("first run: says what is being watched and where it stands now", () => {
    const text = buildMessage(D, null, state(), NOW);
    expect(text).toContain(`Now watching ${D}`);
    expect(text).toContain("GoDaddy.com, LLC");
    expect(text).toContain("Jan 5, 2027");
    expect(text).toContain("client transfer prohibited");
    expect(text).toMatch(/nothing to bid on yet/i);
  });

  it("no longer registered: says it can be registered now", () => {
    const text = buildMessage(D, state({ statuses: ["pending delete"] }), UNREGISTERED, NOW);
    expect(text).toContain(`${D} changed`);
    expect(text).toMatch(/registered → not registered/);
    expect(text).toMatch(/can be registered now/i);
  });

  it("pending delete: says it drops in about 5 days and how to try for it", () => {
    const text = buildMessage(D, state({ statuses: ["redemption period"] }), state({ statuses: ["pending delete"] }), NOW);
    expect(text).toMatch(/added pending delete/);
    expect(text).toMatch(/removed redemption period/);
    expect(text).toMatch(/about 5 days/);
    expect(text).toMatch(/backorder/i);
  });

  it("redemption period: says only the owner can restore it", () => {
    const text = buildMessage(D, state({ statuses: ["client hold"] }), state({ statuses: ["redemption period"] }), NOW);
    expect(text).toMatch(/only the current owner/i);
  });

  it("expired: points at the expired-domain auction", () => {
    const prev = state();
    const cur = state({ statuses: ["auto renew period", "client hold"], expiresAt: "2028-01-05T18:22:10.000Z" });
    const text = buildMessage(D, prev, cur, NOW);
    expect(text).toMatch(/Expiry: Jan 5, 2027 → Jan 5, 2028/);
    // The registry's automatic extension is not the owner renewing.
    expect(text).not.toMatch(/\(renewed\)/);
    expect(text).toMatch(/auction/i);
  });

  it("a later expiry with no auto-renew status reads as a renewal", () => {
    const text = buildMessage(D, state(), state({ expiresAt: "2028-01-05T18:22:10.000Z" }), NOW);
    expect(text).toMatch(/\(renewed\)/);
  });

  it("a registrar change is named", () => {
    const text = buildMessage(D, state(), state({ registrar: "NameCheap, Inc." }), NOW);
    expect(text).toMatch(/Registrar: GoDaddy.com, LLC → NameCheap, Inc\./);
  });
});
