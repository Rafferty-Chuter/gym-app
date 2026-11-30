/**
 * Build `lib/food/data/pepes.json` from Pepe's Piri Piri's UK nutrition
 * page, saved as HTML:
 *
 *   curl -sL -o pepes.html https://pepes.co.uk/nutrition-allergens-uk/
 *   npx tsx scripts/build-pepes.ts pepes.html 2026-11-30
 *
 * The second argument is the date the page was read, kept in the file so
 * the menu's age shows. The page lists every UK item with kcal, fat,
 * saturates, carbohydrate, sugars, protein and salt as served, and an
 * "Add Flavour (ml)": the piri piri sauce the dish is basted in, which
 * the item's own figures leave out. The six sauce flavours are given per
 * 10 ml, so they are kept apart to add each dish's sauce
 * (lib/food/chainMenus.ts).
 *
 * Left out: items without all of kcal, protein, fat and carbohydrate (the
 * "Extra chicken" and "Extra paneer" add-ons give kcal only), the retail
 * bottles of sauce and salt (no serving is given), the allergen filter
 * entries, and an item whose figures repeat another in its category
 * ("Pepe's Original" is the whole chicken again).
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const SOURCE = process.argv[2];
const READ = process.argv[3];
if (!SOURCE || !READ || !/^\d{4}-\d{2}-\d{2}$/.test(READ)) {
  console.error("Usage: npx tsx scripts/build-pepes.ts <saved nutrition page .html> <date read, YYYY-MM-DD>");
  process.exit(1);
}
const OUT = resolve(__dirname, "../lib/food/data/pepes.json");
const URL = "https://pepes.co.uk/nutrition-allergens-uk/";

/** [name, category, kcal, proteinG, fatG, carbsG, sugarG, satFatG, saltG, sauceMl]; sugars, saturates and salt null when not given. */
export type PepesDishRow = [string, string, number, number, number, number, number | null, number | null, number | null, number];
/** [flavour, kcal, proteinG, fatG, carbsG, sugarG, satFatG, saltG], per 10 ml. */
export type PepesFlavourRow = [string, number, number, number, number, number, number, number];

/** Pepe's categories, mains first, so a search for "pepes" alone leads with the chicken. */
const CATEGORY_ORDER = ["pepes-grilled-collection", "grilled-platters", "pepes-fried-collection", "pepes-veggie-table", "pepes-kids-meals", "extras-sides", "pepes-dips", "pepes-desserts", "ben-jerrys-ice-cream", "drinks"];
const FLAVOURS = "pepes-sauce-flavours";
/** The chicken people order most, first within the grilled collection. */
const LEAD = ["1/4 Chicken", "1/2 Chicken", "Whole Chicken"];
/** Spelling slips on the page, put right for search and the log. */
const RENAME: Record<string, string> = { "Mozarella Sticks": "Mozzarella Sticks", "Chimmichurri Wedges": "Chimichurri Wedges", Redbull: "Red Bull" };
/** Retail products: a bottle, not a serving. */
const RETAIL = /\b\d+\s*ml$|salt bottle/i;

function decode(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ");
}

