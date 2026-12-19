import { describe, it, expect } from "vitest";
import { buildMessage, phaseOf, sameState } from "../message";
import { UNREGISTERED, type DomainState } from "../rdap";

const NOW = new Date("2026-12-19T15:00:00Z");
const D = "trinityplumbingandhvac.com";

// Expiry Jan 5: its last anniversary (Jan 5, 2026) is long past, so nothing
// here points at a recent expiry unless a test says so.
function state(over: Partial<DomainState> = {}): DomainState {
  return {
    registered: true,
    statuses: ["client transfer prohibited"],
    expiresAt: "2027-01-05T18:22:10.000Z",
    registrar: "GoDaddy.com, LLC",
    lastChangedAt: "2026-01-06T09:00:00.000Z",
    ...over,
  };
}

// The live Verisign record on 2026-12-19, as lookupDomain reads it (see
// liveRecord20261219 in fixtures.ts).
const LIVE: DomainState = {
  registered: true,
  statuses: ["client delete prohibited", "client renew prohibited", "client transfer prohibited", "client update prohibited"],
  expiresAt: "2027-12-08T14:23:46.000Z",
  registrar: "GoDaddy.com, LLC",
  lastChangedAt: "2026-12-18T12:13:21.000Z",
};

describe("phaseOf", () => {
  it.each<[string, DomainState | null, DomainState, ReturnType<typeof phaseOf>]>([
    ["not registered", null, UNREGISTERED, "unregistered"],
    ["pending restore", null, state({ statuses: ["pending restore", "redemption period"] }), "pending_restore"],
    ["redemption period", null, state({ statuses: ["redemption period", "client hold"] }), "redemption"],
    // EPP keeps pendingDelete on for the whole redemption period too.
    ["redemption period with pending delete", null, state({ statuses: ["pending delete", "redemption period"] }), "redemption"],
    ["pending delete alone", null, state({ statuses: ["pending delete"] }), "pending_delete"],
    ["auto renew period, no hold", null, state({ statuses: ["auto renew period"] }), "maybe_expired"],
    ["auto renew period with client hold", null, state({ statuses: ["auto renew period", "client hold"] }), "expired_hold"],
    ["expiry date passed", null, state({ expiresAt: "2026-12-01T05:00:00.000Z" }), "maybe_expired"],
    ["live record: yearly expiry passed 11 days ago", null, LIVE, "maybe_expired"],
    [
      "expiry rolled forward after the old date passed",
      state({ expiresAt: "2026-06-01T00:00:00.000Z" }),
      state({ expiresAt: "2027-06-01T00:00:00.000Z" }),
      "maybe_expired",
    ],
    ["on hold, no expiry sign", null, state({ statuses: ["client hold"] }), "hold"],
    ["normal", null, state(), "registered"],
  ])("%s", (_label, prev, cur, phase) => {
    expect(phaseOf(prev, cur, NOW)).toBe(phase);
  });
});

describe("sameState", () => {
  it("ignores status order and the timestamp format", () => {
    expect(
      sameState(
        state({ statuses: ["a", "b"], expiresAt: "2027-01-05T18:22:10Z", lastChangedAt: "2026-01-06T09:00:00Z" }),
        state({ statuses: ["b", "a"], expiresAt: "2027-01-05T18:22:10.000+00:00", lastChangedAt: "2026-01-06T09:00:00+00:00" })
      )
    ).toBe(true);
  });

  it.each<[string, Partial<DomainState>]>([
    ["status", { statuses: ["client hold"] }],
    ["expiry", { expiresAt: "2028-01-05T18:22:10.000Z" }],
    ["last changed", { lastChangedAt: "2026-12-18T12:13:21.000Z" }],
    ["registrar", { registrar: "Someone Else, Inc." }],
    ["registration", { registered: false }],
  ])("sees a %s change", (_label, over) => {
    expect(sameState(state(), state(over))).toBe(false);
  });
});

