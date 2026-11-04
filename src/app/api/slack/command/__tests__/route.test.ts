import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";

const { renderCommandMock, prepareSendMock, postMock, waitUntilMock } = vi.hoisted(() => ({
  renderCommandMock: vi.fn(),
  prepareSendMock: vi.fn(),
  postMock: vi.fn(),
  // The real waitUntil defers work past the response. Running it inline lets
  // the tests assert on what the deferred work did.
  waitUntilMock: vi.fn((p: Promise<unknown>) => p),
}));

vi.mock("@/lib/slack/commands", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/slack/commands")>()),
  renderCommand: renderCommandMock,
}));
vi.mock("@/lib/newsletter/send", () => ({ prepareNewsletterSend: prepareSendMock }));
vi.mock("@/lib/slack/respond", () => ({ postToResponseUrl: postMock }));
vi.mock("@vercel/functions", () => ({ waitUntil: waitUntilMock }));

import { POST } from "../route";

const SECRET = "test-signing-secret";
const RESPONSE_URL = "https://hooks.slack.com/commands/T1/2/abc";

function slackRequest(
  text: string,
  opts: { secret?: string; tsOffsetSec?: number; retry?: boolean } = {}
): Request {
  const body = new URLSearchParams({
    command: "/trinity",
    text,
    user_id: "U123",
    response_url: RESPONSE_URL,
  }).toString();
  const ts = String(Math.floor(Date.now() / 1000) + (opts.tsOffsetSec ?? 0));
  const sig =
    "v0=" + createHmac("sha256", opts.secret ?? SECRET).update(`v0:${ts}:${body}`).digest("hex");

  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    "x-slack-signature": sig,
    "x-slack-request-timestamp": ts,
  };
  if (opts.retry) headers["x-slack-retry-num"] = "1";

  return new Request("https://ops.trinity.plumbing/api/slack/command", {
    method: "POST",
    headers,
    body,
  });
}

