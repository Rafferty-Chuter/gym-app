// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { SyncRow } from "@/lib/sync/core";
import { KEYS } from "@/lib/connector/account";

/**
 * The connector's tools end to end over MCP (C1), with the database
 * stood in for: what Claude sees in tools/list, what each tool returns,
 * and the rows the write tools push.
 */

const store = vi.hoisted(() => ({ rows: [] as SyncRow[], pushed: [] as SyncRow[][], fail: false, stale: false }));

vi.mock("@/lib/server/connector", () => ({
  userClient: () => ({}),
  loadRows: async () => {
    if (store.fail) throw new Error("down");
    return { rows: store.rows, syncedAt: "2026-12-21T20:00:00.000Z" };
  },
  pushRows: async (_db: unknown, rows: SyncRow[]) => {
    store.pushed.push(rows);
    return store.stale ? 0 : rows.length;
  },
}));

const { connectorServer } = await import("@/lib/server/connectorTools");

function row(k: string, data: unknown, id = ""): SyncRow {
  return { k, id, data, deleted: false, updated_at: "2026-12-21T19:00:00.000Z", server_at: "2026-12-21T19:00:01.000Z" };
}

const LUNCH = { id: "f1", date: "2026-12-21", loggedAt: "2026-12-21T12:30:00.000Z", source: "manual", schemaVersion: 1, label: "Chicken wrap", kcal: 520, proteinG: 38, carbsG: 50, fatG: 17, method: "search", time: "12:30" };
const WEIGH = { id: "w1", date: "2026-12-21", loggedAt: "2026-12-21T07:00:00.000Z", source: "healthkit", schemaVersion: 1, kg: 86.2, time: "07:01" };

let client: Client;

beforeEach(async () => {
  store.rows = [row(KEYS.foodEntries, LUNCH, "f1"), row(KEYS.weighIns, WEIGH, "w1"), row(KEYS.weightUnit, "kg")];
  store.pushed = [];
  store.fail = false;
  store.stale = false;
  const server = connectorServer({ url: "https://example.supabase.co", anonKey: "anon" }, "token");
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
});

afterEach(async () => {
  await client.close();
});

function body(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const first = (result.content as Array<{ type: string; text: string }>)[0];
  return JSON.parse(first.text);
}

