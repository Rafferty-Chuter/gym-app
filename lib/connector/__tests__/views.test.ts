// @vitest-environment node
import { describe, expect, it } from "vitest";
import { accountData, KEYS, readAccount } from "@/lib/connector/account";
import { dayView, daysView, MAX_DAYS, setLine, summaryView, workoutsView } from "@/lib/connector/views";
import { exampleScenario } from "@/lib/physique/exampleData";
import type { Now } from "@/lib/dates";
import type { FoodEntry } from "@/lib/physique/types";
import type { StoredWorkout } from "@/lib/trainingAnalysis";

const NOW: Now = { today: "2026-10-22", tz: "Europe/London" };

function food(id: string, over: Partial<FoodEntry> = {}): FoodEntry {
  return { id, date: "2026-10-21", loggedAt: "2026-10-21T12:00:00.000Z", source: "manual", schemaVersion: 1, label: id, kcal: 500, proteinG: 30, carbsG: 50, fatG: 20, method: "quick", ...over };
}

const SESSION: StoredWorkout = {
  completedAt: "2026-10-21T18:10:00.000Z",
  startedAt: "2026-10-21T17:00:00.000Z",
  name: "Upper",
  durationSec: 4200,
  exercises: [{ name: "Bench Press", sets: [{ weight: "60", reps: "8", type: "warmup" }, { weight: "100", reps: "5", rir: 2 }] }],
};

function values(entries: FoodEntry[], workouts: StoredWorkout[] = []): Map<string, string> {
  return new Map([
    [KEYS.foodEntries, JSON.stringify(entries)],
    [KEYS.workouts, JSON.stringify(workouts)],
    [KEYS.weighIns, JSON.stringify([{ id: "w", date: "2026-10-21", loggedAt: "2026-10-21T07:00:00.000Z", source: "manual", schemaVersion: 1, kg: 84.36, time: "07:02" }])],
    [KEYS.dayFlags, JSON.stringify({ "2026-10-21": { date: "2026-10-21", status: "partial" } })],
  ]);
}

describe("setLine", () => {
  it("writes weight × reps in the workout unit, marking warm-ups and RIR", () => {
    expect(setLine({ weight: "100", reps: "5", rir: 2 }, "kg")).toBe("100 kg × 5 RIR 2");
    expect(setLine({ weight: "135", reps: "8", type: "warmup" }, "lb")).toBe("135 lb × 8 (warm-up)");
    expect(setLine({ weight: "", reps: "12" }, "kg")).toBe("12 reps");
  });
});

describe("dayView", () => {
  it("totals the day's food in time order and keeps unknown fibre as null", () => {
    const d = accountData(values([food("dinner", { time: "19:30", alcoholG: 22.9 }), food("lunch", { time: "12:15", fibreG: 6 })]));
    const day = dayView(d, "2026-10-21", NOW.tz);
    expect(day.food.entries.map((e) => e.label)).toEqual(["lunch", "dinner"]);
    expect(day.food.totals).toEqual({ kcal: 1000, proteinG: 60, carbsG: 100, fatG: 40, fibreG: 6, alcoholG: 22.9 });
    expect(day.food.status).toBe("partial");
    expect(day.weighIn).toEqual({ id: "w", kg: 84.4, time: "07:02", source: "manual" });
  });

  it("puts a workout on the local day it started, with its sets", () => {
    const d = accountData(values([], [SESSION]));
    const [w] = dayView(d, "2026-10-21", NOW.tz).workouts;
    expect(w).toEqual({ id: "2026-10-21T18:10:00.000Z", date: "2026-10-21", start: "18:00", name: "Upper", durationMin: 70, exercises: [{ name: "Bench Press", sets: ["60 kg × 8 (warm-up)", "100 kg × 5 RIR 2"] }] });
  });
});

describe("daysView and workoutsView", () => {
  it(`returns at most ${MAX_DAYS} days, the latest ones`, () => {
    const days = daysView(accountData(values([])), "2026-01-01", "2026-10-21", NOW.tz);
    expect(days).toHaveLength(MAX_DAYS);
    expect(days.at(-1)?.date).toBe("2026-10-21");
    expect(daysView(accountData(values([])), "2026-10-22", "2026-10-21", NOW.tz)).toEqual([]);
  });

  it("lists workouts newest first within the dates", () => {
    const older = { ...SESSION, name: "Lower", startedAt: "2026-10-19T17:00:00.000Z", completedAt: "2026-10-19T18:00:00.000Z" };
    const d = accountData(values([], [older, SESSION]));
    expect(workoutsView(d, NOW.tz, {}).map((w) => w.name)).toEqual(["Upper", "Lower"]);
    expect(workoutsView(d, NOW.tz, { to: "2026-10-20" }).map((w) => w.name)).toEqual(["Lower"]);
    expect(workoutsView(d, NOW.tz, { limit: 1 })).toHaveLength(1);
  });
});

describe("summaryView", () => {
  it("leads with the latest weigh-in, calls the smoothed line the average and gives the rate in kg", () => {
    const sc = exampleScenario(NOW.today);
    const v = new Map<string, string>([
      [KEYS.weighIns, JSON.stringify(sc.weighIns)],
      [KEYS.foodEntries, JSON.stringify(sc.foodEntries)],
      [KEYS.sleepNights, JSON.stringify(sc.sleepNights)],
      [KEYS.profile, JSON.stringify(sc.profile)],
      [KEYS.workouts, JSON.stringify(sc.workouts)],
      ...(sc.goal ? ([[KEYS.goal, JSON.stringify(sc.goal)]] as [string, string][]) : []),
      ...(sc.program ? ([[KEYS.program, JSON.stringify(sc.program)]] as [string, string][]) : []),
    ]);
    const read = readAccount(v, NOW);
    const s = summaryView(read, NOW, "2026-10-22T08:00:00.000Z");
    expect(s.weight.latestKg).toBe(Math.round(sc.weighIns.at(-1)!.kg * 10) / 10);
    expect(s.weight.averageKg).toBe(Math.round(read.analysis.weight.trendKg! * 10) / 10);
    expect(Object.keys(s.weight)).not.toContain("trendKg");
    if (read.analysis.weight.ratePctPerWeek != null) {
      expect(s.weight.ratePerWeekKg).toBe(Math.round(((read.analysis.weight.ratePctPerWeek / 100) * read.analysis.weight.trendKg!) * 10) / 10);
    }
    expect(s.lastDays).toHaveLength(7);
    expect(s.lastDays.at(-1)?.date).toBe(NOW.today);
    expect(s.dataSyncedAt).toBe("2026-10-22T08:00:00.000Z");
    expect(s.spotted.length).toBeGreaterThan(0);
  });
});
