// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { accountData, KEYS } from "@/lib/connector/account";
import {
  dayWrite,
  deleteWrite,
  exerciseFor,
  foodEditWrite,
  sleepWrite,
  waistWrite,
  weighInWrite,
  workoutWrite,
  zonedIso,
  type WriteCtx,
} from "@/lib/connector/writes";
import { applyRows, diffKey, type SyncRow } from "@/lib/sync/core";
import { parseWorkoutHistory, type StoredWorkout } from "@/lib/trainingAnalysis";
import { saveWeighIn, setDayOverride, setDayStatus } from "@/lib/physique/io/bodyData";
import { dayFlagsStore, weighInsRepo } from "@/lib/physique/io/repos";
import type { FoodEntry, WeighIn } from "@/lib/physique/types";

/**
 * What Claude writes through the connector (C1): the records the phone's
 * own writers make, and rows the phone takes on its next sync without
 * disturbing anything else it holds.
 */

const NOW = "2026-12-24T10:00:00.000Z";
let n = 0;
const ctx = (tz = "Europe/London"): WriteCtx => ({ nowIso: NOW, newId: () => `new-${++n}`, tz });

const meta = (id: string, date: string, source: "manual" | "healthkit" = "manual") => ({ id, date, loggedAt: "2026-12-20T08:00:00.000Z", source, schemaVersion: 1 as const });

const values = (m: Record<string, unknown>) => new Map(Object.entries(m).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));

const SQUAT_DAY: StoredWorkout = {
  completedAt: "2026-12-20T18:30:00.000Z",
  startedAt: "2026-12-20T17:30:00.000Z",
  name: "Legs",
  durationSec: 3600,
  exercises: [{ exerciseId: "barbell_squat", name: "Barbell Squat", sets: [{ weight: "120", reps: "5" }] }, { name: "Incline DB Press", sets: [{ weight: "40", reps: "7" }] }],
};

/** The phone's copy of one key after it pulls `rows`, from a device that had synced `raw` and changed nothing since. */
function phoneAfter(k: string, raw: string | null, rows: SyncRow[]): string | null {
  const shadow = diffKey(k, raw, undefined, "2026-12-23T00:00:00.000Z").next;
  return applyRows(raw, rows, shadow).raw;
}

beforeEach(() => {
  n = 0;
});

describe("weigh-ins", () => {
  it("adds a manual weigh-in, and a second the same day replaces it keeping its id and time", () => {
    const first = weighInWrite(accountData(values({})), { date: "2026-12-24", weight: 78.6, time: "07:10" }, ctx());
    expect(first.ok && first.value).toMatchObject({ replaced: false, record: { id: "new-1", date: "2026-12-24", kg: 78.6, time: "07:10", source: "manual", schemaVersion: 1, loggedAt: NOW } });
    if (!first.ok) return;
    expect(first.rows).toEqual([{ k: KEYS.weighIns, id: "new-1", data: first.value.record, deleted: false, updated_at: NOW }]);
    const d = accountData(values({ [KEYS.weighIns]: [first.value.record] }));
    const again = weighInWrite(d, { date: "2026-12-24", weight: 78.4 }, ctx());
    expect(again.ok && again.value).toMatchObject({ replaced: true, record: { id: "new-1", kg: 78.4, time: "07:10" } });
  });

  it("leaves an Apple Health weigh-in alone and converts pounds", () => {
    const health: WeighIn = { ...meta("hk-w-2026-12-24", "2026-12-24", "healthkit"), kg: 79 };
    const r = weighInWrite(accountData(values({ [KEYS.weighIns]: [health] })), { date: "2026-12-24", weight: 173.3, unit: "lb" }, ctx());
    expect(r.ok && r.value).toMatchObject({ replaced: false, record: { id: "new-1", kg: 78.61 } });
  });

  it("refuses a number that can't be a body weight", () => {
    const r = weighInWrite(accountData(values({})), { date: "2026-12-24", weight: 786 }, ctx());
    expect(r.ok).toBe(false);
  });

  it("makes the record the phone's own Log weight makes", async () => {
    await weighInsRepo.clear();
    await saveWeighIn("2026-12-01", 80.2, NOW);
    const phone = weighInsRepo.snapshot()[0];
    const ours = weighInWrite(accountData(values({})), { date: "2026-12-01", weight: 80.2 }, ctx());
    expect(ours.ok && { ...ours.value.record, id: phone.id }).toEqual(phone);
  });
});

