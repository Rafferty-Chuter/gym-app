import { describe, expect, it } from "vitest";
import cofidJson from "@/lib/food/data/cofid.json";
import { cofidToItems, type CofidData } from "@/lib/food/cofid";
import { sourceLine } from "@/lib/food/plate";
import { hostsIn, ingredientFromLabel, readSite, sourceSite, validLabel, withSource } from "@/lib/food/published";
import { resolveItem, type ItemDraft } from "@/lib/food/recipe";

const WAITROSE = "https://www.waitrose.com/ecom/products/supernutrio-high-protein-fresh-whole-cows-milk/381623-1-2";
/** SuperNutrio High Protein Whole Milk's UK label, per 100 ml (Waitrose, Tesco, Sainsbury's); salt 0.1 g is 40 mg sodium. */
const LABEL = { kcal: 81, proteinG: 7, fatG: 3.6, carbsG: 4.6, fibreG: 0, sugarG: 4.4, satFatG: 2.5, sodiumMg: 40, alcoholG: 0 };
/** What Describe estimated for two lattes of it on 22 Oct: 230 kcal and 6 g fat for 440 ml. */
const milk = (over: Partial<ItemDraft> = {}): ItemDraft => ({ label: "SuperNutrio high protein whole milk", serving: "440 ml", lookup: "", grams: 440, kcal: 230, proteinG: 31, fatG: 6, carbsG: 22, confidence: "medium", portions: [], chain: false, packaged: true, source: "label", sourceUrl: WAITROSE, per100: LABEL, ...over });
const katsu = (over: Partial<ItemDraft> = {}): ItemDraft => ({ label: "Chicken katsu curry, Wagamama", serving: "1 main", lookup: "", grams: 520, kcal: 988, proteinG: 44, fatG: 42, carbsG: 110, fibreG: 6, confidence: "medium", portions: [], chain: true, source: "published", sourceUrl: "https://www.wagamama.com/menu/curry/chicken-katsu-curry", ...over });
/** What the search and fetch results of one request look like, cut down: the sites the model read. */
const READ = hostsIn([{ type: "web_search_tool_result", content: [{ type: "web_search_result", url: WAITROSE, title: "SuperNutrio" }] }, { type: "web_fetch_tool_result", content: { url: "https://www.wagamama.com/nutrition.pdf" } }]);

describe("which pages the model read (IN15)", () => {
  it("collects every site named in the results, however deep", () => {
    expect(READ).toEqual(new Set(["waitrose.com", "wagamama.com"]));
    expect(hostsIn({ stdout: "fetched https://world.openfoodfacts.org/product/5015326000059 ok" })).toEqual(new Set(["world.openfoodfacts.org"]));
    expect(hostsIn(null).size).toBe(0);
  });

  it("matches a cited page to a site read, subdomains either way", () => {
    expect(readSite("https://waitrose.com/x", READ)).toBe("waitrose.com");
    expect(readSite("https://nutrition.wagamama.com/katsu", READ)).toBe("nutrition.wagamama.com");
    expect(readSite("https://www.tesco.com/groceries/1", READ)).toBeNull();
    expect(readSite("", READ)).toBeNull();
    expect(readSite(undefined, READ)).toBeNull();
  });

  it("reads the site from a web address only", () => {
    expect(sourceSite("https://www.nandos.co.uk/food/menu/peri-peri-chips")).toBe("nandos.co.uk");
    expect(sourceSite("Nando's website")).toBeNull();
    expect(sourceSite("javascript:alert(1)")).toBeNull();
  });
});

describe("a packaged product takes its label, scaled to the amount (IN12, IN15)", () => {
  it("puts 440 ml at the label's numbers, names the label and the site", () => {
    const out = withSource(milk(), READ)!;
    expect(out).toMatchObject({ kcal: 356, proteinG: 31, fatG: 16, carbsG: 20, sugarG: 19.4, satFatG: 11, sodiumMg: 176, confidence: "high", publishedBy: "waitrose.com", fromLabel: true, grams: 440 });
    expect(sourceLine(out)).toEqual({ text: "Label, waitrose.com", estimate: false });
  });

  it("is the model's estimate when the page was not one it read, and never takes a generic row", () => {
    expect(withSource(milk({ sourceUrl: "https://www.tesco.com/groceries/en-GB/products/1" }), READ)).toBeNull();
    expect(withSource(milk(), new Set())).toBeNull();
    const base = cofidToItems((cofidJson as CofidData).foods);
    const fallback = resolveItem(base, { ...milk(), lookup: "milk whole" });
    expect(fallback.matched).toBeUndefined();
    expect(sourceLine(fallback)).toEqual({ text: "Estimate", estimate: true });
  });

  it("keeps the estimate when the label cannot be a food's or there is no amount", () => {
    for (const per100 of [{ ...LABEL, kcal: 950 }, { ...LABEL, proteinG: 120 }, { ...LABEL, proteinG: 60, fatG: 30, carbsG: 30 }, { ...LABEL, kcal: 0 }, null]) {
      expect(withSource(milk({ per100 }), READ)).toBeNull();
    }
    expect(withSource(milk({ grams: 0 }), READ)).toBeNull();
    expect(validLabel({ ...LABEL, kcal: Number.NaN })).toBeNull();
  });

  it("reads a branded recipe ingredient's label too", () => {
    const fage = { name: "Fage Total 0%", lookup: "", grams: 170, per100: { kcal: 54, proteinG: 10.3, fatG: 0, carbsG: 3, fibreG: 0 }, source: "label" as const, sourceUrl: WAITROSE };
    expect(ingredientFromLabel(fage, READ)).toMatchObject({ name: "Fage Total 0%", grams: 170, source: "label", publishedBy: "waitrose.com", per100: { kcal: 54, proteinG: 10.3 } });
    expect(ingredientFromLabel({ ...fage, source: "estimate" }, READ)).toBeNull();
    expect(ingredientFromLabel(fage, new Set())).toBeNull();
  });
});

describe("a chain's published figures (F8, IN15)", () => {
  it("are kept as read, with the site named", () => {
    const out = withSource(katsu(), READ)!;
    expect(out).toMatchObject({ kcal: 988, proteinG: 44, fatG: 42, carbsG: 110, fibreG: 6, confidence: "high", publishedBy: "wagamama.com", grams: 520 });
    expect(out.matched).toBeUndefined();
    expect(sourceLine(out)).toEqual({ text: "Published figures, wagamama.com", estimate: false });
  });

  it("are the estimate when the page was not read, there are no calories, or the model said estimate", () => {
    expect(withSource(katsu({ sourceUrl: "https://www.calorieking.com/x" }), READ)).toBeNull();
    expect(withSource(katsu({ sourceUrl: "" }), READ)).toBeNull();
    expect(withSource(katsu({ kcal: 0 }), READ)).toBeNull();
    expect(withSource(katsu({ source: "estimate" }), READ)).toBeNull();
    expect(withSource(katsu({ source: undefined }), READ)).toBeNull();
  });

  it("reconciles macros that carry more energy than the calories", () => {
    const slipped = withSource(katsu({ kcal: 900, proteinG: 40, fatG: 90, carbsG: 100 }), READ)!;
    expect(4 * slipped.proteinG + 4 * slipped.carbsG + 9 * slipped.fatG).toBeLessThanOrEqual(900 * 1.25 + 10 + 9);
  });
});
