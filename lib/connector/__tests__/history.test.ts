// @vitest-environment node
import { describe, expect, it } from "vitest";
import { exampleScenario } from "@/lib/physique/exampleData";
import { progressTimeline } from "@/lib/physique/progressTimeline";
import { KEYS, readAccount } from "@/lib/connector/account";
import { historyView, timelineInputs } from "@/lib/connector/history";
import { addDays, type Now } from "@/lib/dates";

/**
 * The long view (C1): `get_history` hands Claude and the laptop dashboard
 * the same timeline Progress draws, so its weeks must be Progress's weeks,
 * and its days must line up with them.
 */

const NOW: Now = { today: "2026-10-22", tz: "UTC" };

function storedValues(): Map<string, string> {
  const sc = exampleScenario(NOW.today);
  const v = new Map<string, string>();
  v.set(KEYS.weighIns, JSON.stringify(sc.weighIns));
  v.set(KEYS.foodEntries, JSON.stringify(sc.foodEntries));
  v.set(KEYS.sleepNights, JSON.stringify(sc.sleepNights));
  v.set(KEYS.dayFlags, JSON.stringify(sc.dayFlags));
  if (sc.goal) v.set(KEYS.goal, JSON.stringify(sc.goal));
  if (sc.program) v.set(KEYS.program, JSON.stringify(sc.program));
  v.set(KEYS.profile, JSON.stringify(sc.profile));
  v.set(KEYS.workouts, JSON.stringify(sc.workouts));
  v.set(KEYS.weightUnit, "kg");
  return v;
}

describe("historyView", () => {
  const read = readAccount(storedValues(), NOW);

  it("carries Progress's weeks for the range, rounded", () => {
    const h = historyView(read, NOW, null, "3M");
    const t = progressTimeline(timelineInputs(read), "3M", NOW);
    expect(h.range).toBe("3M");
    expect(h.from).toBe(t.from);
    expect(h.weeks).toHaveLength(t.weeks.length);
    const last = t.weeks.at(-1)!;
    expect(h.weeks.at(-1)!.averageKg).toBe(last.trendKg == null ? null : Math.round(last.trendKg * 10) / 10);
    expect(h.weeks.at(-1)!.hardSets).toBe(last.hardSets);
    expect(h.lifts.map((l) => l.name)).toEqual(t.lifts);
  });

  it("has one row per day from the range's first day to today, with food through yesterday", () => {
    const h = historyView(read, NOW, null, "1M");
    expect(h.days[0].date).toBe(h.from);
    expect(h.days.at(-1)!.date).toBe(NOW.today);
    expect(h.days.at(-1)!.food).toBeNull();
    expect(h.days.at(-1)!.kcal).toBeNull();
    const yesterday = h.days.find((d) => d.date === addDays(NOW.today, -1))!;
    expect(yesterday.food).not.toBeNull();
    expect(h.days.some((d) => d.averageKg != null && d.weightKg != null)).toBe(true);
    expect(h.days.some((d) => d.maintenanceKcal != null)).toBe(true);
  });

  it("opens on the range Progress opens on when none is given", () => {
    expect(["3M", "All"]).toContain(historyView(read, NOW, "2026-10-22T08:00:00.000Z", undefined).range);
  });

  it("calls the smoothed line the average, never the trend", () => {
    const text = JSON.stringify(historyView(read, NOW, null, "1M"));
    expect(text).not.toMatch(/trend/i);
  });
});
