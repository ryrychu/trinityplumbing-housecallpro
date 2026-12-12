import { describe, it, expect } from "vitest";
import { focusKnowledge } from "../relevance";
import { buildInstructions } from "../prompt";
import { KNOWLEDGE } from "./fixtures";
import type { ChatKnowledge } from "../schema";

const price = (category: string, item: string, p: string, note?: string) => ({ category, item, price: p, ...(note ? { note } : {}) });

// Categories and items as the live trinity.plumbing knowledge file has them (2026-12-12), trimmed.
const BOOK: ChatKnowledge = {
  ...KNOWLEDGE,
  prices: [
    price("Service Calls & Diagnostics", "Plumbing diagnostic & service call", "from $75", "Expert on-site diagnosis, including travel and inspection."),
    price("Service Calls & Diagnostics", "Free written estimate", "Custom quote"),
    price("Drain Cleaning & Sewer", "Kitchen or bathroom drain cleaning", "from $175", "Clear a clogged sink, tub or shower drain."),
    price("Drain Cleaning & Sewer", "Main sewer line cleaning", "from $350"),
    price("Water Heaters & Tankless", "Tank water heater replacement", "from $1,900"),
    price("Water Heaters & Tankless", "Tankless water heater installation", "from $4,500"),
    price("Boilers & Heating", "Boiler repair", "from $250", "Diagnose and repair a hot water or steam boiler."),
    price("Boilers & Heating", "Combi boiler installation", "from $9,500"),
    price("Toilets", "Toilet repair", "from $150", "Fix a running, leaking or weak-flushing toilet."),
    price("Toilets", "Toilet replacement", "from $450"),
    price("Water Treatment", "Whole-house water softener", "from $3,200", "Install a whole-house softener for hard water."),
    price("Sump Pumps", "Sump pump replacement", "from $650"),
    price("Commercial & Specialty", "Grease trap service", "Custom quote"),
  ],
};
const ALL = Array.from(new Set(BOOK.prices.map((p) => p.category)));
const ask = (...texts: string[]) =>
  texts.flatMap((text, i) => (i ? [{ role: "assistant" as const, text: "Sure." }, { role: "user" as const, text }] : [{ role: "user" as const, text }]));
const kept = (k: ReturnType<typeof focusKnowledge>) => Array.from(new Set(k.prices.map((p) => p.category)));

describe("focusKnowledge", () => {
  it.each([
    ["How much is a water softener?", "Water Treatment"],
    ["Our hard water leaves spots everywhere", "Water Treatment"],
    ["My kitchen drain is clogged", "Drain Cleaning & Sewer"],
    ["The sewer backed up in the basement", "Drain Cleaning & Sewer"],
    ["We have no heat and the radiators are cold", "Boilers & Heating"],
    ["Price for a new hot water heater?", "Water Heaters & Tankless"],
    ["Do you install tankless?", "Water Heaters & Tankless"],
    ["My toilet keeps running", "Toilets"],
    ["Water in the basement, is the sump pump dead?", "Sump Pumps"],
    ["Do you clean grease traps for restaurants?", "Commercial & Specialty"],
  ])("sends the matching category for %j", (question, category) => {
    const k = focusKnowledge(BOOK, ask(question));
    expect(kept(k)).toContain(category);
    expect(k.otherPriceCategories).not.toContain(category);
  });

  it("always keeps the service call prices, and lists every category it left out", () => {
    const k = focusKnowledge(BOOK, ask("Do you install water softeners?"));
    expect(kept(k)).toEqual(["Service Calls & Diagnostics", "Water Treatment"]);
    expect(k.otherPriceCategories).toEqual(ALL.filter((c) => !kept(k).includes(c)));
  });

  it("follows the conversation, so a bare follow-up keeps the earlier topic", () => {
    const k = focusKnowledge(BOOK, ask("My toilet keeps running", "How much would that be?"));
    expect(kept(k)).toContain("Toilets");
  });

  it("sends only the service call prices for a question that matches nothing", () => {
    const k = focusKnowledge(BOOK, ask("What is the capital of France?"));
    expect(kept(k)).toEqual(["Service Calls & Diagnostics"]);
    expect(k.otherPriceCategories).toHaveLength(ALL.length - 1);
  });

  it("doesn't let common words like install, repair or water pull in everything", () => {
    const k = focusKnowledge(BOOK, ask("Can you install or repair water stuff?"));
    expect(kept(k)).toEqual(["Service Calls & Diagnostics"]);
  });

  it("keeps at most three matched categories", () => {
    const k = focusKnowledge(BOOK, ask("toilet, drain, boiler, softener and sump pump prices"));
    expect(kept(k).filter((c) => c !== "Service Calls & Diagnostics").length).toBeLessThanOrEqual(3);
  });

  it("passes prices through word for word and leaves the rest of the knowledge alone", () => {
    const k = focusKnowledge(BOOK, ask("boiler repair"));
    for (const p of k.prices) expect(BOOK.prices).toContainEqual(p);
    expect(k.business).toEqual(BOOK.business);
    expect(k.services).toEqual(BOOK.services);
    expect(k.links).toEqual(BOOK.links);
    expect(k.pricesUpdated).toBe(BOOK.pricesUpdated);
  });

  it("makes the instructions smaller than sending the whole price list", () => {
    const focused = buildInstructions(focusKnowledge(BOOK, ask("water softener price")));
    expect(focused.length).toBeLessThan(buildInstructions(BOOK).length);
  });
});
