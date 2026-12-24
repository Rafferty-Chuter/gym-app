/**
 * What the Claude connector's tools return (C1): compact JSON views of an
 * account read (lib/connector/account.ts) for Claude to explain. Numbers
 * come from the engines as the app shows them; this file only picks,
 * rounds and lays them out. Weight leads with the latest weigh-in, the
 * smoothed line is "average" (never "trend weight"), and rates are in kg
 * with % second, as the app words them. Pure.
 */

import { addDays, dateRange, dayDiff, type LocalDate, type Now } from "@/lib/dates";
import { localStamp } from "@/lib/health/native";
import { workoutStartedAt } from "@/lib/workoutTime";
import type { StoredWorkout } from "@/lib/trainingAnalysis";
import type { AccountData, AccountRead } from "@/lib/connector/account";
import type { FoodEntry } from "@/lib/physique/types";

// ── Limits ──

/** Days one `get_days` call returns. OURS: a month of days is about as much detail as one answer reads well. */
export const MAX_DAYS = 31;
/** Workouts one `get_workouts` call returns. OURS. */
export const MAX_WORKOUTS = 50;
/** Workouts `get_workouts` returns when no limit is given. OURS. */
export const DEFAULT_WORKOUTS = 10;
/** Days the summary lists one by one, today included. OURS: a week, the span the app's own week view reads. */
export const SUMMARY_DAYS = 7;
/** Spotted facts the summary carries, strongest first. OURS: Progress leads with a handful. */
export const SUMMARY_SPOTTED = 5;

// ── Rounding ──

const r0 = (n: number) => Math.round(n);
const r1 = (n: number) => Math.round(n * 10) / 10;
const r1OrNull = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : r1(n));

// ── One day ──

type SetLine = string;

export type WorkoutView = {
  /** The workout's id for delete_entry: when it finished, as stored. */
  id: string;
  date: LocalDate | null;
  start: string | null;
  name: string;
  durationMin: number | null;
  exercises: Array<{ name: string; sets: SetLine[] }>;
};

export type FoodEntryView = {
  id: string;
  time: string | null;
  label: string;
  serving: string | null;
  kcal: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
  alcoholG?: number;
};

export type DayView = {
  date: LocalDate;
  weighIn: { id: string; kg: number; time: string | null; source: string } | null;
  food: {
    totals: { kcal: number; proteinG: number; carbsG: number; fatG: number; fibreG: number | null; alcoholG: number | null };
    /** Set when the person typed the day's calories over the entries' sum ("Edit Day"). */
    kcalOverride: number | null;
    /** "partial" or "fasting" when the person marked the day so. */
    status: string | null;
    entries: FoodEntryView[];
  };
  sleep: { id: string; source: string; asleepH: number; bedtime: string | null; wakeTime: string | null; restingHr: number | null; hrvMs: number | null } | null;
  waist: { id: string; cm: number } | null;
  steps: number | null;
  activeKcal: number | null;
  workouts: WorkoutView[];
  /** Workouts Apple Health recorded (runs, rides, sessions from a watch), as other apps logged them. */
  healthWorkouts: Array<{ name: string; activity: string; start: string; durationMin: number; activeKcal: number | null }>;
};

/** One set as a short line: "100 kg × 5", with its kind when it isn't a working set and RIR when logged. */
export function setLine(s: StoredWorkout["exercises"][number]["sets"][number], unit: "kg" | "lb"): SetLine {
  const w = s.weight?.trim();
  const reps = s.reps?.trim();
  let out = w ? `${w} ${unit} × ${reps || "?"}` : `${reps || "?"} reps`;
  if (s.type && s.type !== "working") out += ` (${s.type === "warmup" ? "warm-up" : s.type})`;
  if (typeof s.rir === "number") out += ` RIR ${s.rir}`;
  return out;
}

/** The local day and clock a workout started (or finished, for ones logged before start times were kept). */
export function workoutLocal(w: StoredWorkout, tz: string): { day: LocalDate; clock: string } | null {
  const iso = workoutStartedAt(w) ?? w.completedAt;
  return iso ? localStamp(iso, tz) : null;
}

export function workoutView(w: StoredWorkout, tz: string, unit: "kg" | "lb"): WorkoutView {
  const at = workoutLocal(w, tz);
  return {
    id: w.completedAt,
    date: at?.day ?? null,
    start: at?.clock ?? null,
    name: w.name?.trim() || "Workout",
    durationMin: typeof w.durationSec === "number" ? r0(w.durationSec / 60) : null,
    exercises: (w.exercises ?? []).map((ex) => ({ name: ex.name, sets: (ex.sets ?? []).map((s) => setLine(s, unit)) })),
  };
}

