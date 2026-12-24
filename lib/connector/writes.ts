/**
 * What Claude can change through the connector beyond adding food (C1):
 * weigh-ins, sleep, waist, food edits, a day's status, workouts, and
 * deleting any of them. Each writer takes the account as it stands and
 * returns the app's own records and the sync rows that carry them, made
 * the way the phone's writers make them (lib/physique/io/bodyData.ts,
 * lib/workout-store.tsx), so the phone takes them on its next sync like a
 * change from another device. Pure: data, input and `ctx` in, rows out.
 *
 * Weigh-ins, sleep, waist and food are records synced one by one, so a
 * change here never touches anything else. Day settings and the workout
 * log sync whole: the writer rewrites the stored value with one change
 * made, and if the phone holds an unsynced change to the same value, the
 * phone's copy wins (lib/sync/core.ts) and this change is dropped; the
 * phone's own data is never lost.
 */

import { z } from "zod";
import { isLocalDate, type LocalDate } from "@/lib/dates";
import { localStamp } from "@/lib/health/native";
import { displayToKg, kgToDisplay, type WeightUnit } from "@/lib/units";
import { getExerciseByName } from "@/lib/exerciseLibrary";
import { reconcileEnergy } from "@/lib/food/describe";
import { FoodItemInput } from "@/lib/connector/food";
import { KEYS, type AccountData } from "@/lib/connector/account";
import type { SyncRow } from "@/lib/sync/core";
import type { StoredWorkout } from "@/lib/trainingAnalysis";
import type { DayFlags, FoodEntry, SleepNight, WaistEntry, WeighIn } from "@/lib/physique/types";

// ── Limits ──

/** Body weight Claude may log, kg. OURS: covers adult lifters, and stops a pound figure sent as kg past the top. */
export const MIN_WEIGH_IN_KG = 25;
export const MAX_WEIGH_IN_KG = 350;
/** Waist, cm. OURS: adult range. */
export const MIN_WAIST_CM = 40;
export const MAX_WAIST_CM = 200;
/** Sleep in one night, hours. OURS: anything longer is a mistake, not a night. */
export const MAX_SLEEP_H = 16;
/** One workout's size. OURS: well past a long session, short of a runaway list. */
export const MAX_EXERCISES = 30;
export const MAX_SETS = 30;
/** One set's load in kg and its reps. OURS: past any lift a natural lifter moves. */
export const MAX_SET_KG = 600;
export const MAX_REPS = 200;
/** A session's length, minutes. OURS: matches the app's 6-hour cap (lib/workoutTime.ts). */
export const MAX_WORKOUT_MIN = 360;
/** A day's note, characters. OURS. */
export const MAX_NOTE_CHARS = 280;
/** When a workout's start isn't known it is filed at noon, so it lands on the right day in any zone. OURS. */
export const UNKNOWN_START = "12:00";

// ── Shared ──

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const date = () => z.string().refine(isLocalDate, "YYYY-MM-DD");
const clock = () => z.string().regex(HHMM, "HH:MM");
const unit = () => z.enum(["kg", "lb"]);
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** What every writer needs: the time now, fresh ids and the person's time zone. */
export type WriteCtx = { nowIso: string; newId: () => string; tz: string };

/** A writer's outcome: the rows to push and what to tell Claude, or why nothing can be written. */
export type WriteResult<T> = { ok: true; rows: SyncRow[]; value: T } | { ok: false; error: string };

const put = (k: string, record: { id: string }, nowIso: string): SyncRow => ({ k, id: record.id, data: record, deleted: false, updated_at: nowIso });
const whole = (k: string, raw: string, nowIso: string): SyncRow => ({ k, id: "", data: raw, deleted: false, updated_at: nowIso });
const gone = (k: string, id: string, nowIso: string): SyncRow => ({ k, id, data: null, deleted: true, updated_at: nowIso });

function stamp(day: LocalDate, ctx: WriteCtx) {
  return { id: ctx.newId(), date: day, loggedAt: ctx.nowIso, source: "manual" as const, schemaVersion: 1 as const };
}

/**
 * The instant a local date and clock mean in `tz`, as ISO; null when the
 * zone is unknown. Two passes settle any offset, clock changes included.
 */
