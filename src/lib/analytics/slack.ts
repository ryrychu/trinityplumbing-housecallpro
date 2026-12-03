// The monthly traffic report as a Slack message, written for Dave reading it
// on his phone: the all-sites totals first, then one short section per site,
// busiest first.
//
// Slack limits this respects: 50 blocks a message, 150 characters in a header,
// 3000 in a section or context text. Site names and GA's channel names are
// escaped and shortened; past MAX_SITE_SECTIONS sites the rest are summed up
// in one line, so the block count can't grow with GA_PROPERTIES.
import { escapeMrkdwn, type SlackBlock } from "@/lib/tasks/render";
import type { Actions, Metric, OkSite, SiteTraffic, TrafficReport } from "./report";
import type { PeriodUnit } from "./period";

export const MAX_BLOCKS = 50;
export const HEADER_MAX = 150;
export const SECTION_TEXT_MAX = 3000;
export const MAX_SITE_SECTIONS = 40;
const SITE_NAME_MAX = 80;
const SOURCE_NAME_MAX = 40;

export type TrafficMessage = { text: string; blocks: SlackBlock[] };

const PREVIEW_NOTE = "Preview, only you can see this. The real post goes to the channel on the morning of the 1st.";

/** Shortened by code points, so an emoji is never split. */
function clip(raw: string, max: number): string {
  const points = Array.from(raw);
  return points.length <= max ? raw : `${points.slice(0, max - 1).join("").trimEnd()}…`;
}

function safe(raw: string, max: number): string {
  return escapeMrkdwn(clip(raw, max));
}

function n(value: number): string {
  return value.toLocaleString("en-US");
}

function plural(count: number, one: string, many: string): string {
  return `${n(count)} ${count === 1 ? one : many}`;
}

/** "(up 8%)", "(down 13%)", "(same as the month before)", "(none the month before)", or "" when both periods are zero. */
function changeNote(m: Metric, unit: PeriodUnit): string {
  if (m.changePct === null) return m.current > 0 ? ` (none the ${unit} before)` : "";
  if (m.changePct === 0) return ` (same as the ${unit} before)`;
  return m.changePct > 0 ? ` (up ${m.changePct}%)` : ` (down ${-m.changePct}%)`;
}

/** Shorter than changeNote, for the per-site line. */
function shortChange(m: Metric): string {
  if (m.changePct === null || m.changePct === 0) return "";
  return m.changePct > 0 ? ` (up ${m.changePct}%)` : ` (down ${-m.changePct}%)`;
}

const FIXES: Record<string, string> = {
  PERMISSION_DENIED: "no access. In GA4 Admin, add the service account as a Viewer on this property",
  http_403: "no access. In GA4 Admin, add the service account as a Viewer on this property",
  NOT_FOUND: "property not found. Check its ID in GA_PROPERTIES",
  http_404: "property not found. Check its ID in GA_PROPERTIES",
  RESOURCE_EXHAUSTED: "Google's daily limit for this property was reached. It resets tomorrow",
  http_429: "Google's daily limit for this property was reached. It resets tomorrow",
  network: "couldn't reach Google",
  timeout: "couldn't reach Google (timed out)",
  bad_property_id: "the property ID isn't a number. Check GA_PROPERTIES",
};

/** Why a site has no numbers, and what to do about it. */
export function unavailableLine(code: string): string {
  const why = FIXES[code] ?? (code.startsWith("http_5") ? "Google had a server error" : `Google said ${escapeMrkdwn(clip(code, 60))}`);
  return `_Couldn't get this site's numbers from Google: ${why}._`;
}

function actionLines(a: Actions, unit: PeriodUnit): string[] {
  return [
    `📞 Calls from the site: *${n(a.phoneClicks.current)}*${changeNote(a.phoneClicks, unit)}`,
    `📅 Booking clicks: *${n(a.bookingClicks.current)}*${changeNote(a.bookingClicks, unit)}`,
    `📝 Form requests: *${n(a.formRequests.current)}*${changeNote(a.formRequests, unit)}`,
    `✉️ Email clicks: *${n(a.emailClicks.current)}*${changeNote(a.emailClicks, unit)}`,
  ];
}

