/**
 * POST /api/food/parse — "Describe" in the food logger (05-design §9.4).
 * Free text → either food items ("2 eggs on toast", "katsu curry from
 * Wagamama") or, for a recipe, a list of ingredients in grams.
 *
 * One model call does what Claude does when asked directly (IN15): it
 * thinks about each food and its amount, searches the web for a branded
 * product's UK label or a chain dish's published UK figures, reads the
 * page, and says for each food where its numbers came from
 * (lib/server/foodDescribe.ts). The server then decides what is logged:
 * a label is scaled from its per-100 figures to the amount, and only when
 * its page is one the model read in this request (lib/food/published.ts);
 * a dish from a chain whose menu is held here (Pepe's) takes that menu's
 * figures (lib/food/chainMenus.ts); a generic food takes the UK base
 * list's row when one agrees with the model's own figure per 100 g
 * (lib/food/recipe.ts); anything else is the model's estimate, marked so.
 *
 * The route validates its body, checks the daily cap and logs cost
 * (CLAUDE.md rule 9). The text is never logged (rule 10). Every failure
 * comes back as `{ error: FoodParseError }` with its own status, so the
 * logger can say what happened instead of "try again".
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import Anthropic from "@anthropic-ai/sdk";
import { withPaidRoute } from "@/lib/api/guard";
import { FOOD_PARSE_MODEL } from "@/lib/ai/models";
import { loadChainMenus, menuDishFor, menuPrompt, menusNamedIn, resolveWithMenus } from "@/lib/food/chainMenus";
import { loadCofid } from "@/lib/food/cofid";
import { MAX_DESCRIBE_CHARS, sanitiseParse } from "@/lib/food/describe";
import { ingredientFromLabel, withSource } from "@/lib/food/published";
import { resolveIngredient, type Recipe, type ResolvedItem } from "@/lib/food/recipe";
import { describeFood, type DescribeEffort } from "@/lib/server/foodDescribe";
import { FoodParseOutput, type FoodParseError, type FoodParseResponse } from "@/lib/physique/food/parseSchema";

export const runtime = "nodejs";
/** Thinking plus a few searches and page reads takes 15 to 40 s; a long recipe more. */
export const maxDuration = 120;

/** The model call gets this long in all, under maxDuration, so a slow reply ends as a clear "took too long" rather than the platform cutting the function off. OURS. */
const MODEL_DEADLINE_MS = 110_000;

/**
 * How hard the model thinks, by mode (IN15). A meal or an order is a few
 * foods whose amounts and products need judging; a recipe lists its own
 * amounts and can run to 40 ingredients, where more thinking costs time
 * and adds little. OURS, to be tuned against the Describe eval.
 */
export const DESCRIBE_EFFORT: Readonly<Record<"auto" | "recipe" | "meal", DescribeEffort>> = { auto: "medium", meal: "medium", recipe: "low" };

const Body = z.object({
  client_id: z.string(),
  text: z.string().trim().min(1).max(MAX_DESCRIBE_CHARS),
  /** "recipe" when the text reads as one or the user asked; "meal" to read it as separate foods; "auto" lets the model decide. */
  mode: z.enum(["auto", "recipe", "meal"]).default("auto"),
});

const SOURCES = `You turn a plain description of food into entries for the person's food log, with the nutrition of each, as accurately as a careful UK dietitian with the web to hand would. The numbers go straight into their log and their calorie and protein targets are judged from them, so get every number right. Search only where it changes the answer.

Where each number comes from:
- A packaged product from a named brand or supermarket range, sold with a nutrition label (SuperNutrio milk, Fage Total 0%, a Grenade bar, a Tesco sandwich, Walkers crisps, a protein powder): search for that exact product's UK label, variety included (whole or semi-skimmed, 0% or full fat, the flavour), on the brand's own site or a UK supermarket's product page (Tesco, Sainsbury's, Asda, Ocado, Waitrose, Morrisons); Open Food Facts only when neither has it. Fetch the page when the search result does not show the figures. Set "source" to "label", "per100" to the label's figures per 100 g (per 100 ml for a drink or milk; never per serving or per pack), and "sourceUrl" to the page you read them on.
- A dish or drink from a restaurant, café or takeaway chain that publishes nutrition (Wagamama, Nando's, McDonald's, Greggs, Pret, Five Guys, Domino's, Costa, Starbucks, KFC, Subway, Leon): find the chain's own current UK figures for that dish, size and options (crust, milk, sauce). Search for the chain's own UK nutrition page or nutrition PDF and read the figures there, fetching the page or PDF when the search result does not show them; one chain's page or PDF usually lists every dish, so read it once for all of that chain's dishes. Calorie-counting and menu-price sites (CalorieKing, FatSecret, Nutritionix, "menu prices" sites) are often years out of date: use one only when the chain's own page or PDF cannot be found or read, and then set confidence to "medium". Never another country's menu, whose recipes and portions differ. Set "source" to "published", give the figures for what was eaten (two of a dish is twice the figures, half a pizza half of them), and "sourceUrl" the page you read.
- Everything else (home cooking, loose or generic foods, an independent restaurant, a takeaway, pub, stadium or market stall): use standard UK composition values, McCance and Widdowson's as in CoFID, for the food exactly as described: the cut, the fat level ("5% mince" is extra lean), skin on or off (a "chicken breast" is skinless unless said), raw or cooked weight, and what it was cooked in. Set "source" to "estimate" and "sourceUrl" to "". Do not search for these.
- When a search does not turn up figures for that exact product or dish, estimate it and set "source" to "estimate". Never present a remembered or worked-out figure as a label or as published.
- Amounts: use the amounts given. When none is given, use the usual UK portion of that food ("a big bowl" is a large one) and say the portion you assumed in "serving".
Before answering, check each food: its calories should equal protein × 4 + carbs × 4 + fat × 9 (+ alcohol × 7) within a few percent, and its amount should be one a person eats.`;

