/**
 * The Claude connector's tools (C1): read the app's numbers and logs, and
 * log, fix or delete food, weigh-ins, sleep, waist, a day's settings and
 * workouts. One MCP server per request (the route is stateless),
 * acting as the signed-in person through their own token, so every read
 * and write stays inside their rows. Tool results are JSON text.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isLocalDate, type LocalDate, type Now } from "@/lib/dates";
import { accountData, KEYS, readAccount, valuesFromRows, type AccountData } from "@/lib/connector/account";
import { addRows, foodEntriesFrom, LogFoodInput } from "@/lib/connector/food";
import { daysView, MAX_DAYS, MAX_WORKOUTS, summaryView, workoutsView, workoutView } from "@/lib/connector/views";
import { HISTORY_RANGES, historyView } from "@/lib/connector/history";
import {
  dayWrite,
  DeleteEntryInput,
  deleteWrite,
  EditFoodInput,
  foodEditWrite,
  LogSleepInput,
  LogWaistInput,
  LogWeightInput,
  LogWorkoutInput,
  SetDayInput,
  sleepWrite,
  waistWrite,
  weighInWrite,
  workoutWrite,
  type WriteCtx,
  type WriteResult,
} from "@/lib/connector/writes";
import { loadRows, pushRows, userClient, type ConnectorConfig } from "@/lib/server/connector";

/** The time zone days are read in when Claude does not say. OURS: the founder's, and the app has no stored zone; Claude passes the person's own when it knows it. */
export const DEFAULT_TZ = "Europe/London";

const localDate = z.string().refine(isLocalDate, "YYYY-MM-DD");
const tz = z.string().min(1).max(64).optional().describe(`IANA time zone of the person, e.g. "Europe/London" (default ${DEFAULT_TZ})`);

