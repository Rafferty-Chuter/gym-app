import { describe, expect, it } from "vitest";
import pepesJson from "@/lib/food/data/pepes.json";
import cofidJson from "@/lib/food/data/cofid.json";
import { cofidToItems, type CofidData } from "@/lib/food/cofid";
import { CHAIN_SEARCH_LIMIT, SAUCE_FLAVOUR, chainDishFood, menuDishFor, menuPrompt, menusNamedIn, normalise, pepesMenu, resolveWithMenus, searchChainDishes, type PepesData } from "@/lib/food/chainMenus";
import { dishesToCheck } from "@/lib/food/published";
import type { ItemDraft } from "@/lib/food/recipe";

const data = pepesJson as unknown as PepesData;
const menu = pepesMenu(data);
const menus = [menu];
const dish = (name: string) => {
  const d = menu.dishes.find((x) => x.name === name);
  if (!d) throw new Error(`no ${name}`);
  return d;
};
const names = (q: string) => searchChainDishes(menus, q).map((d) => d.name);

/** What Describe made of the founder's Pepe's half chicken: about 560 kcal, the model's own guess. */
const draft = (over: Partial<ItemDraft> = {}): ItemDraft => ({ label: "1/2 Chicken, Pepe's", serving: "1 half chicken", lookup: "1/2 Chicken", grams: 450, kcal: 560, proteinG: 70, fatG: 30, carbsG: 2, fibreG: 0, confidence: "medium", portions: [], chain: true, packaged: false, ...over });

describe("Pepe's menu as published (pepes.co.uk)", () => {
  it("holds the UK menu with its date read and every dish's figures adding up", () => {
    expect(data.meta.read).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(menu.dishes.length).toBeGreaterThanOrEqual(100);
    expect(new Set(menu.dishes.map((d) => d.id)).size).toBe(menu.dishes.length);
    // A rebuilt page with a slipped figure shows here: protein and carbs at 4 kcal/g, fat at 9, within 10% for every dish over 200 kcal.
    for (const [name, , kcal, p, f, c] of data.dishes) {
      if (kcal < 200) continue;
      expect(Math.abs(4 * p + 4 * c + 9 * f - kcal) / kcal, name).toBeLessThan(0.1);
    }
    expect(data.flavours.map((f) => f[0])).toContain(SAUCE_FLAVOUR);
  });

  it("adds each dish's sauce at Mild or Hot: a half chicken is 798 kcal plus 70 ml at 29 per 10 ml", () => {
    expect(dish("1/2 Chicken")).toMatchObject({ id: "chain:pepes:1-2-chicken", label: "1/2 Chicken, Pepe's", serving: "1 serving, 70 ml sauce", sauceMl: 70 });
    expect(dish("1/2 Chicken").macros).toEqual({ kcal: 1001, proteinG: 126.3, fatG: 48.8, carbsG: 15.1, sugarG: 1.5, satFatG: 11.6, sodiumMg: 3040 });
    expect(dish("Whole Chicken").macros.kcal).toBe(1596 + 14 * 29);
    // No sauce on fries: Pepe's own figures as they are.
    expect(dish("Fries – Regular")).toMatchObject({ serving: "1 serving", macros: { kcal: 259, proteinG: 2.6, fatG: 8.2, carbsG: 41.6, sodiumMg: 360 } });
  });

  it("leaves out the add-ons published as kcal only, the retail bottles and the repeat of the whole chicken", () => {
    const all = menu.dishes.map((d) => d.name);
    expect(all.some((n) => /^Extra (Chicken|Paneer|Fillet|Feta)/.test(n))).toBe(false);
    expect(all.some((n) => /250 ml|Salt Bottle/.test(n))).toBe(false);
    expect(all).not.toContain("Original");
    expect(all).toContain("Mozzarella Sticks");
  });
});