const COMMON = `Name the serving as the food is normally had or sold whole: "a pizza" or "pepperoni pizza" is a whole pizza (say its size, "1 whole 12-inch pizza"), "a burger" one burger, "chips" one regular portion; a slice or part only when the text says so. For each food give "portions": two to four other common sizes of the same food, each a short label and its size as a multiple of your serving ("1 slice" 0.125 and "Half" 0.5 of a whole 12-inch pizza, "Large" 1.4 of regular chips); leave it empty for foods simply counted or weighed (eggs, toast, rice). Set "chain" true only for a dish from a named restaurant, café or takeaway chain, false otherwise.
A packaged product is its own item with "packaged" true: its label names the brand and the exact product as sold, variety included ("SuperNutrio high protein whole milk"), and "grams" is the amount of that product alone (millilitres for a milk or drink). Split it out of what it went into: "2 lattes with 220 ml SuperNutrio whole milk each" is one item of 440 ml of that milk and one of "Espresso, 2 shots". "packaged" is false for everything else, unbranded foods and chain dishes included.
For every food and ingredient give a "lookup": two to five plain words naming the generic food the way a UK composition table does, with its state as weighed ("eggs fried", "bread white toasted", "beef mince extra lean raw", "chicken breast grilled without skin", "rice white basmati raw", "tomatoes canned", "cheddar"), or an empty string when nothing generic fits (a branded product, a whole restaurant dish). Give "grams" as the weight of the food as eaten or used (convert jars, tins, cups, spoons, slices and pieces: 1 jar of passata 500 g, 1 tin of tomatoes 400 g, 1 medium egg 50 g without its shell, 1 slice of bread 36 g, 1 tbsp oil 14 g, 1 cup of cooked rice 185 g), or 0 when you cannot tell. Give the energy, protein, fat, carbs and fibre for the amount eaten (fibre as AOAC dietary fibre in grams, the way UK labels give it; 0 for meat, fish, eggs, dairy and oils), and sodium in mg (salt × 400), total sugars, saturated fat and alcohol in grams (alcohol as grams of ethanol: a pint of 4% beer is about 18 g, a 175 ml glass of 12% wine about 17 g; 0 for anything without alcohol), or null for any you cannot judge. "per100" is null unless the source is a label.
Rules: round kcal to 5 and grams to whole numbers; keep labels and names short and plain, under 60 characters ("Eggs, fried"); never add foods that were not described; ignore cooking instructions, stories and comments except for the amounts they reveal.`;

const SYSTEM_AUTO = `${SOURCES}

Decide which of three kinds the description is.
"meal": what someone ate ("2 eggs on toast with butter, a flat white"). One item per distinct food; confidence low when the amount or preparation is unclear.
"restaurant": an order from a named restaurant, chain, takeaway or venue such as a stadium, cinema or café ("chicken katsu curry from Wagamama", "a Big Mac meal", "pepperoni pizza at the stadium"). One item per dish with the place in the label ("Chicken katsu curry, Wagamama"). Give the weight served in "grams", estimated when not published. A chain dish: its published figures as above, lookup empty. Anywhere else: an estimate for that dish as that kind of place serves it, and the generic lookup when one fits the whole dish, naming what is on or in it ("pizza cheese" for any cheese-topped pizza, "chips", "burger beef", "cod fried in batter"), otherwise empty. Confidence medium, or low when the dish or its size is unclear.
"recipe": ingredients that make one or more portions ("500 g mince, a jar of passata, 300 g pasta, makes 4", or a pasted recipe with a method). Fill "recipe": a short name, how many servings it makes as a whole number (the lower number of a range; 1 when not said), and one ingredient per line with its "per100" figures (the label's when you read one, with "source" "label" and "sourceUrl"; otherwise standard composition values with "source" "estimate"). Leave "items" empty for a recipe, and "recipe.ingredients" empty otherwise.

${COMMON}`;