describe("sleep and waist", () => {
  it("works out time in bed across midnight and replaces the same morning's manual night", () => {
    const r = sleepWrite(accountData(values({})), { date: "2026-12-24", asleepHours: 7.25, bedtime: "23:20", wakeTime: "07:05", quality: 4 }, ctx());
    expect(r.ok && r.value.record).toMatchObject({ id: "new-1", date: "2026-12-24", asleepMin: 435, inBedMin: 465, bedtime: "23:20", wakeTime: "07:05", quality: 4, source: "manual" });
    if (!r.ok) return;
    const again = sleepWrite(accountData(values({ [KEYS.sleepNights]: [r.value.record] })), { date: "2026-12-24", asleepHours: 6.5 }, ctx());
    expect(again.ok && again.value).toMatchObject({ replaced: true, record: { id: "new-1", asleepMin: 390, bedtime: "23:20" } });
  });

  it("refuses more sleep than time in bed", () => {
    expect(sleepWrite(accountData(values({})), { date: "2026-12-24", asleepHours: 9, bedtime: "23:00", wakeTime: "06:00" }, ctx()).ok).toBe(false);
  });

  it("keeps one waist reading a day", () => {
    const old = { ...meta("w1", "2026-12-24"), cm: 84 };
    const r = waistWrite(accountData(values({ [KEYS.waist]: [old] })), { date: "2026-12-24", cm: 83.46 }, ctx());
    expect(r.ok && r.value).toMatchObject({ replaced: true, record: { id: "w1", cm: 83.5, loggedAt: NOW } });
    expect(waistWrite(accountData(values({})), { date: "2026-12-24", cm: 12 }, ctx()).ok).toBe(false);
  });
});

describe("editing food", () => {
  const MINCE: FoodEntry = { ...meta("f1", "2026-12-20"), label: "Beef mince", kcal: 565, proteinG: 42.8, carbsG: 0, fatG: 43.8, method: "ai_text", serving: "250 g raw", grams: 250 };

  it("changes only what it's given", () => {
    const r = foodEditWrite(accountData(values({ [KEYS.foodEntries]: [MINCE] })), { id: "f1", label: "Beef mince, 5% fat", serving: "250 g raw" }, ctx());
    expect(r.ok && r.value.record).toEqual({ ...MINCE, label: "Beef mince, 5% fat" });
  });

  it("fits calories and macros together when they change, keeping the calories", () => {
    const r = foodEditWrite(accountData(values({ [KEYS.foodEntries]: [MINCE] })), { id: "f1", kcal: 340, proteinG: 53.5, fatG: 12.5 }, ctx());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const e = r.value.record;
    expect(e.kcal).toBe(340);
    expect(Math.abs(e.proteinG * 4 + e.carbsG * 4 + e.fatG * 9 - 340)).toBeLessThan(340 * 0.05);
    expect(r.value.before.kcal).toBe(565);
  });

  it("refuses an id it doesn't have", () => {
    expect(foodEditWrite(accountData(values({})), { id: "nope", kcal: 100 }, ctx()).ok).toBe(false);
  });
});

describe("a day's settings", () => {
  it("rewrites the day settings whole, touching only the one day", () => {
    const flags = { "2026-12-19": { date: "2026-12-19", status: "fasting" }, "2026-12-20": { date: "2026-12-20", kcalOverride: 2400 } };
    const r = dayWrite(accountData(values({ [KEYS.dayFlags]: flags })), { date: "2026-12-20", status: "partial", note: "Christmas party" }, ctx());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ k: KEYS.dayFlags, id: "", deleted: false });
    expect(JSON.parse(r.rows[0].data as string)).toEqual({ ...flags, "2026-12-20": { date: "2026-12-20", kcalOverride: 2400, status: "partial", note: "Christmas party" } });
  });

  it("refuses a call that changes nothing", () => {
    expect(dayWrite(accountData(values({})), { date: "2026-12-20" }, ctx()).ok).toBe(false);
  });

  it("matches the phone's Edit Day for complete, partial and a calorie total", async () => {
    for (const [status, kcal] of [["complete", 2300], ["partial", null], ["fasting", 0]] as const) {
      await dayFlagsStore.clear();
      await setDayStatus("2026-12-20", status === "complete" ? null : status);
      await setDayOverride("2026-12-20", kcal);
      const phone = await dayFlagsStore.get("2026-12-20");
      const ours = dayWrite(accountData(values({})), { date: "2026-12-20", status, kcalOverride: kcal }, ctx());
      expect(ours.ok && ours.value.record).toEqual(phone);
    }
  });

  it("reaches a phone that changed nothing since its last sync", () => {
    const raw = JSON.stringify({ "2026-12-19": { date: "2026-12-19", status: "fasting" } });
    const r = dayWrite(accountData(values({ [KEYS.dayFlags]: raw })), { date: "2026-12-20", status: "partial" }, ctx());
    if (!r.ok) throw new Error(r.error);
    expect(JSON.parse(phoneAfter(KEYS.dayFlags, raw, r.rows) ?? "{}")["2026-12-20"]).toEqual({ date: "2026-12-20", status: "partial" });
  });
});