function totalsText(report: TrafficReport): string {
  const t = report.totals;
  return [
    `*All sites: ${plural(t.visitors.current, "visitor", "visitors")}*${changeNote(t.visitors, report.unit)} · ${plural(t.visits.current, "visit", "visits")}`,
    ...actionLines(t.actions, report.unit),
  ].join("\n");
}

function okSiteText(s: OkSite, unit: PeriodUnit): string {
  const name = `*${safe(s.site, SITE_NAME_MAX)}*`;
  if (s.visitors.current === 0 && s.visits.current === 0) return `${name}\nNo visitors this ${unit}.`;
  const a = s.actions;
  const lines = [
    name,
    `${plural(s.visitors.current, "visitor", "visitors")}${shortChange(s.visitors)} · ${plural(s.visits.current, "visit", "visits")}`,
  ];
  if (s.topSources.length > 0) {
    lines.push(`From: ${s.topSources.map((src) => `${safe(src.label, SOURCE_NAME_MAX)} ${n(src.visits)}`).join(" · ")}`);
  }
  lines.push(
    `Calls from the site ${n(a.phoneClicks.current)} · Booking clicks ${n(a.bookingClicks.current)} · Form requests ${n(a.formRequests.current)} · Email clicks ${n(a.emailClicks.current)}`
  );
  return lines.join("\n");
}

function siteText(s: SiteTraffic, unit: PeriodUnit): string {
  return s.status === "ok" ? okSiteText(s, unit) : `*${safe(s.site, SITE_NAME_MAX)}*\n${unavailableLine(s.reason)}`;
}

function section(text: string): SlackBlock {
  return { type: "section", text: { type: "mrkdwn", text: clip(text, SECTION_TEXT_MAX) } };
}

function context(text: string): SlackBlock {
  return { type: "context", elements: [{ type: "mrkdwn", text: clip(text, SECTION_TEXT_MAX) }] };
}

function footer(report: TrafficReport): string {
  const parts = [
    report.unit === "week" ? "Mon–Sun, Eastern time." : "Calendar month, Eastern time.",
    `Changes compare with ${report.previousPeriod.label}.`,
    "A person who visits two sites counts once on each.",
  ];
  if (report.unavailableCount > 0) {
    parts.push(`${plural(report.unavailableCount, "site", "sites")} couldn't be read.`);
  }
  parts.push("From Google Analytics.");
  return parts.join(" ");
}

export function renderTrafficMessage(report: TrafficReport, opts: { preview?: boolean } = {}): TrafficMessage {
  const loaded = report.siteCount - report.unavailableCount;
  const text = clip(
    `Website traffic, ${report.period.label}: ${plural(report.totals.visitors.current, "visitor", "visitors")} across ${plural(loaded, "site", "sites")}, ${plural(report.totals.actions.phoneClicks.current, "call", "calls")} from the site.`,
    SECTION_TEXT_MAX
  );

  const shown = report.sites.slice(0, MAX_SITE_SECTIONS);
  const rest = report.sites.slice(MAX_SITE_SECTIONS);

  const blocks: SlackBlock[] = [];
  if (opts.preview) blocks.push(context(PREVIEW_NOTE));
  blocks.push(
    { type: "header", text: { type: "plain_text", text: clip(`Website traffic: ${report.period.label}`, HEADER_MAX), emoji: true } },
    section(totalsText(report)),
    { type: "divider" },
    ...shown.map((s) => section(siteText(s, report.unit)))
  );
  if (rest.length > 0) {
    const visitors = rest.reduce((t, s) => t + (s.status === "ok" ? s.visitors.current : 0), 0);
    blocks.push(section(`…and ${n(rest.length)} more sites, with ${plural(visitors, "visitor", "visitors")} between them.`));
  }
  blocks.push(context(footer(report)));
  return { text, blocks };
}