export function zonedIso(day: LocalDate, hhmm: string, tz: string): string | null {
  const [y, m, d] = day.split("-").map(Number);
  const [h, mi] = hhmm.split(":").map(Number);
  const target = Date.UTC(y, m - 1, d, h, mi);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const at = localStamp(new Date(guess).toISOString(), tz);
    if (!at) return null;
    const [ay, am, ad] = at.day.split("-").map(Number);
    const [ah, ami] = at.clock.split(":").map(Number);
    const diff = target - Date.UTC(ay, am - 1, ad, ah, ami);
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess).toISOString();
}

// ── Weigh-in ──

export const LogWeightInput = z.object({
  date: date().describe("The local date of the weigh-in, YYYY-MM-DD"),
  weight: z.number().positive().describe("The scale reading"),
  unit: unit().optional().describe("kg (default) or lb"),
  time: clock().optional().describe("Local time the scale was read, HH:MM, when known"),
  bodyFatPct: z.number().min(2).max(70).optional().describe("Body-fat % the scale showed, when it gave one"),
});

/**
 * One manual weigh-in per day, as the phone keeps them (`saveWeighIn`): a
 * second one the same day replaces the first and keeps its id and time.
 * Weigh-ins from Apple Health are left as they are.
 */
export function weighInWrite(d: AccountData, input: z.infer<typeof LogWeightInput>, ctx: WriteCtx): WriteResult<{ record: WeighIn; replaced: boolean }> {
  const kg = round2(displayToKg(input.weight, input.unit ?? "kg"));
  if (kg < MIN_WEIGH_IN_KG || kg > MAX_WEIGH_IN_KG) return { ok: false, error: `A weigh-in must be between ${MIN_WEIGH_IN_KG} and ${MAX_WEIGH_IN_KG} kg. Check the number and the unit.` };
  const day = input.date as LocalDate;
  const existing = d.weighIns.find((w) => w.date === day && w.source === "manual");
  const base: WeighIn = existing ? { ...existing, kg, loggedAt: ctx.nowIso } : { ...stamp(day, ctx), kg };
  const time = input.time ?? existing?.time;
  const record: WeighIn = { ...base, ...(time ? { time } : {}), ...(input.bodyFatPct != null ? { bodyFatPct: round1(input.bodyFatPct) } : {}) };
  return { ok: true, rows: [put(KEYS.weighIns, record, ctx.nowIso)], value: { record, replaced: !!existing } };
}

// ── Sleep ──

export const LogSleepInput = z.object({
  date: date().describe("The morning the person woke up, YYYY-MM-DD"),
  asleepHours: z.number().min(0).max(MAX_SLEEP_H).describe("Hours actually asleep, e.g. 7.5"),
  bedtime: clock().optional().describe("Local time they went to bed, HH:MM"),
  wakeTime: clock().optional().describe("Local time they got up, HH:MM"),
  quality: z.number().int().min(1).max(5).optional().describe("How it felt, 1 (awful) to 5 (great), when they say"),
});

/** Minutes from one HH:MM to the next, across midnight when the second is earlier. */
function minutesBetween(from: string, to: string): number {
  const [fh, fm] = from.split(":").map(Number);
  const [th, tm] = to.split(":").map(Number);
  const diff = th * 60 + tm - (fh * 60 + fm);
  return diff <= 0 ? diff + 24 * 60 : diff;
}

/** One manual night per wake date, as the phone keeps them (`saveSleepNight`); a second replaces the first. */
export function sleepWrite(d: AccountData, input: z.infer<typeof LogSleepInput>, ctx: WriteCtx): WriteResult<{ record: SleepNight; replaced: boolean }> {
  const day = input.date as LocalDate;
  const asleepMin = Math.round(input.asleepHours * 60);
  const inBedMin = input.bedtime && input.wakeTime ? minutesBetween(input.bedtime, input.wakeTime) : undefined;
  if (inBedMin != null && asleepMin > inBedMin) return { ok: false, error: "Time asleep is longer than the time between bedtime and getting up. Check the times." };
  const existing = d.sleepNights.find((n) => n.date === day && n.source === "manual");
  const fields = {
    asleepMin,
    ...(input.bedtime ? { bedtime: input.bedtime } : {}),
    ...(input.wakeTime ? { wakeTime: input.wakeTime } : {}),
    ...(inBedMin != null ? { inBedMin } : {}),
    ...(input.quality != null ? { quality: input.quality } : {}),
  };
  const record: SleepNight = existing ? { ...existing, ...fields, loggedAt: ctx.nowIso } : { ...stamp(day, ctx), ...fields };
  return { ok: true, rows: [put(KEYS.sleepNights, record, ctx.nowIso)], value: { record, replaced: !!existing } };
}

