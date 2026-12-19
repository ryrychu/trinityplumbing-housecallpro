// /trinity newsletter send: emails real people, so every step fails closed.
//
//   command -> setup -> allowlist -> checks -> private Confirm/Cancel (sends nothing)
//   Confirm -> allowlist -> expiry -> same checks -> claim -> send
//
// The issue is a draft broadcast in Resend named after its date ("2026-12-01"),
// created through the API, because Resend's API can only send broadcasts created
// that way. The Resend segment holds the recipients, and it must only ever be
// filled from the newsletter_subscribers view on the signup site, which lists
// confirmed people only.
import { createHash } from "node:crypto";
import { claim, release } from "@/lib/notifications/dedupe";
import {
  countSubscribedContacts,
  getBroadcast,
  listBroadcasts,
  resendConfig,
  sendBroadcast,
} from "@/lib/email/resend";
import { dayLabelFromKey } from "@/lib/slack/format";
import { getSupabaseServerClient } from "@/lib/supabase/client";
import { nextNewsletterIssue } from "./reminder";

export const CONFIRM_ACTION_ID = "newsletter_send_confirm";
export const CANCEL_ACTION_ID = "newsletter_send_cancel";

// How long a Confirm button works. An old private message left on someone's screen
// must not be able to send a later version of the issue.
const CONFIRM_TTL_MS = 15 * 60 * 1000;

export const NOT_SET_UP_TEXT =
  "Newsletter sending is not set up yet, so nothing was sent. The email service still needs connecting.";
const REFUSED_TEXT = "You aren't on the list of people who can send the newsletter. Nothing was sent.";
const UNREACHABLE_TEXT = "I couldn't reach the email service, so nothing was sent. Try again in a moment.";

// blocks only when there is something to confirm; the command route turns a
// text-only reply into a plain string.
export interface NewsletterReply {
  text: string;
  blocks?: unknown[];
}

// Slack member IDs, separated by commas or spaces. Unset or empty means nobody.
export function canSendNewsletter(userId: string | null | undefined): boolean {
  if (!userId) return false;
  const allowed = (process.env.NEWSLETTER_SEND_ALLOWLIST ?? "").split(/[\s,]+/).filter(Boolean);
  return allowed.includes(userId);
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

type Plan =
  | { ok: true; issue: string; broadcastId: string; subject: string; recipients: number }
  | { ok: false; text: string };

// Everything that must be true to send, run on the command and again on Confirm.
async function loadPlan(now: Date): Promise<Plan> {
  const config = resendConfig();
  if (!config) return { ok: false, text: NOT_SET_UP_TEXT };

  const issue = nextNewsletterIssue(now);
  const label = dayLabelFromKey(issue);
  const alreadySent = `The ${label} issue has already been sent or scheduled. Nothing new was sent.`;

  try {
    const matches = (await listBroadcasts(config)).filter((b) => b.name === issue);
    if (matches.length === 0) {
      return { ok: false, text: `There's no draft broadcast named ${issue} for the ${label} issue. Nothing was sent.` };
    }
    if (matches.some((b) => b.status !== "draft")) return { ok: false, text: alreadySent };
    if (matches.length > 1) {
      return { ok: false, text: `There's more than one draft named ${issue}. Delete the extra one first. Nothing was sent.` };
    }

    const broadcast = await getBroadcast(config, matches[0].id);
    if (broadcast.status !== "draft") return { ok: false, text: alreadySent };
    if ((broadcast.segment_id ?? broadcast.audience_id) !== config.segmentId) {
      return { ok: false, text: `The ${issue} draft isn't addressed to the newsletter subscriber list. Nothing was sent.` };
    }
    if (!broadcast.subject?.trim()) {
      return { ok: false, text: `The ${issue} draft has no subject. Nothing was sent.` };
    }
    // Resend fills in only the triple-brace form; "{{RESEND_UNSUBSCRIBE_URL}}"
    // would go out as a dead link, so match the exact placeholder.
    if (!broadcast.html?.includes("{{{RESEND_UNSUBSCRIBE_URL}}}")) {
      return {
        ok: false,
        text: `The ${issue} draft has no unsubscribe link. It needs {{{RESEND_UNSUBSCRIBE_URL}}} exactly, with three braces. Nothing was sent.`,
      };
    }

    const recipients = await countSubscribedContacts(config);
    if (recipients === 0) {
      return { ok: false, text: "The newsletter subscriber list is empty. Nothing was sent." };
    }

    return { ok: true, issue, broadcastId: broadcast.id, subject: broadcast.subject, recipients };
  } catch (err) {
    console.error("[newsletter] checks failed:", err instanceof Error ? err.message : "unknown error");
    return { ok: false, text: UNREACHABLE_TEXT };
  }
}

function people(count: number): string {
  return `${count.toLocaleString("en-US")} confirmed ${count === 1 ? "subscriber" : "subscribers"}`;
}

// The first step. Whatever happens here, nothing is emailed.
export async function prepareNewsletterSend(userId: string | null, now: Date): Promise<NewsletterReply> {
  // Setup comes first so that "not set up yet" is what anyone hears until it is.
  // Once it is set up, only the allowlist gets past this point.
  if (!resendConfig()) return { text: NOT_SET_UP_TEXT };
  if (!canSendNewsletter(userId)) return { text: REFUSED_TEXT };

  const plan = await loadPlan(now);
  if (!plan.ok) return { text: plan.text };

  const summary = [
    `Send the ${dayLabelFromKey(plan.issue)} newsletter?`,
    `*Subject:* ${escapeMrkdwn(plan.subject)}`,
    `*To:* ${people(plan.recipients)}`,
    "Nothing has been sent yet.",
  ].join("\n");

  return {
    text: summary,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: summary } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: CONFIRM_ACTION_ID,
            style: "primary",
            text: { type: "plain_text", text: "Confirm" },
            value: JSON.stringify({
              issue: plan.issue,
              broadcastId: plan.broadcastId,
              subjectHash: hash(plan.subject),
              at: now.getTime(),
            }),
          },
          {
            type: "button",
            action_id: CANCEL_ACTION_ID,
            text: { type: "plain_text", text: "Cancel" },
          },
        ],
      },
    ],
  };
}