describe("POST /api/slack/command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SLACK_SIGNING_SECRET = SECRET;
    process.env.SLACK_COMMANDS_ENABLED = "true";
    renderCommandMock.mockResolvedValue("*Week ahead* — 9 jobs");
    postMock.mockResolvedValue(true);
    waitUntilMock.mockImplementation((p: Promise<unknown>) => p);
  });

  afterEach(() => {
    delete process.env.SLACK_SIGNING_SECRET;
    delete process.env.SLACK_COMMANDS_ENABLED;
  });

  describe("newsletter send", () => {
    it("passes who asked, and returns the Confirm buttons privately", async () => {
      const blocks = [{ type: "actions" }];
      prepareSendMock.mockResolvedValue({ text: "Send it?", blocks });

      const res = await POST(slackRequest("newsletter send"));

      expect(res.status).toBe(200);
      expect(prepareSendMock).toHaveBeenCalledWith("U123", expect.any(Date));
      await vi.waitFor(() => expect(postMock).toHaveBeenCalledWith(RESPONSE_URL, { text: "Send it?", blocks }));
      expect(renderCommandMock).not.toHaveBeenCalled();
    });

    it("posts a refusal as plain text, with no buttons", async () => {
      prepareSendMock.mockResolvedValue({ text: "Not on the list." });

      await POST(slackRequest("newsletter send"));

      await vi.waitFor(() => expect(postMock).toHaveBeenCalledWith(RESPONSE_URL, "Not on the list."));
    });

    it("needs a valid signature like every other command", async () => {
      const res = await POST(slackRequest("newsletter send", { secret: "not-the-secret" }));
      expect(res.status).toBe(401);
      expect(prepareSendMock).not.toHaveBeenCalled();
    });
  });

  describe("auth", () => {
    it("rejects a request signed with the wrong secret", async () => {
      const res = await POST(slackRequest("week", { secret: "not-the-secret" }));
      expect(res.status).toBe(401);
      expect(renderCommandMock).not.toHaveBeenCalled();
      expect(postMock).not.toHaveBeenCalled();
    });

    it("rejects a stale request", async () => {
      const res = await POST(slackRequest("week", { tsOffsetSec: -600 }));
      expect(res.status).toBe(401);
      expect(renderCommandMock).not.toHaveBeenCalled();
    });

    // An unset secret must never mean "no verification required".
    it("refuses to run when SLACK_SIGNING_SECRET is unset", async () => {
      delete process.env.SLACK_SIGNING_SECRET;
      const res = await POST(slackRequest("week"));
      expect(res.status).toBe(503);
      expect(renderCommandMock).not.toHaveBeenCalled();
    });
  });

  describe("kill switch", () => {
    it("does nothing when SLACK_COMMANDS_ENABLED is unset", async () => {
      delete process.env.SLACK_COMMANDS_ENABLED;
      const res = await POST(slackRequest("week"));
      expect(res.status).toBe(200);
      expect((await res.json()).text).toMatch(/not enabled/i);
      expect(renderCommandMock).not.toHaveBeenCalled();
    });

    it("treats any value other than the exact string 'true' as off", async () => {
      process.env.SLACK_COMMANDS_ENABLED = "TRUE";
      const res = await POST(slackRequest("week"));
      expect((await res.json()).text).toMatch(/not enabled/i);
      expect(renderCommandMock).not.toHaveBeenCalled();
    });
  });

  describe("acknowledgement", () => {
    it("acknowledges 200 with an ephemeral placeholder", async () => {
      const res = await POST(slackRequest("week"));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ response_type: "ephemeral" });
    });

    it("defers the real work rather than doing it before responding", async () => {
      await POST(slackRequest("week"));
      expect(waitUntilMock).toHaveBeenCalledTimes(1);
    });

    it("posts the rendered answer to response_url", async () => {
      await POST(slackRequest("week"));
      expect(postMock).toHaveBeenCalledWith(RESPONSE_URL, "*Week ahead* — 9 jobs");
    });

    it("passes the parsed command through to renderCommand", async () => {
      await POST(slackRequest("next week"));
      expect(renderCommandMock).toHaveBeenCalledWith({ kind: "nextWeek" }, expect.any(Date));
    });
  });

  // Slack retries on timeout or a non-2xx. Without this guard the same schedule
  // is posted three times.
  describe("retries", () => {
    it("does no work when Slack marks the request as a retry", async () => {
      const res = await POST(slackRequest("week", { retry: true }));
      expect(res.status).toBe(200);
      expect(renderCommandMock).not.toHaveBeenCalled();
      expect(postMock).not.toHaveBeenCalled();
    });
  });

  // /trinity declined needs to know who logged the call (and whose entry
  // `undo` removes). Slack's signed user_id is the only source of that.
  describe("declined", () => {
    it("passes the Slack user id through with the parsed command", async () => {
      await POST(slackRequest("declined busy 518-555-0100 wanted Tuesday"));
      expect(renderCommandMock).toHaveBeenCalledWith(
        { kind: "declinedLog", reason: "busy", phone: "5185550100", note: "wanted Tuesday", userId: "U123" },
        expect.any(Date)
      );
      expect(postMock).toHaveBeenCalledWith(RESPONSE_URL, "*Week ahead* — 9 jobs");
    });

    // The preview carries customer names: it must only ever go back to the
    // person who asked, through response_url (always ephemeral, see
    // src/lib/slack/respond.ts), never to a channel.
    it("answers `declined preview` privately through response_url", async () => {
      const res = await POST(slackRequest("declined preview"));
      expect(await res.json()).toEqual({ response_type: "ephemeral", text: "Working on it…" });
      expect(renderCommandMock).toHaveBeenCalledWith({ kind: "declinedPreview" }, expect.any(Date));
      expect(postMock).toHaveBeenCalledWith(RESPONSE_URL, "*Week ahead* — 9 jobs");
    });

    it("answers `declined preview month` privately through response_url", async () => {
      const res = await POST(slackRequest("declined preview month"));
      expect(await res.json()).toEqual({ response_type: "ephemeral", text: "Working on it…" });
      expect(renderCommandMock).toHaveBeenCalledWith({ kind: "declinedMonthPreview" }, expect.any(Date));
      expect(postMock).toHaveBeenCalledWith(RESPONSE_URL, "*Week ahead* — 9 jobs");
    });

    it("rejects an unsigned declined request before anything is logged", async () => {
      const res = await POST(slackRequest("declined busy", { secret: "not-the-secret" }));
      expect(res.status).toBe(401);
      expect(renderCommandMock).not.toHaveBeenCalled();
    });
  });

  // The traffic preview is Block Kit. It goes back the same private way as
  // every other answer: response_url (always ephemeral), never a channel.
  describe("traffic", () => {
    const REPLY = { text: "Website traffic, Nov 16–22: 760 visitors", blocks: [{ type: "header" }] };

    it("answers `traffic preview` privately with its blocks", async () => {
      renderCommandMock.mockResolvedValue(REPLY);
      const res = await POST(slackRequest("traffic preview"));
      expect(await res.json()).toEqual({ response_type: "ephemeral", text: "Working on it…" });
      expect(renderCommandMock).toHaveBeenCalledWith({ kind: "trafficPreview" }, expect.any(Date));
      expect(postMock).toHaveBeenCalledWith(RESPONSE_URL, REPLY);
    });

    it("answers inline and ephemeral, blocks included, when there is no response_url", async () => {
      renderCommandMock.mockResolvedValue(REPLY);
      const body = new URLSearchParams({ command: "/trinity", text: "traffic preview", user_id: "U123" }).toString();
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = "v0=" + createHmac("sha256", SECRET).update(`v0:${ts}:${body}`).digest("hex");
      const res = await POST(
        new Request("https://ops.trinity.plumbing/api/slack/command", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "x-slack-signature": sig,
            "x-slack-request-timestamp": ts,
          },
          body,
        })
      );
      expect(await res.json()).toEqual({ response_type: "ephemeral", ...REPLY });
      expect(postMock).not.toHaveBeenCalled();
    });
  });

  describe("failures", () => {
    // A raw Supabase error can carry customer rows. It must never reach Slack.
    it("posts a plain apology and never the raw error", async () => {
      renderCommandMock.mockRejectedValue(new Error("customers query failed: row Devon Robinson"));

      await POST(slackRequest("week"));

      expect(postMock).toHaveBeenCalledTimes(1);
      const [, text] = postMock.mock.calls[0];
      expect(text).not.toContain("Devon Robinson");
      expect(text).toMatch(/couldn't/i);
    });
  });
});
