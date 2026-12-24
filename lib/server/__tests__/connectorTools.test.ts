// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { SyncRow } from "@/lib/sync/core";
import { KEYS } from "@/lib/connector/account";

/**
 * The connector's tools end to end over MCP (C1), with the database
 * stood in for: what Claude sees in tools/list, what each tool returns,
 * and the rows log_food and delete_food write.
 */

const store = vi.hoisted(() => ({ rows: [] as SyncRow[], pushed: [] as SyncRow[][], fail: false }));

vi.mock("@/lib/server/connector", () => ({
  userClient: () => ({}),
  loadRows: async () => {
    if (store.fail) throw new Error("down");
    return { rows: store.rows, syncedAt: "2026-12-21T20:00:00.000Z" };
  },
  pushRows: async (_db: unknown, rows: SyncRow[]) => {
    store.pushed.push(rows);
    return rows.length;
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
  it("lists the five tools, reads marked read-only and deletes destructive", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["delete_food", "get_days", "get_summary", "get_workouts", "log_food"]);
    expect(tools.find((t) => t.name === "get_summary")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "delete_food")?.annotations?.destructiveHint).toBe(true);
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

  it("delete_food removes a known entry and refuses an unknown id", async () => {
    const ok = body(await client.callTool({ name: "delete_food", arguments: { id: "f1" } })) as { deleted: { label: string } };
    expect(ok.deleted.label).toBe("Chicken wrap");
    expect(store.pushed[0]).toEqual([expect.objectContaining({ k: KEYS.foodEntries, id: "f1", deleted: true, data: null })]);
    const missing = await client.callTool({ name: "delete_food", arguments: { id: "nope" } });
    expect(missing.isError).toBe(true);
    expect(store.pushed).toHaveLength(1);
  });

  it("says plainly when the account can't be read", async () => {
    store.fail = true;
    const r = await client.callTool({ name: "get_summary", arguments: { today: "2026-12-21" } });
    expect(r.isError).toBe(true);
  });
});
