/**
 * The Describe model call (IN15): one request to FOOD_PARSE_MODEL that
 * thinks, searches the web and reads pages itself, the way Claude answers
 * when asked directly, and replies with JSON checked against
 * FoodParseOutput. It replaces the low-effort parse plus a separate small
 * model's lookup of each label or dish (F8, IN12), which read search
 * snippets with none of the meal's context and often came back empty.
 *
 * Streamed, so a long answer is never cut off by an HTTP timeout, with one
 * deadline for the whole call; a turn the server's tool loop pauses is
 * resumed up to MAX_CONTINUATIONS times. Every site named in the search and
 * fetch results is returned, so the route can check that a label the model
 * cites is one it read (lib/food/published.ts). The description goes to the
 * model only; the searches are the model's own queries, run by Anthropic.
 */

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { FOOD_PARSE_MODEL } from "@/lib/ai/models";
import { hostsIn } from "@/lib/food/published";
import { FoodParseOutput, type FoodParseError } from "@/lib/physique/food/parseSchema";

/** Room for thinking plus 40 ingredients with their figures; streamed, so a big budget costs nothing unless used. OURS. */
const MAX_OUTPUT_TOKENS = 32_000;
/** Searches in one description: a whole day described at once names five or six branded foods, and one may take a second try. OURS. */
export const MAX_SEARCHES = 8;
/** Pages read in full, for a label or a nutrition PDF the search result did not show. OURS. */
export const MAX_FETCHES = 4;
/** A fetched page or PDF is cut here: a chain's nutrition PDF runs to many pages, and every token read is paid for. OURS. */
export const MAX_FETCH_TOKENS = 20_000;
/** A paused tool loop is resumed at most this many times before the call gives up. OURS. */
export const MAX_CONTINUATIONS = 2;
/** A continuation is not started with less than this left; it would only end in a timeout. OURS. */
const MIN_TURN_MS = 8_000;

export type DescribeEffort = "low" | "medium" | "high";

const TOOLS: Anthropic.ToolUnion[] = [
  { type: "web_search_20260209", name: "web_search", max_uses: MAX_SEARCHES, user_location: { type: "approximate", country: "GB", timezone: "Europe/London" } },
  { type: "web_fetch_20260309", name: "web_fetch", max_uses: MAX_FETCHES, max_content_tokens: MAX_FETCH_TOKENS },
];

export type DescribeResult =
  | { ok: true; json: unknown; hosts: Set<string>; usages: Anthropic.Usage[]; searches: number }
  | { ok: false; error: FoodParseError; usages: Anthropic.Usage[] };

/**
 * The model's reply to `text`: the system prompt in two parts (`base` is
 * the same for every request of a mode and is cached; `extra` carries a
 * held chain menu when the text names one), at `effort`, within
 * `timeoutMs` in all. Never throws for an API failure: each becomes the
 * route's error code, with the usage spent so far.
 */
export async function describeFood(client: Anthropic, args: { base: string; extra?: string; text: string; effort: DescribeEffort; timeoutMs: number }): Promise<DescribeResult> {
  const deadline = Date.now() + args.timeoutMs;
  const system: Anthropic.TextBlockParam[] = [{ type: "text", text: args.base, cache_control: { type: "ephemeral" } }, ...(args.extra ? [{ type: "text" as const, text: args.extra }] : [])];
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: args.text }];
  const usages: Anthropic.Usage[] = [];
  const read: unknown[] = [];
  for (let turn = 0; turn <= MAX_CONTINUATIONS; turn++) {
    const left = deadline - Date.now();
    if (turn > 0 && left < MIN_TURN_MS) return { ok: false, error: "timeout", usages };
    let message: Anthropic.Message;
    try {
      message = await client.messages
        .stream(
          {
            model: FOOD_PARSE_MODEL,
            max_tokens: MAX_OUTPUT_TOKENS,
            system,
            messages,
            tools: TOOLS,
            thinking: { type: "adaptive" },
            output_config: { effort: args.effort, format: zodOutputFormat(FoodParseOutput) },
          },
          { signal: AbortSignal.timeout(Math.max(1, left)), maxRetries: turn === 0 ? 1 : 0 },
        )
        .finalMessage();
    } catch (err) {
      if (err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError) return { ok: false, error: "timeout", usages };
      if (err instanceof Anthropic.APIError) {
        console.warn(`[food-parse] upstream ${err.status ?? "connection"} error`);
        return { ok: false, error: "busy", usages };
      }
      if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) return { ok: false, error: "timeout", usages };
      throw err;
    }
    usages.push(message.usage);
    read.push(message.content.filter((b) => b.type !== "text" && b.type !== "thinking" && b.type !== "redacted_thinking"));
    if (message.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: message.content });
      continue;
    }
    if (message.stop_reason === "refusal") return { ok: false, error: "refused", usages };
    if (message.stop_reason === "max_tokens") return { ok: false, error: "too_long", usages };
    const json = replyJson(message.content);
    if (json === undefined) {
      console.warn("[food-parse] reply was not JSON");
      return { ok: false, error: "unreadable", usages };
    }
    const searches = usages.reduce((n, u) => n + (u.server_tool_use?.web_search_requests ?? 0), 0);
    return { ok: true, json, hosts: hostsIn(read), usages, searches };
  }
  return { ok: false, error: "timeout", usages };
}

/**
 * The JSON in a reply: the text after the last tool result (search
 * citations can split it into several blocks), else the last text block,
 * else all the text. Undefined when none of them parses.
 */
export function replyJson(content: readonly Anthropic.ContentBlock[]): unknown {
  const lastTool = content.findLastIndex((b) => b.type !== "text" && b.type !== "thinking" && b.type !== "redacted_thinking");
  const texts = (blocks: readonly Anthropic.ContentBlock[]) => blocks.flatMap((b) => (b.type === "text" ? [b.text] : []));
  const tries = [texts(content.slice(lastTool + 1)).join(""), texts(content).at(-1) ?? "", texts(content).join("")];
  for (const t of tries) {
    const s = t.trim();
    if (!s) continue;
    try {
      return JSON.parse(s);
    } catch {
      // try the next shape
    }
  }
  return undefined;
}
