import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { rdapDomain, jsonResponse, notFoundResponse, liveRecord20261219 } from "./fixtures";

const { postSlackMock, slackAlertsEnabledMock } = vi.hoisted(() => ({
  postSlackMock: vi.fn(),
  slackAlertsEnabledMock: vi.fn(),
}));
vi.mock("@/lib/slack/client", () => ({
  postSlack: postSlackMock,
  slackAlertsEnabled: slackAlertsEnabledMock,
}));

import { runDomainWatch, watchedDomains, type StoredRow } from "../watch";

const D = "trinityplumbingandhvac.com";
const NOW = new Date("2026-12-19T15:00:00Z");

// An in-memory domain_watch table behind the three chains watch.ts uses:
//   from("domain_watch").select(cols).in("domain", names)
//   from("domain_watch").upsert(row, { onConflict: "domain" })
//   from("domain_watch").update(patch).eq("domain", name)
function fakeSupabase(initial: StoredRow[] = [], opts: { selectError?: string } = {}) {
  const rows = new Map(initial.map((r) => [r.domain, { ...r }]));
  const upsert = vi.fn(async (row: StoredRow) => {
    rows.set(row.domain, { ...row });
    return { error: null };
  });
  const update = vi.fn((patch: Partial<StoredRow>) => ({
    eq: vi.fn(async (_col: string, name: string) => {
      const r = rows.get(name);
      if (r) rows.set(name, { ...r, ...patch });
      return { error: null };
    }),
  }));
  const select = vi.fn(() => ({
    in: vi.fn(async (_col: string, names: string[]) =>
      opts.selectError
        ? { data: null, error: { message: opts.selectError } }
        : { data: names.filter((n) => rows.has(n)).map((n) => rows.get(n)), error: null }
    ),
  }));
  const from = vi.fn(() => ({ select, upsert, update }));
  return { client: { from } as unknown as SupabaseClient, rows, upsert, update };
}

function storedRow(over: Partial<StoredRow> = {}): StoredRow {
  return {
    domain: D,
    registered: true,
    statuses: ["client delete prohibited", "client renew prohibited", "client transfer prohibited"],
    // Postgres hands timestamptz back in its own format, not RDAP's.
    expires_at: "2027-01-05T18:22:10+00:00",
    registrar: "GoDaddy.com, LLC",
    last_changed_at: "2026-01-06T09:00:00+00:00",
    checked_at: "2026-12-18T14:00:00+00:00",
    changed_at: "2026-12-01T14:00:00+00:00",
    ...over,
  };
}

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("DOMAIN_WATCH_DOMAINS", "");
  vi.stubEnv("DOMAIN_WATCH_SLACK_WEBHOOK", "");
  vi.stubEnv("SLACK_WEBHOOK_SCHEDULE", "https://hooks.slack.com/services/SCHED");
  postSlackMock.mockResolvedValue(true);
  slackAlertsEnabledMock.mockReturnValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("watchedDomains", () => {
  it("defaults to trinityplumbingandhvac.com", () => {
    expect(watchedDomains()).toEqual([D]);
  });

  it("reads a comma-separated list, lower-cased and de-duplicated", () => {
    vi.stubEnv("DOMAIN_WATCH_DOMAINS", " TrinityPlumbingAndHVAC.com , example.net,example.net ");
    expect(watchedDomains()).toEqual([D, "example.net"]);
  });

  it("skips entries that are not plain domain names", () => {
    vi.stubEnv("DOMAIN_WATCH_DOMAINS", "example.com,https://evil.test/x,../etc,nodot");
    expect(watchedDomains()).toEqual(["example.com"]);
  });

  it("skips subdomains, with a log line (Verisign answers them with a not-found 404)", () => {
    vi.stubEnv("DOMAIN_WATCH_DOMAINS", `www.${D},${D},mail.example.net,a.b.c.com`);
    expect(watchedDomains()).toEqual([D]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`www.${D}`));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("mail.example.net"));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("a.b.c.com"));
  });

  it("skips endings other than .com and .net, with a log line", () => {
    vi.stubEnv("DOMAIN_WATCH_DOMAINS", "example.org,example.com,example.co.uk,example.net");
    expect(watchedDomains()).toEqual(["example.com", "example.net"]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("example.org"));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("example.co.uk"));
  });
});