describe("connector tools", () => {
  it("lists the tools, reads marked read-only and deletes destructive", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["delete_entry", "edit_food", "get_days", "get_history", "get_summary", "get_workouts", "log_food", "log_sleep", "log_waist", "log_weight", "log_workout", "set_day"]);
    expect(tools.find((t) => t.name === "get_summary")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "delete_entry")?.annotations?.destructiveHint).toBe(true);
    expect(client.getInstructions()).toMatch(/Think for yourself/);
    expect(client.getInstructions()).toMatch(/latest weigh-in/);
  });

  it("get_summary returns today's food and the latest weigh-in", async () => {
    const s = body(await client.callTool({ name: "get_summary", arguments: { today: "2026-12-21" } })) as {
      today: { eaten: { kcal: number } };
      weight: { latestKg: number };
      dataSyncedAt: string;
    };
    expect(s.today.eaten.kcal).toBe(520);
    expect(s.weight.latestKg).toBe(86.2);
    expect(s.dataSyncedAt).toBe("2026-12-21T20:00:00.000Z");
  });

  it("get_history returns the timeline's weeks and a row per day", async () => {
    const h = body(await client.callTool({ name: "get_history", arguments: { today: "2026-12-21", range: "1M" } })) as {
      range: string;
      weeks: unknown[];
      days: Array<{ date: string; weightKg: number | null }>;
      dataSyncedAt: string;
    };
    expect(h.range).toBe("1M");
    expect(h.weeks.length).toBeGreaterThan(0);
    expect(h.days.at(-1)).toMatchObject({ date: "2026-12-21", weightKg: 86.2 });
    expect(h.dataSyncedAt).toBe("2026-12-21T20:00:00.000Z");
    const bad = await client.callTool({ name: "get_history", arguments: { today: "2026-12-21", range: "2Y" } });
    expect(bad.isError).toBe(true);
  });

  it("refuses a date that isn't YYYY-MM-DD", async () => {
    const r = await client.callTool({ name: "get_summary", arguments: { today: "21 Dec" } });
    expect(r.isError).toBe(true);
  });

  it("get_days gives entries with their ids", async () => {
    const r = body(await client.callTool({ name: "get_days", arguments: { from: "2026-12-20", to: "2026-12-21" } })) as { days: Array<{ date: string; food: { entries: Array<{ id: string }> } }> };
    expect(r.days.map((d) => d.date)).toEqual(["2026-12-20", "2026-12-21"]);
    expect(r.days[1].food.entries.map((e) => e.id)).toEqual(["f1"]);
  });

  it("log_food writes one food row per item and returns the new ids", async () => {
    const r = body(
      await client.callTool({
        name: "log_food",
        arguments: { date: "2026-12-21", time: "20:30", items: [{ label: "Latte", kcal: 130, proteinG: 9, carbsG: 13, fatG: 5 }, { label: "Rice, 2/3 pouch", kcal: 250, proteinG: 5, carbsG: 49, fatG: 4 }] },
      })
    ) as { logged: Array<{ id: string; label: string }>; total: { kcal: number } };
    expect(r.logged.map((e) => e.label)).toEqual(["Latte", "Rice, 2/3 pouch"]);
    expect(r.total.kcal).toBe(380);
    expect(store.pushed).toHaveLength(1);
    expect(store.pushed[0].map((x) => [x.k, x.id, x.deleted])).toEqual(r.logged.map((e) => [KEYS.foodEntries, e.id, false]));
    expect((store.pushed[0][0].data as { method: string }).method).toBe("ai_text");
  });

  it("delete_entry removes a known entry and refuses an unknown id", async () => {
    const ok = body(await client.callTool({ name: "delete_entry", arguments: { kind: "food", id: "f1" } })) as { deleted: { what: string } };
    expect(ok.deleted.what).toBe("Chicken wrap, 520 kcal");
    expect(store.pushed[0]).toEqual([expect.objectContaining({ k: KEYS.foodEntries, id: "f1", deleted: true, data: null })]);
    const missing = await client.callTool({ name: "delete_entry", arguments: { kind: "food", id: "nope" } });
    expect(missing.isError).toBe(true);
    expect(store.pushed).toHaveLength(1);
  });

  it("log_weight adds a manual weigh-in beside Apple Health's and says it reaches the phone on sync", async () => {
    const r = body(await client.callTool({ name: "log_weight", arguments: { date: "2026-12-21", weight: 86.0 } })) as { weighIn: { id: string; kg: number }; replaced: boolean; note: string };
    expect(r).toMatchObject({ weighIn: { kg: 86 }, replaced: false });
    expect(r.note).toMatch(/next sync/);
    expect(store.pushed[0]).toEqual([expect.objectContaining({ k: KEYS.weighIns, id: r.weighIn.id, deleted: false })]);
  });

  it("log_workout writes the whole log with the session last and returns it with its id", async () => {
    store.rows.push(row(KEYS.workouts, JSON.stringify([{ completedAt: "2026-12-20T18:30:00.000Z", exercises: [{ name: "Barbell Squat", sets: [{ weight: "120", reps: "5" }] }] }])));
    const r = body(
      await client.callTool({ name: "log_workout", arguments: { date: "2026-12-21", start: "18:00", durationMin: 60, exercises: [{ name: "squat", sets: [{ weight: 122.5, reps: 5 }] }] } })
    ) as { workout: { id: string; date: string; exercises: Array<{ name: string; sets: string[] }> } };
    expect(r.workout).toMatchObject({ id: "2026-12-21T19:00:00.000Z", date: "2026-12-21", exercises: [{ name: "Barbell Squat", sets: ["122.5 kg × 5"] }] });
    const pushed = store.pushed[0];
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ k: KEYS.workouts, id: "" });
    expect((JSON.parse(pushed[0].data as string) as unknown[]).length).toBe(2);
  });

  it("get_days gives each weigh-in its id and where it came from", async () => {
    const r = body(await client.callTool({ name: "get_days", arguments: { from: "2026-12-21", to: "2026-12-21" } })) as { days: Array<{ weighIn: { id: string; source: string } }> };
    expect(r.days[0].weighIn).toMatchObject({ id: "w1", source: "healthkit" });
  });

  it("refuses Apple Health weigh-ins and says so when the phone wrote first", async () => {
    const health = await client.callTool({ name: "delete_entry", arguments: { kind: "weigh_in", id: "w1" } });
    expect(health.isError).toBe(true);
    expect(store.pushed).toHaveLength(0);
    store.stale = true;
    const stale = await client.callTool({ name: "set_day", arguments: { date: "2026-12-21", status: "partial" } });
    expect(stale.isError).toBe(true);
    expect((stale.content as Array<{ text: string }>)[0].text).toMatch(/wasn't saved/);
  });

  it("says plainly when the account can't be read", async () => {
    store.fail = true;
    const r = await client.callTool({ name: "get_summary", arguments: { today: "2026-12-21" } });
    expect(r.isError).toBe(true);
  });
});
