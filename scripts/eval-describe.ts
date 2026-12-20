/**
 * Describe eval (IN15): runs a fixed set of UK meal descriptions through
 * /api/food/parse and scores calories and protein against an answer key.
 *
 *   npx tsx scripts/eval-describe.ts [base url] [out dir] [case ids, comma-separated]
 *
 * Base URL defaults to http://localhost:3000 (the dev server, which needs
 * ANTHROPIC_API_KEY in .env.local). Every run spends money: about 20
 * requests to the Describe model with web searches. Replies are saved to
 * the out dir (default: a temp dir), one JSON per case, with the time
 * taken.
 *
 * The answer key: a chain's or brand's own published UK figures where
 * they exist (read 20 Dec 2026; the page is named on each case), and for
 * home cooking the sum of CoFID rows for the amounts described (the
 * arithmetic is written out). `tolerance` is how far off still counts as
 * right: tight for a label, wider where the amount itself is a judgement
 * ("a big bowl").
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Ref = { kcal: number; proteinG: number; tolerance: number; basis: string };
type Case = { id: string; text: string; ref: Ref };

export const CASES: Case[] = [
  // ── Branded products: the label ──
  { id: "latte", text: "2 lattes with 220 ml SuperNutrio whole milk each", ref: { kcal: 361, proteinG: 32, tolerance: 0.08, basis: "SuperNutrio label 81 kcal, 7 g P per 100 ml (supernutrio.co.uk, tesco.com) × 440 ml = 356 / 30.8, plus 2 double espressos about 5 kcal" } },
  { id: "grenade", text: "Grenade Carb Killa white chocolate cookie bar", ref: { kcal: 215, proteinG: 23, tolerance: 0.08, basis: "grenade.com and tesco.com: 215 kcal, 23 g P per 60 g bar" } },
  { id: "fage", text: "150g pot of Fage Total 0% with 30g honey", ref: { kcal: 167, proteinG: 15.6, tolerance: 0.1, basis: "uk.fage: 54 kcal, 10.3 g P per 100 g × 150 g = 81 / 15.5; honey CoFID 288 kcal per 100 g × 30 g = 86 / 0.1" } },
  { id: "guinness", text: "4 pints of Guinness", ref: { kcal: 796, proteinG: 7, tolerance: 0.1, basis: "guinness.com/en-gb: 35 kcal per 100 ml × 568 ml × 4; protein from Sainsbury's label, 1.3 g per 440 ml" } },
  { id: "whey", text: "1 scoop Myprotein Impact Whey unflavoured with water", ref: { kcal: 114, proteinG: 23, tolerance: 0.2, basis: "myprotein.com UK: 114 kcal, 23 g P per 30 g serving (95 / 18.8 for the older 25 g scoop, hence the wide tolerance)" } },
  { id: "oats", text: "overnight oats: 50g oats, 150g Fage Total 0%, 100ml SuperNutrio whole milk and 30g Myprotein Impact Whey unflavoured", ref: { kcal: 467, proteinG: 51, tolerance: 0.08, basis: "porridge oats CoFID 381 kcal, 10.9 g P per 100 g × 50 g = 191 / 5.5; Fage 0% 150 g = 81 / 15.5; SuperNutrio 100 ml = 81 / 7; Impact Whey unflavoured 30 g = 114 / 23" } },
  // ── Chain dishes: the chain's own UK figures ──
  { id: "katsu", text: "chicken katsu curry from Wagamama", ref: { kcal: 988, proteinG: 43.9, tolerance: 0.08, basis: "wagamama.com/menu/curry/chicken-katsu-curry: 988 kcal, 43.9 g P" } },
  { id: "nandos", text: "Nando's half chicken with large peri chips and regular coleslaw", ref: { kcal: 2055, proteinG: 91.5, tolerance: 0.08, basis: "nandos.co.uk: 1/2 chicken 579 / 78.7 (before spice); PERi-salted chips large 1,243 / 11.6; coleslaw regular 233 / 1.2" } },
  { id: "greggs", text: "Greggs sausage roll and a steak bake", ref: { kcal: 758, proteinG: 24.1, tolerance: 0.08, basis: "greggs.com: sausage roll 347 / 9.1, steak bake 411 / 15" } },
  { id: "mcd", text: "Big Mac, medium fries and a medium Coke Zero", ref: { kcal: 847, proteinG: 30.3, tolerance: 0.08, basis: "mcdonalds.com/gb: Big Mac 509 / 27, medium fries 337 / 3.3, medium Coca-Cola Zero 1 / 0" } },
  { id: "pret", text: "Pret chicken caesar and bacon baguette", ref: { kcal: 596, proteinG: 30.3, tolerance: 0.08, basis: "pret.co.uk UK006823: 596 / 30.3" } },
  { id: "fiveguys", text: "Five Guys cheeseburger and regular fries", ref: { kcal: 1884, proteinG: 66, tolerance: 0.08, basis: "fiveguys.co.uk nutrition guide 13 Oct 2026: cheeseburger 811 / 50 (no toppings), regular fries 1,073 / 16" } },
  { id: "dominos", text: "half a medium Domino's pepperoni passion pizza", ref: { kcal: 994, proteinG: 41.1, tolerance: 0.1, basis: "Domino's UK guide 16 Nov 2026: medium Pepperoni Passion, classic crust, 1,988 / 82.2 for the whole pizza" } },
  { id: "costa", text: "medium Costa flat white with oat milk", ref: { kcal: 142, proteinG: 2.5, tolerance: 0.1, basis: "costa.co.uk flat white, oat: 136 in store, 148 take-out (one size)" } },
  // ── Home cooking: CoFID rows for the amounts described ──
  { id: "eggs", text: "3 scrambled eggs on 2 slices of wholemeal toast with butter", ref: { kcal: 458, proteinG: 29, tolerance: 0.15, basis: "eggs scrambled without milk 152 kcal per 100 g × 150 g = 228 / 21.9; wholemeal toasted 255 × 61 g (2 slices of 36 g) = 156 / 6.8; butter 744 × 10 g = 74; the butter on toast and in the pan is a judgement" } },
  { id: "chickenrice", text: "200g grilled chicken breast, 150g cooked basmati rice and 80g broccoli", ref: { kcal: 494, proteinG: 70.8, tolerance: 0.08, basis: "chicken breast grilled without skin 148 × 200 g = 296 / 64; basmati boiled 117 × 150 g = 176 / 4.2; broccoli boiled 28 × 80 g = 22 / 2.6" } },
  { id: "porridge", text: "porridge made with 50g oats and 250ml semi-skimmed milk, a banana and a scoop of whey", ref: { kcal: 505, proteinG: 38, tolerance: 0.12, basis: "oats 381 × 50 g = 191 / 5.5; semi-skimmed 46 per 100 ml × 250 ml = 115 / 8.8; banana 81 × 115 g flesh = 93 / 1.4; whey 25 to 30 g, about 105 / 22" } },
  { id: "chilli", text: "500g 5% beef mince, 1 onion, 1 tin chopped tomatoes, 1 tin kidney beans drained, 1 tbsp olive oil, chilli powder, makes 4", ref: { kcal: 1160, proteinG: 137, tolerance: 0.1, basis: "whole recipe: mince extra lean raw 130 × 500 g = 650 / 109.5; onion 35 × 150 g = 53 / 1.5; tomatoes canned 19 × 400 g = 76 / 4.4; kidney beans drained 100 × 240 g = 240 / 20.6; olive oil 899 × 14 g = 126; chilli powder 5 g about 15" } },
  // ── Judgement: the amount itself is a guess ──
  { id: "bolognese", text: "a big bowl of spaghetti bolognese", ref: { kcal: 800, proteinG: 40, tolerance: 0.3, basis: "judgement: a large home portion, 500 to 550 g at CoFID's homemade 151 kcal per 100 g" } },
  { id: "stadium", text: "pepperoni pizza at tottenham hotspur stadium", ref: { kcal: 1350, proteinG: 55, tolerance: 0.3, basis: "judgement: a whole 12-inch pepperoni pizza, about 1,100 to 1,600 kcal" } },
];

type Totals = { kcal: number; proteinG: number };
type Reply = { kind?: string; items?: { label: string; serving?: string; kcal: number; proteinG: number; matched?: string; publishedBy?: string; fromLabel?: boolean }[]; recipe?: { servings: number; ingredients: { name: string; grams: number; per100: { kcal: number; proteinG: number }; source: string; matched?: string; publishedBy?: string }[] } | null; error?: string };

/** What the reply logs in all: the items, or the whole recipe. */
function totals(r: Reply): Totals | null {
  if (r.recipe && r.recipe.ingredients.length > 0) return r.recipe.ingredients.reduce((t, i) => ({ kcal: t.kcal + (i.per100.kcal * i.grams) / 100, proteinG: t.proteinG + (i.per100.proteinG * i.grams) / 100 }), { kcal: 0, proteinG: 0 });
  if (r.items && r.items.length > 0) return r.items.reduce((t, i) => ({ kcal: t.kcal + i.kcal, proteinG: t.proteinG + i.proteinG }), { kcal: 0, proteinG: 0 });
  return null;
}

