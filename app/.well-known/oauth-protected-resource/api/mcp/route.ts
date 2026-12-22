/**
 * GET /.well-known/oauth-protected-resource/api/mcp — the Claude
 * connector's protected-resource metadata (RFC 9728, C1), the address the
 * MCP route's 401 names. Public and cacheable; no data.
 */

import { metadataResponse } from "@/lib/server/connectorMetaRoute";

export const runtime = "nodejs";

export function GET(request: Request): Response {
  return metadataResponse(request);
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "*" } });
}
