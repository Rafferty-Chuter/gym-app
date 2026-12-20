/**
 * Chain menus held in the app: each dish at the chain's own published
 * figures for one serving, found offline in Search and matched by
 * Describe before any web search (F8 searches only for chains not held
 * here). Why held: Pepe's publishes its whole UK menu on one page, which
 * a web search reads badly, and the founder's Describe of a Pepe's meal
 * came back at about 560 kcal; the page gives a half chicken 798 kcal
 * before its sauce. The data is `data/pepes.json`, built from that page
 * by `scripts/build-pepes.ts`. Pure.
 */

import { SODIUM_PER_SALT, fittedExtras } from "@/lib/food/extras";
import { MAX_ITEM_SODIUM_MG } from "@/lib/food/describe";
import { resolveItem, type ItemDraft, type ResolvedItem } from "@/lib/food/recipe";
import type { FoodItem, Macros } from "@/lib/food/types";

// ── Data ──

/** [name, category, kcal, proteinG, fatG, carbsG, sugarG, satFatG, saltG, sauceMl], as built by scripts/build-pepes.ts. */
export type PepesDishRow = [string, string, number, number, number, number, number | null, number | null, number | null, number];
/** [flavour, kcal, proteinG, fatG, carbsG, sugarG, satFatG, saltG], per 10 ml. */
export type PepesFlavourRow = [string, number, number, number, number, number, number, number];
export type PepesData = { meta: { chain: string; site: string; url: string; read: string }; flavours: PepesFlavourRow[]; dishes: PepesDishRow[] };

/**
 * The flavour a dish's sauce is counted at. Pepe's figures for a dish
 * leave out the piri piri sauce it is basted in ("Add Flavour (ml)" on its
 * page). Its six flavours run from 17 kcal per 10 ml (Extreme) to 31
 * (Lemon & Herb, Mango & Lime); Mild and Hot, both 29, are the middle, so
 * whichever was ordered is within 12 kcal per 10 ml: about 170 kcal on a
 * whole chicken's 140 ml, 8% of it. PUB (Pepe's figures), choice OURS.
 */
export const SAUCE_FLAVOUR = "Hot";