/** Each row's source, as the plate shows it. */
function sources(r: Reply): string {
  const one = (s: { publishedBy?: string; fromLabel?: boolean; matched?: string; source?: string }) => (s.publishedBy ? `${s.fromLabel || s.source === "label" ? "label" : "published"} ${s.publishedBy}` : s.matched ? "cofid" : "estimate");
  if (r.recipe && r.recipe.ingredients.length > 0) return r.recipe.ingredients.map(one).join(", ");
  return (r.items ?? []).map(one).join(", ");
}

const pct = (got: number, want: number) => (want > 0 ? (got - want) / want : 0);

async function run(base: string, out: string, only: string[]) {
  fs.mkdirSync(out, { recursive: true });
  const cases = only.length ? CASES.filter((c) => only.includes(c.id)) : CASES;
  const rows = await Promise.all(
    cases.map(async (c) => {
      const t0 = Date.now();
      try {
        const res = await fetch(`${base}/api/food/parse`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_id: `eval-describe-${c.id}`, text: c.text, mode: "auto" }), signal: AbortSignal.timeout(130_000) });
        const body = (await res.json()) as Reply;
        const ms = Date.now() - t0;
        fs.writeFileSync(path.join(out, `${c.id}.json`), JSON.stringify({ status: res.status, ms, body }, null, 1));
        return { c, ms, body, t: res.ok ? totals(body) : null };
      } catch (e) {
        return { c, ms: Date.now() - t0, body: { error: String(e) } as Reply, t: null };
      }
    }),
  );
  let right = 0;
  let sumAbs = 0;
  for (const { c, ms, body, t } of rows) {
    const kErr = t ? pct(t.kcal, c.ref.kcal) : Number.NaN;
    const pErr = t ? pct(t.proteinG, c.ref.proteinG) : Number.NaN;
    // Protein within the same share, or 3 g for foods with little of it (a coffee, a beer).
    const ok = t != null && Math.abs(kErr) <= c.ref.tolerance && Math.abs(t.proteinG - c.ref.proteinG) <= Math.max(c.ref.tolerance * c.ref.proteinG, 3);
    if (ok) right++;
    if (t) sumAbs += Math.abs(kErr);
    const got = t ? `${Math.round(t.kcal)} kcal ${Math.round(t.proteinG)} P` : body.error ?? "no foods";
    console.log(`${ok ? "ok " : "OFF"} ${c.id.padEnd(12)} ${got.padEnd(18)} want ${c.ref.kcal} kcal ${c.ref.proteinG} P  (${t ? `${(kErr * 100).toFixed(0)}% kcal, ${(pErr * 100).toFixed(0)}% P` : "-"})  ${(ms / 1000).toFixed(1)} s  [${sources(body)}]`);
  }
  const answered = rows.filter((r) => r.t).length;
  console.log(`\n${right}/${cases.length} within tolerance; mean calorie error ${answered ? ((sumAbs / answered) * 100).toFixed(1) : "-"}%; slowest ${(Math.max(...rows.map((r) => r.ms)) / 1000).toFixed(1)} s; replies in ${out}`);
}

const [base = "http://localhost:3000", out = fs.mkdtempSync(path.join(os.tmpdir(), "describe-eval-")), only = ""] = process.argv.slice(2);
run(base.replace(/\/$/, ""), out, only.split(",").filter(Boolean)).catch((e) => {
  console.error(e);
  process.exit(1);
});
