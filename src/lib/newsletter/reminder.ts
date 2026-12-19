// The quarterly newsletter reminder: when it is due, what it says, and posting it.
//
// This only posts to Slack. Emailing subscribers is ./send.ts.
import type { SupabaseClient } from "@supabase/supabase-js";
import { localParts } from "@/lib/dashboard/week";
import { claim, release } from "@/lib/notifications/dedupe";
import { inMorningWindow, localDateKey } from "@/lib/notifications/schedule";
import { postSlack, slackAlertsEnabled } from "@/lib/slack/client";
import { dayLabelFromKey } from "@/lib/slack/format";

// Fixed dates, as requested. Feb 22 falls eight days before Mar 1 in a leap year
// rather than seven.
const ISSUES = [
  { issue: "03-01", reminder: "02-22" },
  { issue: "06-01", reminder: "05-25" },
  { issue: "09-01", reminder: "08-25" },
  { issue: "12-01", reminder: "11-24" },
];

// The next issue as "YYYY-MM-DD", counting today if an issue goes out today.
export function nextNewsletterIssue(now: Date): string {
  const { y } = localParts(now);
  const today = localDateKey(now);
  const keys = [...ISSUES.map((i) => `${y}-${i.issue}`), `${y + 1}-${ISSUES[0].issue}`];
  return keys.find((key) => key >= today)!;
}

// The issue whose reminder is due at `now`, or null. Pure: claim() is the caller's.
export function newsletterReminderDue(now: Date): string | null {
  if (!inMorningWindow(now)) return null;
  const today = localDateKey(now);
  const match = ISSUES.find((i) => today.slice(5) === i.reminder);
  return match ? `${today.slice(0, 4)}-${match.issue}` : null;
}

export function renderNewsletterReminder(issue: string): string {
  return [
    `*Newsletter reminder:* the next quarterly issue goes out ${dayLabelFromKey(issue)}.`,
    "If you have a promo, coupon, seasonal tip or good job story for it, send it in this week.",
  ].join("\n");
}

// One run of the cron pass. The webhook is checked before claiming, so an unset
// channel can't use up the claim. Unlike the high-volume alerts, a failed post
// gives the claim back: this goes out four times a year, and a retry on the next
// run inside the morning window can't flood a channel.
export async function runNewsletterReminderPass(supabase: SupabaseClient, now: Date): Promise<void> {
  const issue = newsletterReminderDue(now);
  if (!issue) return;

  const webhook = process.env.SLACK_WEBHOOK_NEWSLETTER;
  if (!webhook) {
    console.warn("[newsletter] reminder skipped: channel webhook not configured");
    return;
  }

  if (!(await claim(supabase, "newsletter_reminder", issue))) return;
  if (!(await postSlack(webhook, renderNewsletterReminder(issue)))) {
    await release(supabase, "newsletter_reminder", issue);
  }
}

// /trinity newsletter remind. Records no claim, so a manual post never suppresses
// the scheduled one, the same rule as the /admin digest buttons.
export async function postNewsletterReminderNow(now: Date): Promise<string> {
  if (!slackAlertsEnabled()) return "Slack alerts are turned off, so no reminder was posted.";

  const webhook = process.env.SLACK_WEBHOOK_NEWSLETTER;
  if (!webhook) return "The newsletter channel is not set up yet, so no reminder was posted.";

  const issue = nextNewsletterIssue(now);
  return (await postSlack(webhook, renderNewsletterReminder(issue)))
    ? `Posted the reminder for the ${dayLabelFromKey(issue)} issue to the newsletter channel.`
    : "I couldn't post the reminder. Try again in a moment.";
}
