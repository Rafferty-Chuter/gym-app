// @vitest-environment node
import { describe, expect, it } from "vitest";
import { addRows, deleteRow, foodEntriesFrom, LogFoodInput } from "@/lib/connector/food";
import { KEYS } from "@/lib/connector/account";

const NOW_ISO = "2026-12-21T21:30:00.000Z";

function ids() {
  let n = 0;
  return () => `id-${++n}`;
}

describe("LogFoodInput", () => {
  it("takes a local date, an optional HH:MM and at least one item", () => {
    const ok = LogFoodInput.safeParse({ date: "2026-12-21", time: "20:15", items: [{ label: "Peroni, 1 pint", kcal: 245, proteinG: 2, carbsG: 18, fatG: 0, alcoholG: 23 }] });
    expect(ok.success).toBe(true);
    expect(LogFoodInput.safeParse({ date: "21/12/2026", items: [{ label: "x", kcal: 1, proteinG: 0, carbsG: 0, fatG: 0 }] }).success).toBe(false);
    expect(LogFoodInput.safeParse({ date: "2026-12-21", time: "8pm", items: [{ label: "x", kcal: 1, proteinG: 0, carbsG: 0, fatG: 0 }] }).success).toBe(false);
    expect(LogFoodInput.safeParse({ date: "2026-12-21", items: [] }).success).toBe(false);
    expect(LogFoodInput.safeParse({ date: "2026-12-21", items: [{ label: "x", kcal: -5, proteinG: 0, carbsG: 0, fatG: 0 }] }).success).toBe(false);
  });
});

describe("foodEntriesFrom", () => {
  it("makes app food entries described in words, with the extras that were given", () => {
    const input = LogFoodInput.parse({
      date: "2026-12-21",
      time: "20:15",
      items: [
        { label: "Peroni, 1 pint", serving: "1 pint (568 ml)", grams: 568, kcal: 245, proteinG: 2, carbsG: 18, fatG: 0, alcoholG: 22.9, confidence: "high" },
        { label: "Beef mince, 10% fat", serving: "250 g raw", grams: 250, kcal: 425, proteinG: 50, carbsG: 0, fatG: 25 },
      ],
    });
    const [beer, mince] = foodEntriesFrom(input, { nowIso: NOW_ISO, newId: ids() });
    expect(beer).toMatchObject({ id: "id-1", date: "2026-12-21", time: "20:15", loggedAt: NOW_ISO, source: "manual", method: "ai_text", schemaVersion: 1, confidence: "high", alcoholG: 22.9, grams: 568, serving: "1 pint (568 ml)" });
    expect(mince).toMatchObject({ id: "id-2", kcal: 425, proteinG: 50, fatG: 25, confidence: "medium" });
    expect(mince).not.toHaveProperty("alcoholG");
    expect(mince).not.toHaveProperty("fibreG");
  });

  it("keeps the calories and solves a slipped macro from them", () => {
    const input = LogFoodInput.parse({ date: "2026-12-21", items: [{ label: "Chicken thighs", kcal: 120, proteinG: 20, carbsG: 0, fatG: 50 }] });
    const [e] = foodEntriesFrom(input, { nowIso: NOW_ISO, newId: ids() });
    expect(e.kcal).toBe(120);
    expect(e.fatG).toBeCloseTo((120 - 20 * 4) / 9, 1);
  });
});

describe("sync rows", () => {
  it("adds each entry under the food key by id and deletes by id", () => {
    const [e] = foodEntriesFrom(LogFoodInput.parse({ date: "2026-12-21", items: [{ label: "Latte", kcal: 130, proteinG: 9, carbsG: 13, fatG: 5 }] }), { nowIso: NOW_ISO, newId: ids() });
    expect(addRows([e], NOW_ISO)).toEqual([{ k: KEYS.foodEntries, id: "id-1", data: e, deleted: false, updated_at: NOW_ISO }]);
    expect(deleteRow("id-1", NOW_ISO)).toEqual({ k: KEYS.foodEntries, id: "id-1", data: null, deleted: true, updated_at: NOW_ISO });
  });
});