describe("runDomainWatch", () => {
  it("first run: posts once and saves the state", async () => {
    fetchMock.mockResolvedValue(jsonResponse(rdapDomain()));
    const db = fakeSupabase();

    const results = await runDomainWatch(db.client, NOW);

    expect(results).toEqual([{ domain: D, outcome: "posted" }]);
    expect(postSlackMock).toHaveBeenCalledTimes(1);
    const [url, text] = postSlackMock.mock.calls[0];
    expect(url).toBe("https://hooks.slack.com/services/SCHED");
    expect(text).toContain(`Now watching ${D}`);
    expect(db.rows.get(D)).toMatchObject({
      registered: true,
      statuses: ["client delete prohibited", "client renew prohibited", "client transfer prohibited"],
      expires_at: "2027-01-05T18:22:10.000Z",
      registrar: "GoDaddy.com, LLC",
      last_changed_at: "2026-01-06T09:00:00.000Z",
      checked_at: NOW.toISOString(),
      changed_at: NOW.toISOString(),
    });
  });

  it("unchanged state: posts nothing, only stamps checked_at", async () => {
    fetchMock.mockResolvedValue(jsonResponse(rdapDomain()));
    const db = fakeSupabase([storedRow()]);

    const results = await runDomainWatch(db.client, NOW);

    expect(results).toEqual([{ domain: D, outcome: "unchanged" }]);
    expect(postSlackMock).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
    expect(db.update).toHaveBeenCalledWith({ checked_at: NOW.toISOString() });
    expect(db.rows.get(D)?.changed_at).toBe("2026-12-01T14:00:00+00:00");
  });

  it("status change: posts what changed and saves the new state", async () => {
    fetchMock.mockResolvedValue(jsonResponse(rdapDomain({ status: ["pending delete"] })));
    const db = fakeSupabase([storedRow({ statuses: ["redemption period"] })]);

    const results = await runDomainWatch(db.client, NOW);

    expect(results).toEqual([{ domain: D, outcome: "posted" }]);
    expect(postSlackMock).toHaveBeenCalledTimes(1);
    const text = postSlackMock.mock.calls[0][1] as string;
    expect(text).toContain(`${D} changed`);
    expect(text).toMatch(/added pending delete/);
    expect(text).toMatch(/about 5 days/);
    expect(db.rows.get(D)?.statuses).toEqual(["pending delete"]);
    expect(db.rows.get(D)?.changed_at).toBe(NOW.toISOString());
  });

  it("Verisign not-found (404, rdap+json, empty body): posts that it is available to register", async () => {
    fetchMock.mockResolvedValue(notFoundResponse());
    const db = fakeSupabase([storedRow({ statuses: ["pending delete"] })]);

    await runDomainWatch(db.client, NOW);

    expect(postSlackMock).toHaveBeenCalledTimes(1);
    expect(postSlackMock.mock.calls[0][1]).toMatch(/can be registered now/i);
    expect(db.rows.get(D)).toMatchObject({
      registered: false,
      statuses: [],
      expires_at: null,
      registrar: null,
      last_changed_at: null,
    });
  });

  it("a new 'last changed' date alone is a change worth posting", async () => {
    fetchMock.mockResolvedValue(jsonResponse(rdapDomain({ lastChanged: "2026-12-18T12:13:21Z" })));
    const db = fakeSupabase([storedRow()]);

    const results = await runDomainWatch(db.client, NOW);

    expect(results).toEqual([{ domain: D, outcome: "posted" }]);
    expect(postSlackMock.mock.calls[0][1]).toMatch(/Record last changed/);
    expect(db.rows.get(D)?.last_changed_at).toBe("2026-12-18T12:13:21.000Z");
  });

  it("first run on the live 2026-12-19 record: posts, and does not say there is nothing to bid on", async () => {
    fetchMock.mockResolvedValue(jsonResponse(liveRecord20261219()));
    const db = fakeSupabase();

    await runDomainWatch(db.client, NOW);

    expect(postSlackMock).toHaveBeenCalledTimes(1);
    const text = postSlackMock.mock.calls[0][1] as string;
    expect(text).not.toMatch(/nothing to bid/i);
    expect(text).toMatch(/may have expired/);
    expect(text).toMatch(/GoDaddy Auctions/);
  });

  it.each<[string, () => Promise<Response>]>([
    ["a network error", async () => { throw new TypeError("fetch failed"); }],
    ["a 5xx", async () => new Response("upstream down", { status: 503 })],
    ["a 429", async () => new Response("slow down", { status: 429 })],
    [
      "an HTML 404",
      async () => new Response("<html>Not Found</html>", { status: 404, headers: { "Content-Type": "text/html" } }),
    ],
  ])("%s: posts nothing and keeps the previous state", async (_label, impl) => {
    fetchMock.mockImplementation(impl);
    const before = storedRow();
    const db = fakeSupabase([before]);

    const results = await runDomainWatch(db.client, NOW);

    expect(results).toEqual([{ domain: D, outcome: "lookup_failed" }]);
    expect(postSlackMock).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.rows.get(D)).toEqual(before);
    expect(console.error).toHaveBeenCalled();
  });

  it("a lookup failure on the first run posts nothing and saves nothing", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    const db = fakeSupabase();

    await runDomainWatch(db.client, NOW);

    expect(postSlackMock).not.toHaveBeenCalled();
    expect(db.rows.size).toBe(0);
  });

  it("a failed Slack post leaves the old state so the next run tries again", async () => {
    fetchMock.mockResolvedValue(jsonResponse(rdapDomain({ status: ["pending delete"] })));
    postSlackMock.mockResolvedValue(false);
    const before = storedRow();
    const db = fakeSupabase([before]);

    const results = await runDomainWatch(db.client, NOW);

    expect(results).toEqual([{ domain: D, outcome: "post_failed" }]);
    expect(db.upsert).not.toHaveBeenCalled();
    expect(db.rows.get(D)).toEqual(before);
  });

  it("with Slack alerts off: looks up but posts and saves nothing", async () => {
    slackAlertsEnabledMock.mockReturnValue(false);
    fetchMock.mockResolvedValue(jsonResponse(rdapDomain({ status: ["pending delete"] })));
    const db = fakeSupabase();

    const results = await runDomainWatch(db.client, NOW);

    expect(results).toEqual([{ domain: D, outcome: "alerts_off" }]);
    expect(postSlackMock).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
  });

  it("cannot read the saved state: posts nothing (it would look like a first run)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(rdapDomain()));
    const db = fakeSupabase([], { selectError: "db down" });

    await expect(runDomainWatch(db.client, NOW)).rejects.toThrow(/db down/);
    expect(postSlackMock).not.toHaveBeenCalled();
  });

  it("posts to DOMAIN_WATCH_SLACK_WEBHOOK when it is set", async () => {
    vi.stubEnv("DOMAIN_WATCH_SLACK_WEBHOOK", "https://hooks.slack.com/services/DOMAINS");
    fetchMock.mockResolvedValue(jsonResponse(rdapDomain()));

    await runDomainWatch(fakeSupabase().client, NOW);

    expect(postSlackMock.mock.calls[0][0]).toBe("https://hooks.slack.com/services/DOMAINS");
  });

  it("checks each configured domain on its own; one failure does not stop the others", async () => {
    vi.stubEnv("DOMAIN_WATCH_DOMAINS", `${D},example.net`);
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("example.net") ? jsonResponse(rdapDomain({ name: "example.net" })) : new Response("", { status: 500 })
    );
    const db = fakeSupabase();

    const results = await runDomainWatch(db.client, NOW);

    expect(results).toEqual([
      { domain: D, outcome: "lookup_failed" },
      { domain: "example.net", outcome: "posted" },
    ]);
    expect(postSlackMock).toHaveBeenCalledTimes(1);
    expect(db.rows.has("example.net")).toBe(true);
    expect(db.rows.has(D)).toBe(false);
  });
});