function entryView(e: FoodEntry, tz: string): FoodEntryView {
  const time = e.time ?? localStamp(e.loggedAt, tz)?.clock ?? null;
  return {
    id: e.id,
    time,
    label: e.label,
    serving: e.serving ?? null,
    kcal: r0(e.kcal),
    proteinG: r1(e.proteinG),
    carbsG: r1(e.carbsG),
    fatG: r1(e.fatG),
    ...(typeof e.alcoholG === "number" && e.alcoholG > 0 ? { alcoholG: r1(e.alcoholG) } : {}),
  };
}

/** A sum over the entries that have the value, or null when none has it (absent means unknown, not zero). */
function knownSum(entries: readonly FoodEntry[], pick: (e: FoodEntry) => number | undefined): number | null {
  let seen = false;
  let total = 0;
  for (const e of entries) {
    const v = pick(e);
    if (typeof v === "number" && Number.isFinite(v)) {
      seen = true;
      total += v;
    }
  }
  return seen ? r1(total) : null;
}

/** Everything logged on one local day. */
export function dayView(d: AccountData, date: LocalDate, tz: string): DayView {
  const at = (e: FoodEntry) => e.time ?? localStamp(e.loggedAt, tz)?.clock ?? "";
  const food = d.foodEntries.filter((e) => e.date === date).sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
  const weighIns = d.weighIns.filter((w) => w.date === date);
  const latestWeighIn = weighIns.at(-1) ?? null;
  const night = d.sleepNights.filter((n) => n.date === date).at(-1) ?? null;
  const vitals = d.vitals.find((v) => v.date === date) ?? null;
  const steps = d.steps.find((s) => s.date === date) ?? null;
  const waist = d.waist.filter((w) => w.date === date).at(-1) ?? null;
  const flags = d.dayFlags[date];
  const workouts = d.workouts.filter((w) => workoutLocal(w, tz)?.day === date).map((w) => workoutView(w, tz, d.weightUnit));
  return {
    date,
    weighIn: latestWeighIn ? { id: latestWeighIn.id, kg: r1(latestWeighIn.kg), time: latestWeighIn.time ?? null, source: latestWeighIn.source } : null,
    food: {
      totals: {
        kcal: r0(food.reduce((n, e) => n + e.kcal, 0)),
        proteinG: r1(food.reduce((n, e) => n + e.proteinG, 0)),
        carbsG: r1(food.reduce((n, e) => n + e.carbsG, 0)),
        fatG: r1(food.reduce((n, e) => n + e.fatG, 0)),
        fibreG: knownSum(food, (e) => e.fibreG),
        alcoholG: knownSum(food, (e) => e.alcoholG),
      },
      kcalOverride: typeof flags?.kcalOverride === "number" ? r0(flags.kcalOverride) : null,
      status: flags?.status ?? null,
      entries: food.map((e) => entryView(e, tz)),
    },
    sleep: night
      ? {
          id: night.id,
          source: night.source,
          asleepH: r1(night.asleepMin / 60),
          bedtime: night.bedtime ?? null,
          wakeTime: night.wakeTime ?? null,
          restingHr: night.restingHr ?? vitals?.restingHr ?? null,
          hrvMs: night.hrvMs ?? vitals?.hrvMs ?? null,
        }
      : null,
    waist: waist ? { id: waist.id, cm: r1(waist.cm) } : null,
    steps: steps ? steps.steps : null,
    activeKcal: typeof vitals?.activeKcal === "number" ? r0(vitals.activeKcal) : null,
    workouts,
    healthWorkouts: (vitals?.workouts ?? []).map((w) => ({
      name: w.name,
      activity: w.activity,
      start: w.start,
      durationMin: r0(w.durationMin),
      activeKcal: typeof w.activeKcal === "number" ? r0(w.activeKcal) : null,
    })),
  };
}

/** Each day from `from` to `to`, oldest first, at most MAX_DAYS (the latest ones when the range is longer). */
export function daysView(d: AccountData, from: LocalDate, to: LocalDate, tz: string): DayView[] {
  if (dayDiff(from, to) < 0) return [];
  const start = dayDiff(from, to) >= MAX_DAYS ? addDays(to, -(MAX_DAYS - 1)) : from;
  return dateRange(start, to).map((date) => dayView(d, date, tz));
}