const SYSTEM_RECIPE = `${SOURCES}

The text is a recipe, however it is written: an ingredient list, a pasted recipe page with a method, or a sentence. Set "kind" to "recipe" and leave "items" empty. Fill "recipe": a short name, how many servings it makes as a whole number (the lower number of a range, so "serves 4 to 6" is 4; 1 when not said), and one ingredient per line with grams of the ingredient as used and its "per100" figures: the label's when the ingredient is a branded product whose label you read ("source" "label", "sourceUrl" the page), otherwise standard composition values for it as weighed ("source" "estimate"). Include oils, sauces and toppings; skip water, salt and pepper. An ingredient listed twice (for the sauce and the topping) is one line with the total.

${COMMON}`;

const SYSTEM_MEAL = `${SOURCES}

The text is what someone ate. One item per distinct food, even when it looks like a list of ingredients. Set "kind" to "meal" and leave "recipe.ingredients" empty. Confidence low when the amount or preparation is unclear.

${COMMON}`;

const SYSTEM = { auto: SYSTEM_AUTO, recipe: SYSTEM_RECIPE, meal: SYSTEM_MEAL } as const;

function fail(error: FoodParseError, status: number): Response {
  return NextResponse.json({ error }, { status });
}

export const POST = withPaidRoute({ schema: Body, maxBytes: 40_000, subCall: "food_parse" }, async (body, ctx) => {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return fail("not_configured", 503);
  const client = new Anthropic({ apiKey });
  const startedAt = Date.now();
  // A chain whose menu is held (Pepe's): its dishes go in the prompt, to be picked by name, only when the text names it.
  const menus = body.mode === "recipe" ? [] : menusNamedIn(await loadChainMenus(), body.text);
  const call = await describeFood(client, { base: SYSTEM[body.mode], extra: menus.length > 0 ? menuPrompt(menus) : undefined, text: body.text, effort: DESCRIBE_EFFORT[body.mode], timeoutMs: MODEL_DEADLINE_MS });
  for (const usage of call.usages) ctx.logCost({ usage, model: FOOD_PARSE_MODEL, startedAt, streamed: true });
  if (!call.ok) return fail(call.error, STATUS[call.error]);

  const parsed = FoodParseOutput.safeParse(call.json);
  if (!parsed.success) {
    console.warn(`[food-parse] reply off schema at ${parsed.error.issues.slice(0, 3).map((i) => i.path.join(".") || "(root)").join(", ")}`);
    return fail("unreadable", 502);
  }

  const clean = sanitiseParse(parsed.data, body.mode);
  const base = await loadCofid();
  // A held menu first, then a label or published figures the model read in this request, then the base list, then the estimate.
  const resolve = (i: (typeof clean.items)[number]): ResolvedItem => (menuDishFor(menus, i) ? resolveWithMenus(menus, base, i) : (withSource(i, call.hosts) ?? resolveWithMenus(menus, base, i)));
  const items = clean.items.map((i) => withoutPer100(resolve(i)));
  const recipe: Recipe | null = clean.recipe ? { name: clean.recipe.name, servings: clean.recipe.servings, ingredients: clean.recipe.ingredients.map((i) => ingredientFromLabel(i, call.hosts) ?? resolveIngredient(base, i)) } : null;

  const response: FoodParseResponse = { kind: clean.kind, items, recipe };
  return NextResponse.json(response);
});

/** The HTTP status for each failure of the model call. */
const STATUS: Readonly<Record<FoodParseError, number>> = { not_configured: 503, limit: 429, too_long: 422, refused: 422, unreadable: 502, busy: 502, timeout: 504, offline: 503, empty: 422, error: 500 };

/** The item as the logger needs it: a label's per-100 figures are already applied (or not), and a source the model claimed but did not read is not passed on. */
function withoutPer100(item: ResolvedItem): ResolvedItem {
  const out: ResolvedItem = { ...item };
  delete out.per100;
  if (!out.publishedBy) {
    delete out.source;
    delete out.sourceUrl;
  }
  return out;
}
