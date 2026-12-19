// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";

const { tapMock, pbTapMock, waitUntilMock, confirmMock, postMock } = vi.hoisted(() => ({
  tapMock: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  pbTapMock: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  waitUntilMock: vi.fn((p: Promise<unknown>) => p),
  confirmMock: vi.fn<(...args: unknown[]) => Promise<string>>(),
  postMock: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
}));
vi.mock("@vercel/functions", () => ({ waitUntil: waitUntilMock }));
vi.mock("@/lib/newsletter/send", async (orig) => ({
  ...(await orig<typeof import("@/lib/newsletter/send")>()),
  confirmNewsletterSend: confirmMock,
}));
vi.mock("@/lib/slack/respond", async (orig) => ({
  ...(await orig<typeof import("@/lib/slack/respond")>()),
  postToResponseUrl: postMock,
}));
vi.mock("@/lib/tasks/interact", async (orig) => ({
  ...(await orig<typeof import("@/lib/tasks/interact")>()),
  handleChecklistTap: tapMock,
}));
// Every export the real modules import from deps.ts, so none is missing from the mock.
vi.mock("@/lib/tasks/deps", () => ({
  liveChecklistDeps: () => ({}),
  checklistConfigMissing: () => null,
  liveFieldyPort: () => ({}),
  liveOrganizer: () => async () => null,
}));
vi.mock("@/lib/pricebook/edit/serviceChecklist", async (orig) => ({
  ...(await orig<typeof import("@/lib/pricebook/edit/serviceChecklist")>()),
  handleServiceTap: pbTapMock,
}));
vi.mock("@/lib/pricebook/edit/deps", async (orig) => ({
  ...(await orig<typeof import("@/lib/pricebook/edit/deps")>()),
  liveServiceDeps: () => ({}),
  serviceConfigMissing: () => null,
}));

import { POST } from "../route";
import { CANCEL_ACTION_ID, CONFIRM_ACTION_ID } from "@/lib/newsletter/send";

const SECRET = "test-signing-secret";

function signedRequest(payload: unknown, opts: { ts?: number; secret?: string; retry?: boolean } = {}) {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const sig = "v0=" + createHmac("sha256", opts.secret ?? SECRET).update(`v0:${ts}:${body}`).digest("hex");
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": sig };
  if (opts.retry) headers["x-slack-retry-num"] = "1";
  return new Request("https://ops.example.com/api/slack/interact", { method: "POST", headers, body });
}

const TAP = {
  type: "block_actions",
  user: { id: "U_DAVE" },
  actions: [{ action_id: "fieldy_cb:1:0", selected_options: [{ value: "t1" }] }],
};

beforeEach(() => {
  tapMock.mockClear();
  pbTapMock.mockClear();
  vi.stubEnv("SLACK_FIELDY_ENABLED", "true");
  vi.stubEnv("SLACK_SIGNING_SECRET", SECRET);
  vi.stubEnv("SLACK_FIELDY_ALLOWED_USERS", "U_DAVE, U_OTHER");
});
afterEach(() => vi.unstubAllEnvs());

describe("/api/slack/interact", () => {
  it("hands a signed checklist tap to handleChecklistTap and answers 200 at once", async () => {
    const res = await POST(signedRequest(TAP));
    expect(res.status).toBe(200);
    expect(tapMock).toHaveBeenCalledTimes(1);
    expect(tapMock.mock.calls[0][0]).toEqual(TAP);
    expect(tapMock.mock.calls[0][2]).toMatchObject({ allowedUsers: ["U_DAVE", "U_OTHER"] });
  });

  it("does nothing while SLACK_FIELDY_ENABLED is off", async () => {
    vi.stubEnv("SLACK_FIELDY_ENABLED", "TRUE");
    const res = await POST(signedRequest(TAP));
    expect(res.status).toBe(200);
    expect(tapMock).not.toHaveBeenCalled();
  });

  it("refuses with 503 when the signing secret isn't set", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "");
    expect((await POST(signedRequest(TAP))).status).toBe(503);
  });

  it.each([
    ["a bad signature", { secret: "wrong" }],
    ["an old timestamp", { ts: Math.floor(Date.now() / 1000) - 600 }],
  ])("rejects %s with 401", async (_label, opts) => {
    expect((await POST(signedRequest(TAP, opts))).status).toBe(401);
    expect(tapMock).not.toHaveBeenCalled();
  });

  it("ignores payloads that aren't checklist taps", async () => {
    const res = await POST(signedRequest({ type: "block_actions", actions: [{ action_id: "other" }] }));
    expect(res.status).toBe(200);
    expect(tapMock).not.toHaveBeenCalled();
  });
});

const PB_TAP = { type: "block_actions", user: { id: "U_DAVE" }, actions: [{ action_id: "pb_cb:b-1:0", selected_options: [{ value: "1" }] }] };