/** Words that name Pepe's in a description or a search: "Pepe's", "pepes", "Pepe's Piri Piri". */
export const PEPES_NAMES = /\bpepe(?:['’]?s)?\b/i;

/** One dish on a held menu, its macros for one serving as sold, sauce included. */
export type ChainDish = {
  /** Stable: `chain:<menu>:<slug>`, also the logged food's `sourceId`. */
  id: string;
  /** As the chain names it, without the chain: "1/2 Chicken". */
  name: string;
  /** As logged: "1/2 Chicken, Pepe's". */
  label: string;
  /** "1 serving, 70 ml sauce", or "1 serving" when there is none. */
  serving: string;
  macros: Macros;
  sauceMl: number;
  /** Search words: the name's, with the words people use for them ("half", "chips"). */
  words: string[];
};

export type ChainMenu = {
  key: string;
  chain: string;
  /** The site the figures are from, shown as their source. */
  site: string;
  url: string;
  /** The date the page was read (YYYY-MM-DD). */
  read: string;
  names: RegExp;
  dishes: ChainDish[];
};

/** Words a name uses that people write differently. CAL: how UK diners order. */
const SYNONYMS: Readonly<Record<string, string[]>> = {
  "1/2": ["half"],
  "1/4": ["quarter"],
  fries: ["chips"],
  lrg: ["large"],
  reg: ["regular"],
  "7up": ["7", "up"],
};

/** Lowercase, straight apostrophes dropped, dashes and brackets as spaces: "Pepe's Fries – Large" → "pepes fries large". */
export function normalise(s: string): string {
  return s
    .toLowerCase()
    .replace(/['‘’]/g, "")
    .replace(/[–—\-(),;:&*+]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function slug(name: string): string {
  return normalise(name).replace(/\//g, "-").replace(/[^a-z0-9.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

function wordsOf(name: string): string[] {
  const own = normalise(name).split(" ").filter(Boolean);
  return [...own, ...own.flatMap((w) => SYNONYMS[w] ?? [])];
}

const r1 = (v: number) => Math.round(v * 10) / 10;

/**
 * Pepe's menu from its data: each dish's figures plus its sauce at
 * SAUCE_FLAVOUR (per 10 ml times its ml), salt as sodium. Throws when
 * the data has no SAUCE_FLAVOUR row, so a rebuilt file that lost it fails
 * the tests rather than quietly dropping the sauce.
 */
export function pepesMenu(data: PepesData): ChainMenu {
  const sauce = data.flavours.find((f) => f[0] === SAUCE_FLAVOUR);
  if (!sauce) throw new Error(`pepes.json has no ${SAUCE_FLAVOUR} flavour row`);
  const [, sKcal, sProtein, sFat, sCarbs, sSugar, sSat, sSalt] = sauce;
  const dishes = data.dishes.map(([name, , kcal, proteinG, fatG, carbsG, sugarG, satFatG, saltG, sauceMl]): ChainDish => {
    const f = sauceMl / 10;
    const macros: Macros = {
      kcal: Math.round(kcal + sKcal * f),
      proteinG: r1(proteinG + sProtein * f),
      fatG: r1(fatG + sFat * f),
      carbsG: r1(carbsG + sCarbs * f),
      ...(sugarG != null ? { sugarG: r1(sugarG + sSugar * f) } : {}),
      ...(satFatG != null ? { satFatG: r1(satFatG + sSat * f) } : {}),
      ...(saltG != null ? { sodiumMg: Math.round((saltG + sSalt * f) * SODIUM_PER_SALT * 1000) } : {}),
    };
    return { id: `chain:pepes:${slug(name)}`, name, label: `${name}, ${data.meta.chain}`, serving: sauceMl > 0 ? `1 serving, ${sauceMl} ml sauce` : "1 serving", macros, sauceMl, words: wordsOf(name) };
  });
  return { key: "pepes", chain: data.meta.chain, site: data.meta.site, url: data.meta.url, read: data.meta.read, names: PEPES_NAMES, dishes };
}

let cache: Promise<ChainMenu[]> | null = null;

/** The held menus, loaded once as their own chunk. */
export function loadChainMenus(): Promise<ChainMenu[]> {
  if (!cache) cache = import("@/lib/food/data/pepes.json").then((m) => [pepesMenu(m.default as unknown as PepesData)]);
  return cache;
}

// ── Search ──

/** Rows shown for a chain search. OURS. */
export const CHAIN_SEARCH_LIMIT = 12;
/** Score for a search word that is a whole word of the dish, and for one that starts a word. OURS, as the base list's. */
export const CHAIN_SCORE_EXACT = 3;
export const CHAIN_SCORE_PREFIX = 2;

/**
 * Dishes for a search that names the chain ("pepes half chicken",
 * "pepe's large fries"): every other word must start a word of the dish
 * (or a word people use for it), whole words beat starts, a shorter name
 * beats a longer one ("large fries" is Fries – Large before Chimichurri
 * Fries – Large), and the menu's own order (chicken first) breaks ties.
 * A search that does not name a held chain finds nothing here, so
 * "chicken" stays the base list's. The chain alone lists its menu from
 * the top.
 */
export function searchChainDishes(menus: readonly ChainMenu[], query: string, limit = CHAIN_SEARCH_LIMIT): ChainDish[] {
  const words = normalise(query).split(" ").filter(Boolean);
  const out: ChainDish[] = [];
  for (const menu of menus) {
    const named = words.filter((w) => menu.names.test(w));
    if (named.length === 0) continue;
    const rest = words.filter((w) => !menu.names.test(w));
    if (rest.length === 0) {
      out.push(...menu.dishes);
      continue;
    }
    const scored: Array<{ dish: ChainDish; score: number; size: number; at: number }> = [];
    menu.dishes.forEach((dish, at) => {
      let score = 0;
      for (const w of rest) {
        const s = dish.words.includes(w) ? CHAIN_SCORE_EXACT : dish.words.some((d) => d.startsWith(w)) ? CHAIN_SCORE_PREFIX : 0;
        if (s === 0) return;
        score += s;
      }
      scored.push({ dish, score, size: normalise(dish.name).split(" ").length, at });
    });
    scored.sort((a, b) => b.score - a.score || a.size - b.size || a.at - b.at);
    out.push(...scored.map((s) => s.dish));
  }
  return out.slice(0, limit);
}

/** A dish as a food row for the logger: one serving, with the macros and extras it carries. */
export function chainDishFood(dish: ChainDish): Macros & { label: string; serving: string; sourceId: string } {
  return { ...dish.macros, label: dish.label, serving: dish.serving, sourceId: dish.id };
}

// ── Describe ──

/** The held menus whose chain the text names. */
export function menusNamedIn(menus: readonly ChainMenu[], text: string): ChainMenu[] {
  return menus.filter((m) => m.names.test(text));
}

/**
 * What the parse model is told when the text names a held chain: the
 * dishes by name, to be picked by name so the server can put the chain's
 * figures on them. Only sent when the chain is named, so other requests
 * stay as short as before.
 */
export function menuPrompt(menus: readonly ChainMenu[]): string {
  return menus
    .map(
      (m) =>
        `${m.chain}'s UK menu, as ${m.site} names its dishes: ${m.dishes.map((d) => d.name).join("; ")}.\n` +
        `For an item from ${m.chain}: set "chain" true, put "${m.chain}" in its label, and set "lookup" to the dish's name exactly as on this list. ` +
        `Pick the size the text names ("large fries" is "Fries – Large"; chips are fries; "half chicken" is "1/2 Chicken"), regular when it names none. ` +
        `One item per dish ordered: two of a dish are two items, and a meal is its parts, each its own item (the dish, regular fries unless said otherwise, and the drink and dip when named). ` +
        `These figures are held here, so do not search the web for a dish on this list. When the dish is not on the list, leave lookup empty.`,
    )
    .join("\n");
}

/** The dish an item names: its lookup is a dish's name, and it is marked a chain dish or its label names the chain. Null otherwise. */
export function menuDishFor(menus: readonly ChainMenu[], draft: ItemDraft): { menu: ChainMenu; dish: ChainDish } | null {
  const lookup = normalise(draft.lookup);
  if (!lookup) return null;
  for (const menu of menus) {
    if (!draft.chain && !menu.names.test(draft.label)) continue;
    const dish = menu.dishes.find((d) => normalise(d.name) === lookup);
    if (dish) return { menu, dish };
  }
  return null;
}

/**
 * A described item at a held dish's figures: the chain's calories,
 * macros, sugars, saturates and salt for one serving, sauce included,
 * with high confidence and the chain's site as the source. The model's
 * fibre estimate stays (Pepe's publishes none), as with any published
 * figures (F8), and so do its weight and portions.
 */
export function withMenuDish(draft: ItemDraft, menu: ChainMenu, dish: ChainDish): ResolvedItem {
  const m = dish.macros;
  const extras = fittedExtras({ sodiumMg: m.sodiumMg, sugarG: m.sugarG, satFatG: m.satFatG, alcoholG: 0 }, m, MAX_ITEM_SODIUM_MG);
  return {
    ...draft,
    label: dish.label,
    serving: dish.serving,
    kcal: Math.round(m.kcal),
    proteinG: Math.round(m.proteinG),
    fatG: Math.round(m.fatG),
    carbsG: Math.round(m.carbsG),
    sodiumMg: undefined,
    sugarG: undefined,
    satFatG: undefined,
    alcoholG: undefined,
    ...extras,
    chain: true,
    confidence: "high",
    sourceId: dish.id,
    publishedBy: menu.site,
  };
}

/**
 * A described item: a dish on a held menu takes the chain's figures;
 * anything else is resolved against the base list as before
 * (resolveItem), except that an item of a held chain whose name was not
 * on the menu has its lookup cleared, so a dish name the model made up
 * never lands on a generic row and is checked on the web instead.
 */
export function resolveWithMenus(menus: readonly ChainMenu[], base: readonly FoodItem[], draft: ItemDraft): ResolvedItem {
  const hit = menuDishFor(menus, draft);
  if (hit) return withMenuDish(draft, hit.menu, hit.dish);
  const ofChain = menus.some((m) => m.names.test(draft.label));
  return resolveItem(base, ofChain && draft.chain ? { ...draft, lookup: "" } : draft);
}
