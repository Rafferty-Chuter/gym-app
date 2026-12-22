/**
 * /api/mcp — the Claude connector (C1): a remote MCP server, Streamable
 * HTTP, stateless (a fresh server per request, JSON replies), that Claude
 * adds under Settings → Connectors. Every request carries the person's
 * Supabase access token from the OAuth sign-in (app/oauth/consent); without
 * a valid one the reply is 401 with the RFC 9728 challenge that points
 * Claude at the sign-in (app/.well-known/oauth-protected-resource).
 *
 * Free (no model call), so no cost log or daily cap; a per-person request
 * limit instead. Nothing from the body or the data is logged.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { connectorConfig, verifyToken } from "@/lib/server/connector";
import { connectorServer } from "@/lib/server/connectorTools";
import { clientAddress, createRateLimiter } from "@/lib/server/rateLimit";
import { resourceMetadataUrl } from "@/lib/server/connectorMeta";

export const runtime = "nodejs";
export const preferredRegion = "lhr1";
export const maxDuration = 60;

/** A request body bigger than this is not a tool call. OURS: a 20-item log_food is under 10 kB. */
const MAX_BYTES = 200_000;
/** A Supabase access token is about 1 kB; anything over this is not one. */
const MAX_TOKEN_CHARS = 8_192;

/** Per person: a long conversation makes a few dozen calls; this stops a loop. OURS. */
const perUser = createRateLimiter({ limit: 120, windowMs: 10 * 60_000 });
/** Per address before sign-in, so the 401 path can't be hammered. OURS. */
const perAddress = createRateLimiter({ limit: 120, windowMs: 10 * 60_000 });

function bearer(request: Request): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec((request.headers.get("authorization") ?? "").trim());
  const token = m?.[1] ?? "";
  return token.length > 0 && token.length <= MAX_TOKEN_CHARS ? token : null;
}

function unauthorized(request: Request, invalid: boolean): Response {
  const params = [`resource_metadata="${resourceMetadataUrl(request)}"`];
  if (invalid) params.unshift(`error="invalid_token"`, `error_description="Sign in again"`);
  return new Response(JSON.stringify({ error: invalid ? "invalid_token" : "unauthorized" }), {
    status: 401,
    headers: { "content-type": "application/json", "www-authenticate": `Bearer ${params.join(", ")}` },
  });
}

async function handle(request: Request): Promise<Response> {
  const cfg = connectorConfig();
  if (!cfg) return Response.json({ error: "not_configured" }, { status: 503 });
  const token = bearer(request);
  if (!token) {
    if (!perAddress.take(clientAddress(request), Date.now())) return new Response(null, { status: 429 });
    return unauthorized(request, false);
  }
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BYTES) return new Response(null, { status: 413 });
  const auth = await verifyToken(cfg, token);
  if (!auth) {
    if (!perAddress.take(clientAddress(request), Date.now())) return new Response(null, { status: 429 });
    return unauthorized(request, true);
  }
  if (!perUser.take(String(auth.extra?.userId), Date.now())) return new Response(null, { status: 429, headers: { "retry-after": "60" } });

  const server = connectorServer(cfg, token);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request, { authInfo: auth });
}

export { handle as GET, handle as POST, handle as DELETE };