/** Logged workouts, newest first, within the dates when given. */
export function workoutsView(d: AccountData, tz: string, opts: { from?: LocalDate; to?: LocalDate; limit?: number }): WorkoutView[] {
  const limit = Math.min(MAX_WORKOUTS, Math.max(1, Math.round(opts.limit ?? DEFAULT_WORKOUTS)));
  const views = d.workouts.map((w) => workoutView(w, tz, d.weightUnit));
  const inRange = views.filter((v) => (!opts.from || (v.date != null && v.date >= opts.from)) && (!opts.to || (v.date != null && v.date <= opts.to)));
  return inRange.sort((a, b) => ((a.date ?? "") + (a.start ?? "") < (b.date ?? "") + (b.start ?? "") ? 1 : -1)).slice(0, limit);
}

// ── The summary ──

/**
 * The app's read of today, for Claude to explain: weight, goal,
 * maintenance, targets, how food, strength and sleep are going, the
 * verdict and flags, what Spotted leads with, today's food so far and the
 * last week day by day.
 */
export function summaryView(read: AccountRead, now: Now, syncedAt: string | null) {
  const { analysis: a, data: d, spotted } = read;
  const latest = d.weighIns.at(-1) ?? null;
  const ratePct = a.weight.ratePctPerWeek;
  const avg = a.weight.trendKg;
  const today = dayView(d, now.today, now.tz);
  const t = a.targets;
  return {
    asOf: a.asOf,
    /** When the phone last sent anything: data logged since then on the phone is not here yet. */
    dataSyncedAt: syncedAt,
    units: { stored: "kg, kcal, grams", workoutWeights: d.weightUnit },
    weight: {
      latestKg: r1OrNull(a.weight.latestKg),
      latestDate: latest?.date ?? null,
      averageKg: r1OrNull(avg),
      ratePerWeekKg: ratePct != null && avg != null ? r1OrNull((ratePct / 100) * avg) : null,
      ratePerWeekPct: r1OrNull(ratePct),
      rateWindowDays: a.weight.rateWindowDays,
      weighInsLast14Days: a.data.weighIns14,
      weighInsNeededForFirstRate: a.weight.weighInsNeeded,
    },
    goal: d.goal
      ? {
          type: d.goal.type,
          targetKg: r1(d.goal.targetKg),
          plannedRatePctPerWeek: d.goal.ratePctPerWeek,
          plannedRatePerWeekKg: avg != null ? r1((d.goal.ratePctPerWeek / 100) * avg) : null,
          startDate: d.goal.startDate,
          startKg: r1(d.goal.startTrendKg),
          kgToGo: avg != null ? r1(avg - d.goal.targetKg) : null,
          completed: d.goal.completedAt != null,
        }
      : null,
    maintenance: { kcal: a.expenditure.kcal != null ? r0(a.expenditure.kcal) : null, state: a.expenditure.state, plusMinusKcal: a.expenditure.plusMinus },
    targets: t,
    adherence: {
      daysLogged14: a.adherence.daysLogged,
      avgKcalVsTarget: a.adherence.deltaKcal != null ? r0(a.adherence.deltaKcal) : null,
      onTarget: a.adherence.onTarget,
      proteinGPerKg: r1OrNull(a.adherence.proteinGPerKg),
    },
    strength: {
      status: a.strength.status,
      lifts: a.strength.lifts.map((l) => ({ name: l.name, changePct: r1OrNull(l.changePct) })),
      baselineMissing: a.strength.baselineMissing,
    },
    training: a.training,
    sleep: {
      avgLast14H: r1OrNull(a.sleep.mean14h),
      lastNightH: r1OrNull(a.sleep.lastNightH),
      debt7H: r1OrNull(a.sleep.debt7h),
      nightsLogged14: a.sleep.nightsLogged14,
      status: a.sleep.status,
    },
    verdict: { title: a.verdict.title, detail: a.verdict.detail, confidence: a.verdict.confidence },
    flags: a.flags.map((f) => ({ title: f.title, detail: f.detail, confidence: f.confidence })),
    nextStep: a.recommendationLabel,
    status: a.status.label,
    spotted: spotted.slice(0, SUMMARY_SPOTTED).map((s) => ({ title: s.title, detail: s.detail, date: s.date })),
    today: {
      date: now.today,
      eaten: today.food.totals,
      left: t ? { kcal: r0(t.kcal - today.food.totals.kcal), proteinG: r0(t.proteinG - today.food.totals.proteinG) } : null,
      entries: today.food.entries,
    },
    lastDays: daysView(d, addDays(now.today, -(SUMMARY_DAYS - 1)), now.today, now.tz).map((day) => ({
      date: day.date,
      weightKg: day.weighIn?.kg ?? null,
      kcal: day.food.kcalOverride ?? (day.food.entries.length ? day.food.totals.kcal : null),
      proteinG: day.food.entries.length ? day.food.totals.proteinG : null,
      sleepH: day.sleep?.asleepH ?? null,
      steps: day.steps,
      workouts: day.workouts.map((w) => w.name),
    })),
  };
}
