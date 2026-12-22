/**
 * The Claude connector's copy of an account (C1): the account's synced
 * rows turned back into the values the phone stores, read the way the
 * phone's io modules read them, then run through the same engines the app
 * runs (the judge, maintenance, Spotted). Pure: rows and `now` in, so the
 * numbers Claude quotes are the app's own (CLAUDE.md rule 2).
 */

import { applyRows, type SyncRow } from "@/lib/sync/core";
import { entitiesFrom } from "@/lib/storage/repo";
import { parseWorkoutHistory, type StoredWorkout } from "@/lib/trainingAnalysis";
import { firstLoggedDate, resolveProfile, type ResolvedProfile } from "@/lib/physique/io/profile";
import { buildPhysiqueAnalysis, type JudgeInputs } from "@/lib/physique/judge";
import { computeExpenditure, type ExpenditureResult } from "@/lib/physique/expenditure";
import { spottedFor } from "@/lib/physique/spottedFor";
import type { SpottedItem } from "@/lib/physique/spotted";
import type { OnboardingProfile } from "@/lib/onboardingProfile";
import type { Now } from "@/lib/dates";
import type { WeightUnit } from "@/lib/units";
import type {
  CheckInRecord,
  DailySteps,
  DailyVitals,
  DayFlags,
  FoodEntry,
  PhysiqueAnalysis,
  PhysiqueGoal,
  PhysiqueProfile,
  PhysiqueProgram,
  SleepNight,
  WaistEntry,
  WeighIn,
} from "@/lib/physique/types";

// ── Keys ──

/** The storage keys the connector reads, as `lib/storage/keys.ts` names them. */
export const KEYS = {
  weighIns: "physique.v1.weighIns",
  foodEntries: "physique.v1.foodEntries",
  sleepNights: "physique.v1.sleepNights",
  waist: "physique.v1.waist",
  steps: "physique.v1.steps",
  vitals: "physique.v1.vitals",
  dayFlags: "physique.v1.dayFlags",
  goal: "physique.v1.goal",
  goalHistory: "physique.v1.goalHistory",
  profile: "physique.v1.profile",
  program: "physique.v1.program",
  checkIns: "physique.v1.checkIns",
  onboarding: "onboardingProfile",
  workouts: "workoutHistory",
  weightUnit: "weightUnit",
} as const;

/** Every key above, for the server's query. */
export const CONNECTOR_KEYS: readonly string[] = Object.values(KEYS);

// ── Rows → stored values ──

/**
 * Each key's stored value (the raw string the phone would hold) from the
 * account's rows in server order, as a first sync onto an empty device
 * builds it (`applyRows` from nothing).
 */
export function valuesFromRows(rows: readonly SyncRow[]): Map<string, string> {
  const byKey = new Map<string, SyncRow[]>();
  for (const r of rows) {
    const list = byKey.get(r.k);
    if (list) list.push(r);
    else byKey.set(r.k, [r]);
  }
  const out = new Map<string, string>();
  for (const [k, list] of byKey) {
    const { raw } = applyRows(null, list, undefined);
    if (raw != null) out.set(k, raw);
  }
  return out;
}

// ── Stored values → records ──

export type AccountData = {
  weighIns: WeighIn[];
  foodEntries: FoodEntry[];
  sleepNights: SleepNight[];
  waist: WaistEntry[];
  steps: DailySteps[];
  vitals: DailyVitals[];
  dayFlags: Record<string, DayFlags>;
  goal: PhysiqueGoal | null;
  /** Every goal, past and present, without the history's own `date`. */
  goals: PhysiqueGoal[];
  program: PhysiqueProgram | null;
  storedProfile: PhysiqueProfile | null;
  onboarding: OnboardingProfile | null;
  checkIns: CheckInRecord[];
  workouts: StoredWorkout[];
  /** The unit the workout weight strings are in. */
  weightUnit: WeightUnit;
};

