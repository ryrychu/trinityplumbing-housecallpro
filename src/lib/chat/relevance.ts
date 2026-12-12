// Sends the model only the price categories that relate to the chat, instead of the
// whole list. On Groq's free tier the full list made each AI answer about 5,000
// tokens, so only about one answer a minute fit under the per-minute token limit
// (seen 2026-12-05). Pure: prices pass through word for word, and the categories
// left out are named, so the model can point to the pricing page instead of guessing.
import type { ChatMessage } from "./openai";
import type { ChatKnowledge } from "./schema";

export type FocusedKnowledge = ChatKnowledge & { otherPriceCategories: string[] };

/** The visitor's last few messages, so a follow-up like "how much?" keeps its topic. */
const USER_TURNS = 3;
const MAX_MATCHED_CATEGORIES = 3;
/** Always sent: nearly every question involves the service call price. */
const ALWAYS = /service call/i;

/** Simple English stemming, enough to match "clogged" with "clog" and "heaters" with "heater". */
function stem(raw: string): string {
  let w = raw.replace(/'s$/, "");
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (/([b-df-hj-np-tv-z])\1$/.test(w) && !/(ll|ss|ff|zz)$/.test(w)) w = w.slice(0, -1);
  return w;
}

// Words in almost every price, or in almost every question: matching on them would
// send everything. Stemmed the same way as the text they're checked against.
const STOP = new Set(
  [
    "the", "and", "you", "your", "our", "how", "much", "does", "what", "can", "for", "with", "have", "are",
    "need", "get", "about", "from", "that", "this", "would", "will", "please", "thanks", "hello",
    "cost", "price", "quote", "estimate", "charge", "rate",
    "install", "installation", "replace", "replacement", "repair", "fix", "new", "service", "plumbing",
    "plumber", "water", "house", "home", "whole",
  ].map(stem),
);

/** Everyday words for things the price list names differently. Keys are stems. */
const SYNONYMS: Record<string, string[]> = {
  heat: ["boiler"], radiator: ["boiler", "heat"], furnace: ["boiler", "heat"], baseboard: ["boiler", "heat"],
  hot: ["heater"],
  clog: ["drain"], block: ["drain"], back: ["drain", "sewer"], slow: ["drain"], snake: ["drain"], jet: ["drain", "sewer"],
  loo: ["toilet"], commode: ["toilet"], flush: ["toilet"],
  tap: ["faucet"], spigot: ["faucet"],
  hard: ["softener"], softner: ["softener"], iron: ["softener"],
  basement: ["sump"], flood: ["sump"],
  restaurant: ["commercial"], business: ["commercial"], office: ["commercial"], backflow: ["commercial"],
};

function words(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9']+/)) {
    if (raw.length < 3) continue;
    const w = stem(raw);
    if (!STOP.has(w)) out.add(w);
  }
  return out;
}

export function focusKnowledge(knowledge: ChatKnowledge, messages: ChatMessage[]): FocusedKnowledge {
  const query = new Set<string>();
  for (const m of messages.filter((m) => m.role === "user").slice(-USER_TURNS)) {
    words(m.text).forEach((w) => {
      query.add(w);
      for (const s of SYNONYMS[w] ?? []) query.add(s);
    });
  }

  const categories = Array.from(new Set(knowledge.prices.map((p) => p.category)));
  const scored = categories.map((category) => {
    const text = words(
      [category, ...knowledge.prices.filter((p) => p.category === category).flatMap((p) => [p.item, p.note ?? ""])].join(" "),
    );
    return { category, score: Array.from(query).filter((w) => text.has(w)).length };
  });
  const keep = new Set(
    scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_MATCHED_CATEGORIES)
      .map((s) => s.category),
  );
  for (const c of categories) if (ALWAYS.test(c)) keep.add(c);

  return {
    ...knowledge,
    prices: knowledge.prices.filter((p) => keep.has(p.category)),
    otherPriceCategories: categories.filter((c) => !keep.has(c)),
  };
}
