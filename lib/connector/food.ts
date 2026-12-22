/**
 * Food that Claude logs through the connector (C1): checked items in, the
 * app's own `FoodEntry` records and the sync rows that carry them out. The
 * phone pulls the rows on its next sync, so the entries show in the food
 * log like any other. Limits are Describe's (lib/food/describe.ts), and
 * calories that cannot carry their macros are fixed the same way. Pure.
 */

import { z } from "zod";
import { isLocalDate, type LocalDate } from "@/lib/dates";
import { MAX_ITEMS, MAX_ITEM_FIBRE_G, MAX_ITEM_GRAMS, MAX_ITEM_KCAL, MAX_ITEM_MACRO_G, MAX_ITEM_SODIUM_MG, MAX_NAME_CHARS, MAX_SERVING_CHARS, reconcileEnergy } from "@/lib/food/describe";
import type { SyncRow } from "@/lib/sync/core";
import type { FoodEntry } from "@/lib/physique/types";
import { KEYS } from "@/lib/connector/account";

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const grams = (max: number) => z.number().min(0).max(max);

/** One food as Claude sends it: the amount eaten and its nutrition for that amount. */
export const FoodItemInput = z.object({
  label: z.string().trim().min(1).max(MAX_NAME_CHARS).describe('Short plain name, e.g. "Lamb Barnsley chop, Kudu" or "Peroni, 1 pint"'),
  serving: z.string().trim().max(MAX_SERVING_CHARS).optional().describe('The amount as eaten, e.g. "1 pint (568 ml)" or "250 g raw"'),
  grams: grams(MAX_ITEM_GRAMS).optional().describe("Weight eaten in grams (ml for drinks), when known"),
  kcal: grams(MAX_ITEM_KCAL),
  proteinG: grams(MAX_ITEM_MACRO_G),
  carbsG: grams(MAX_ITEM_MACRO_G),
  fatG: grams(MAX_ITEM_MACRO_G),
  fibreG: grams(MAX_ITEM_FIBRE_G).optional(),
  sugarG: grams(MAX_ITEM_MACRO_G).optional(),
  satFatG: grams(MAX_ITEM_MACRO_G).optional(),
  sodiumMg: grams(MAX_ITEM_SODIUM_MG).optional(),
  alcoholG: grams(MAX_ITEM_MACRO_G).optional().describe("Grams of ethanol: a pint of 5% beer is about 22 g"),
  confidence: z.enum(["high", "medium", "low"]).optional().describe("high for a label or published figure, medium for a typical portion, low when the amount was a guess"),
});

export type FoodItem = z.infer<typeof FoodItemInput>;

export const LogFoodInput = z.object({
  date: z.string().refine(isLocalDate, "YYYY-MM-DD").describe("The person's local date the food was eaten, YYYY-MM-DD"),
  time: z.string().regex(HHMM).optional().describe("Local time eaten, HH:MM, when known"),
  items: z.array(FoodItemInput).min(1).max(MAX_ITEMS),
});

export type LogFood = z.infer<typeof LogFoodInput>;

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * The entries for a checked request. Each gets a fresh id from `newId`,
 * `source` "manual" and `method` "ai_text" (described in words, as
 * Describe's entries are), and the calories kept while a slipped macro is
 * solved from them.
 */
export function foodEntriesFrom(input: LogFood, opts: { nowIso: string; newId: () => string }): FoodEntry[] {
  return input.items.map((item) => {
    const m = reconcileEnergy({ kcal: item.kcal, proteinG: item.proteinG, carbsG: item.carbsG, fatG: item.fatG });
    const entry: FoodEntry = {
      id: opts.newId(),
      date: input.date as LocalDate,
      loggedAt: opts.nowIso,
      source: "manual",
      schemaVersion: 1,
      label: item.label,
      kcal: Math.round(m.kcal),
      proteinG: round1(m.proteinG),
      carbsG: round1(m.carbsG),
      fatG: round1(m.fatG),
      method: "ai_text",
      confidence: item.confidence ?? "medium",
      ...(input.time ? { time: input.time } : {}),
      ...(item.serving ? { serving: item.serving } : {}),
      ...(item.grams != null ? { grams: Math.round(item.grams) } : {}),
      ...(item.fibreG != null ? { fibreG: round1(item.fibreG) } : {}),
      ...(item.sugarG != null ? { sugarG: round1(item.sugarG) } : {}),
      ...(item.satFatG != null ? { satFatG: round1(item.satFatG) } : {}),
      ...(item.sodiumMg != null ? { sodiumMg: Math.round(item.sodiumMg) } : {}),
      ...(item.alcoholG != null && item.alcoholG > 0 ? { alcoholG: round1(item.alcoholG) } : {}),
    };
    return entry;
  });
}

/** Sync rows that add the entries to the account. */
export function addRows(entries: readonly FoodEntry[], nowIso: string): SyncRow[] {
  return entries.map((e) => ({ k: KEYS.foodEntries, id: e.id, data: e, deleted: false, updated_at: nowIso }));
}

/** The sync row that removes one entry; the phone drops it on its next sync. */
export function deleteRow(id: string, nowIso: string): SyncRow {
  return { k: KEYS.foodEntries, id, data: null, deleted: true, updated_at: nowIso };
}