describe("buildMessage", () => {
  it("first run on the live record: says it may have expired and to check GoDaddy Auctions", () => {
    const text = buildMessage(D, null, LIVE, NOW);
    expect(text).toContain(`Now watching ${D}`);
    expect(text).not.toMatch(/nothing to bid/i);
    expect(text).toMatch(/may have expired/);
    expect(text).toContain("Dec 8, 2026");
    expect(text).toContain("Dec 8, 2027");
    expect(text).toMatch(/record last changed Dec 18, 2026/);
    expect(text).toMatch(/check GoDaddy Auctions/);
    // Possible, not certain: no hold status, so no claim the owner failed to renew.
    expect(text).not.toMatch(/has expired and not been renewed/);
  });

  it("never says there is nothing to bid on, and always points at GoDaddy Auctions while registered", () => {
    const cases = [
      state(),
      state({ statuses: ["client hold"] }),
      state({ statuses: ["auto renew period"] }),
      state({ statuses: ["redemption period"] }),
      state({ statuses: ["pending delete"] }),
      state({ statuses: ["pending restore"] }),
      state({ expiresAt: null }),
    ];
    for (const cur of cases) {
      const text = buildMessage(D, null, cur, NOW);
      expect(text).not.toMatch(/nothing to bid/i);
      expect(text).toMatch(/GoDaddy Auctions \(auctions\.godaddy\.com\) directly/);
    }
  });

  it("first run, ordinary record: says what RDAP shows", () => {
    const text = buildMessage(D, null, state(), NOW);
    expect(text).toContain("GoDaddy.com, LLC");
    expect(text).toContain("Jan 5, 2027");
    expect(text).toContain("client transfer prohibited");
    expect(text).toMatch(/RDAP shows it registered until Jan 5, 2027/);
  });

  it("no longer registered: says it can be registered now", () => {
    const text = buildMessage(D, state({ statuses: ["pending delete"] }), UNREGISTERED, NOW);
    expect(text).toContain(`${D} changed`);
    expect(text).toMatch(/registered → not registered/);
    expect(text).toMatch(/can be registered now/i);
    expect(text).not.toMatch(/auctions\.godaddy\.com/);
  });

  it("pending delete: says it drops in about 5 days and how to try for it", () => {
    const text = buildMessage(
      D,
      state({ statuses: ["pending delete", "redemption period"] }),
      state({ statuses: ["pending delete"] }),
      NOW
    );
    expect(text).toMatch(/removed redemption period/);
    expect(text).toMatch(/about 5 days/);
    expect(text).toMatch(/backorder/i);
  });

  it("redemption period: says only the owner can restore it", () => {
    const text = buildMessage(D, state({ statuses: ["client hold"] }), state({ statuses: ["redemption period"] }), NOW);
    expect(text).toMatch(/only the current owner/i);
  });

  it("pending restore: says the owner is taking it back and a backorder is likely wasted", () => {
    const text = buildMessage(
      D,
      state({ statuses: ["redemption period"] }),
      state({ statuses: ["pending restore", "redemption period"] }),
      NOW
    );
    expect(text).toMatch(/owner has asked to restore it/);
    expect(text).toMatch(/backorder placed now will most likely be wasted/);
  });

  it("auto renew period without a hold: 'may have expired', no claim the owner failed to renew", () => {
    const text = buildMessage(D, state(), state({ statuses: ["auto renew period"] }), NOW);
    expect(text).toMatch(/may have expired/);
    expect(text).not.toMatch(/not been renewed/);
  });

  it("auto renew period with client hold: says it expired and was not renewed", () => {
    const text = buildMessage(D, state(), state({ statuses: ["auto renew period", "client hold"] }), NOW);
    expect(text).toMatch(/has expired and not been renewed/);
    expect(text).toMatch(/on hold/);
  });

  it("expiry rolled forward after the old date passed: not proof of renewal", () => {
    const prev = state({ expiresAt: "2026-12-08T14:23:46.000Z", lastChangedAt: "2026-11-01T00:00:00.000Z" });
    const text = buildMessage(D, prev, LIVE, NOW);
    expect(text).toMatch(/Expiry: Dec 8, 2026 → Dec 8, 2027 \(moved after the old date passed/);
    expect(text).toMatch(/not proof of renewal/);
    expect(text).not.toMatch(/renewed early/);
    expect(text).toMatch(/may have expired/);
  });

  it("expiry moved later before the old date: the owner renewed early", () => {
    const text = buildMessage(D, state(), state({ expiresAt: "2028-01-05T18:22:10.000Z" }), NOW);
    expect(text).toMatch(/renewed early/);
  });

  it("a last-changed date change is named", () => {
    const text = buildMessage(D, state(), state({ lastChangedAt: "2026-12-18T12:13:21.000Z" }), NOW);
    expect(text).toMatch(/Record last changed: Jan 6, 2026.* → Dec 18, 2026, 7:13 AM Eastern/);
  });

  it("a registrar change is named", () => {
    const text = buildMessage(D, state(), state({ registrar: "NameCheap, Inc." }), NOW);
    expect(text).toMatch(/Registrar: GoDaddy.com, LLC → NameCheap, Inc\./);
  });
});