function json(raw: string | undefined): unknown {
  if (raw == null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function object<T>(raw: string | undefined): T | null {
  const v = json(raw);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as T) : null;
}

/** The records in the stored values, read as the phone's repos and stores read them. */
export function accountData(values: ReadonlyMap<string, string>): AccountData {
  const v = (k: string) => values.get(k);
  const goals = entitiesFrom<PhysiqueGoal & { id: string; date?: string }>(json(v(KEYS.goalHistory))).map((g) => {
    const copy: PhysiqueGoal & { date?: string } = { ...g };
    delete copy.date;
    return copy as PhysiqueGoal;
  });
  return {
    weighIns: entitiesFrom<WeighIn>(json(v(KEYS.weighIns))),
    foodEntries: entitiesFrom<FoodEntry>(json(v(KEYS.foodEntries))),
    sleepNights: entitiesFrom<SleepNight>(json(v(KEYS.sleepNights))),
    waist: entitiesFrom<WaistEntry>(json(v(KEYS.waist))),
    steps: entitiesFrom<DailySteps>(json(v(KEYS.steps))),
    vitals: entitiesFrom<DailyVitals>(json(v(KEYS.vitals))),
    dayFlags: object<Record<string, DayFlags>>(v(KEYS.dayFlags)) ?? {},
    goal: object<PhysiqueGoal>(v(KEYS.goal)),
    goals,
    program: object<PhysiqueProgram>(v(KEYS.program)),
    storedProfile: object<PhysiqueProfile>(v(KEYS.profile)),
    onboarding: object<OnboardingProfile>(v(KEYS.onboarding)),
    checkIns: entitiesFrom<CheckInRecord>(json(v(KEYS.checkIns))),
    workouts: parseWorkoutHistory(v(KEYS.workouts) ?? null).workouts,
    // Stored bare ("kg"), not as JSON.
    weightUnit: v(KEYS.weightUnit) === "lb" ? "lb" : "kg",
  };
}

// ── Records → the engines ──

export type AccountRead = {
  data: AccountData;
  profile: ResolvedProfile;
  analysis: PhysiqueAnalysis;
  /** Null when the engine has no maintenance read yet. */
  expenditure: ExpenditureResult | null;
  spotted: SpottedItem[];
};

/** The profile the engines read: onboarding's basics over the stored profile, as `getPhysiqueProfileSync` resolves it. */
export function profileOf(d: AccountData): ResolvedProfile {
  return resolveProfile(
    d.onboarding,
    d.storedProfile,
    firstLoggedDate(
      d.weighIns.map((w) => w.date),
      d.foodEntries.map((f) => f.date)
    )
  );
}

/** The judge's inputs, as `usePhysiqueAnalysis` gathers them on the phone. */
export function judgeInputs(d: AccountData, profile: ResolvedProfile): JudgeInputs {
  const o = d.onboarding;
  return {
    goal: d.goal,
    goals: d.goals,
    program: d.program,
    profile,
    onboarding: {
      yearsTrainingBand: o?.yearsTrainingBand,
      daysPerWeek: o?.daysPerWeek ? Number(o.daysPerWeek) : undefined,
      bodyweightKg: o?.bodyweightKg,
    },
    weighIns: d.weighIns,
    foodEntries: d.foodEntries,
    dayFlags: d.dayFlags,
    sleepNights: d.sleepNights,
    waist: d.waist,
    workouts: d.workouts,
    weightUnit: d.weightUnit,
    checkIns: d.checkIns,
  };
}

/**
 * Everything the app would show on `now.today`: the analysis, the
 * maintenance series and what Spotted leads with. Period days from Apple
 * Health are left out, since that opt-in is kept per device.
 */
export function readAccount(values: ReadonlyMap<string, string>, now: Now): AccountRead {
  const data = accountData(values);
  const profile = profileOf(data);
  const analysis = buildPhysiqueAnalysis(judgeInputs(data, profile), now);
  const expenditure = computeExpenditure(
    {
      profile,
      weighIns: data.weighIns,
      foodEntries: data.foodEntries,
      dayFlags: data.dayFlags,
      goals: data.goals,
      workouts: data.workouts,
      onboarding: {
        daysPerWeek: data.onboarding?.daysPerWeek ? Number(data.onboarding.daysPerWeek) : undefined,
        bodyweightKg: data.onboarding?.bodyweightKg,
      },
    },
    now
  );
  const spotted = spottedFor(
    {
      weighIns: data.weighIns,
      foodEntries: data.foodEntries,
      dayFlags: data.dayFlags,
      sleepNights: data.sleepNights,
      vitals: data.vitals,
      workouts: data.workouts,
      goal: data.goal,
      program: data.program,
      expenditure: expenditure?.series ?? null,
      profile: { sex: profile.sex, age: profile.age, heightCm: profile.heightCm },
    },
    now,
    data.weightUnit
  );
  return { data, profile, analysis, expenditure, spotted };
}
