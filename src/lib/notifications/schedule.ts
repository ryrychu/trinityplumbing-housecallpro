// Digest timing, decided in code rather than in a cron expression. Cron cannot
// express "6am Eastern" — only a fixed UTC hour that is wrong for half the
// year. Evaluating the rule against America/New_York on every 15-minute run
// makes DST a non-issue permanently and makes a missed ping self-healing.
//
// Pure: clock in, boolean out. The "already sent today" check is claim(),
// applied by the caller — keeping it out of here is what lets these tests run
// without a database.
import { localParts } from "@/lib/dashboard/week";

const DIGEST_HOUR = 6;
// Upper bound so a scheduler outage that ends in the afternoon does not deliver
// a "Today" digest at bedtime. Between 06:00 and this hour, any run catches up.
const DIGEST_CUTOFF_HOUR = 12;
const MONDAY = 1;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function localDateKey(now: Date): string {
  const { y, m0, d } = localParts(now);
  return `${y}-${pad(m0 + 1)}-${pad(d)}`;
}

export function mondayDateKey(now: Date): string {
  const { y, m0, d, dow } = localParts(now);
  const daysSinceMonday = (dow + 6) % 7; // Sun(0) -> 6, Mon(1) -> 0
  const monday = new Date(Date.UTC(y, m0, d - daysSinceMonday));
  return `${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}`;
}

export function inMorningWindow(now: Date): boolean {
  const { hour } = localParts(now);
  return hour >= DIGEST_HOUR && hour < DIGEST_CUTOFF_HOUR;
}

// Every day, weekends included. Trinity books Saturday and Sunday work, and a
// weekend job that nobody was pinged about is exactly the failure this digest
// exists to prevent — the Monday look-ahead is five days stale by then. Empty
// days still send: "No jobs scheduled today" is a confirmation the digest ran,
// and silence is indistinguishable from a broken scheduler.
export function isDailyDigestDue(now: Date): boolean {
  return inMorningWindow(now);
}

export function isWeeklyLookaheadDue(now: Date): boolean {
  const { dow } = localParts(now);
  if (dow !== MONDAY) return false;
  return inMorningWindow(now);
}

// The 1st of the month, same 06:00–12:00 Eastern window. Used for the monthly
// declined-calls post about the month that just ended.
export function isMonthlyReportDue(now: Date): boolean {
  const { d } = localParts(now);
  if (d !== 1) return false;
  return inMorningWindow(now);
}

// Dave's Fieldy task list: 7 to 11am Eastern, every day, an hour after the job
// digest. Once a day through claim("fieldy_daily", localDateKey(now)).
const FIELDY_HOUR = 7;
const FIELDY_CUTOFF_HOUR = 11;

export function isFieldyDailyDue(now: Date): boolean {
  const { hour } = localParts(now);
  return hour >= FIELDY_HOUR && hour < FIELDY_CUTOFF_HOUR;
}

// Website traffic for the month just ended: 9 to noon Eastern on the 1st. Three
// hours after the monthly declined-calls post, so Google Analytics has had
// longer to process the last day. Dave asked for it by month (2026-11-28 call).
// Once a month through claim("analytics_monthly", "<YYYY-MM>"). The 2nd and 3rd are
// retries, so a Google outage on the 1st does not lose the whole month.
const ANALYTICS_HOUR = 9;
const ANALYTICS_LAST_DAY = 3;

export function isAnalyticsMonthlyDue(now: Date): boolean {
  const { d, hour } = localParts(now);
  return d <= ANALYTICS_LAST_DAY && hour >= ANALYTICS_HOUR && hour < DIGEST_CUTOFF_HOUR;
}
