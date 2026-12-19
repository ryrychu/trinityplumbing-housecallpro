import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Resend is faked at fetch, so these exercise the real client and nothing can
// reach the network. The claim behaves like the real primary key.
const { claims, claimMock, releaseMock } = vi.hoisted(() => {
  const claims = new Set<string>();
  return {
    claims,
    claimMock: vi.fn(async (_s: unknown, kind: string, id: string) => {
      const key = `${kind}:${id}`;
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    }),
    releaseMock: vi.fn(async (_s: unknown, kind: string, id: string) => {
      claims.delete(`${kind}:${id}`);
    }),
  };
});

vi.mock("@/lib/notifications/dedupe", () => ({ claim: claimMock, release: releaseMock }));
vi.mock("@/lib/supabase/client", () => ({ getSupabaseServerClient: () => ({}) }));

import {
  CANCEL_ACTION_ID,
  CONFIRM_ACTION_ID,
  NOT_SET_UP_TEXT,
  canSendNewsletter,
  confirmNewsletterSend,
  prepareNewsletterSend,
} from "../send";

const NOW = new Date("2026-11-30T17:00:00Z");
const ALLOWED = "U_DAVE";
const ISSUE = "2026-12-01";

interface Fake {
  broadcasts: Array<{ id: string; name: string; status: string }>;
  detail: Record<string, unknown>;
  contacts: Array<{ id: string; unsubscribed: boolean }>;
  sendStatus: number;
  sendThrows: boolean;
  listStatus: number;
}

let fake: Fake;
let fetchMock: ReturnType<typeof vi.fn>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function sendCalls() {
  return fetchMock.mock.calls.filter(([url, init]) => init?.method === "POST" && String(url).endsWith("/send"));
}

function confirmValue(reply: Awaited<ReturnType<typeof prepareNewsletterSend>>): string {
  const actions = reply.blocks?.find((b) => (b as { type: string }).type === "actions") as {
    elements: Array<{ action_id: string; value?: string }>;
  };
  return actions.elements.find((e) => e.action_id === CONFIRM_ACTION_ID)!.value!;
}

