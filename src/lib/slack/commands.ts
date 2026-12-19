// Parsing, resolving and rendering for the /trinity slash command.
//
// Deliberately a fixed vocabulary rather than natural language: an LLM in this
// path would bill per question (see the spec's "Why there is no chatbot in
// Slack"), and the whole point of this surface is that it is free and instant.
// The conversational version lives in Claude, not here.

import { weekRange, localParts } from "@/lib/dashboard/week";
import { dayLabelFromKey, formatScheduleDays, formatMoneySummary } from "./format";
import { localDateKey } from "@/lib/notifications/schedule";
import { getScheduleDays } from "@/lib/dashboard/queries";
import { renderDigest } from "@/lib/notifications/digest";
import { listOpenEstimates, listUnpaidInvoices } from "@/lib/mobile/money";
import { parseDeclined, type DeclinedCommand } from "@/lib/declined/parse";
import { renderDeclined } from "@/lib/declined/declined";
import { parseFieldy, renderFieldy, type FieldyCommand } from "@/lib/fieldy/fieldy";
import { parseTraffic, renderTraffic, type TrafficCommand } from "@/lib/analytics/monthly";
import { postNewsletterReminderNow } from "@/lib/newsletter/reminder";
import type { SlackReply } from "./respond";

export type Command =
  | {
      kind:
        | "today"
        | "tomorrow"
        | "week"
        | "nextWeek"
        | "money"
        | "help"
        | "newsletterRemind";
    }
  // Its own member so renderCommand's Exclude below really removes it.
  | { kind: "newsletterSend" }
  | { kind: "weekday"; dow: number }
  | DeclinedCommand
  | FieldyCommand
  | TrafficCommand;

// 0 = Sunday, matching localParts().dow in src/lib/dashboard/week.ts.
const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};

export function parseCommand(text: string, userId: string | null = null): Command {
  // Checked before lowercasing: the note after "declined busy" keeps its case.
  const declined = text.trim().match(/^declined(?:\s+|$)([\s\S]*)$/i);
  if (declined) return parseDeclined(declined[1], userId);

  const t = text.trim().toLowerCase().replace(/\s+/g, " ");

  const fieldy = t.match(/^fieldy(?: (.*))?$/);
  if (fieldy) return parseFieldy(fieldy[1] ?? "");

  const traffic = t.match(/^traffic(?: (.*))?$/);
  if (traffic) return parseTraffic(traffic[1] ?? "");

  if (t === "" || t === "help") return { kind: "help" };
  if (t === "today") return { kind: "today" };
  if (t === "tomorrow") return { kind: "tomorrow" };
  if (t === "week" || t === "this week") return { kind: "week" };
  if (t === "next week" || t === "nextweek") return { kind: "nextWeek" };
  if (t === "money") return { kind: "money" };
  // Exact phrases only. A bare "/trinity newsletter" is help, so a slip of the
  // keyboard can never start a send.
  if (t === "newsletter remind") return { kind: "newsletterRemind" };
  if (t === "newsletter send") return { kind: "newsletterSend" };

  const dow = WEEKDAYS[t];
  // typeof, not `!== undefined`: WEEKDAYS is an object literal and so inherits
  // from Object.prototype, where "constructor", "toString", "valueOf" and
  // "__proto__" all resolve to non-undefined values. Accepting those would
  // return a weekday whose dow is a function, and the caller's date arithmetic
  // would turn it into an Invalid Date.
  if (typeof dow === "number") return { kind: "weekday", dow };

  // Unrecognized input returns help rather than an error — see the module note.
  return { kind: "help" };
}

// A UTC instant at 16:00 on the given calendar date. That is noon-ish Eastern
// under either offset (-04:00 or -05:00) and never within hours of a DST
// boundary, so localParts() always resolves it back to the intended calendar
// day. Exactly the anchor trick getScheduleDays() uses internally
// (src/lib/dashboard/queries.ts) — reused rather than reinvented, because a
// second piece of DST arithmetic is how two surfaces start disagreeing about
// which day a job falls on.
function noonAnchor(y: number, m0: number, d: number): Date {
  return new Date(Date.UTC(y, m0, d, 16, 0, 0));
}

