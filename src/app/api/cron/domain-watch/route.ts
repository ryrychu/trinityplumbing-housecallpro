// Daily check of the domains in DOMAIN_WATCH_DOMAINS (default
// trinityplumbingandhvac.com). Posts to Slack when a domain's registration
// changes, so Trinity can bid or register the moment it is released.
// See src/lib/domainWatch/watch.ts.
import { NextResponse } from "next/server";
import { getSupabaseServerClient } from "@/lib/supabase/client";
import { runDomainWatch } from "@/lib/domainWatch/watch";

export const dynamic = "force-dynamic";
// Each lookup has its own 10s timeout and runs one after another, so a long
// DOMAIN_WATCH_DOMAINS list (capped at 20) can outlast the default limit.
export const maxDuration = 300;

export async function GET(req: Request) {
  const authHeader = req.headers.get("Authorization") ?? "";
  const expected = `Bearer ${process.env.CRON_SECRET}`;

  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const domains = await runDomainWatch(getSupabaseServerClient(), new Date());
    return NextResponse.json({ ok: true, domains }, { status: 200 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[domain-watch] run failed:", message);
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
