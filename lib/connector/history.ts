/**
 * The long view for the Claude connector (C1): the Progress timeline the
 * app draws on Progress (`progressTimeline`), plus one row per day, over a
 * month to the whole history. The laptop dashboard draws its charts from
 * this, and Claude reads it for questions that reach past a month. Every
 * number is the engine's: the weekly columns, the daily average weight,
 * maintenance, targets and the main lifts' best sets. This file only
 * picks, rounds and renames them the way the app words them ("average",
 * never "trend weight"). Pure.
 */

import { addDays, type LocalDate, type Now } from "@/lib/dates";
import { countHardSets } from "@/lib/completedSets";
import { dailyIntakeSeries, targetInEffect } from "@/lib/physique/intake";
import { nightsByDate } from "@/lib/physique/sleep";
import { workoutDate } from "@/lib/physique/strength";
import { defaultRange, progressTimeline, type ProgressRange, type TimelineInputs } from "@/lib/physique/progressTimeline";
import type { AccountRead } from "@/lib/connector/account";
import type { DayStatus } from "@/lib/physique/types";

/** The ranges `get_history` takes, as Progress names them. */
export const HISTORY_RANGES = ["1M", "3M", "6M", "All"] as const satisfies readonly ProgressRange[];

const r0 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n));
const r1 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);

/** One day on the dashboard's charts. Food reads through yesterday, as Progress does: today is still being logged. */
export type HistoryDay = {
  date: LocalDate;
  /** The day's last weigh-in, kg. */
  weightKg: number | null;
  /** The smoothed average the app draws through the weigh-ins, kg. */
  averageKg: number | null;
  /** Calories eaten; null when the day wasn't logged or is today. */
  kcal: number | null;
  /** "complete", "partial" (marked, or too low next to the days around it), "fasting" or "unlogged"; null for today. */
  food: DayStatus | null;
  proteinG: number | null;
  /** The calorie target in effect that day. */
  targetKcal: number | null;
  proteinTargetG: number | null;
  /** The maintenance estimate that day. */
  maintenanceKcal: number | null;
  /** Hours asleep on the night that ended that morning; null when no night or it looks like a bad reading. */
  sleepH: number | null;
  steps: number | null;
  sessions: number;
  hardSets: number;
};

/** The timeline's inputs from an account read, as Progress gathers them. */
export function timelineInputs(read: AccountRead): TimelineInputs {
  const d = read.data;
  return {
    weighIns: d.weighIns,
    foodEntries: d.foodEntries,
    dayFlags: d.dayFlags,
    sleepNights: d.sleepNights,
    workouts: d.workouts,
    program: d.program,
    expenditure: read.expenditure?.series ?? null,
    unit: d.weightUnit,
  };
}

/**
 * Progress's timeline over `range` (the range Progress opens on when none
 * is given), with one row per day from its first day to today.
 */
