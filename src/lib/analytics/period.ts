// Which periods a traffic report covers, as the YYYY-MM-DD dates GA4 takes.
// Months by default (Dave asked for the report by month on the 2026-11-28
// call); Mon–Sun weeks for ChatGPT when someone asks about a week. Built on
// the same America/New_York arithmetic as the declined-calls posts, so DST
// never shifts a day between periods.
//
// GA4 reads these dates in each property's own reporting time zone, which
// should be set to Eastern (GA4 Admin → Property details).
import { localDateKey } from "@/lib/notifications/schedule";
import {
  lastMonth,
  monthBefore,
  monthKey,
  monthLabel,
  thisWeek,
  weekBefore,
  weekKey,
  weekLabel,
  type Range,
} from "@/lib/declined/tally";

export type PeriodUnit = "month" | "week";
export type ReportPeriod = { startDate: string; endDate: string; label: string; key: string };
export type ReportPeriods = { unit: PeriodUnit; period: ReportPeriod; previousPeriod: ReportPeriod };

/** The last day inside a range: an hour before the exclusive end is that day under either UTC offset. */
function lastDay(range: Range): string {
  return localDateKey(new Date(Date.parse(range.endIso) - 60 * 60 * 1000));
}

function toMonth(range: Range): ReportPeriod {
  return { startDate: localDateKey(new Date(range.startIso)), endDate: lastDay(range), label: monthLabel(range), key: monthKey(range) };
}

function toWeek(range: Range): ReportPeriod {
  return { startDate: weekKey(range), endDate: lastDay(range), label: weekLabel(range), key: weekKey(range) };
}

/** ago 0 is the last full calendar month before `now`; previousPeriod is the month before it. */
export function reportMonths(now: Date, ago = 0): ReportPeriods {
  let month = lastMonth(now);
  for (let i = 0; i < ago; i++) month = monthBefore(month);
  return { unit: "month", period: toMonth(month), previousPeriod: toMonth(monthBefore(month)) };
}

/** ago 0 is the last full Mon–Sun week before `now`; previousPeriod is the week before it. */
export function reportWeeks(now: Date, ago = 0): ReportPeriods {
  let week = weekBefore(thisWeek(now));
  for (let i = 0; i < ago; i++) week = weekBefore(week);
  return { unit: "week", period: toWeek(week), previousPeriod: toWeek(weekBefore(week)) };
}

export function reportPeriods(now: Date, unit: PeriodUnit = "month", ago = 0): ReportPeriods {
  return unit === "week" ? reportWeeks(now, ago) : reportMonths(now, ago);
}
