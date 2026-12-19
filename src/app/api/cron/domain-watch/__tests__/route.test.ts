import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { runDomainWatchMock, clientMock } = vi.hoisted(() => ({
  runDomainWatchMock: vi.fn(),
  clientMock: { from: vi.fn() },
}));

vi.mock("@/lib/supabase/client", () => ({
  getSupabaseServerClient: () => clientMock,
}));
vi.mock("@/lib/domainWatch/watch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domainWatch/watch")>()),
  runDomainWatch: runDomainWatchMock,
}));

import { GET } from "../route";

function request(headers: Record<string, string> = {}): Request {
  return new Request("https://example.com/api/cron/domain-watch", { headers });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CRON_SECRET", "test-cron-secret");
  runDomainWatchMock.mockResolvedValue([{ domain: "trinityplumbingandhvac.com", outcome: "unchanged" }]);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /api/cron/domain-watch", () => {
  it.each<[string, Record<string, string>]>([
    ["no Authorization header", {}],
    ["a wrong secret", { Authorization: "Bearer wrong" }],
    ["the secret without Bearer", { Authorization: "test-cron-secret" }],
  ])("rejects a request with %s", async (_label, headers) => {
    const res = await GET(request(headers));
    expect(res.status).toBe(401);
    expect(runDomainWatchMock).not.toHaveBeenCalled();
  });

  it("rejects everything when CRON_SECRET is unset", async () => {
    vi.stubEnv("CRON_SECRET", "");
    const res = await GET(request({ Authorization: "Bearer " }));
    expect(res.status).toBe(401);
    expect(runDomainWatchMock).not.toHaveBeenCalled();
  });

  it("runs the watch with the cron secret and reports each domain", async () => {
    const res = await GET(request({ Authorization: "Bearer test-cron-secret" }));
    expect(res.status).toBe(200);
    expect(runDomainWatchMock).toHaveBeenCalledWith(clientMock, expect.any(Date));
    expect(await res.json()).toEqual({
      ok: true,
      domains: [{ domain: "trinityplumbingandhvac.com", outcome: "unchanged" }],
    });
  });

  it.each(["lookup_failed", "post_failed"])("answers 502 with ok:false when a domain is %s", async (outcome) => {
    runDomainWatchMock.mockResolvedValue([
      { domain: "trinityplumbingandhvac.com", outcome },
      { domain: "example.net", outcome: "posted" },
    ]);
    const res = await GET(request({ Authorization: "Bearer test-cron-secret" }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      ok: false,
      domains: [
        { domain: "trinityplumbingandhvac.com", outcome },
        { domain: "example.net", outcome: "posted" },
      ],
    });
    expect(console.error).toHaveBeenCalled();
  });

  it.each(["posted", "unchanged", "alerts_off"])("answers 200 when the outcome is %s", async (outcome) => {
    runDomainWatchMock.mockResolvedValue([{ domain: "trinityplumbingandhvac.com", outcome }]);
    const res = await GET(request({ Authorization: "Bearer test-cron-secret" }));
    expect(res.status).toBe(200);
  });

  it("answers 500 when the saved state cannot be read", async () => {
    runDomainWatchMock.mockRejectedValue(new Error("db down"));
    const res = await GET(request({ Authorization: "Bearer test-cron-secret" }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: "db down" });
  });
});