describe("finding a Pepe's dish in Search", () => {
  it("needs the chain named, so a plain search stays the base list's", () => {
    expect(names("chicken")).toEqual([]);
    expect(names("half chicken")).toEqual([]);
    expect(names("pepes xyz")).toEqual([]);
  });

  it("reads the words people use: half, quarter, chips, large", () => {
    expect(names("pepes half chicken")[0]).toBe("1/2 Chicken");
    expect(names("Pepe's quarter chicken")[0]).toBe("1/4 Chicken");
    expect(names("pepe's large fries")[0]).toBe("Fries – Large");
    expect(names("pepes chips")).toEqual(expect.arrayContaining(["Fries – Large", "Fries – Regular"]));
    expect(names("pepes prime")[0]).toBe("Prime Pitta");
  });

  it("lists the menu from the chicken down when only the chain is typed", () => {
    expect(names("pepes")).toHaveLength(CHAIN_SEARCH_LIMIT);
    expect(names("pepes").slice(0, 3)).toEqual(["1/4 Chicken", "1/2 Chicken", "Whole Chicken"]);
    expect(names("pepes chicken").slice(0, 3)).toEqual(["1/4 Chicken", "1/2 Chicken", "Whole Chicken"]);
  });

  it("logs one serving with its extras and the dish as its source", () => {
    expect(chainDishFood(dish("Prime Pitta"))).toMatchObject({ label: "Prime Pitta, Pepe's", kcal: 470, proteinG: 39, sourceId: "chain:pepes:prime-pitta", serving: "1 serving, 20 ml sauce" });
  });
});

describe("a Pepe's dish in Describe", () => {
  const base = cofidToItems((cofidJson as CofidData).foods);

  it("sends the menu only when the text names Pepe's", () => {
    expect(menusNamedIn(menus, "half chicken and large fries from pepes")).toHaveLength(1);
    expect(menusNamedIn(menus, "Pepe's Piri Piri, 1/4 chicken")).toHaveLength(1);
    expect(menusNamedIn(menus, "nandos half chicken, pepperoni pizza")).toHaveLength(0);
    const prompt = menuPrompt(menus);
    expect(prompt).toContain("1/2 Chicken; Whole Chicken");
    expect(prompt).toContain("Fries – Large");
  });

  it("puts the founder's half chicken at Pepe's figures, not the 560 kcal guess, and skips the web lookup", () => {
    const item = resolveWithMenus(menus, base, draft());
    expect(item).toMatchObject({ label: "1/2 Chicken, Pepe's", kcal: 1001, proteinG: 126, fatG: 49, carbsG: 15, sodiumMg: 3040, satFatG: 11.6, confidence: "high", publishedBy: "pepes.co.uk", sourceId: "chain:pepes:1-2-chicken", grams: 450 });
    expect(item.alcoholG).toBe(0);
    expect(dishesToCheck([item])).toEqual([]);
  });

  it("matches the name however the dash is typed, and only for Pepe's items", () => {
    expect(menuDishFor(menus, draft({ label: "Large fries, Pepe's", lookup: "Fries - Large" }))?.dish.name).toBe("Fries – Large");
    expect(normalise("Pepe\u2019s Fries – Large")).toBe("pepes fries large");
    // A home-made side whose lookup happens to read like a Pepe's dish stays the base list's.
    expect(menuDishFor(menus, draft({ label: "Onion rings", lookup: "onion rings", chain: false }))).toBeNull();
  });

  it("checks a Pepe's dish not on the menu on the web, never on a generic row", () => {
    const item = resolveWithMenus(menus, base, draft({ label: "Chicken platter, Pepe's", lookup: "chicken roasted" }));
    expect(item.matched).toBeUndefined();
    expect(item.publishedBy).toBeUndefined();
    expect(item.kcal).toBe(560);
    expect(dishesToCheck([item])).toEqual([0]);
  });

  it("leaves everything else as before", () => {
    const eggs = resolveWithMenus(menus, base, draft({ label: "Eggs, fried", lookup: "eggs fried", chain: false, grams: 120, kcal: 210, proteinG: 16, fatG: 16, carbsG: 0 }));
    expect(eggs.matched).toMatch(/^Eggs, chicken, whole, fried/);
  });
});
