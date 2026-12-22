/**
 * The Claude connector's server side (C1): who is asking and their rows.
 *
 * Claude signs in through Supabase Auth's OAuth 2.1 server, so the bearer
 * token it sends is the person's own Supabase access token. It is checked
 * with `getClaims` (locally against the project's signing keys when they
 * are asymmetric, else by Auth itself), and then used as is against the
 * database, so row-level security keeps every read and write to that
 * person's rows (supabase/migrations/0003_sync.sql). No service key.
 * Values are never logged (CLAUDE.md rule 10).
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { SyncRow } from "@/lib/sync/core";
import { CONNECTOR_KEYS } from "@/lib/connector/account";

/** Rows per database read: PostgREST's default page cap. */
export const PAGE_ROWS = 1000;
/** Pages read at most: about two years of a heavy log, so a runaway read stops. OURS. */
export const MAX_PAGES = 60;

export type ConnectorConfig = { url: string; anonKey: string };

/** The project's address and public key; null when accounts are not set up. */
export function connectorConfig(): ConnectorConfig | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  return url && anonKey ? { url: url.replace(/\/+$/, ""), anonKey } : null;
}

/** Supabase Auth's issuer, which is also the authorization server Claude is sent to. */
export function authIssuer(cfg: ConnectorConfig): string {
  return `${cfg.url}/auth/v1`;
}

const NO_SESSION = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;

/**
 * The person behind a bearer token, or null when it is not a valid,
 * unexpired access token for a signed-in (not anonymous) user of this
 * project.
 */
export async function verifyToken(cfg: ConnectorConfig, token: string): Promise<AuthInfo | null> {
  const sb = createClient(cfg.url, cfg.anonKey, { auth: NO_SESSION });
  try {
    const { data, error } = await sb.auth.getClaims(token);
    if (error || !data) return null;
    const c = data.claims as Record<string, unknown>;
    const aud = c.aud;
    const audOk = aud === "authenticated" || (Array.isArray(aud) && aud.includes("authenticated"));
    if (c.role !== "authenticated" || !audOk || typeof c.sub !== "string" || c.is_anonymous === true) return null;
    return {
      token,
      clientId: typeof c.client_id === "string" ? c.client_id : "",
      scopes: typeof c.scope === "string" ? c.scope.split(" ").filter(Boolean) : [],
      expiresAt: typeof c.exp === "number" ? c.exp : undefined,
      extra: { userId: c.sub },
    };
  } catch {
    return null;
  }
}

/** A database client that acts as the token's user, so row-level security applies. */
export function userClient(cfg: ConnectorConfig, token: string): SupabaseClient {
  return createClient(cfg.url, cfg.anonKey, { auth: NO_SESSION, global: { headers: { Authorization: `Bearer ${token}` } } });
}

export type AccountRows = { rows: SyncRow[]; syncedAt: string | null };

/**
 * The user's live rows for the keys the connector reads, in server order
 * (the order a device applies them in), and when the newest was written.
 * Throws when the database refuses.
 */
export async function loadRows(sb: SupabaseClient): Promise<AccountRows> {
  const rows: SyncRow[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_ROWS;
    const { data, error } = await sb
      .from("sync_records")
      .select("k,id,data,deleted,updated_at,server_at")
      .eq("deleted", false)
      .in("k", CONNECTOR_KEYS as string[])
      .order("server_at", { ascending: true })
      .order("k", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE_ROWS - 1);
    if (error) throw new Error(`sync_records read failed (${error.code ?? "unknown"})`);
    rows.push(...((data ?? []) as SyncRow[]));
    if (!data || data.length < PAGE_ROWS) break;
  }
  const syncedAt = rows.reduce<string | null>((max, r) => (r.server_at && (!max || r.server_at > max) ? r.server_at : max), null);
  return { rows, syncedAt };
}

/** Write rows to the user's account through `sync_push` (newest write wins). Returns how many were written. */
export async function pushRows(sb: SupabaseClient, rows: readonly SyncRow[]): Promise<number> {
  const { data, error } = await sb.rpc("sync_push", { rows });
  if (error) throw new Error(`sync_push failed (${error.code ?? "unknown"})`);
  return typeof data === "number" ? data : 0;
}
