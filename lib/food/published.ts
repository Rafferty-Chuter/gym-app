/**
 * A product's label and a chain's published figures, as read on the web by
 * the Describe model itself (IN15; before that a second, smaller model
 * searched for them, F8 and IN12). The model names where its numbers came
 * from for each food: "label", "published" or "estimate", with the page.
 * Here a claimed source is checked against the pages the model actually
 * read in this request (`hostsIn` over its search and fetch results); a
 * source that was not among them is treated as the model's estimate, so a
 * figure remembered rather than read is never shown as a label. A label is
 * read per 100 g (or 100 ml) and scaled here to the amount described, so
 * "440 ml of SuperNutrio whole milk" is the label's numbers times 4.4,
 * never the model's arithmetic. Pure.
 */

import { reconcileEnergy, MAX_FIBRE_PER_100, MAX_ITEM_FIBRE_G, MAX_ITEM_KCAL, MAX_ITEM_MACRO_G, MAX_ITEM_SODIUM_MG, MAX_KCAL_PER_100 } from "@/lib/food/describe";
import { EXTRA_MAX_PER_100, fittedExtras } from "@/lib/food/extras";
import type { IngredientDraft, ItemDraft, RecipeIngredient, ResolvedItem } from "@/lib/food/recipe";
import type { Per100 } from "@/lib/food/types";

/** The site a source URL points at, without "www."; null when it is not a web address. */
export function sourceSite(source: string): string | null {
  try {
    const url = new URL(source.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.hostname.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

const URL_IN_TEXT = /https?:\/\/[^\s"'<>\\)\]]+/g;

/**
 * Every site named by a web address anywhere in `value`: the search
 * results, fetched pages and filtering code the model ran in this request.
 * Walks the whole reply, so a result that came back through the search
 * tool's own filtering step still counts.
 */
export function hostsIn(value: unknown): Set<string> {
  const out = new Set<string>();
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const site = sourceSite(m[0]);
    if (site) out.add(site);
  }
  return out;
}

/** True when `url` is on a site the model read in this request (a subdomain of one, or one of its subdomains, counts). Returns the site, or null. */
export function readSite(url: string | undefined, hosts: ReadonlySet<string>): string | null {
  const site = url ? sourceSite(url) : null;
  if (!site) return null;
  for (const h of hosts) if (h === site || h.endsWith(`.${site}`) || site.endsWith(`.${h}`)) return site;
  return null;
}

const finite = (v: number | null | undefined, max: number): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : null);

/** A label's figures per 100 g, or null when they cannot be a food's: no calories, over MAX_KCAL_PER_100, a macro over 100 g, or macros heavier than the 100 g they are in. */
export function validLabel(per100: Per100 | null | undefined): Per100 | null {
  if (!per100) return null;
  const kcal = finite(per100.kcal, MAX_KCAL_PER_100);
  const macros = [per100.proteinG, per100.fatG, per100.carbsG].map((v) => finite(v, 100));
  if (kcal == null || kcal === 0 || macros.some((v) => v == null)) return null;
  if ((macros as number[]).reduce((a, b) => a + b, 0) > 105) return null;
  const m = reconcileEnergy({ kcal, proteinG: macros[0]!, fatG: macros[1]!, carbsG: macros[2]! });
  const fibre = finite(per100.fibreG, MAX_FIBRE_PER_100);
  return { ...m, ...(fibre != null ? { fibreG: fibre } : {}), ...fittedExtras(per100, m, EXTRA_MAX_PER_100.sodiumMg) };
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/**
 * The item at its label's or the chain's published figures, when the model
 * says it read them and the page is one it read in this request; null
 * otherwise, and the item goes on to the menus, the base list or stays the
 * model's estimate. A label must be per 100 g and possible for a food, and
 * the item weighed; it is scaled to the grams. Published figures are for
 * what was eaten as the model read them, kept within the limits for one
 * food and with macros reconciled to the calories.
 */
export function withSource(item: ItemDraft, hosts: ReadonlySet<string>): ResolvedItem | null {
  if (item.source !== "label" && item.source !== "published") return null;
  const site = readSite(item.sourceUrl, hosts);
  if (!site) return null;
  const clean = { ...item, matched: undefined, sourceId: undefined, publishedBy: site, sourceUrl: item.sourceUrl, confidence: "high" as const };
  if (item.source === "label") {
    const label = validLabel(item.per100);
    if (!label || item.grams <= 0) return null;
    const f = item.grams / 100;
    const kcal = label.kcal * f;
    if (kcal > MAX_ITEM_KCAL) return null;
    const extras = fittedExtras({ sodiumMg: label.sodiumMg != null ? label.sodiumMg * f : item.sodiumMg, sugarG: label.sugarG != null ? label.sugarG * f : item.sugarG, satFatG: label.satFatG != null ? label.satFatG * f : item.satFatG, alcoholG: label.alcoholG != null ? label.alcoholG * f : item.alcoholG }, { kcal, carbsG: label.carbsG * f, fatG: label.fatG * f }, MAX_ITEM_SODIUM_MG);
    return {
      ...clean,
      sodiumMg: undefined,
      sugarG: undefined,
      satFatG: undefined,
      alcoholG: undefined,
      ...extras,
      kcal: Math.round(kcal),
      proteinG: Math.round(label.proteinG * f),
      fatG: Math.round(label.fatG * f),
      carbsG: Math.round(label.carbsG * f),
      ...(label.fibreG != null ? { fibreG: round1(label.fibreG * f) } : {}),
      fromLabel: true,
    };
  }
  const kcal = finite(item.kcal, MAX_ITEM_KCAL);
  if (kcal == null || kcal === 0) return null;
  const m = reconcileEnergy({ kcal, proteinG: finite(item.proteinG, MAX_ITEM_MACRO_G) ?? 0, fatG: finite(item.fatG, MAX_ITEM_MACRO_G) ?? 0, carbsG: finite(item.carbsG, MAX_ITEM_MACRO_G) ?? 0 });
  const fibre = finite(item.fibreG, MAX_ITEM_FIBRE_G);
  return { ...clean, kcal: Math.round(m.kcal), proteinG: Math.round(m.proteinG), fatG: Math.round(m.fatG), carbsG: Math.round(m.carbsG), ...(fibre != null ? { fibreG: round1(fibre) } : {}) };
}

/** A recipe ingredient at its label's figures per 100 g, when the model read the label on a page it read in this request; null otherwise, and the base list or the estimate decides. */
export function ingredientFromLabel(draft: IngredientDraft, hosts: ReadonlySet<string>): RecipeIngredient | null {
  if (draft.source !== "label") return null;
  const site = readSite(draft.sourceUrl, hosts);
  const label = validLabel(draft.per100);
  if (!site || !label) return null;
  return { name: draft.name, grams: Math.max(0, Math.round(draft.grams)), per100: label, source: "label", publishedBy: site };
}