describe("workouts", () => {
  const log = JSON.stringify([SQUAT_DAY]);
  const d = (unit = "kg") => accountData(values({ [KEYS.workouts]: log, [KEYS.weightUnit]: unit }));

  it("adds a session to the end of the log, leaving the rest exactly as stored", () => {
    const r = workoutWrite(d(), log, { date: "2026-12-23", start: "18:00", durationMin: 70, name: "Push", exercises: [{ name: "incline db press", sets: [{ weight: 40, reps: 8, rir: 2 }, { weight: 20, reps: 10, type: "warmup" }] }] }, ctx());
    if (!r.ok) throw new Error(r.error);
    const stored = JSON.parse(r.rows[0].data as string) as StoredWorkout[];
    expect(r.rows[0]).toMatchObject({ k: KEYS.workouts, id: "", deleted: false });
    expect(stored[0]).toEqual(SQUAT_DAY);
    expect(stored[1]).toEqual({
      completedAt: "2026-12-23T19:10:00.000Z",
      startedAt: "2026-12-23T18:00:00.000Z",
      name: "Push",
      durationSec: 4200,
      exercises: [{ name: "Incline DB Press", sets: [{ weight: "40", reps: "8", rir: 2 }, { weight: "20", reps: "10", type: "warmup" }] }],
    });
  });

  it("names a lift as the person logs it, else as the library does, else as given", () => {
    expect(exerciseFor("barbell squat", [SQUAT_DAY])).toEqual({ name: "Barbell Squat", exerciseId: "barbell_squat" });
    expect(exerciseFor("Incline-DB-Press", [SQUAT_DAY])).toEqual({ name: "Incline DB Press" });
    expect(exerciseFor("bench press", [SQUAT_DAY])).toEqual({ name: "Barbell Bench Press", exerciseId: "barbell_bench_press" });
    expect(exerciseFor("Landmine thing", [SQUAT_DAY])).toEqual({ name: "Landmine thing" });
  });

  it("stores loads in the person's unit and keeps bodyweight sets blank", () => {
    const r = workoutWrite(d("lb"), log, { date: "2026-12-23", unit: "kg", exercises: [{ name: "Pull-up", sets: [{ reps: 8 }] }, { name: "Barbell Squat", sets: [{ weight: 100, reps: 5 }] }] }, ctx());
    if (!r.ok) throw new Error(r.error);
    const added = (JSON.parse(r.rows[0].data as string) as StoredWorkout[])[1];
    expect(added.exercises.map((e) => e.sets[0].weight)).toEqual(["", "220.5"]);
    expect(r.value.unit).toBe("lb");
  });

  it("files a session with no start at noon local and gives it a unique id", () => {
    const first = workoutWrite(d(), log, { date: "2026-07-01", exercises: [{ name: "Squat", sets: [{ weight: 100, reps: 5 }] }] }, ctx());
    if (!first.ok) throw new Error(first.error);
    expect(first.value.record.completedAt).toBe("2026-07-01T11:00:00.000Z");
    expect(first.value.record.startedAt).toBeUndefined();
    const raw = first.rows[0].data as string;
    const second = workoutWrite(accountData(values({ [KEYS.workouts]: raw })), raw, { date: "2026-07-01", exercises: [{ name: "Squat", sets: [{ weight: 100, reps: 5 }] }] }, ctx());
    expect(second.ok && second.value.record.completedAt).toBe("2026-07-01T11:00:01.000Z");
  });

  it("refuses a load past any lift, and writes nothing over a log it can't read", () => {
    expect(workoutWrite(d(), log, { date: "2026-12-23", exercises: [{ name: "Squat", sets: [{ weight: 1400, reps: 1 }] }] }, ctx()).ok).toBe(false);
    expect(workoutWrite(d(), "{broken", { date: "2026-12-23", exercises: [{ name: "Squat", sets: [{ weight: 100, reps: 1 }] }] }, ctx()).ok).toBe(false);
  });

  it("reaches the phone, which reads it as the same lift it already logs", () => {
    const r = workoutWrite(d(), log, { date: "2026-12-23", start: "18:00", exercises: [{ name: "squat", sets: [{ weight: 125, reps: 5 }] }] }, ctx());
    if (!r.ok) throw new Error(r.error);
    const { workouts } = parseWorkoutHistory(phoneAfter(KEYS.workouts, log, r.rows));
    expect(workouts).toHaveLength(2);
    expect(workouts[1].exercises[0]).toEqual({ exerciseId: "barbell_squat", name: "Barbell Squat", sets: [{ weight: "125", reps: "5" }] });
  });

  it("is dropped, never the phone's own, when the phone has an unsynced change", () => {
    const r = workoutWrite(d(), log, { date: "2026-12-23", exercises: [{ name: "Squat", sets: [{ weight: 125, reps: 5 }] }] }, ctx());
    if (!r.ok) throw new Error(r.error);
    const shadow = diffKey(KEYS.workouts, log, undefined, "2026-12-23T00:00:00.000Z").next;
    const phoneMeanwhile = JSON.stringify([SQUAT_DAY, { ...SQUAT_DAY, completedAt: "2026-12-24T09:00:00.000Z" }]);
    expect(applyRows(phoneMeanwhile, r.rows, shadow).raw).toBe(phoneMeanwhile);
  });
});

