/**
 * The Claude connector's tools (C1): read the app's numbers and logs, and
 * add or remove food. One MCP server per request (the route is stateless),
 * acting as the signed-in person through their own token, so every read
 * and write stays inside their rows. Tool results are JSON text.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isLocalDate, type LocalDate, type Now } from "@/lib/dates";
import { accountData, readAccount, valuesFromRows } from "@/lib/connector/account";
import { addRows, deleteRow, foodEntriesFrom, LogFoodInput } from "@/lib/connector/food";
import { daysView, MAX_DAYS, MAX_WORKOUTS, summaryView, workoutsView } from "@/lib/connector/views";
import { loadRows, pushRows, userClient, type ConnectorConfig } from "@/lib/server/connector";

/** The time zone days are read in when Claude does not say. OURS: the founder's, and the app has no stored zone; Claude passes the person's own when it knows it. */
export const DEFAULT_TZ = "Europe/London";

const localDate = z.string().refine(isLocalDate, "YYYY-MM-DD");
const tz = z.string().min(1).max(64).optional().describe(`IANA time zone of the person, e.g. "Europe/London" (default ${DEFAULT_TZ})`);

/** What Claude is told about the connector when it connects. */
export const INSTRUCTIONS = `Liftworks holds this person's training log, food log, weigh-ins, sleep, steps and Apple Health data, and its deterministic engine works out their average weight, rate of change, maintenance calories, targets, strength trends and findings ("Spotted").

Reading:
- Start with get_summary, passing the person's local date as today. Its numbers come from the app's engine: careful statistics with minimum-data gates, so treat them as strong evidence, not the last word.
- Think for yourself. Check the app's figures against the raw log (get_days, get_workouts) and against each other. Is the food log complete on the days that count? Was a weigh-in the morning after a big, salty or boozy day? Do maintenance and the target make sense together? When the data or the numbers don't add up, say so, say why, and give your own read.
- Keep the app's numbers and your own working apart: say which is which, and how sure you are. Be honest about thin data: one weigh-in can swing 1 to 2 kg with water, salt and food, and a missed week of logging moves the app's maintenance estimate.
- When a figure is missing, the app had too little data for it. Say so; if you give a rough figure of your own from the raw log, label it rough and say what it rests on.
- Lead with the latest weigh-in; the smoothed line is the "average", never "trend weight". Give rates in kg per week first, % second.
- dataSyncedAt says when the phone last synced; anything logged on the phone since then is not included.
- Talk peer to peer, plainly, without hype.

Logging food:
- Estimate like a careful UK dietitian: a branded product from its UK label (search for it when you can), a chain dish from the chain's own published UK figures, anything else from standard UK composition values (McCance and Widdowson) for the food exactly as described: cut, fat level, raw or cooked weight, cooking fat. Ask about anything that changes the number a lot (mince fat %, portion size, whether a dish was shared) when it isn't clear.
- One item per distinct food, with the amount eaten in serving and grams. kcal should equal protein × 4 + carbs × 4 + fat × 9 + alcohol × 7 within a few percent.
- Show the person what you will log, then call log_food with their local date (and time if known). Entries appear in the app's food log after its next sync.
- delete_food removes one entry by its id (from get_days or log_food). Confirm with the person first.`;

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** The MCP server for one request, acting as the person whose token this is. */
export function connectorServer(cfg: ConnectorConfig, token: string): McpServer {
  const server = new McpServer({ name: "liftworks", title: "Liftworks", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  const db = userClient(cfg, token);

  async function load() {
    const { rows, syncedAt } = await loadRows(db);
    return { values: valuesFromRows(rows), syncedAt };
  }

  server.registerTool(
    "get_summary",
    {
      title: "Get summary",
      description:
        "The app's read of the person today: latest and average weight, rate per week, goal, maintenance calories, calorie and macro targets, how food, strength and sleep are going, the verdict and flags, the top Spotted findings, today's food so far and the last 7 days. Call this first.",
      inputSchema: { today: localDate.describe("The person's local date today, YYYY-MM-DD"), tz },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ today, tz: zone }) => {
      try {
        const now: Now = { today: today as LocalDate, tz: zone ?? DEFAULT_TZ };
        const { values, syncedAt } = await load();
        return json(summaryView(readAccount(values, now), now, syncedAt));
      } catch {
        return failure("Couldn't read the account just now. Try again in a moment.");
      }
    }
  );

  server.registerTool(
    "get_days",
    {
      title: "Get days",
      description: `Everything logged on each day from \`from\` to \`to\` (at most ${MAX_DAYS} days, the latest ones if longer): weigh-in, each food entry with its id and the day's totals, sleep, steps, active calories, logged workouts with sets, and workouts Apple Health recorded.`,
      inputSchema: { from: localDate.describe("First day, YYYY-MM-DD"), to: localDate.describe("Last day, YYYY-MM-DD"), tz },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ from, to, tz: zone }) => {
      if (from > to) return failure("`from` must be on or before `to`.");
      try {
        const { values, syncedAt } = await load();
        return json({ dataSyncedAt: syncedAt, days: daysView(accountData(values), from as LocalDate, to as LocalDate, zone ?? DEFAULT_TZ) });
      } catch {
        return failure("Couldn't read the account just now. Try again in a moment.");
      }
    }
  );

  server.registerTool(
    "get_workouts",
    {
      title: "Get workouts",
      description: `Logged workouts, newest first, with every exercise and set (weight × reps, warm-ups and RIR marked), optionally between two dates. Up to ${MAX_WORKOUTS}.`,
      inputSchema: {
        from: localDate.optional().describe("Earliest day, YYYY-MM-DD"),
        to: localDate.optional().describe("Latest day, YYYY-MM-DD"),
        limit: z.number().int().min(1).max(MAX_WORKOUTS).optional().describe("How many workouts (default 10)"),
        tz,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ from, to, limit, tz: zone }) => {
      try {
        const { values, syncedAt } = await load();
        const d = accountData(values);
        return json({ dataSyncedAt: syncedAt, weightUnit: d.weightUnit, workouts: workoutsView(d, zone ?? DEFAULT_TZ, { from: from as LocalDate | undefined, to: to as LocalDate | undefined, limit }) });
      } catch {
        return failure("Couldn't read the account just now. Try again in a moment.");
      }
    }
  );

  server.registerTool(
    "log_food",
    {
      title: "Log food",
      description:
        "Add food the person ate to their food log: one item per distinct food, each with the amount eaten and its calories, protein, carbs and fat for that amount (fibre, sugars, saturated fat, sodium and alcohol when known). Returns the new entries with their ids.",
      inputSchema: LogFoodInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const nowIso = new Date().toISOString();
        const entries = foodEntriesFrom(input, { nowIso, newId: () => crypto.randomUUID() });
        await pushRows(db, addRows(entries, nowIso));
        return json({
          logged: entries.map((e) => ({ id: e.id, date: e.date, time: e.time ?? null, label: e.label, kcal: e.kcal, proteinG: e.proteinG, carbsG: e.carbsG, fatG: e.fatG })),
          total: { kcal: entries.reduce((n, e) => n + e.kcal, 0), proteinG: Math.round(entries.reduce((n, e) => n + e.proteinG, 0)) },
          note: "Saved to the account. The phone shows them after its next sync.",
        });
      } catch {
        return failure("Couldn't save the food just now. Nothing was logged; try again in a moment.");
      }
    }
  );

  server.registerTool(
    "delete_food",
    {
      title: "Delete food",
      description: "Remove one food entry from the log by its id (from get_days or log_food). Confirm with the person before calling.",
      inputSchema: { id: z.string().min(1).max(200).describe("The entry's id") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      try {
        const { values } = await load();
        const entry = accountData(values).foodEntries.find((e) => e.id === id);
        if (!entry) return failure("No food entry has that id.");
        await pushRows(db, [deleteRow(id, new Date().toISOString())]);
        return json({ deleted: { id, date: entry.date, label: entry.label, kcal: Math.round(entry.kcal) } });
      } catch {
        return failure("Couldn't delete the entry just now. Try again in a moment.");
      }
    }
  );

  return server;
}