/** What Claude is told about the connector when it connects. */
export const INSTRUCTIONS = `Liftworks holds this person's training log, food log, weigh-ins, sleep, steps and Apple Health data, and its deterministic engine works out their average weight, rate of change, maintenance calories, targets, strength trends and findings ("Spotted").

Reading:
- Start with get_summary, passing the person's local date as today. Its numbers come from the app's engine: careful statistics with minimum-data gates, so treat them as strong evidence, not the last word.
- For anything longer than a week (how the whole cut has gone, month against month, a lift over three months), get_history gives the app's Progress timeline: weekly columns and one row per day.
- Think for yourself. Check the app's figures against the raw log (get_days, get_workouts) and against each other. Is the food log complete on the days that count? Was a weigh-in the morning after a big, salty or boozy day? Do maintenance and the target make sense together? When the data or the numbers don't add up, say so, say why, and give your own read.
- Keep the app's numbers and your own working apart: say which is which, and how sure you are. Be honest about thin data: one weigh-in can swing 1 to 2 kg with water, salt and food, and a missed week of logging moves the app's maintenance estimate.
- When a figure is missing, the app had too little data for it. Say so; if you give a rough figure of your own from the raw log, label it rough and say what it rests on.
- Lead with the latest weigh-in; the smoothed line is the "average", never "trend weight". Give rates in kg per week first, % second.
- dataSyncedAt says when the phone last synced; anything logged on the phone since then is not included.
- Talk peer to peer, plainly, without hype.

Logging and fixing:
- You can log food (log_food), weigh-ins (log_weight), sleep (log_sleep), waist (log_waist) and workouts (log_workout), fix a food entry (edit_food), set a day's food status or calorie total (set_day), and delete any entry by its id (delete_entry). Goals, targets and the profile are changed in the app.
- Save what the person tells you straight away (a weigh-in, a night's sleep, a waist reading, a session they describe, food with your estimate) and say what you saved. Ask first before anything that replaces, edits or deletes: a second weigh-in, night or waist reading on the same day replaces that day's one.
- Food: estimate like a careful UK dietitian: a branded product from its UK label (search for it when you can), a chain dish from the chain's own published UK figures, anything else from standard UK composition values (McCance and Widdowson) for the food exactly as described: cut, fat level, raw or cooked weight, cooking fat. Ask about anything that changes the number a lot (mince fat %, portion size, whether a dish was shared) when it isn't clear. One item per distinct food, with the amount eaten in serving and grams. kcal should equal protein × 4 + carbs × 4 + fat × 9 + alcohol × 7 within a few percent.
- set_day is what the maintenance estimate trusts: mark a day partial when the person says they didn't log everything, complete when they did, fasting when they ate nothing. A wrong status moves maintenance more than a wrong portion.
- Workouts: use the exercise names from get_workouts for lifts they have done before, so the app reads them as the same lift. Loads are in the person's unit unless you say otherwise. Leave weight out for bodyweight sets.
- Weigh-ins and nights from Apple Health can't be changed here; they come from the Health app.
- Everything reaches the phone on its next sync (opening the app does it). Workouts and day settings are saved as one block: if the person changed them on the phone in the last couple of minutes and the app hasn't synced, the phone's copy wins and your change is dropped, so check after their next sync.`;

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
    "get_history",
    {
      title: "Get history",
      description:
        "The app's Progress timeline over a month (1M), three months (3M), six months (6M) or everything (All): weekly columns (average weight and its change, calories against maintenance and target, protein, sessions and hard sets, the main lifts' best estimated 1RM, sleep, HRV, resting heart rate), a summary, and one row per day (weigh-in, average weight, calories and food status, protein, target, maintenance, sleep, steps, training). Leave range out for the range Progress opens on.",
      inputSchema: {
        today: localDate.describe("The person's local date today, YYYY-MM-DD"),
        range: z.enum(HISTORY_RANGES).optional().describe("1M, 3M, 6M or All"),
        tz,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ today, range, tz: zone }) => {
      try {
        const now: Now = { today: today as LocalDate, tz: zone ?? DEFAULT_TZ };
        const { values, syncedAt } = await load();
        return json(historyView(readAccount(values, now), now, syncedAt, range));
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

  /** What a saved change says about reaching the phone. */
  const SAVED = "Saved to the account. The phone shows it after its next sync.";
  const SAVED_WHOLE = "Saved to the account. If the person changed this on the phone in the last couple of minutes and the app hasn't synced, the phone's copy wins; check it after their next sync.";

  /** Runs one writer on the account as it stands and pushes its rows; nothing is written when the writer refuses. */
  async function write<T>(zone: string | undefined, make: (d: AccountData, values: ReadonlyMap<string, string>, ctx: WriteCtx) => WriteResult<T>, reply: (value: T, ctx: WriteCtx) => Record<string, unknown>): Promise<CallToolResult> {
    try {
      const { values } = await load();
      const ctx: WriteCtx = { nowIso: new Date().toISOString(), newId: () => crypto.randomUUID(), tz: zone ?? DEFAULT_TZ };
      const result = make(accountData(values), values, ctx);
      if (!result.ok) return failure(result.error);
      const written = await pushRows(db, result.rows);
      if (written < result.rows.length) return failure("The phone saved a newer change to the same thing just now, so this wasn't saved. Read it again and retry.");
      return json(reply(result.value, ctx));
    } catch {
      return failure("Couldn't save just now. Nothing was changed; try again in a moment.");
    }
  }

  const writeHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const changeHints = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

  server.registerTool(
    "log_weight",
    {
      title: "Log a weigh-in",
      description: "Log a weigh-in. One manual weigh-in per day: logging again for the same day replaces it (ask first). Returns the weigh-in with its id.",
      inputSchema: LogWeightInput.shape,
      annotations: writeHints,
    },
    (input) =>
      write(undefined, (d, _v, ctx) => weighInWrite(d, input, ctx), ({ record, replaced }) => ({
        weighIn: { id: record.id, date: record.date, kg: record.kg, time: record.time ?? null },
        replaced,
        note: SAVED,
      }))
  );

  server.registerTool(
    "log_sleep",
    {
      title: "Log sleep",
      description: "Log a night's sleep, dated the morning they woke up. One manual night per date: logging again replaces it (ask first). Returns the night with its id.",
      inputSchema: LogSleepInput.shape,
      annotations: writeHints,
    },
    (input) =>
      write(undefined, (d, _v, ctx) => sleepWrite(d, input, ctx), ({ record, replaced }) => ({
        night: { id: record.id, date: record.date, asleepH: Math.round((record.asleepMin / 60) * 10) / 10, bedtime: record.bedtime ?? null, wakeTime: record.wakeTime ?? null },
        replaced,
        note: SAVED,
      }))
  );

  server.registerTool(
    "log_waist",
    {
      title: "Log waist",
      description: "Log a waist measurement in cm. One per day: logging again replaces it (ask first). Returns it with its id.",
      inputSchema: LogWaistInput.shape,
      annotations: writeHints,
    },
    (input) =>
      write(undefined, (d, _v, ctx) => waistWrite(d, input, ctx), ({ record, replaced }) => ({
        waist: { id: record.id, date: record.date, cm: record.cm },
        replaced,
        note: SAVED,
      }))
  );

  server.registerTool(
    "edit_food",
    {
      title: "Edit food",
      description: "Change a food entry by its id (from get_days or log_food): its name, amount, calories, macros, date or time. Give only what changes; calories and macros are fitted together. Confirm with the person first.",
      inputSchema: EditFoodInput.shape,
      annotations: changeHints,
    },
    (input) =>
      write(undefined, (d, _v, ctx) => foodEditWrite(d, input, ctx), ({ before, record }) => {
        const brief = (e: typeof record) => ({ date: e.date, time: e.time ?? null, label: e.label, serving: e.serving ?? null, kcal: e.kcal, proteinG: e.proteinG, carbsG: e.carbsG, fatG: e.fatG });
        return { id: record.id, before: brief(before), after: brief(record), note: SAVED };
      })
  );

  server.registerTool(
    "set_day",
    {
      title: "Set a day's food status",
      description: "Mark a day's food log complete, partial (some food not logged) or fasting, set the day's real calorie total when the entries don't add up to it, or add a note. The maintenance estimate counts complete days and leaves out partial ones.",
      inputSchema: SetDayInput.shape,
      annotations: changeHints,
    },
    (input) =>
      write(undefined, (d, _v, ctx) => dayWrite(d, input, ctx), ({ record }) => ({
        day: {
          date: record.date,
          status: record.status ?? (record.partialDismissed ? "complete" : null),
          kcalOverride: record.kcalOverride ?? null,
          note: record.note ?? null,
        },
        note: SAVED_WHOLE,
      }))
  );

  server.registerTool(
    "log_workout",
    {
      title: "Log a workout",
      description: `Log a session the person did: each exercise with its sets (load and reps, warm-ups and RIR when they say). Use the names from get_workouts for lifts they've done before. Up to 30 exercises. Returns the workout with its id.`,
      inputSchema: { ...LogWorkoutInput.shape, tz },
      annotations: writeHints,
    },
    ({ tz: zone, ...input }) =>
      write(zone, (d, values, ctx) => workoutWrite(d, values.get(KEYS.workouts), input, ctx), ({ record, unit }, ctx) => ({
        workout: workoutView(record, ctx.tz, unit),
        note: SAVED_WHOLE,
      }))
  );

  server.registerTool(
    "delete_entry",
    {
      title: "Delete an entry",
      description: "Delete one entry by its kind and id: food, weigh_in, sleep or waist (ids from get_days), or workout (id from get_workouts). Confirm with the person first. Entries from Apple Health can't be deleted here.",
      inputSchema: { ...DeleteEntryInput.shape, tz },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ tz: zone, ...input }) =>
      write(zone, (d, values, ctx) => deleteWrite(d, values.get(KEYS.workouts), input, ctx), (removed) => ({
        deleted: { id: input.id, ...removed },
        note: removed.kind === "workout" ? SAVED_WHOLE : SAVED,
      }))
  );

  return server;
}
