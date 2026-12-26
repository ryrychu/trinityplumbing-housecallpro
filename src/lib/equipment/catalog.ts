// The equipment the maintenance tools know about. Adding a manufacturer or
// changing an interval is an edit to this file only.
//
// Intervals: Navien says to descale a tankless water heater "at least once a
// year" (navieninc.com, "How to Descale Tankless Water Heaters") and to have a
// boiler "inspected annually" (NCB-H and NFB user manuals). Applying 12 months
// to the other boiler families is an assumption for Dave to confirm.

export type EquipmentType = "tankless" | "combi boiler" | "boiler";

export interface ModelFamily {
  prefix: string; // "NPE"
  type: EquipmentType;
}

export interface Manufacturer {
  name: string;
  brand: RegExp; // global, case-insensitive
  families: ModelFamily[];
  intervalMonths: Record<EquipmentType | "unknown", number>;
}

export const NAVIEN: Manufacturer = {
  name: "Navien",
  brand: /\bnav(?:ie|ei)n\b/gi, // "Navein" is an easy slip when typing
  families: [
    { prefix: "NPE", type: "tankless" },
    { prefix: "NPN", type: "tankless" },
    { prefix: "NHW", type: "tankless" },
    { prefix: "NCB", type: "combi boiler" },
    { prefix: "NFC", type: "combi boiler" },
    { prefix: "NFB", type: "boiler" },
    { prefix: "NHB", type: "boiler" },
  ],
  intervalMonths: { tankless: 12, "combi boiler": 12, boiler: 12, unknown: 12 },
};

export const MANUFACTURERS: Manufacturer[] = [NAVIEN];

export function findManufacturer(name: string): Manufacturer | null {
  const wanted = name.trim().toLowerCase();
  return MANUFACTURERS.find((m) => m.name.toLowerCase() === wanted) ?? null;
}

// Brands the tools don't track yet, so "descaled the Rinnai" is never counted
// as service on a Navien.
export const OTHER_BRANDS =
  /\b(?:rinnai|bosch|noritz|takagi|rheem|ruud|a\.?\s?o\.?\s?smith|bradford\s?white|weil[\s-]?mclain|lochinvar|buderus|viessmann|triangle\s?tube|ibc|utica|burnham|peerless|lennox|american\s?standard|slant\s?fin|htp|laars)\b/i;