// ── Waist ──

export const LogWaistInput = z.object({
  date: date().describe("The local date measured, YYYY-MM-DD"),
  cm: z.number().describe("Waist in cm, at the navel"),
});

/** One waist reading per day, as the phone keeps them (`saveWaist`). */
export function waistWrite(d: AccountData, input: z.infer<typeof LogWaistInput>, ctx: WriteCtx): WriteResult<{ record: WaistEntry; replaced: boolean }> {
  const cm = round1(input.cm);
  if (cm < MIN_WAIST_CM || cm > MAX_WAIST_CM) return { ok: false, error: `A waist reading must be between ${MIN_WAIST_CM} and ${MAX_WAIST_CM} cm.` };
  const day = input.date as LocalDate;
  const existing = d.waist.find((w) => w.date === day);
  const record: WaistEntry = existing ? { ...existing, cm, loggedAt: ctx.nowIso } : { ...stamp(day, ctx), cm };
  return { ok: true, rows: [put(KEYS.waist, record, ctx.nowIso)], value: { record, replaced: !!existing } };
}

// ── Food edits ──

export const EditFoodInput = FoodItemInput.partial().extend({
  id: z.string().min(1).max(200).describe("The entry's id, from get_days or log_food"),
  date: date().optional().describe("Move it to another local date, YYYY-MM-DD"),
  time: clock().optional().describe("Local time eaten, HH:MM"),
});

const MACROS = ["kcal", "proteinG", "carbsG", "fatG"] as const;

/**
 * One food entry with the given fields changed. When calories or a macro
 * changes, the four are fitted together as Describe fits them
 * (`reconcileEnergy`), keeping the calories.
 */
export function foodEditWrite(d: AccountData, input: z.infer<typeof EditFoodInput>, ctx: WriteCtx): WriteResult<{ before: FoodEntry; record: FoodEntry }> {
  const before = d.foodEntries.find((e) => e.id === input.id);
  if (!before) return { ok: false, error: "No food entry has that id." };
  const { id: _id, confidence, ...fields } = input;
  void _id;
  const next: FoodEntry = { ...before };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) (next as Record<string, unknown>)[k] = v;
  if (confidence) next.confidence = confidence;
  if (MACROS.some((k) => fields[k] !== undefined)) {
    const m = reconcileEnergy({ kcal: next.kcal, proteinG: next.proteinG, carbsG: next.carbsG, fatG: next.fatG });
    next.kcal = Math.round(m.kcal);
    next.proteinG = round1(m.proteinG);
    next.carbsG = round1(m.carbsG);
    next.fatG = round1(m.fatG);
  }
  if (next.grams != null) next.grams = Math.round(next.grams);
  return { ok: true, rows: [put(KEYS.foodEntries, next, ctx.nowIso)], value: { before, record: next } };
}

// ── A day's settings ──

export const SetDayInput = z.object({
  date: date().describe("The local date, YYYY-MM-DD"),
  status: z.enum(["complete", "partial", "fasting"]).optional().describe("complete: everything eaten is logged; partial: some food wasn't logged; fasting: nothing was eaten"),
  kcalOverride: z.number().min(0).max(15000).nullable().optional().describe("The day's real calorie total when the entries don't add up to it; null removes it"),
  note: z.string().trim().max(MAX_NOTE_CHARS).nullable().optional().describe("A short note on the day; null or empty removes it"),
});

/**
 * One day's settings changed, as Edit Day changes them (`setDayStatus`,
 * `setDayOverride`): complete clears the status and marks the day as one
 * the maintenance estimate may count; partial or fasting sets it.
 * Rewrites the stored day settings whole.
 */
export function dayWrite(d: AccountData, input: z.infer<typeof SetDayInput>, ctx: WriteCtx): WriteResult<{ before: DayFlags | null; record: DayFlags }> {
  if (input.status === undefined && input.kcalOverride === undefined && input.note === undefined) return { ok: false, error: "Nothing to change: give a status, a calorie total or a note." };
  const day = input.date as LocalDate;
  const before = d.dayFlags[day] ?? null;
  const next: DayFlags = { ...(before ?? {}), date: day };
  if (input.status === "complete") {
    delete next.status;
    next.partialDismissed = true;
  } else if (input.status) {
    next.status = input.status;
    delete next.partialDismissed;
  }
  if (input.kcalOverride === null) delete next.kcalOverride;
  else if (input.kcalOverride !== undefined) next.kcalOverride = Math.round(input.kcalOverride);
  if (input.note === null || input.note === "") delete next.note;
  else if (input.note !== undefined) next.note = input.note;
  const all = { ...d.dayFlags, [day]: next };
  return { ok: true, rows: [whole(KEYS.dayFlags, JSON.stringify(all), ctx.nowIso)], value: { before, record: next } };
}