describe("deleting", () => {
  const health: WeighIn = { ...meta("hk-w-2026-12-24", "2026-12-24", "healthkit"), kg: 79 };
  const typed: WeighIn = { ...meta("m1", "2026-12-23"), kg: 79.4 };

  it("removes a record by id with a deleted row", () => {
    const r = deleteWrite(accountData(values({ [KEYS.weighIns]: [health, typed] })), undefined, { kind: "weigh_in", id: "m1" }, ctx());
    expect(r.ok && r.rows).toEqual([{ k: KEYS.weighIns, id: "m1", data: null, deleted: true, updated_at: NOW }]);
    expect(r.ok && r.value).toEqual({ kind: "weigh_in", date: "2026-12-23", what: "79.4 kg" });
  });

  it("refuses Apple Health entries and unknown ids", () => {
    expect(deleteWrite(accountData(values({ [KEYS.weighIns]: [health] })), undefined, { kind: "weigh_in", id: health.id }, ctx()).ok).toBe(false);
    expect(deleteWrite(accountData(values({})), undefined, { kind: "food", id: "nope" }, ctx()).ok).toBe(false);
  });

  it("takes one workout out of the log by its id", () => {
    const other = { ...SQUAT_DAY, completedAt: "2026-12-22T18:00:00.000Z", startedAt: undefined, name: "Upper" };
    const raw = JSON.stringify([SQUAT_DAY, other]);
    const r = deleteWrite(accountData(values({ [KEYS.workouts]: raw })), raw, { kind: "workout", id: SQUAT_DAY.completedAt }, ctx());
    if (!r.ok) throw new Error(r.error);
    expect(JSON.parse(r.rows[0].data as string)).toEqual([JSON.parse(JSON.stringify(other))]);
    expect(r.value).toEqual({ kind: "workout", date: "2026-12-20", what: "Legs, 2 exercises" });
  });
});

describe("local time to an instant", () => {
  it("handles summer and winter time", () => {
    expect(zonedIso("2026-07-01", "18:00", "Europe/London")).toBe("2026-07-01T17:00:00.000Z");
    expect(zonedIso("2026-12-01", "18:00", "Europe/London")).toBe("2026-12-01T18:00:00.000Z");
    expect(zonedIso("2026-12-01", "18:00", "America/New_York")).toBe("2026-12-01T23:00:00.000Z");
    expect(zonedIso("2026-12-01", "18:00", "Not/AZone")).toBeNull();
  });
});
