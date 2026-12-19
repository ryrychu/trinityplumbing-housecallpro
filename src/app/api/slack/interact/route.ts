// Slack interactivity: taps on checklist checkboxes and buttons. Handles fieldy_cb: (Dave's
// Fieldy checklist) and pb_cb: (price book service changes) taps, and the newsletter
// send's Confirm/Cancel buttons, each behind its own switch.
// Slack app → Interactivity & Shortcuts → Request URL https://ops.trinity.plumbing/api/slack/interact
//
// Like /api/slack/command, this is NOT behind src/middleware.ts's session gate
// (Slack's servers carry no cookies). The signature check below is the whole
// of the authentication; src/__tests__/middleware.test.ts keeps /api/slack/*
// out of the matcher.
import { NextResponse } from "next/server";
import { waitUntil } from "@vercel/functions";
import { fieldyEnabled } from "@/lib/fieldy/fieldy";
import { CANCEL_ACTION_ID, CONFIRM_ACTION_ID, confirmNewsletterSend } from "@/lib/newsletter/send";
import { postEphemeralNote, postToResponseUrl } from "@/lib/slack/respond";
import { verifySlackSignature } from "@/lib/slack/verify";
import { checklistConfigMissing, liveChecklistDeps } from "@/lib/tasks/deps";
import { allowedSlackUsers, handleChecklistTap, type BlockActionsPayload } from "@/lib/tasks/interact";
import { parseActionId } from "@/lib/tasks/render";
import { liveServiceDeps, pricebookEditEnabled, pricebookSlackUsers, serviceConfigMissing } from "@/lib/pricebook/edit/deps";
import { handleServiceTap, parsePbActionId } from "@/lib/pricebook/edit/serviceChecklist";

// A 50-item batch or a full-book tick check can pass 60s; cron/sync already uses 300.
export const maxDuration = 300;

const OK = () => new NextResponse(null, { status: 200 });

const NEWSLETTER_FAILURE_TEXT = "Something went wrong. Check Resend before trying again.";

// The newsletter send's buttons. replace_original (postToResponseUrl) is right here:
// the tapped message is the private Confirm/Cancel prompt, and the outcome replaces it.
async function handleNewsletterTap(actionId: string, value: string | undefined, userId: string | null, responseUrl: string) {
  if (actionId === CANCEL_ACTION_ID) {
    await postToResponseUrl(responseUrl, "Cancelled. Nothing was sent.");
    return;
  }
  let text: string;
  try {
    text = await confirmNewsletterSend(userId, value, new Date());
  } catch (err) {
    console.error("[slack] newsletter confirm failed:", err instanceof Error ? err.message : "unknown error");
    text = NEWSLETTER_FAILURE_TEXT;
  }
  await postToResponseUrl(responseUrl, text);
}

export async function POST(req: Request) {
  // Same order as the command route: switches, secret, then read and verify the body.
  const fieldyOn = fieldyEnabled();
  const pbOn = pricebookEditEnabled();
  // The newsletter buttons answer a /trinity command, so they share its switch.
  const newsletterOn = process.env.SLACK_COMMANDS_ENABLED === "true";
  if (!fieldyOn && !pbOn && !newsletterOn) return OK();

  const signingSecret = process.env.SLACK_SIGNING_SECRET;
  if (!signingSecret) {
    return NextResponse.json({ error: "SLACK_SIGNING_SECRET is not set on this deployment" }, { status: 503 });
  }

  const rawBody = await req.text();
  const ok = verifySlackSignature({
    rawBody,
    timestamp: req.headers.get("x-slack-request-timestamp"),
    signature: req.headers.get("x-slack-signature"),
    signingSecret,
    nowMs: Date.now(),
  });
  if (!ok) return new NextResponse("Unauthorized", { status: 401 });

  let payload: BlockActionsPayload;
  try {
    payload = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "");
  } catch {
    return new NextResponse(null, { status: 400 });
  }
  if (payload?.type !== "block_actions" || !Array.isArray(payload.actions)) return OK();
  const actions = payload.actions;

  const jobs: Promise<unknown>[] = [];
  const log = (what: string) => (err: unknown) =>
    console.error(`[slack] ${what} tap failed:`, err instanceof Error ? err.message : String(err));

  if (fieldyOn && actions.some((a) => a.action_id && parseActionId(a.action_id))) {
    const missing = checklistConfigMissing();
    if (missing) console.warn(`[fieldy] checklist tap ignored: ${missing}`);
    else jobs.push(handleChecklistTap(payload, liveChecklistDeps(), { allowedUsers: allowedSlackUsers(), note: postEphemeralNote }).catch(log("checklist")));
  }
  if (pbOn && actions.some((a) => a.action_id && parsePbActionId(a.action_id))) {
    const missing = serviceConfigMissing();
    if (missing) console.warn(`[pricebook] service tap ignored: ${missing}`);
    else jobs.push(handleServiceTap(payload, liveServiceDeps(), { allowedUsers: pricebookSlackUsers(), note: postEphemeralNote }).catch(log("price book")));
  }
  const tapped = actions[0] as { action_id?: string; value?: string } | undefined;
  const tappedId = tapped?.action_id;
  // A Slack retry does no work, so a slow confirm is never run twice. No
  // response_url means no way to report the outcome, so a send never starts.
  if (
    newsletterOn &&
    (tappedId === CONFIRM_ACTION_ID || tappedId === CANCEL_ACTION_ID) &&
    !req.headers.get("x-slack-retry-num") &&
    payload.response_url
  ) {
    jobs.push(
      handleNewsletterTap(tappedId, tapped?.value, payload.user?.id ?? null, payload.response_url).catch(log("newsletter"))
    );
  }
  // Slack wants an answer within 3 seconds; the work finishes after the reply.
  if (jobs.length > 0) waitUntil(Promise.all(jobs));
  return OK();
}