// ── Workouts ──

const SetInput = z.object({
  weight: z.number().min(0).optional().describe("Load for the set in `unit`; leave out for bodyweight"),
  reps: z.number().int().min(1).max(MAX_REPS),
  type: z.enum(["working", "warmup", "drop", "failure"]).optional().describe("working (default), warmup, drop or failure"),
  rir: z.number().int().min(0).max(10).optional().describe("Reps in reserve, when they say"),
});

export const LogWorkoutInput = z.object({
  date: date().describe("The local date of the session, YYYY-MM-DD"),
  start: clock().optional().describe("Local start time, HH:MM, when known"),
  durationMin: z.number().int().min(1).max(MAX_WORKOUT_MIN).optional(),
  name: z.string().trim().min(1).max(60).optional().describe('The session\'s name, e.g. "Push" or "Legs"'),
  unit: unit().optional().describe("The unit the loads are in; defaults to the person's unit in the app"),
  exercises: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80).describe("The exercise; use the name from get_workouts when they have done it before"),
        sets: z.array(SetInput).min(1).max(MAX_SETS),
      })
    )
    .min(1)
    .max(MAX_EXERCISES),
});

/** Letters and digits only, so "Incline DB press" and "incline-db-press" meet. */
const loose = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * The name (and library id) a lift goes under: the one the person already
 * logs it as, so the app reads it as the same lift; else the exercise
 * library's; else the name as given.
 */
export function exerciseFor(name: string, workouts: readonly StoredWorkout[]): { name: string; exerciseId?: string } {
  const key = loose(name);
  for (let i = workouts.length - 1; i >= 0; i--) {
    for (const ex of workouts[i].exercises ?? []) {
      if (ex.name && loose(ex.name) === key) return { name: ex.name, ...(ex.exerciseId ? { exerciseId: ex.exerciseId } : {}) };
    }
  }
  const lib = getExerciseByName(name);
  return lib ? { name: lib.name, exerciseId: lib.id } : { name: name.trim() };
}

/** A load as the logger stores it: a plain number, at most one decimal. */
function loadText(n: number): string {
  const r = round1(n);
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/** The workout log as stored: the raw array, or null when it can't be read (then nothing is written over it). */
function storedWorkouts(raw: string | undefined): Array<Record<string, unknown>> | null {
  if (raw == null) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as Array<Record<string, unknown>>) : null;
  } catch {
    return null;
  }
}

/**
 * A session added to the end of the workout log, as the logger adds one
 * (`addWorkout`): loads in the person's unit as text, sets with reps,
 * warm-ups and RIR marked. `completedAt` is the start plus the duration
 * (the start alone when the length isn't known) and is unique in the log,
 * since History finds a workout by it. Rewrites the log whole.
 */
export function workoutWrite(d: AccountData, rawLog: string | undefined, input: z.infer<typeof LogWorkoutInput>, ctx: WriteCtx): WriteResult<{ record: StoredWorkout; unit: WeightUnit }> {
  const log = storedWorkouts(rawLog);
  if (!log) return { ok: false, error: "The workout log couldn't be read, so nothing was written over it." };
  const day = input.date as LocalDate;
  const startIso = zonedIso(day, input.start ?? UNKNOWN_START, ctx.tz);
  if (!startIso) return { ok: false, error: "Unknown time zone." };
  const from: WeightUnit = input.unit ?? d.weightUnit;
  const to = d.weightUnit;
  const exercises: StoredWorkout["exercises"] = [];
  for (const ex of input.exercises) {
    const sets: StoredWorkout["exercises"][number]["sets"] = [];
    for (const s of ex.sets) {
      let weight = "";
      if (s.weight != null) {
        const kg = displayToKg(s.weight, from);
        if (kg > MAX_SET_KG) return { ok: false, error: `${ex.name}: ${s.weight} ${from} is past ${MAX_SET_KG} kg. Check the number and the unit.` };
        weight = loadText(kgToDisplay(kg, to));
      }
      sets.push({ weight, reps: String(s.reps), ...(s.rir != null ? { rir: s.rir } : {}), ...(s.type && s.type !== "working" ? { type: s.type } : {}) });
    }
    const named = exerciseFor(ex.name, d.workouts);
    exercises.push({ ...(named.exerciseId ? { exerciseId: named.exerciseId } : {}), name: named.name, sets });
  }
  const taken = new Set(log.map((w) => w.completedAt));
  let end = Date.parse(startIso) + (input.durationMin ?? 0) * 60_000;
  while (taken.has(new Date(end).toISOString())) end += 1000;
  const record: StoredWorkout = {
    completedAt: new Date(end).toISOString(),
    ...(input.start ? { startedAt: startIso } : {}),
    ...(input.name ? { name: input.name } : {}),
    ...(input.durationMin ? { durationSec: input.durationMin * 60 } : {}),
    exercises,
  };
  return { ok: true, rows: [whole(KEYS.workouts, JSON.stringify([...log, record]), ctx.nowIso)], value: { record, unit: to } };
}