beforeEach(() => {
  vi.clearAllMocks();
  claims.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  process.env.RESEND_API_KEY = "re_test_key";
  process.env.NEWSLETTER_RESEND_SEGMENT_ID = "seg_1";
  process.env.NEWSLETTER_SEND_ALLOWLIST = `${ALLOWED}, U_ELLA`;

  fake = {
    broadcasts: [{ id: "b1", name: ISSUE, status: "draft" }],
    detail: {
      id: "b1",
      name: ISSUE,
      status: "draft",
      subject: "Winter <tips> & coupons",
      html: '<a href="{{{RESEND_UNSUBSCRIBE_URL}}}">Unsubscribe</a>',
      segment_id: "seg_1",
    },
    contacts: [
      { id: "c1", unsubscribed: false },
      { id: "c2", unsubscribed: false },
      { id: "c3", unsubscribed: true },
    ],
    sendStatus: 200,
    sendThrows: false,
    listStatus: 200,
  };

  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url).replace("https://api.resend.com", "");
    if (init?.method === "POST" && path.endsWith("/send")) {
      if (fake.sendThrows) throw new Error("timeout");
      return json({ id: "b1" }, fake.sendStatus);
    }
    if (path.startsWith("/broadcasts/")) return json(fake.detail);
    if (path.startsWith("/broadcasts")) return json({ data: fake.broadcasts, has_more: false }, fake.listStatus);
    if (path.startsWith("/contacts")) return json({ data: fake.contacts, has_more: false });
    throw new Error(`Unexpected fetch: ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  delete process.env.RESEND_API_KEY;
  delete process.env.NEWSLETTER_RESEND_SEGMENT_ID;
  delete process.env.NEWSLETTER_SEND_ALLOWLIST;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("allowlist", () => {
  it("lets in listed IDs, comma or space separated", () => {
    expect(canSendNewsletter(ALLOWED)).toBe(true);
    expect(canSendNewsletter("U_ELLA")).toBe(true);
  });

  it("refuses anyone else, and a missing user", () => {
    expect(canSendNewsletter("U_OTHER")).toBe(false);
    expect(canSendNewsletter(null)).toBe(false);
    expect(canSendNewsletter("")).toBe(false);
  });

  it.each([[undefined], [""], ["  ,  "]])("lets nobody in when the list is %j", (value) => {
    if (value === undefined) delete process.env.NEWSLETTER_SEND_ALLOWLIST;
    else process.env.NEWSLETTER_SEND_ALLOWLIST = value;
    expect(canSendNewsletter(ALLOWED)).toBe(false);
  });

  it("refuses at the command, without calling Resend", async () => {
    const reply = await prepareNewsletterSend("U_OTHER", NOW);
    expect(reply.text).toMatch(/aren't on the list/);
    expect(reply.blocks).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses at Confirm too, even with a genuine button value", async () => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    fetchMock.mockClear();
    expect(await confirmNewsletterSend("U_OTHER", value, NOW)).toMatch(/aren't on the list/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
  });
});

describe("not set up yet", () => {
  it.each(["RESEND_API_KEY", "NEWSLETTER_RESEND_SEGMENT_ID"])("says so when %s is missing", async (name) => {
    delete process.env[name];
    const reply = await prepareNewsletterSend(ALLOWED, NOW);
    expect(reply.text).toBe(NOT_SET_UP_TEXT);
    expect(reply.text).toContain("not set up yet");
    expect(reply.blocks).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Confirm sends nothing once the variables are gone", async () => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    delete process.env.RESEND_API_KEY;
    expect(await confirmNewsletterSend(ALLOWED, value, NOW)).toBe(NOT_SET_UP_TEXT);
    expect(sendCalls()).toHaveLength(0);
    expect(claimMock).not.toHaveBeenCalled();
  });
});

describe("confirm step", () => {
  it("the command only asks: subject, count, Confirm and Cancel, and no send", async () => {
    const reply = await prepareNewsletterSend(ALLOWED, NOW);
    expect(reply.text).toContain("Winter &lt;tips&gt; &amp; coupons");
    expect(reply.text).toContain("2 confirmed subscribers");
    const actions = reply.blocks?.[1] as { elements: Array<{ action_id: string }> };
    expect(actions.elements.map((e) => e.action_id)).toEqual([CONFIRM_ACTION_ID, CANCEL_ACTION_ID]);
    expect(sendCalls()).toHaveLength(0);
    expect(claimMock).not.toHaveBeenCalled();
  });

  it("Confirm sends the broadcast with the key, and never puts the key in the reply", async () => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    const text = await confirmNewsletterSend(ALLOWED, value, NOW);
    expect(text).toContain("2 confirmed subscribers");
    expect(text).not.toContain("re_test_key");
    expect(sendCalls()).toHaveLength(1);
    expect(sendCalls()[0][0]).toBe("https://api.resend.com/broadcasts/b1/send");
    expect(sendCalls()[0][1].headers.Authorization).toBe("Bearer re_test_key");
  });

  it("counts only the configured segment", async () => {
    await prepareNewsletterSend(ALLOWED, NOW);
    const contactCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/contacts"));
    expect(contactCall![0]).toContain("segment_id=seg_1");
  });

  it("rejects an expired confirmation", async () => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    const later = new Date(NOW.getTime() + 16 * 60 * 1000);
    expect(await confirmNewsletterSend(ALLOWED, value, later)).toMatch(/expired/);
    expect(sendCalls()).toHaveLength(0);
  });

  it.each([[null], ["not json"], ['{"issue":"2026-12-01"}']])("rejects a bad value %j", async (value) => {
    expect(await confirmNewsletterSend(ALLOWED, value, NOW)).toMatch(/expired/);
    expect(sendCalls()).toHaveLength(0);
  });

  it("refuses if the subject changed after the person looked at it", async () => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    fake.detail.subject = "Something else";
    expect(await confirmNewsletterSend(ALLOWED, value, NOW)).toMatch(/changed/);
    expect(sendCalls()).toHaveLength(0);
    expect(claimMock).not.toHaveBeenCalled();
  });
});

describe("what a draft must be", () => {
  const refusals: Array<[string, () => void, RegExp]> = [
    ["no draft", () => { fake.broadcasts = []; }, /no draft/],
    ["a draft for another issue", () => { fake.broadcasts = [{ id: "b9", name: "2027-03-01", status: "draft" }]; }, /no draft/],
    ["already sent", () => { fake.broadcasts = [{ id: "b1", name: ISSUE, status: "sent" }]; }, /already been sent/],
    ["two drafts", () => { fake.broadcasts.push({ id: "b2", name: ISSUE, status: "draft" }); }, /more than one/],
    ["another list", () => { fake.detail.segment_id = "seg_everyone"; }, /isn't addressed/],
    ["no subject", () => { fake.detail.subject = " "; }, /no subject/],
    ["no unsubscribe link", () => { fake.detail.html = "<p>Hi</p>"; }, /no unsubscribe link/],
    // Resend only fills in the triple-brace form; anything else mails a dead link.
    ["a two-brace unsubscribe link", () => { fake.detail.html = '<a href="{{RESEND_UNSUBSCRIBE_URL}}">Unsubscribe</a>'; }, /no unsubscribe link/],
    ["the placeholder name without braces", () => { fake.detail.html = "<p>RESEND_UNSUBSCRIBE_URL</p>"; }, /no unsubscribe link/],
    ["no one to send to", () => { fake.contacts = [{ id: "c3", unsubscribed: true }]; }, /empty/],
    ["Resend unavailable", () => { fake.listStatus = 500; }, /couldn't reach/],
  ];

  it.each(refusals)("refuses with %s", async (_name, arrange, message) => {
    arrange();
    const reply = await prepareNewsletterSend(ALLOWED, NOW);
    expect(reply.text).toMatch(message);
    expect(reply.blocks).toBeUndefined();
    expect(sendCalls()).toHaveLength(0);
  });
});

describe("one send per issue", () => {
  it("a double click sends once", async () => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    const [first, second] = await Promise.all([
      confirmNewsletterSend(ALLOWED, value, NOW),
      confirmNewsletterSend(ALLOWED, value, NOW),
    ]);
    expect(sendCalls()).toHaveLength(1);
    expect([first, second].filter((t) => t.includes("already been sent"))).toHaveLength(1);
  });

  it("redelivery after the send sends nothing new", async () => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    await confirmNewsletterSend(ALLOWED, value, NOW);
    expect(await confirmNewsletterSend(ALLOWED, value, NOW)).toMatch(/already been sent/);
    expect(sendCalls()).toHaveLength(1);
  });

  it("a second person confirming the same issue sends nothing new", async () => {
    const first = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    const second = confirmValue(await prepareNewsletterSend("U_ELLA", NOW));
    await confirmNewsletterSend(ALLOWED, first, NOW);
    await confirmNewsletterSend("U_ELLA", second, NOW);
    expect(sendCalls()).toHaveLength(1);
  });

  it("claims before calling Resend", async () => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    await confirmNewsletterSend(ALLOWED, value, NOW);
    expect(claimMock).toHaveBeenCalledWith(expect.anything(), "newsletter_send", ISSUE);
    expect(claimMock.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[fetchMock.mock.calls.length - 1]
    );
  });

  it("sends nothing if the claim can't be recorded", async () => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    claimMock.mockRejectedValueOnce(new Error("db down"));
    expect(await confirmNewsletterSend(ALLOWED, value, NOW)).toMatch(/couldn't record/);
    expect(sendCalls()).toHaveLength(0);
  });

  it("a refused send gives the claim back, so it can be retried", async () => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    fake.sendStatus = 422;
    expect(await confirmNewsletterSend(ALLOWED, value, NOW)).toMatch(/refused/);
    expect(claims.size).toBe(0);
    fake.sendStatus = 200;
    expect(await confirmNewsletterSend(ALLOWED, value, NOW)).toMatch(/^Sending/);
  });

  it.each([
    ["a 500", () => { fake.sendStatus = 500; }],
    ["a timeout", () => { fake.sendThrows = true; }],
  ])("after %s the claim stays, because it may have gone out", async (_name, arrange) => {
    const value = confirmValue(await prepareNewsletterSend(ALLOWED, NOW));
    arrange();
    expect(await confirmNewsletterSend(ALLOWED, value, NOW)).toMatch(/couldn't tell/);
    expect(releaseMock).not.toHaveBeenCalled();
    expect(sendCalls()).toHaveLength(1);
    fake.sendStatus = 200;
    fake.sendThrows = false;
    expect(await confirmNewsletterSend(ALLOWED, value, NOW)).toMatch(/already been sent/);
    expect(sendCalls()).toHaveLength(1);
  });
});
