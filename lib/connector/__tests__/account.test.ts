// @vitest-environment node
import { describe, expect, it } from "vitest";
import { diffKey, type SyncRow } from "@/lib/sync/core";
import { exampleScenario } from "@/lib/physique/exampleData";
import { buildPhysiqueAnalysis } from "@/lib/physique/judge";
import { firstLoggedDate, resolveProfile } from "@/lib/physique/io/profile";
import { accountData, KEYS, readAccount, valuesFromRows } from "@/lib/connector/account";
import type { Now } from "@/lib/dates";

/**
 * The connector reads an account's synced rows the way a phone signing in
 * reads them (C1): the server's numbers must be the phone's numbers.
 */

const NOW: Now = { today: "2026-10-22", tz: "UTC" };

/** What a phone holding the example history stores, key by key. */
function storedValues(): Map<string, string> {
  const sc = exampleScenario(NOW.today);
  const v = new Map<string, string>();
  v.set(KEYS.weighIns, JSON.stringify(sc.weighIns));
  v.set(KEYS.foodEntries, JSON.stringify(sc.foodEntries));
  v.set(KEYS.sleepNights, JSON.stringify(sc.sleepNights));
  v.set(KEYS.waist, JSON.stringify(sc.waist));
  v.set(KEYS.dayFlags, JSON.stringify(sc.dayFlags));
  if (sc.goal) {
    v.set(KEYS.goal, JSON.stringify(sc.goal));
    v.set(KEYS.goalHistory, JSON.stringify([{ ...sc.goal, date: sc.goal.startDate }]));
  }
  if (sc.program) v.set(KEYS.program, JSON.stringify(sc.program));
  v.set(KEYS.profile, JSON.stringify(sc.profile));
  v.set(KEYS.workouts, JSON.stringify(sc.workouts));
  v.set(KEYS.weightUnit, "kg");
  return v;
}

/** The rows a first sync from that phone pushes, in the order the server writes them. */
function pushedRows(values: Map<string, string>): SyncRow[] {
  const rows: SyncRow[] = [];
  let n = 0;
  for (const [k, raw] of values) {
    for (const r of diffKey(k, raw, undefined, "2026-10-22T08:00:00.000Z").rows) {
      rows.push({ ...r, server_at: `2026-10-22T08:00:${String(n++ % 60).padStart(2, "0")}.000Z` });
    }
  }
  return rows;
}

describe("valuesFromRows", () => {
  it("rebuilds record keys by id and whole keys as their raw string", () => {
    const values = storedValues();
    const back = valuesFromRows(pushedRows(values));
    expect(JSON.parse(back.get(KEYS.weighIns)!)).toEqual(JSON.parse(values.get(KEYS.weighIns)!));
    expect(back.get(KEYS.weightUnit)).toBe("kg");
    expect(JSON.parse(back.get(KEYS.workouts)!)).toEqual(JSON.parse(values.get(KEYS.workouts)!));
  });

  it("drops a record a later row deletes and keeps the newest whole value", () => {
    const rows: SyncRow[] = [
      { k: KEYS.weighIns, id: "a", data: { id: "a", date: "2026-10-01", kg: 80 }, deleted: false, updated_at: "t1" },
      { k: KEYS.weighIns, id: "b", data: { id: "b", date: "2026-10-02", kg: 79.8 }, deleted: false, updated_at: "t1" },
      { k: KEYS.weighIns, id: "a", data: null, deleted: true, updated_at: "t2" },
      { k: KEYS.weightUnit, id: "", data: "kg", deleted: false, updated_at: "t1" },
      { k: KEYS.weightUnit, id: "", data: "lb", deleted: false, updated_at: "t2" },
    ];
    const back = valuesFromRows(rows);
    expect(JSON.parse(back.get(KEYS.weighIns)!).map((w: { id: string }) => w.id)).toEqual(["b"]);
    expect(accountData(back).weightUnit).toBe("lb");
  });

  it("reads an empty account as no records", () => {
    const d = accountData(valuesFromRows([]));
    expect(d.weighIns).toEqual([]);
    expect(d.goal).toBeNull();
    expect(d.workouts).toEqual([]);
    expect(d.weightUnit).toBe("kg");
  });
});

describe("readAccount", () => {
  it("gives the phone's analysis for the same history", () => {
    const sc = exampleScenario(NOW.today);
    const read = readAccount(valuesFromRows(pushedRows(storedValues())), NOW);
    const profile = resolveProfile(null, sc.profile, firstLoggedDate(sc.weighIns.map((w) => w.date), sc.foodEntries.map((f) => f.date)));
    const phone = buildPhysiqueAnalysis(
      {
        goal: sc.goal,
        goals: sc.goal ? [sc.goal] : [],
        program: sc.program,
        profile,
        onboarding: {},
        weighIns: sc.weighIns,
        foodEntries: sc.foodEntries,
        dayFlags: sc.dayFlags,
        sleepNights: sc.sleepNights,
        waist: sc.waist,
        workouts: sc.workouts,
        weightUnit: "kg",
        checkIns: [],
      },
      NOW
    );
    expect(read.analysis).toEqual(phone);
    // Not a vacuous match: the example has a weight read, a maintenance read and Spotted facts.
    expect(read.analysis.weight.trendKg).not.toBeNull();
    expect(read.expenditure?.series.length).toBeGreaterThan(0);
    expect(read.spotted.length).toBeGreaterThan(0);
  });
});