// ── Deleting ──

export const ENTRY_KINDS = ["food", "weigh_in", "sleep", "waist", "workout"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export const DeleteEntryInput = z.object({
  kind: z.enum(ENTRY_KINDS),
  id: z.string().min(1).max(200).describe("The entry's id from get_days, get_workouts or the tool that logged it"),
});

/** A short description of what was removed, for Claude to confirm back. */
export type Removed = { kind: EntryKind; date: string | null; what: string };

/**
 * One entry removed. Records go as a deleted row; a workout comes out of
 * the stored log, which is rewritten whole. Apple Health weigh-ins and
 * nights are refused: the next Health import brings them back.
 */
export function deleteWrite(d: AccountData, rawLog: string | undefined, input: z.infer<typeof DeleteEntryInput>, ctx: WriteCtx): WriteResult<Removed> {
  const fromHealth = "That came from Apple Health and would come back on the next import. Delete it in the Health app instead.";
  switch (input.kind) {
    case "food": {
      const e = d.foodEntries.find((x) => x.id === input.id);
      if (!e) return { ok: false, error: "No food entry has that id." };
      return { ok: true, rows: [gone(KEYS.foodEntries, e.id, ctx.nowIso)], value: { kind: "food", date: e.date, what: `${e.label}, ${Math.round(e.kcal)} kcal` } };
    }
    case "weigh_in": {
      const w = d.weighIns.find((x) => x.id === input.id);
      if (!w) return { ok: false, error: "No weigh-in has that id." };
      if (w.source === "healthkit") return { ok: false, error: fromHealth };
      return { ok: true, rows: [gone(KEYS.weighIns, w.id, ctx.nowIso)], value: { kind: "weigh_in", date: w.date, what: `${round1(w.kg)} kg` } };
    }
    case "sleep": {
      const n = d.sleepNights.find((x) => x.id === input.id);
      if (!n) return { ok: false, error: "No night of sleep has that id." };
      if (n.source === "healthkit") return { ok: false, error: fromHealth };
      return { ok: true, rows: [gone(KEYS.sleepNights, n.id, ctx.nowIso)], value: { kind: "sleep", date: n.date, what: `${round1(n.asleepMin / 60)} h asleep` } };
    }
    case "waist": {
      const w = d.waist.find((x) => x.id === input.id);
      if (!w) return { ok: false, error: "No waist reading has that id." };
      return { ok: true, rows: [gone(KEYS.waist, w.id, ctx.nowIso)], value: { kind: "waist", date: w.date, what: `${round1(w.cm)} cm` } };
    }
    case "workout": {
      const log = storedWorkouts(rawLog);
      if (!log) return { ok: false, error: "The workout log couldn't be read, so nothing was changed." };
      const at = log.findIndex((w) => w.completedAt === input.id);
      if (at < 0) return { ok: false, error: "No workout has that id." };
      const w = log[at] as Partial<StoredWorkout>;
      const day = typeof w.completedAt === "string" ? (localStamp(w.startedAt ?? w.completedAt, ctx.tz)?.day ?? null) : null;
      const next = log.filter((_, i) => i !== at);
      return { ok: true, rows: [whole(KEYS.workouts, JSON.stringify(next), ctx.nowIso)], value: { kind: "workout", date: day, what: `${w.name?.trim() || "Workout"}, ${w.exercises?.length ?? 0} exercises` } };
    }
  }
}