export function resolveWindow(
  cmd: Command,
  now: Date
): { anchor: Date; days: number; title: string } | null {
  const { y, m0, d, dow } = localParts(now);

  switch (cmd.kind) {
    case "declinedLog":
    case "declinedUndo":
    case "declinedWeek":
    case "declinedPreview":
    case "declinedMonthPreview":
    case "declinedUsage":
    case "fieldyPreview":
    case "fieldyUsage":
    case "trafficPreview":
    case "trafficUsage":
      return null;

    case "help":
    case "money":
    case "newsletterRemind":
    case "newsletterSend":
      return null;

    case "today":
      return { anchor: now, days: 1, title: `Today — ${dayLabelFromKey(localDateKey(now))}` };

    case "tomorrow": {
      const anchor = noonAnchor(y, m0, d + 1);
      return { anchor, days: 1, title: `Tomorrow — ${dayLabelFromKey(localDateKey(anchor))}` };
    }

    case "week":
      return {
        anchor: new Date(weekRange(now, "this").startIso),
        days: 7,
        title: "Week ahead",
      };

    case "nextWeek":
      return {
        anchor: new Date(weekRange(now, "next").startIso),
        days: 7,
        title: "Next week",
      };

    case "weekday": {
      // Today counts as the next occurrence: asking on a Thursday for
      // "thursday" means today, not a week out.
      const delta = (cmd.dow - dow + 7) % 7;
      const anchor = noonAnchor(y, m0, d + delta);
      return { anchor, days: 1, title: dayLabelFromKey(localDateKey(anchor)) };
    }
  }
}

export const HELP_TEXT = [
  "*Trinity* — ask for a schedule or the money.",
  "",
  "`/trinity today` — today's jobs",
  "`/trinity tomorrow` — tomorrow's jobs",
  "`/trinity week` — this Monday to Sunday",
  "`/trinity next week` — next Monday to Sunday",
  "`/trinity thursday` — the next Thursday (any weekday works)",
  "`/trinity money` — open estimates and unpaid invoices",
  "`/trinity declined` — log a call we turned down (too busy or too far)",
  "`/trinity fieldy preview` — today's Fieldy checklist, shown only to you",
  "`/trinity traffic preview` — last month's website traffic post, shown only to you",
  "`/trinity newsletter remind` — post the newsletter reminder to the newsletter channel",
  "`/trinity newsletter send` — email the newsletter (approved people only, asks you to confirm first)",
].join("\n");

// Most answers are mrkdwn text; the traffic preview is Block Kit.
// newsletterSend is excluded: it needs to know who asked, so the route handles it.
export async function renderCommand(
  cmd: Exclude<Command, { kind: "newsletterSend" }>,
  now: Date
): Promise<string | SlackReply> {
  if (cmd.kind === "help") return HELP_TEXT;
  if (cmd.kind === "newsletterRemind") return postNewsletterReminderNow(now);

  if (cmd.kind === "money") {
    const [estimates, invoices] = await Promise.all([
      listOpenEstimates(),
      listUnpaidInvoices(now),
    ]);
    return formatMoneySummary(estimates, invoices);
  }

  if (
    cmd.kind === "declinedLog" ||
    cmd.kind === "declinedUndo" ||
    cmd.kind === "declinedWeek" ||
    cmd.kind === "declinedPreview" ||
    cmd.kind === "declinedMonthPreview" ||
    cmd.kind === "declinedUsage"
  ) {
    return renderDeclined(cmd, now);
  }

  if (cmd.kind === "fieldyPreview" || cmd.kind === "fieldyUsage") return renderFieldy(cmd, now);

  if (cmd.kind === "trafficPreview" || cmd.kind === "trafficUsage") return renderTraffic(cmd, now);

  // today and week go through renderDigest so a command and the 6am post are
  // the same string by construction, not by two implementations agreeing today
  // and drifting next month. src/lib/notifications/digest.ts exists for exactly
  // this reason — do not reimplement either here.
  if (cmd.kind === "today") return renderDigest("digest", now);
  if (cmd.kind === "week") return renderDigest("week", now);

  const range = resolveWindow(cmd, now)!;
  const days = await getScheduleDays(range.anchor, range.days);
  return formatScheduleDays(range.title, days);
}