export function historyView(read: AccountRead, now: Now, syncedAt: string | null, range?: ProgressRange) {
  const inputs = timelineInputs(read);
  const picked = range ?? defaultRange(inputs, now);
  const t = progressTimeline(inputs, picked, now);
  const d = read.data;

  const yesterday = addDays(now.today, -1);
  const intake = new Map(dailyIntakeSeries(d.foodEntries, d.dayFlags, t.from, yesterday).map((x) => [x.date, x]));
  const maint = new Map((read.expenditure?.series ?? []).map((p) => [p.date, p.tdee]));
  const nights = nightsByDate(d.sleepNights);
  const steps = new Map(d.steps.map((s) => [s.date, s.steps]));
  const average = new Map(t.days.map((x) => [x.date, x.trendKg]));
  const scale = new Map<LocalDate, number>();
  for (const w of d.weighIns) scale.set(w.date, w.kg); // later weigh-ins on a day replace earlier ones
  const training = new Map<LocalDate, { sessions: number; hardSets: number }>();
  for (const w of d.workouts) {
    const day = workoutDate(w, now.tz);
    if (!day || day < t.from || day > now.today) continue;
    const cur = training.get(day) ?? { sessions: 0, hardSets: 0 };
    cur.sessions += 1;
    cur.hardSets += (w.exercises ?? []).reduce((n, ex) => n + countHardSets(ex.sets ?? []), 0);
    training.set(day, cur);
  }

  const days: HistoryDay[] = [];
  for (let date = t.from; date <= now.today; date = addDays(date, 1)) {
    const food = intake.get(date) ?? null;
    const logged = food != null && food.status !== "unlogged";
    const target = targetInEffect(d.program, date);
    const night = nights.get(date);
    days.push({
      date,
      weightKg: r1(scale.get(date)),
      averageKg: r1(average.get(date)),
      kcal: logged ? r0(food.kcal) : null,
      food: food?.status ?? null,
      proteinG: logged ? r0(food.proteinG) : null,
      targetKcal: r0(target?.kcal),
      proteinTargetG: r0(target?.proteinG),
      maintenanceKcal: r0(maint.get(date)),
      sleepH: night?.valid ? r1(night.asleepH) : null,
      steps: steps.get(date) ?? null,
      sessions: training.get(date)?.sessions ?? 0,
      hardSets: training.get(date)?.hardSets ?? 0,
    });
  }

  return {
    asOf: now.today,
    /** When the phone last sent anything: data logged since then on the phone is not here yet. */
    dataSyncedAt: syncedAt,
    range: t.range,
    from: t.from,
    through: t.through,
    /** Weeks in each column of `weeks`: 1, or more for a long "All". */
    weeksPerColumn: t.periodWeeks,
    goal: d.goal
      ? { type: d.goal.type, targetKg: r1(d.goal.targetKg), startDate: d.goal.startDate, startKg: r1(d.goal.startTrendKg), plannedRatePctPerWeek: d.goal.ratePctPerWeek }
      : null,
    /** Monday-to-Sunday columns, oldest first; a mean needs 3 days of its kind in the week, else null. */
    weeks: t.weeks.map((w) => ({
      start: w.start,
      end: w.end,
      current: w.current,
      weightKg: r1(w.weightKg),
      averageKg: r1(w.trendKg),
      averageChangeKg: r1(w.trendChangeKg),
      weighIns: w.weighIns,
      kcal: r0(w.kcal),
      foodDays: w.foodDays,
      maintenanceKcal: r0(w.maintenanceKcal),
      balanceKcal: r0(w.balanceKcal),
      targetKcal: r0(w.targetKcal),
      proteinG: r0(w.proteinG),
      proteinTargetG: r0(w.proteinTargetG),
      sessions: w.sessions,
      hardSets: w.hardSets,
      strengthPct: r1(w.strengthPct),
      sleepH: r1(w.sleepH),
      nights: w.nights,
      hrvMs: r0(w.hrvMs),
      restingHr: r0(w.restingHr),
    })),
    /** The main lifts: each column's best estimated 1RM in kg, the level now, and the change over the range when the line through every session is clear of flat. */
    lifts: t.liftWeeks.map((l) => ({
      name: l.name,
      e1rmKg: l.e1rmKg.map(r1),
      levelKg: r1(l.levelKg),
      changeKg: r1(l.changeKg),
      line: l.fit ? { fromDate: l.fit.fromDate, toDate: l.fit.toDate, fromKg: r1(l.fit.fromKg), toKg: r1(l.fit.toKg), clear: l.fit.clear } : null,
    })),
    summary: {
      averageChangeKg: r1(t.summary.trendChangeKg),
      kcal: r0(t.summary.kcal),
      balanceKcal: r0(t.summary.balanceKcal),
      proteinG: r0(t.summary.proteinG),
      hardSetsPerWeek: r1(t.summary.setsPerWeek),
      strengthPct: r1(t.summary.strengthPct),
      sleepH: r1(t.summary.sleepH),
      usualSleepH: r1(t.summary.usualSleepH),
      usualHrvMs: r0(t.summary.usualHrvMs),
      usualRestingHr: r0(t.summary.usualRestingHr),
    },
    days,
  };
}
