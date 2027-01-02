// Real query functions for the jobs connector, plus its kill switch. Kept out
// of server.ts so the tools (and their tests) never import Supabase wiring.
import { getCustomerDetail } from "@/lib/mobile/customers";
import { getJobDetail } from "@/lib/mobile/jobDetail";
import { listOpenEstimates, listUnpaidInvoices } from "@/lib/mobile/money";
import { mirrorSyncedAt } from "@/lib/mobile/mirrorFreshness";
import { getDashboardSnapshot, getScheduleDays } from "@/lib/dashboard/queries";
import { findCustomerCandidates, findJobCandidates } from "./searchQueries";
import { getFollowUpCustomers, listVisitHistory } from "./followUpQueries";
import { loadEquipmentHistory } from "./equipmentQueries";
import { getJobRecords } from "./jobRecordQueries";
import { lookupTraffic } from "@/lib/analytics/monthly";
import { parseEditors } from "@/lib/pricebook/edit/deps";
import type { JobsDeps } from "./server";

export function liveJobsDeps(): JobsDeps {
  return {
    findCustomerCandidates,
    findJobCandidates,
    getCustomerDetail,
    getJobDetail,
    getJobRecords,
    getScheduleDays,
    listOpenEstimates,
    listUnpaidInvoices: () => listUnpaidInvoices(),
    getRevenue: () => getDashboardSnapshot(),
    mirrorSyncedAt,
    getSiteTraffic: (opts) => lookupTraffic(new Date(), opts),
    listVisitHistory,
    getFollowUpCustomers,
    loadEquipmentHistory,
    now: () => new Date(),
  };
}

// Who may use the maintenance tools: Supabase user ids, "id:Name" pairs,
// comma-separated, the same form as MCP_PRICEBOOK_EDITORS. Unset means nobody.
export function canSeeMaintenance(userId: string): boolean {
  return parseEditors(process.env.MCP_MAINTENANCE_USERS).has(userId);
}

// Off unless exactly "true", like SLACK_ALERTS_ENABLED: the code can deploy
// before customer data is reachable, and unsetting it cuts access.
export function mcpJobsEnabled(): boolean {
  return process.env.MCP_JOBS_ENABLED === "true";
}