describe("/api/slack/interact price book taps", () => {
  it("routes pb_cb taps to the price book handler when its switch is on", async () => {
    vi.stubEnv("MCP_PRICEBOOK_EDIT_ENABLED", "true");
    vi.stubEnv("SLACK_PRICEBOOK_ALLOWED_USERS", "U_DAVE,U_ELLA");
    const res = await POST(signedRequest(PB_TAP));
    expect(res.status).toBe(200);
    expect(pbTapMock).toHaveBeenCalledTimes(1);
    expect(pbTapMock.mock.calls[0][2]).toMatchObject({ allowedUsers: ["U_DAVE", "U_ELLA"] });
    expect(tapMock).not.toHaveBeenCalled();
  });

  it("ignores pb_cb taps while the price book switch is off", async () => {
    vi.stubEnv("MCP_PRICEBOOK_EDIT_ENABLED", "false");
    await POST(signedRequest(PB_TAP));
    expect(pbTapMock).not.toHaveBeenCalled();
  });

  it("doesn't run Fieldy taps when only the price book switch is on", async () => {
    vi.stubEnv("SLACK_FIELDY_ENABLED", "false");
    vi.stubEnv("MCP_PRICEBOOK_EDIT_ENABLED", "true");
    await POST(signedRequest(TAP));
    expect(tapMock).not.toHaveBeenCalled();
  });
});

const RESPONSE_URL = "https://hooks.slack.com/actions/T1/2/abc";

function newsletterClick(actionId: string, opts: { responseUrl?: string | null } = {}) {
  return {
    type: "block_actions",
    user: { id: "U_DAVE" },
    ...(opts.responseUrl === null ? {} : { response_url: opts.responseUrl ?? RESPONSE_URL }),
    actions: [{ action_id: actionId, value: "the-value" }],
  };
}

describe("/api/slack/interact newsletter buttons", () => {
  beforeEach(() => {
    confirmMock.mockReset().mockResolvedValue("Sending.");
    postMock.mockReset().mockResolvedValue(true);
    vi.stubEnv("SLACK_FIELDY_ENABLED", "");
    vi.stubEnv("SLACK_COMMANDS_ENABLED", "true");
  });

  it("rejects a bad signature without confirming", async () => {
    const res = await POST(signedRequest(newsletterClick(CONFIRM_ACTION_ID), { secret: "wrong" }));
    expect(res.status).toBe(401);
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it("refuses to run with no signing secret", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "");
    const res = await POST(signedRequest(newsletterClick(CONFIRM_ACTION_ID)));
    expect(res.status).toBe(503);
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it("does nothing when commands are switched off, even with another switch on", async () => {
    vi.stubEnv("SLACK_COMMANDS_ENABLED", "false");
    vi.stubEnv("SLACK_FIELDY_ENABLED", "true");
    await POST(signedRequest(newsletterClick(CONFIRM_ACTION_ID)));
    expect(confirmMock).not.toHaveBeenCalled();
    expect(postMock).not.toHaveBeenCalled();
  });

  it("passes the clicking user and button value to confirm, and posts the outcome", async () => {
    const res = await POST(signedRequest(newsletterClick(CONFIRM_ACTION_ID)));
    expect(res.status).toBe(200);
    expect(confirmMock).toHaveBeenCalledWith("U_DAVE", "the-value", expect.any(Date));
    await vi.waitFor(() => expect(postMock).toHaveBeenCalledWith(RESPONSE_URL, "Sending."));
    expect(tapMock).not.toHaveBeenCalled();
    expect(pbTapMock).not.toHaveBeenCalled();
  });

  it("does no work on a Slack retry", async () => {
    await POST(signedRequest(newsletterClick(CONFIRM_ACTION_ID), { retry: true }));
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it("never starts a send without a way to report the outcome", async () => {
    await POST(signedRequest(newsletterClick(CONFIRM_ACTION_ID, { responseUrl: null })));
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it("Cancel sends nothing", async () => {
    await POST(signedRequest(newsletterClick(CANCEL_ACTION_ID)));
    expect(confirmMock).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(postMock).toHaveBeenCalledWith(RESPONSE_URL, "Cancelled. Nothing was sent."));
  });

  it("ignores unknown actions", async () => {
    const res = await POST(signedRequest(newsletterClick("something_else")));
    expect(res.status).toBe(200);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(postMock).not.toHaveBeenCalled();
  });

  it("reports a thrown confirm without sending details to the channel", async () => {
    confirmMock.mockRejectedValue(new Error("secret detail"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await POST(signedRequest(newsletterClick(CONFIRM_ACTION_ID)));
    await vi.waitFor(() => expect(postMock).toHaveBeenCalled());
    expect(postMock.mock.calls[0][1]).not.toContain("secret detail");
    spy.mockRestore();
  });
});