/** The item's name as shown in the app: no "Pepe's" prefix (the label adds it), no "*" (not in all stores), straight apostrophes, single spaces. */
function cleanName(raw: string): string {
  const n = decode(raw)
    .replace(/[‘’]/g, "'")
    .replace(/\*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^Pepe's\s+/i, "");
  return RENAME[n] ?? n;
}

function num(raw: string | undefined): number | null {
  if (raw == null) return null;
  const t = raw.replace(/[^\d.]/g, "");
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

const html = readFileSync(SOURCE, "utf8");
const ITEM = /<div[^>]*data-title="([^"]*)"[^>]*data-category="([^"]*)"[^>]*class="nutrition-table-item">([\s\S]*?)<div class="nutrition-table-footer">/g;
// The kcal value follows a <br> after its label; the others follow the label directly.
const FIELD = /<strong class="ntc-name">([\s\S]*?)<\/strong>(?:<br\s*\/?>)?([^<]*)<\/div>/g;

type Item = { name: string; category: string; v: Record<string, number | null> };
const items: Item[] = [];
for (const m of html.matchAll(ITEM)) {
  const category = m[2];
  if (!category) continue;
  const v: Record<string, number | null> = {};
  for (const f of m[3].matchAll(FIELD)) {
    const key = f[1].replace(/<[^>]+>/g, "").replace(/‍/g, "").trim();
    v[key] = num(f[2].replace(/‍/g, ""));
  }
  items.push({ name: cleanName(m[1]), category, v });
}
if (items.length === 0) {
  console.error("No items found: the page's markup has changed.");
  process.exit(1);
}

const flavours: PepesFlavourRow[] = [];
const rows: PepesDishRow[] = [];
const dishes: PepesDishRow[] = [];
const skipped: string[] = [];
for (const it of items) {
  const kcal = it.v["Kcal"];
  const proteinG = it.v["Protein (g)"];
  const fatG = it.v["Fat (g)"];
  const carbsG = it.v["Carbohydrates (g)"];
  if (kcal == null || proteinG == null || fatG == null || carbsG == null) {
    skipped.push(`${it.name} (no macros)`);
    continue;
  }
  const sugarG = it.v["Sugars (g)"] ?? null;
  const satFatG = it.v["Saturated Fat (g)"] ?? null;
  const saltG = it.v["Salt (g)"] ?? null;
  if (it.category === FLAVOURS) {
    flavours.push([it.name.replace(/\s*\(10\s*ml\)$/i, ""), kcal, proteinG, fatG, carbsG, sugarG ?? 0, satFatG ?? 0, saltG ?? 0]);
    continue;
  }
  if (RETAIL.test(it.name)) {
    skipped.push(`${it.name} (retail)`);
    continue;
  }
  const rank = CATEGORY_ORDER.indexOf(it.category);
  if (rank < 0) {
    console.error(`Unknown category "${it.category}" for ${it.name}: add it to CATEGORY_ORDER.`);
    process.exit(1);
  }
  rows.push([it.name, it.category, kcal, proteinG, fatG, carbsG, sugarG, satFatG, saltG, it.v["Add Flavour (ml)"] ?? 0]);
}
if (flavours.length === 0) {
  console.error("No sauce flavours found: the page's markup has changed.");
  process.exit(1);
}

const lead = (name: string) => {
  const i = LEAD.indexOf(name);
  return i < 0 ? LEAD.length : i;
};
rows.sort((a, b) => CATEGORY_ORDER.indexOf(a[1]) - CATEGORY_ORDER.indexOf(b[1]) || lead(a[0]) - lead(b[0]) || a[0].localeCompare(b[0], "en-GB"));
// Sorted first, so a repeat of a lead dish keeps the lead dish's name.
for (const row of rows) {
  const same = dishes.find((d) => d[1] === row[1] && d.slice(2).join() === row.slice(2).join());
  if (same) skipped.push(`${row[0]} (same figures as ${same[0]})`);
  else dishes.push(row);
}

const out = {
  meta: {
    chain: "Pepe's",
    site: "pepes.co.uk",
    url: URL,
    read: READ,
    note: "UK menu as published by Pepe's Piri Piri, per item as served. Dish figures leave out the piri piri sauce it is basted in (sauceMl); flavours are per 10 ml.",
    dishColumns: ["name", "category", "kcal", "proteinG", "fatG", "carbsG", "sugarG", "satFatG", "saltG", "sauceMl"],
    flavourColumns: ["flavour", "kcal", "proteinG", "fatG", "carbsG", "sugarG", "satFatG", "saltG"],
    dishes: dishes.length,
  },
  flavours,
  dishes,
};
writeFileSync(OUT, `${JSON.stringify(out, null, 0).replace(/\],\[/g, "],\n[")}\n`);
console.log(`Wrote ${dishes.length} dishes and ${flavours.length} flavours to ${OUT}`);
console.log(`Left out ${skipped.length}: ${skipped.join("; ")}`);