function parseValue(value: string | null | undefined) {
  try {
    const v = JSON.parse(value ?? "") as Record<string, unknown>;
    if (
      typeof v.issue === "string" &&
      typeof v.broadcastId === "string" &&
      typeof v.subjectHash === "string" &&
      typeof v.at === "number"
    ) {
      return { issue: v.issue, broadcastId: v.broadcastId, subjectHash: v.subjectHash, at: v.at };
    }
  } catch {
    // Falls through to null.
  }
  return null;
}

// The Confirm button. The claim is what makes this safe against double clicks and
// redelivery: only the first request to insert the row reaches the send.
export async function confirmNewsletterSend(
  userId: string | null,
  value: string | null | undefined,
  now: Date
): Promise<string> {
  if (!canSendNewsletter(userId)) return REFUSED_TEXT;

  const confirmed = parseValue(value);
  const age = confirmed ? now.getTime() - confirmed.at : -1;
  if (!confirmed || age < 0 || age > CONFIRM_TTL_MS) {
    return "That confirmation has expired, so nothing was sent. Run `/trinity newsletter send` again.";
  }

  const config = resendConfig();
  if (!config) return NOT_SET_UP_TEXT;

  const plan = await loadPlan(now);
  if (!plan.ok) return plan.text;
  if (
    plan.issue !== confirmed.issue ||
    plan.broadcastId !== confirmed.broadcastId ||
    hash(plan.subject) !== confirmed.subjectHash
  ) {
    return "The draft changed after you asked, so nothing was sent. Run `/trinity newsletter send` again to check it.";
  }

  const label = dayLabelFromKey(plan.issue);
  let supabase: ReturnType<typeof getSupabaseServerClient>;
  try {
    supabase = getSupabaseServerClient();
    if (!(await claim(supabase, "newsletter_send", plan.issue))) {
      return `The ${label} issue has already been sent or is being sent. Nothing new was sent.`;
    }
  } catch (err) {
    console.error("[newsletter] claim failed:", err instanceof Error ? err.message : "unknown error");
    return "I couldn't record the send, so nothing was sent. Try again in a moment.";
  }

  const outcome = await sendBroadcast(config, plan.broadcastId);

  if (outcome === "sent") {
    console.log(`[newsletter] issue ${plan.issue} sent, confirmed by ${userId}`);
    return `Sending the ${label} newsletter to ${people(plan.recipients)}.`;
  }

  if (outcome === "rejected") {
    try {
      await release(supabase, "newsletter_send", plan.issue);
    } catch (err) {
      console.error("[newsletter] release failed:", err instanceof Error ? err.message : "unknown error");
    }
    return "The email service refused the send, so nothing went out. Try again, or check the draft in Resend.";
  }

  // It may have gone out, so the claim stays and this issue can't go out twice by accident.
  return `I couldn't tell whether the ${label} newsletter went out. Check Resend first. Another send is blocked until someone clears it.`;
}
